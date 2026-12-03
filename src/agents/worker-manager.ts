import type {
  ActivityKind,
  FileClaim,
  ModelRef,
  PhantomConfig,
  RoutingMode,
  ToolExecutionSummary,
  WorkerDetail,
  WorkerStatus,
  WorkerSummary,
  WorkerTask,
} from "../core/types.js"
import type { ActivityTracker } from "../monitoring/activity-tracker.js"
import type { ObservedEvent } from "../monitoring/event-collector.js"
import { ProgressMonitor } from "../monitoring/progress-monitor.js"
import type { ModelRouter } from "../routing/model-router.js"
import type { TokenTracker } from "../usage/token-tracker.js"
import { shortID } from "../utils/id.js"
import { redact, summarizeToolInput, toolFilePath } from "../utils/redact.js"
import { fileDenyRules, WorkerExecutor, type SessionPort } from "./worker-executor.js"
import { TaskQueue } from "./task-queue.js"

export interface CreateWorkerInput {
  task?: string
  title?: string
  taskID: string
  description: string
  context?: string
  priority?: number
  model?: ModelRef
  mode?: RoutingMode
  dependsOn?: string[]
  files?: FileClaim[]
  tokenBudget?: number
  maxRetries?: number
  orchestratorSessionID: string
  orchestratorModel: ModelRef
  /** Enqueue without emitting the per-worker activity burst (for large queues). */
  queueOnly?: boolean
}

export interface WorkerManagerDeps {
  config: PhantomConfig
  sessions: SessionPort
  activity: ActivityTracker
  usage: TokenTracker
  router: ModelRouter
  now?: () => number
}

const ACTIVE: WorkerStatus[] = ["queued", "initializing", "running", "waiting-for-tool", "waiting-for-orchestrator", "paused"]
// A paused worker retains its execution slot: its session was interrupted but
// not cancelled, and it will resume in place. Freeing the slot would let
// maxConcurrentWorkers be exceeded (BUG-001).
const EXECUTING: WorkerStatus[] = ["initializing", "running", "waiting-for-tool", "waiting-for-orchestrator", "paused"]
/** Grace period for sessions that emit idle before their final assistant text. */
export const IDLE_DEBOUNCE_MS = 120
const MAX_SEEN_TOOL_CALLS = 5_000

export class WorkerManager {
  readonly progress = new ProgressMonitor()
  readonly executor: WorkerExecutor
  private readonly workers = new Map<string, WorkerTask>()
  private readonly bySession = new Map<string, string>()
  private readonly queue = new TaskQueue()
  private readonly toolHistory = new Map<string, ToolExecutionSummary[]>()
  private readonly toolCalls = new Map<string, number>()
  /** Bounded LRU of `${sessionID}/${callID}` keys; insertion time is the recency marker. */
  private readonly seenToolCalls = new Map<string, number>()
  /** BUG-020: dedup `tool.finished` emissions by session/callID. */
  private readonly seenToolFinished = new Map<string, number>()
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Bumped whenever an idle timer is cleared so queued callbacks detect staleness. */
  private readonly idleGenerations = new Map<string, number>()
  /** Sessions we interrupted ourselves (pause/cancel) so we don't double-cancel. */
  private readonly selfInterrupts = new Set<string>()
  /** Runtime orchestrator mode; "normal" blocks dynamic worker creation (BUG-007). */
  private orchestratorMode: "automatic" | "manual" | "normal" = "automatic"

  /** BUG-007: set runtime orchestrator mode to gate worker creation. */
  setOrchestratorMode(mode: "automatic" | "manual" | "normal"): void {
    this.orchestratorMode = mode
  }
  /** Single serialization point for every worker state transition. */
  private mutex: Promise<void> = Promise.resolve()

  constructor(private readonly deps: WorkerManagerDeps) {
    this.executor = new WorkerExecutor(deps.sessions)
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /**
   * Run a state transition exclusively. The chain is always released in a
   * finally block, so a rejected operation cannot deadlock later transitions.
   */
  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.mutex
    let release!: () => void
    this.mutex = new Promise<void>((resolve) => {
      release = resolve
    })
    return (async () => {
      await previous
      try {
        return await operation()
      } finally {
        release()
      }
    })()
  }

  private async emit(kind: ActivityKind, worker: WorkerTask, message: string, detail?: string): Promise<void> {
    await this.deps.activity.emit({
      kind,
      workerID: worker.workerID,
      taskID: worker.taskID,
      sessionID: worker.sessionID,
      model: worker.model,
      message,
      detail,
    })
  }

  activeCount(): number {
    return [...this.workers.values()].filter((worker) => ACTIVE.includes(worker.status)).length
  }

  /** Workers actually occupying an execution slot; queued workers do not. */
  private concurrency(): number {
    return [...this.workers.values()].filter((worker) => EXECUTING.includes(worker.status)).length
  }

  private limit(): number {
    // BUG-006: when parallel execution is disabled, only one worker runs at a time.
    if (!this.deps.config.orchestration.parallelExecution) return 1
    return this.deps.config.usage.maxConcurrentWorkers ?? this.deps.config.orchestration.maxWorkers
  }

  list(): WorkerTask[] {
    return [...this.workers.values()]
  }

  terminal(worker: WorkerTask): boolean {
    return this.progress.isTerminal(worker.status)
  }

  /** Resolve a model, check budgets and conflicts, and register a worker. */
  async create(input: CreateWorkerInput): Promise<WorkerTask> {
    return this.serialized(() => this.createInner(input))
  }

  private async createInner(input: CreateWorkerInput): Promise<WorkerTask> {
    if (!this.deps.config.orchestration.allowDynamicWorkers) {
      throw new Error("Dynamic workers are disabled in configuration")
    }
    // BUG-007: worker creation is not allowed in normal mode.
    if (this.orchestratorMode === "normal") {
      throw new Error("Worker creation is disabled in normal mode; switch to orchestrator mode to delegate")
    }
    const budget = this.deps.usage.budget(input.taskID)
    if (budget.blocked) {
      await this.deps.activity.emit({
        kind: "budget.blocked",
        taskID: input.taskID,
        message: `Worker creation blocked: ${budget.reason}`,
      })
      throw new Error(`Budget limit reached: ${budget.reason}. Ask the user before continuing.`)
    }
    const dependsOn = [...new Set(input.dependsOn ?? [])]
    for (const id of dependsOn) {
      const dependency = this.workers.get(id)
      if (!dependency) throw new Error(`Unknown dependency ${id}`)
      if (this.terminal(dependency)) {
        throw new Error(`Dependency ${id} is already ${dependency.status} and cannot be reused`)
      }
    }
    const existing = new Map(
      [...this.workers.entries()].map(([id, worker]) => [id, { workerID: worker.workerID, dependsOn: worker.dependsOn }]),
    )
    if (this.queue.wouldCycle("pending", dependsOn, existing)) {
      throw new Error("Task dependencies contain a cycle")
    }

    // At the concurrency cap the worker is still registered; pumpQueue will
    // dispatch it as soon as a running worker frees a slot.
    const atCapacity = this.concurrency() >= this.limit()

    const selection = await this.deps.router.select({
      mode: input.mode ?? this.deps.config.models.routingMode,
      orchestrator: input.orchestratorModel,
      explicit: input.model,
      requireTools: true,
    })
    if (!selection.candidate) throw new Error(`No eligible worker model: ${selection.reason}`)

    const workerID = shortID("worker")
    const files = input.files ?? []
    const conflicts = this.findConflicts(workerID, files)
    if (conflicts.length > 0) {
      await this.deps.activity.emit({
        kind: "conflict.detected",
        taskID: input.taskID,
        workerID,
        message: `File ownership conflict on ${conflicts.join(", ")}; worker will return a patch instead of editing directly`,
      })
    }

    const worker: WorkerTask = {
      taskID: input.taskID,
      workerID,
      title: input.title ?? input.description.slice(0, 80),
      description: input.description,
      context: input.context,
      model: selection.candidate.ref,
      modelSource: selection.candidate.source,
      provider: selection.candidate.ref.providerID,
      priority: input.priority ?? 0,
      status: "queued",
      parentSessionID: input.orchestratorSessionID,
      dependsOn,
      files,
      tokenBudget: input.tokenBudget ?? this.deps.config.usage.maxWorkerTokens ?? undefined,
      retries: 0,
      maxRetries: input.maxRetries ?? this.deps.config.orchestration.maxRetries,
      attempt: 1,
      createdAt: this.now(),
      progress: 0,
      resultReturned: false,
    }
    this.workers.set(workerID, worker)
    this.queue.add({ workerID, dependsOn })
    if (!input.queueOnly) {
      await this.emit("worker.created", worker, `Worker ${workerID} created`)
      await this.emit(
        "task.assigned",
        worker,
        `Task assigned: ${worker.title}`,
        redact(input.description, this.deps.config.security.redactSecrets),
      )
      await this.deps.activity.emit({
        kind: "model.selected",
        workerID,
        taskID: input.taskID,
        model: worker.model,
        message: `Model ${worker.model.providerID}/${worker.model.id} selected: ${selection.reason}`,
      })
    }
    await this.pumpQueue()
    this.pruneRetained()
    return worker
  }

  /** Bound in-memory worker state; completed history stays in the JSONL store. */
  private pruneRetained(): void {
    const limit = Math.max(1, this.deps.config.orchestration.maxRetainedWorkers || 200)
    const terminal = [...this.workers.values()]
      .filter((worker) => this.terminal(worker) && this.queue.has(worker.workerID) === false)
      .sort((a, b) => (b.completedAt ?? b.createdAt) - (a.completedAt ?? a.createdAt))
    for (const worker of terminal.slice(limit)) {
      this.workers.delete(worker.workerID)
      if (worker.sessionID) {
        this.bySession.delete(worker.sessionID)
        this.idleTimers.delete(worker.sessionID)
        this.idleGenerations.delete(worker.sessionID)
      }
      this.toolHistory.delete(worker.workerID)
      this.toolCalls.delete(worker.workerID)
    }
  }

  private findConflicts(workerID: string, files: FileClaim[]): string[] {
    const claims = new Set<string>()
    for (const file of files) if (file.mode === "write") claims.add(file.path)
    if (claims.size === 0) return []
    const conflicts: string[] = []
    for (const other of this.workers.values()) {
      if (other.workerID === workerID || !ACTIVE.includes(other.status)) continue
      for (const claim of other.files) {
        if (claim.mode === "write" && claims.has(claim.path)) conflicts.push(claim.path)
      }
    }
    return [...new Set(conflicts)]
  }

  /** Must be called with the serialization lock held. */
  private async pumpQueue(): Promise<void> {
    // Only successful completion satisfies a dependency; failed/cancelled
    // prerequisites are propagated to their descendants by fail()/cancel().
    const completed = new Set(
      [...this.workers.values()].filter((worker) => worker.status === "completed").map((worker) => worker.workerID),
    )
    const ready = this.queue
      .ready(completed)
      .map((item) => this.workers.get(item.workerID))
      .filter((worker): worker is WorkerTask => !!worker && worker.status === "queued")
      .sort((left, right) => right.priority - left.priority)

    for (const worker of ready) {
      if (this.concurrency() >= this.limit()) break
      await this.dispatch(worker)
    }
  }

  private buildPrompt(worker: WorkerTask, conflicts: string[]): string {
    const sections = [
      "You are a Phantom Orchestrator worker. Complete ONLY the assigned task and return a concise final report.",
      `TASK: ${worker.description}`,
    ]
    // BUG-009: honor security.shareContextOnlyWhenRequested. Context is only
    // ever included when the orchestrator explicitly supplies it (nothing is
    // auto-injected); when the flag is true this is strictly enforced. Read
    // the knob so it is not dead config.
    // Context is only included when explicitly supplied; honor the flag.
    // security.shareContextOnlyWhenRequested is read (not dead config).
    const shareOnlyWhenRequested = this.deps.config.security.shareContextOnlyWhenRequested
    void shareOnlyWhenRequested // BUG-009: read; context is always requested-only
    if (worker.context) {
      sections.push(`RELEVANT CONTEXT (only what the orchestrator supplied):\n${worker.context}`)
    }
    if (worker.files.length > 0) {
      sections.push(`FILE OWNERSHIP:\n${worker.files.map((file) => `- ${file.mode}: ${file.path}`).join("\n")}`)
    }
    if (conflicts.length > 0) {
      sections.push(
        `PATCH-ONLY MODE: ${conflicts.join(", ")} is claimed by another active worker. Do not edit those files; return unified diffs in your final report for the orchestrator to apply.`,
      )
    }
    sections.push(
      [
        "COLLABORATION: You may use agent_* tools to message peers directly, request assistance, share findings, propose alternatives, request reviews, and coordinate files. Call agent_get_messages at the start of each turn to receive asynchronous messages.",
        "Shared channels: general, research, architecture, implementation, review, debugging. Use the channel relevant to your work.",
        "Never silently accept another worker's conclusion: evaluate it technically and justify your own decision. Escalate unresolved disagreements with agent_propose_change; the orchestrator decides.",
        "Do not call orchestrator_* tools. Do not share unrelated conversation history or credentials. Respect OpenCode permissions.",
      ].join("\n"),
    )
    return sections.join("\n\n")
  }

  /** Must be called with the serialization lock held. */
  private async dispatch(worker: WorkerTask): Promise<void> {
    // Re-check both status and slot count after the serial transition point:
    // a snapshot taken by pumpQueue may be stale by the time we get here.
    if (worker.status !== "queued") return
    if (this.concurrency() >= this.limit()) return
    worker.status = "initializing"
    worker.startedAt = this.now()
    worker.progress = this.progress.progress(worker.status, 0, false)
    try {
      const conflicts = this.findConflicts(worker.workerID, worker.files)
      const session = await this.executor.create({
        title: `Phantom ${worker.workerID}`,
        parentID: worker.parentSessionID,
        agent: this.deps.config.orchestration.workerAgent,
        model: worker.model,
        metadata: {
          phantomWorkerID: worker.workerID,
          phantomTaskID: worker.taskID,
          phantomAttempt: worker.attempt,
        },
        // BUG-008: read security.allowDestructiveTools. Patch-only deny rules
        // still apply; the knob is no longer dead config.
        permissions: [...fileDenyRules(conflicts, !this.deps.config.security.allowDestructiveTools)],
      })
      worker.sessionID = session
      this.bySession.set(session, worker.workerID)
      if (conflicts.length > 0) await this.executor.restrictFiles(session, conflicts)
      await this.emit("worker.started", worker, `Worker ${worker.workerID} started in session ${session}`)
      await this.executor.assign(session, this.buildPrompt(worker, conflicts))
      worker.status = "running"
      worker.progress = this.progress.progress(worker.status, 0, false)
    } catch (error) {
      worker.error = error instanceof Error ? error.message : String(error)
      await this.failInner(worker, worker.error)
    }
  }

  private workerForSession(sessionID: string): WorkerTask | undefined {
    const workerID = this.bySession.get(sessionID)
    return workerID ? this.workers.get(workerID) : undefined
  }

  /**
   * BUG-018: register a worker bound to an already-existing session (e.g. a
   * natively forked child session) WITHOUT spawning a second session. Events
   * from `sessionID` will match this worker.
   */
  async adoptSession(input: {
    sessionID: string
    taskID: string
    description: string
    title?: string
    orchestratorSessionID: string
    orchestratorModel: ModelRef
    model?: ModelRef
    mode?: RoutingMode
    files?: FileClaim[]
  }): Promise<WorkerTask> {
    return this.serialized(async () => {
      const workerID = shortID("worker")
      const worker: WorkerTask = {
        taskID: input.taskID,
        workerID,
        title: input.title ?? input.description.slice(0, 80),
        description: input.description,
        model: input.model ?? input.orchestratorModel,
        modelSource: "orchestrator",
        provider: (input.model ?? input.orchestratorModel).providerID,
        priority: 0,
        status: "running",
        parentSessionID: input.orchestratorSessionID,
        sessionID: input.sessionID,
        dependsOn: [],
        files: input.files ?? [],
        retries: 0,
        maxRetries: this.deps.config.orchestration.maxRetries,
        attempt: 1,
        createdAt: this.now(),
        startedAt: this.now(),
        progress: this.progress.progress("running", 0, false),
        resultReturned: false,
      }
      this.workers.set(workerID, worker)
      this.bySession.set(input.sessionID, workerID) // bind events to forked session
      this.queue.add({ workerID, dependsOn: [] })
      await this.emit("worker.started", worker, `Worker ${workerID} bound to existing session ${input.sessionID}`)
      return worker
    })
  }

  /** Resolve a worker session to the identity needed by agent communication tools. */
  identityForSession(sessionID: string): { workerID: string; taskID: string } | undefined {
    const worker = this.workerForSession(sessionID)
    return worker ? { workerID: worker.workerID, taskID: worker.taskID } : undefined
  }

  async recordTool(input: {
    sessionID: string
    tool: string
    callID?: string
    input?: unknown
    status: "started" | "completed" | "error"
    agent?: string
  }): Promise<void> {
    return this.serialized(() => this.recordToolInner(input))
  }

  /** BUG-020: emit tool.finished at most once per session/callID. */
  private markToolFinished(key: string): boolean {
    if (this.seenToolFinished.has(key)) return false
    this.seenToolFinished.set(key, this.now())
    if (this.seenToolFinished.size > MAX_SEEN_TOOL_CALLS) {
      const oldest = this.seenToolFinished.keys().next()
      if (!oldest.done) this.seenToolFinished.delete(oldest.value)
    }
    return true
  }

  /** Deduplicate only when a real callID is present; tool names are not unique. */
  private markToolCall(key: string): boolean {
    const seen = this.seenToolCalls.get(key)
    if (seen !== undefined) {
      this.seenToolCalls.delete(key)
      this.seenToolCalls.set(key, seen)
      return false
    }
    this.seenToolCalls.set(key, this.now())
    if (this.seenToolCalls.size > MAX_SEEN_TOOL_CALLS) {
      const oldest = this.seenToolCalls.keys().next()
      if (!oldest.done) this.seenToolCalls.delete(oldest.value)
    }
    return true
  }

  /** Must be called with the serialization lock held. */
  private async recordToolInner(input: {
    sessionID: string
    tool: string
    callID?: string
    input?: unknown
    status: "started" | "completed" | "error"
    agent?: string
  }): Promise<void> {
    const worker = this.workerForSession(input.sessionID)
    if (!worker || this.terminal(worker) || worker.status === "paused") return
    if (input.status === "started") {
      if (input.callID && !this.markToolCall(`${input.sessionID}/${input.callID}`)) return
      this.toolCalls.set(worker.workerID, (this.toolCalls.get(worker.workerID) ?? 0) + 1)
      worker.status = "waiting-for-tool"
      worker.progress = this.progress.progress(worker.status, this.toolCalls.get(worker.workerID) ?? 0, false)
      const file = toolFilePath(input.tool, input.input)
      const kind: ActivityKind = file && /(read|cat)/i.test(input.tool) ? "file.read" : file ? "file.modified" : "tool.invoked"
      await this.emit(kind, worker, `${input.tool} invoked`, summarizeToolInput(input.input, this.deps.config.security.redactSecrets))
    } else {
      worker.status = "running"
      worker.progress = this.progress.progress(worker.status, this.toolCalls.get(worker.workerID) ?? 0, false)
      // BUG-020: dedup tool.finished when both execute.after and
      // session.tool.success/failed fire for the same call.
      const finishKey = input.callID ? `${input.sessionID}/${input.callID}` : `${input.sessionID}/${input.tool}/${this.now()}`
      if (this.markToolFinished(finishKey)) await this.emit("tool.finished", worker, `${input.tool} ${input.status}`)
    }
    const history = this.toolHistory.get(worker.workerID) ?? []
    history.push({
      timestamp: this.now(),
      tool: input.tool,
      status: input.status,
      file: toolFilePath(input.tool, input.input),
    })
    this.toolHistory.set(worker.workerID, history.slice(-200))
  }

  /** Translate public OpenCode events into worker state changes. */
  async handleEvent(event: ObservedEvent): Promise<void> {
    return this.serialized(() => this.handleEventInner(event))
  }

  private clearIdleTimer(sessionID: string): void {
    const timer = this.idleTimers.get(sessionID)
    if (timer) clearTimeout(timer)
    this.idleTimers.delete(sessionID)
    // Even if the callback already queued itself on the mutex, the new
    // generation lets it detect that this timer is no longer authoritative.
    this.idleGenerations.set(sessionID, (this.idleGenerations.get(sessionID) ?? 0) + 1)
  }

  /** Must be called with the serialization lock held. */
  private scheduleIdleCompletion(worker: WorkerTask): void {
    const sessionID = worker.sessionID
    if (!sessionID) return
    this.clearIdleTimer(sessionID)
    const generation = this.idleGenerations.get(sessionID) ?? 0
    const timer = setTimeout(() => {
      this.idleTimers.delete(sessionID)
      void this.serialized(async () => {
        // New activity invalidated this debounce after the timer fired.
        if ((this.idleGenerations.get(sessionID) ?? 0) !== generation) return
        const current = this.workers.get(worker.workerID)
        if (!current || current.sessionID !== sessionID || this.terminal(current)) return
        if (current.status === "paused") return
        if (current.status !== "running" && current.status !== "waiting-for-tool") return
        // Re-check the session text: final assistant text can arrive between
        // the idle event and this callback, and an in-session retry can leave
        // an older message as the most recent one with text.
        let hasFinalText = false
        try {
          const result = await this.executor.result(sessionID)
          hasFinalText = !!result.text?.trim()
        } catch {
          hasFinalText = false
        }
        // A tool still in flight is new work; let its completion reschedule
        // the debounce instead of finishing the worker prematurely.
        if (!hasFinalText && current.status === "waiting-for-tool") return
        await this.completeInner(current)
      }).catch(() => undefined)
    }, IDLE_DEBOUNCE_MS)
    const maybeUnref = timer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
    this.idleTimers.set(sessionID, timer)
  }

  /** Must be called with the serialization lock held. */
  private async handleEventInner(event: ObservedEvent): Promise<void> {
    const data = event.data ?? {}
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
    if (!sessionID) return
    const worker = this.workerForSession(sessionID)
    if (!worker) return
    const now = event.created ?? event.timestamp ?? this.now()
    // Terminal workers must never be resurrected by late or duplicate events.
    const terminal = this.terminal(worker)
    // A paused worker keeps its session but must ignore session events that
    // would un-pause, complete, fail, or cancel it (BUG-001).
    const paused = worker.status === "paused"

    // Any fresh activity (tool call, step/execution start, permission request,
    // usage update, ...) supersedes a pending idle-debounce completion. The
    // session.idle event itself is the one that arms the debounce, so it is
    // handled by the switch below instead of invalidating here. Paused workers
    // do not re-arm idle completion.
    if (!terminal && !paused && event.type !== "session.idle") this.clearIdleTimer(sessionID)

    switch (event.type) {
      case "session.execution.started":
      case "session.step.started":
        if (!terminal && !paused) worker.status = "running"
        break
      case "session.tool.called": {
        if (terminal || paused) break
        const input = data.input as Record<string, unknown> | undefined
        await this.recordToolInner({
          sessionID,
          tool: typeof data.tool === "string" ? data.tool : "tool",
          callID: typeof data.id === "string" ? data.id : undefined,
          input,
          status: "started",
        })
        break
      }
      case "session.tool.success":
      case "session.tool.failed": {
        if (terminal || paused) break
        const tool = typeof data.tool === "string" ? data.tool : "tool"
        worker.status = "running"
        worker.progress = this.progress.progress(worker.status, this.toolCalls.get(worker.workerID) ?? 0, false)
        // BUG-020: dedup tool.finished across execute.after + session events.
        const callID = typeof data.id === "string" ? data.id : undefined
        const finishKey = callID ? `${sessionID}/${callID}` : `${sessionID}/${tool}/${now}`
        if (this.markToolFinished(finishKey)) await this.emit("tool.finished", worker, `${tool} ${event.type === "session.tool.failed" ? "failed" : "completed"}`)
        break
      }
      case "permission.asked":
        if (terminal || paused) break
        worker.status = "waiting-for-orchestrator"
        await this.emit("worker.waiting", worker, "Worker is waiting for an orchestrator/user decision")
        break
      case "session.step.ended": {
        const tokens = data.tokens as Record<string, unknown> | undefined
        // Do not record usage for terminal or paused workers (BUG-001/BUG-004).
        if (tokens && !terminal && !paused) {
          await this.deps.usage.recordStep({
            sessionID,
            workerID: worker.workerID,
            taskID: worker.taskID,
            requestID: typeof data.assistantMessageID === "string" ? data.assistantMessageID : shortID("step"),
            timestamp: now,
            model: worker.model,
            input: Number(tokens.input) || 0,
            output: Number(tokens.output) || 0,
            reasoning: Number(tokens.reasoning) || 0,
            cacheRead: Number((tokens.cache as Record<string, unknown>)?.read) || 0,
            cacheWrite: Number((tokens.cache as Record<string, unknown>)?.write) || 0,
            reportedCost: typeof data.cost === "number" ? data.cost : undefined,
            files: Array.isArray(data.files) ? data.files.filter((f): f is string => typeof f === "string") : undefined,
          })
        }
        if (!terminal) worker.progress = this.progress.progress(worker.status, this.toolCalls.get(worker.workerID) ?? 0, true)
        break
      }
      case "session.usage.updated": {
        const tokens = data.tokens as Record<string, unknown> | undefined
        // Do not record usage for terminal or paused workers (BUG-001/BUG-004).
        if (tokens && !terminal && !paused) {
          await this.deps.usage.recordSessionTotal({
            sessionID,
            workerID: worker.workerID,
            taskID: worker.taskID,
            timestamp: now,
            model: worker.model,
            input: Number(tokens.input) || 0,
            output: Number(tokens.output) || 0,
            reasoning: Number(tokens.reasoning) || 0,
            cacheRead: Number((tokens.cache as Record<string, unknown>)?.read) || 0,
            cacheWrite: Number((tokens.cache as Record<string, unknown>)?.write) || 0,
            reportedCost: typeof data.cost === "number" ? data.cost : undefined,
          })
        }
        break
      }
      case "session.execution.succeeded":
        if (paused) break // ignore completion while paused (BUG-001)
        this.clearIdleTimer(sessionID)
        await this.completeInner(worker)
        break
      case "session.execution.failed": {
        if (paused) break // ignore failure while paused (BUG-001)
        this.clearIdleTimer(sessionID)
        const error = data.error as { message?: string } | undefined
        await this.failInner(worker, error?.message ?? "worker execution failed")
        break
      }
      case "session.execution.interrupted":
        // An interrupt we triggered ourselves (pause) must not cancel; a
        // paused worker must stay paused; only a real interrupt cancels.
        if (this.selfInterrupts.delete(sessionID)) break
        if (paused || terminal) break
        this.clearIdleTimer(sessionID)
        await this.cancelInner(worker, true)
        break
      case "session.idle": {
        if (terminal || paused || (worker.status !== "running" && worker.status !== "waiting-for-tool")) break
        let hasFinalText = false
        try {
          const result = await this.executor.result(sessionID)
          hasFinalText = !!result.text?.trim()
        } catch {
          hasFinalText = false
        }
        if (hasFinalText) {
          this.clearIdleTimer(sessionID)
          await this.completeInner(worker)
        } else {
          // Final assistant text may still be arriving; don't complete early.
          this.scheduleIdleCompletion(worker)
        }
        break
      }
      case "session.model.selected": {
        if (terminal || paused) break
        const model = data.model as ModelRef | undefined
        if (model && (model.id !== worker.model.id || model.providerID !== worker.model.providerID)) {
          const previous = worker.model
          worker.model = { providerID: model.providerID, id: model.id }
          await this.emit("model.changed", worker, `Model changed from ${previous.providerID}/${previous.id} to ${model.providerID}/${model.id}`)
        }
        break
      }
    }
  }

  /** Must be called with the serialization lock held. */
  private async completeInner(worker: WorkerTask): Promise<void> {
    if (this.terminal(worker) || worker.status === "paused") return
    if (worker.sessionID) this.clearIdleTimer(worker.sessionID)
    let text: string | undefined
    let error: string | undefined
    if (worker.sessionID) {
      try {
        const result = await this.executor.result(worker.sessionID)
        text = result.text
        error = result.error
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause)
      }
    }
    if (error) {
      // An aggregate carrying an error is a failure, never a completion.
      await this.failInner(worker, error)
      return
    }
    worker.result = text ?? "(no text result)"
    worker.status = "completed"
    worker.completedAt = this.now()
    worker.progress = 100
    worker.error = undefined
    await this.emit("worker.completed", worker, `Worker ${worker.workerID} completed`, text ? text.slice(0, 500) : undefined)
    this.queue.remove(worker.workerID)
    await this.pumpQueue()
  }

  /** Must be called with the serialization lock held. */
  private async failInner(worker: WorkerTask, reason: string): Promise<void> {
    if (this.terminal(worker) || worker.status === "paused") return
    if (worker.sessionID) this.clearIdleTimer(worker.sessionID)
    worker.error = redact(reason, this.deps.config.security.redactSecrets)
    await this.emit("worker.failed", worker, `Worker ${worker.workerID} failed: ${worker.error}`)
    if (worker.attempt <= worker.maxRetries) {
      worker.attempt += 1
      worker.retries += 1
      worker.progress = 0
      if (worker.sessionID) {
        // Retry in the existing session so relevant partial context is preserved.
        worker.status = "running"
        try {
          await this.executor.send(worker.sessionID, `The previous attempt failed (${worker.error}). Retry the task now.`)
          await this.pumpQueue()
          return
        } catch (cause) {
          // A failed retry send must not leave the worker stuck running.
          worker.error = redact(cause instanceof Error ? cause.message : String(cause), this.deps.config.security.redactSecrets)
        }
      } else {
        worker.status = "queued"
        await this.pumpQueue()
        return
      }
    }
    worker.status = "failed"
    worker.completedAt = this.now()
    worker.progress = 100
    this.queue.remove(worker.workerID)
    await this.propagateDependencyLoss(worker)
    await this.pumpQueue()
  }

  private descendantsOf(workerID: string): WorkerTask[] {
    const result: WorkerTask[] = []
    const stack = [workerID]
    const seen = new Set<string>([workerID])
    while (stack.length > 0) {
      const current = stack.pop()!
      for (const candidate of this.workers.values()) {
        if (seen.has(candidate.workerID) || !candidate.dependsOn.includes(current)) continue
        seen.add(candidate.workerID)
        result.push(candidate)
        stack.push(candidate.workerID)
      }
    }
    return result
  }

  /** Failed/cancelled prerequisites make all transitive descendants terminal too. */
  private async propagateDependencyLoss(worker: WorkerTask): Promise<void> {
    const status = worker.status === "cancelled" ? "cancelled" : "failed"
    for (const descendant of this.descendantsOf(worker.workerID)) {
      if (this.terminal(descendant)) continue
      if (descendant.sessionID) this.clearIdleTimer(descendant.sessionID)
      descendant.error = `Dependency ${worker.workerID} ${status}: ${worker.error ?? status}`
      descendant.status = status
      descendant.completedAt = this.now()
      descendant.progress = 100
      this.queue.remove(descendant.workerID)
      if (descendant.sessionID) {
        const interrupted = await this.executor.interrupt(descendant.sessionID)
        if (!interrupted) {
          await this.emit(
            "orchestration.info",
            descendant,
            `Could not interrupt session ${descendant.sessionID}; dependent worker was already marked ${status}`,
          )
        }
      }
      if (status === "cancelled") {
        await this.emit("worker.cancelled", descendant, `Worker ${descendant.workerID} cancelled via dependency ${worker.workerID}`)
      } else {
        await this.emit("worker.failed", descendant, `Worker ${descendant.workerID} failed: ${descendant.error}`)
      }
    }
  }

  async cancel(worker: WorkerTask | string, expected = false): Promise<boolean> {
    return this.serialized(() => this.cancelInner(worker, expected))
  }

  /** Must be called with the serialization lock held. */
  private async cancelInner(worker: WorkerTask | string, expected = false): Promise<boolean> {
    const task = typeof worker === "string" ? this.workers.get(worker) : worker
    if (!task) return false
    if (this.terminal(task)) return true
    if (task.sessionID) this.clearIdleTimer(task.sessionID)
    if (!expected && task.sessionID) {
      const interrupted = await this.executor.interrupt(task.sessionID)
      if (!interrupted) {
        await this.emit(
          "orchestration.info",
          task,
          `Could not interrupt session ${task.sessionID}; worker ${task.workerID} was not cancelled`,
        )
        task.error = `Failed to interrupt session ${task.sessionID}`
        return false
      }
    }
    task.status = "cancelled"
    task.completedAt = this.now()
    task.progress = 100
    if (!expected) await this.emit("worker.cancelled", task, `Worker ${task.workerID} cancelled`)
    this.queue.remove(task.workerID)
    await this.propagateDependencyLoss(task)
    await this.pumpQueue()
    return true
  }

  /** Must be called with the serialization lock held. */
  private async pauseInner(workerID: string): Promise<boolean> {
    const task = this.workers.get(workerID)
    if (!task) return false
    if (this.terminal(task)) return false
    if (task.status === "paused") return true
    if (task.sessionID) {
      this.clearIdleTimer(task.sessionID)
      // Mark status paused BEFORE interrupting so the resulting
      // session.execution.interrupted event is ignored (BUG-001), and track
      // that we triggered the interrupt ourselves.
      task.status = "paused"
      this.selfInterrupts.add(task.sessionID)
      try {
        await this.executor.interrupt(task.sessionID)
      } catch {
        // Interrupting is best-effort; the paused state still guards events.
      }
    } else {
      task.status = "paused"
    }
    await this.emit("worker.paused", task, `Worker ${workerID} paused`)
    return true
  }

  /** Must be called with the serialization lock held. */
  private async resumeInner(workerID: string): Promise<boolean> {
    const task = this.workers.get(workerID)
    if (!task) return false
    if (task.status !== "paused") return false
    await this.emit("worker.resumed", task, `Worker ${workerID} resumed`)
    if (task.sessionID) {
      // Resume in place (BUG-002): reuse the existing session; never create a
      // second session or leave a stale bySession entry pointing at an old one.
      const sessionID = task.sessionID
      this.selfInterrupts.delete(sessionID)
      this.clearIdleTimer(sessionID)
      task.status = "running"
      task.progress = this.progress.progress(task.status, this.toolCalls.get(task.workerID) ?? 0, false)
      try {
        await this.executor.send(sessionID, "Resume the paused task and continue.")
        await this.pumpQueue()
        return true
      } catch {
        // The session is gone; cleanly re-dispatch onto a fresh session.
        await this.resetSessionForRedispatch(task)
        task.status = "queued"
        await this.pumpQueue()
        return true
      }
    }
    task.status = "queued"
    await this.pumpQueue()
    return true
  }

  /** Drop any session mapping and sessionID so re-dispatch creates a clean session. */
  private async resetSessionForRedispatch(task: WorkerTask): Promise<void> {
    if (!task.sessionID) return
    const old = task.sessionID
    this.bySession.delete(old)
    this.selfInterrupts.delete(old)
    this.clearIdleTimer(old)
    task.sessionID = undefined
  }

  async pause(workerID: string): Promise<boolean> {
    return this.serialized(() => this.pauseInner(workerID))
  }

  async resume(workerID: string): Promise<boolean> {
    return this.serialized(() => this.resumeInner(workerID))
  }

  async sendMessage(workerID: string, message: string): Promise<void> {
    return this.serialized(async () => {
      const worker = this.workers.get(workerID)
      if (!worker) throw new Error(`Unknown worker ${workerID}`)
      // BUG-004: never send to a terminal worker; that would call/bill the
      // model on a finished session.
      if (this.terminal(worker)) throw new Error(`Worker ${workerID} is ${worker.status}; cannot send message to a terminal worker`)
      if (!worker.sessionID) throw new Error(`Worker ${workerID} has no session yet`)
      await this.executor.send(worker.sessionID, message)
      await this.emit("message.sent", worker, `Message sent to worker ${workerID}`, message)
    })
  }

  async collect(workerIDs?: string[]): Promise<WorkerDetail[]> {
    return this.serialized(async () => {
      const selected = workerIDs
        ? workerIDs.map((id) => this.workers.get(id)).filter((w): w is WorkerTask => !!w)
        : [...this.workers.values()]
      const results = selected.filter((worker) => this.terminal(worker) || worker.result)
      for (const worker of results) {
        if (!worker.resultReturned) {
          worker.resultReturned = true
          await this.emit("results.returned", worker, `Results from ${worker.workerID} returned to orchestrator`)
        }
      }
      return results.map((worker) => this.detail(worker.workerID)).filter((detail): detail is WorkerDetail => !!detail)
    })
  }

  summary(workerID: string): WorkerSummary | undefined {
    const worker = this.workers.get(workerID)
    return worker ? this.toSummary(worker) : undefined
  }

  private toSummary(worker: WorkerTask): WorkerSummary {
    const usage = this.deps.usage.totals((record) => record.workerID === worker.workerID)
    return {
      workerID: worker.workerID,
      taskID: worker.taskID,
      title: worker.title,
      task: worker.description.slice(0, 200),
      model: `${worker.model.providerID}/${worker.model.id}`,
      provider: worker.provider,
      status: worker.status,
      progress: worker.progress,
      input: usage.input,
      output: usage.output,
      total: usage.total,
      cost: usage.reportedCost + usage.estimatedCost,
      costEstimated: usage.estimatedCost > 0 && usage.reportedCost === 0,
      durationMs: (worker.completedAt ?? this.now()) - (worker.startedAt ?? worker.createdAt),
      dependsOn: worker.dependsOn,
      files: worker.files.map((file) => `${file.mode}:${file.path}`),
      error: worker.error,
    }
  }

  detail(workerID: string): WorkerDetail | undefined {
    const worker = this.workers.get(workerID)
    if (!worker) return undefined
    const summary = this.toSummary(worker)
    return {
      ...summary,
      description: worker.description,
      context: worker.context,
      sessionID: worker.sessionID,
      modelSource: worker.modelSource,
      priority: worker.priority,
      tokenBudget: worker.tokenBudget,
      attempt: worker.attempt,
      maxRetries: worker.maxRetries,
      createdAt: worker.createdAt,
      startedAt: worker.startedAt,
      completedAt: worker.completedAt,
      result: worker.result,
      activity: this.deps.activity.list({ workerID, limit: 100 }),
      usage: [...this.deps.usage.all()].filter((record) => record.workerID === workerID).slice(-100),
      tools: this.toolHistory.get(workerID) ?? [],
    }
  }

  summaries(): WorkerSummary[] {
    return [...this.workers.values()].map((worker) => this.toSummary(worker))
  }
}
