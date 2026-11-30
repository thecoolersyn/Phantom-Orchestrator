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
import { WorkerExecutor, type SessionPort } from "./worker-executor.js"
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
}

export interface WorkerManagerDeps {
  config: PhantomConfig
  sessions: SessionPort
  activity: ActivityTracker
  usage: TokenTracker
  router: ModelRouter
  now?: () => number
}

const ACTIVE: WorkerStatus[] = ["queued", "initializing", "running", "waiting-for-tool", "waiting-for-orchestrator"]

export class WorkerManager {
  readonly progress = new ProgressMonitor()
  readonly executor: WorkerExecutor
  private readonly workers = new Map<string, WorkerTask>()
  private readonly bySession = new Map<string, string>()
  private readonly queue = new TaskQueue()
  private readonly toolHistory = new Map<string, ToolExecutionSummary[]>()
  private readonly toolCalls = new Map<string, number>()
  private readonly seenToolCalls = new Set<string>()

  constructor(private readonly deps: WorkerManagerDeps) {
    this.executor = new WorkerExecutor(deps.sessions)
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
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
    return [...this.workers.values()].filter((worker) =>
      ["initializing", "running", "waiting-for-tool", "waiting-for-orchestrator"].includes(worker.status),
    ).length
  }

  list(): WorkerTask[] {
    return [...this.workers.values()]
  }

  terminal(worker: WorkerTask): boolean {
    return this.progress.isTerminal(worker.status)
  }

  /** Resolve a model, check budgets and conflicts, and register a worker. */
  async create(input: CreateWorkerInput): Promise<WorkerTask> {
    if (!this.deps.config.orchestration.allowDynamicWorkers) {
      throw new Error("Dynamic workers are disabled in configuration")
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
    const limit = this.deps.config.usage.maxConcurrentWorkers ?? this.deps.config.orchestration.maxWorkers
    if (this.activeCount() >= limit) {
      throw new Error(`Maximum concurrent workers (${limit}) reached; queue the task or wait for a worker to finish`)
    }

    const selection = await this.deps.router.select({
      mode: input.mode ?? this.deps.config.models.routingMode,
      orchestrator: input.orchestratorModel,
      explicit: input.model,
      requireTools: true,
    })
    if (!selection.candidate) throw new Error(`No eligible worker model: ${selection.reason}`)

    const dependsOn = input.dependsOn ?? []
    const existing = new Map(
      [...this.workers.entries()].map(([id, worker]) => [id, { workerID: worker.workerID, dependsOn: worker.dependsOn }]),
    )
    if (this.queue.wouldCycle("pending", dependsOn, existing)) {
      throw new Error("Task dependencies contain a cycle")
    }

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
    await this.emit("worker.created", worker, `Worker ${workerID} created`)
    await this.emit("task.assigned", worker, `Task assigned: ${worker.title}`, redact(input.description, this.deps.config.security.redactSecrets))
    await this.deps.activity.emit({
      kind: "model.selected",
      workerID,
      taskID: input.taskID,
      model: worker.model,
      message: `Model ${worker.model.providerID}/${worker.model.id} selected: ${selection.reason}`,
    })
    await this.pumpQueue()
    return worker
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

  private async pumpQueue(): Promise<void> {
    const limit = this.deps.config.usage.maxConcurrentWorkers ?? this.deps.config.orchestration.maxWorkers
    const terminal = new Set([...this.workers.values()].filter((w) => this.terminal(w)).map((w) => w.workerID))
    const ready = this.queue
      .ready(terminal)
      .map((item) => this.workers.get(item.workerID))
      .filter((worker): worker is WorkerTask => !!worker && worker.status === "queued")
      .sort((left, right) => right.priority - left.priority)

    for (const worker of ready) {
      if (this.concurrency() >= limit) break
      await this.dispatch(worker)
    }
  }

  private buildPrompt(worker: WorkerTask, conflicts: string[]): string {
    const sections = [
      "You are a Phantom Orchestrator worker. Complete ONLY the assigned task and return a concise final report.",
      `TASK: ${worker.description}`,
    ]
    if (worker.context) sections.push(`RELEVANT CONTEXT (only what the orchestrator supplied):\n${worker.context}`)
    if (worker.files.length > 0) {
      sections.push(`FILE OWNERSHIP:\n${worker.files.map((file) => `- ${file.mode}: ${file.path}`).join("\n")}`)
    }
    if (conflicts.length > 0) {
      sections.push(
        `PATCH-ONLY MODE: ${conflicts.join(", ")} is claimed by another active worker. Do not edit those files; return unified diffs in your final report for the orchestrator to apply.`,
      )
    }
    sections.push(
      "Do not call orchestrator_* tools. Do not share unrelated conversation history or credentials. Respect OpenCode permissions.",
    )
    return sections.join("\n\n")
  }

  private async dispatch(worker: WorkerTask): Promise<void> {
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
        permissions: conflicts.map((path) => ({ action: "edit", resource: path, effect: "deny" as const })),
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
      await this.fail(worker, worker.error)
    }
  }

  private workerForSession(sessionID: string): WorkerTask | undefined {
    const workerID = this.bySession.get(sessionID)
    return workerID ? this.workers.get(workerID) : undefined
  }

  async recordTool(input: {
    sessionID: string
    tool: string
    callID?: string
    input?: unknown
    status: "started" | "completed" | "error"
    agent?: string
  }): Promise<void> {
    const worker = this.workerForSession(input.sessionID)
    if (!worker) return
    const key = `${input.sessionID}/${input.callID ?? input.tool}`
    if (input.status === "started") {
      if (this.seenToolCalls.has(key)) return
      this.seenToolCalls.add(key)
      this.toolCalls.set(worker.workerID, (this.toolCalls.get(worker.workerID) ?? 0) + 1)
      worker.status = "waiting-for-tool"
      worker.progress = this.progress.progress(worker.status, this.toolCalls.get(worker.workerID) ?? 0, false)
      const file = toolFilePath(input.tool, input.input)
      const kind: ActivityKind = file && /(read|cat)/i.test(input.tool) ? "file.read" : file ? "file.modified" : "tool.invoked"
      await this.emit(kind, worker, `${input.tool} invoked`, summarizeToolInput(input.input, this.deps.config.security.redactSecrets))
    } else {
      worker.status = "running"
      worker.progress = this.progress.progress(worker.status, this.toolCalls.get(worker.workerID) ?? 0, false)
      await this.emit("tool.finished", worker, `${input.tool} ${input.status}`)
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
    const data = event.data ?? {}
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
    if (!sessionID) return
    const worker = this.workerForSession(sessionID)
    if (!worker) return
    const now = event.created ?? event.timestamp ?? this.now()

    switch (event.type) {
      case "session.execution.started":
      case "session.step.started":
        if (worker.status !== "completed") worker.status = "running"
        break
      case "session.tool.called": {
        const input = data.input as Record<string, unknown> | undefined
        await this.recordTool({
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
        const tool = typeof data.tool === "string" ? data.tool : "tool"
        worker.status = "running"
        await this.emit("tool.finished", worker, `${tool} ${event.type === "session.tool.failed" ? "failed" : "completed"}`)
        break
      }
      case "permission.asked":
        worker.status = "waiting-for-orchestrator"
        await this.emit("worker.waiting", worker, "Worker is waiting for an orchestrator/user decision")
        break
      case "session.step.ended": {
        const tokens = data.tokens as Record<string, unknown> | undefined
        if (tokens) {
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
        worker.progress = this.progress.progress(worker.status, this.toolCalls.get(worker.workerID) ?? 0, true)
        break
      }
      case "session.usage.updated": {
        const tokens = data.tokens as Record<string, unknown> | undefined
        if (tokens) {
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
        await this.complete(worker)
        break
      case "session.execution.failed": {
        const error = data.error as { message?: string } | undefined
        await this.fail(worker, error?.message ?? "worker execution failed")
        break
      }
      case "session.execution.interrupted":
        await this.cancel(worker, true)
        break
      case "session.idle":
        if (worker.status === "running" || worker.status === "waiting-for-tool") await this.complete(worker)
        break
      case "session.model.selected": {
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

  private async complete(worker: WorkerTask): Promise<void> {
    if (this.terminal(worker)) return
    let text: string | undefined
    let error: string | undefined
    if (worker.sessionID) {
      const result = await this.executor.result(worker.sessionID)
      text = result.text
      error = result.error
    }
    worker.result = text ?? "(no text result)"
    worker.status = "completed"
    worker.completedAt = this.now()
    worker.progress = 100
    worker.error = error
    await this.emit("worker.completed", worker, `Worker ${worker.workerID} completed`, text ? text.slice(0, 500) : undefined)
    this.queue.remove(worker.workerID)
    await this.pumpQueue()
  }

  private async fail(worker: WorkerTask, reason: string): Promise<void> {
    worker.error = redact(reason, this.deps.config.security.redactSecrets)
    await this.emit("worker.failed", worker, `Worker ${worker.workerID} failed: ${worker.error}`)
    if (worker.attempt <= worker.maxRetries) {
      worker.attempt += 1
      worker.retries += 1
      worker.progress = 0
      if (worker.sessionID) {
        // Retry in the existing session so relevant partial context is preserved.
        worker.status = "running"
        await this.executor.send(worker.sessionID, `The previous attempt failed (${worker.error}). Retry the task now.`)
      } else {
        worker.status = "queued"
      }
      await this.pumpQueue()
      return
    }
    worker.status = "failed"
    worker.completedAt = this.now()
    worker.progress = 100
    this.queue.remove(worker.workerID)
    await this.pumpQueue()
  }

  async cancel(worker: WorkerTask | string, expected = false): Promise<boolean> {
    const task = typeof worker === "string" ? this.workers.get(worker) : worker
    if (!task) return false
    if (task.sessionID && !this.terminal(task)) await this.executor.interrupt(task.sessionID)
    task.status = "cancelled"
    task.completedAt = this.now()
    task.progress = 100
    if (!expected) await this.emit("worker.cancelled", task, `Worker ${task.workerID} cancelled`)
    this.queue.remove(task.workerID)
    await this.pumpQueue()
    return true
  }

  async sendMessage(workerID: string, message: string): Promise<void> {
    const worker = this.workers.get(workerID)
    if (!worker) throw new Error(`Unknown worker ${workerID}`)
    if (!worker.sessionID) throw new Error(`Worker ${workerID} has no session yet`)
    await this.executor.send(worker.sessionID, message)
    await this.emit("message.sent", worker, `Message sent to worker ${workerID}`, message)
  }

  async collect(workerIDs?: string[]): Promise<WorkerDetail[]> {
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
