import type {
  DashboardSnapshot,
  FileClaim,
  ModelRef,
  PhantomConfig,
  RoutingMode,
  UsageRecord,
} from "../core/types.js"
import type { WorkerManager, CreateWorkerInput } from "../agents/worker-manager.js"
import type { ActivityTracker } from "../monitoring/activity-tracker.js"
import type { ObservedEvent } from "../monitoring/event-collector.js"
import type { ModelRouter } from "../routing/model-router.js"
import type { TokenTracker } from "../usage/token-tracker.js"
import type { AnyHistoryStore } from "../storage/database.js"
import { shortID } from "../utils/id.js"
import type { CommunicationBroker } from "../communication/broker.js"
import {
  ExecutionTracker,
  type ExecutionOrigin,
  type ExecutionContext,
  phantomLogger,
} from "./execution-tracker.js"

export interface ControllerDeps {
  config: PhantomConfig
  manager: WorkerManager
  router: ModelRouter
  activity: ActivityTracker
  usage: TokenTracker
  store: AnyHistoryStore
  broker?: CommunicationBroker
  now?: () => number
  /** Prompt the orchestrator (parent) session to continue after worker events. */
  promptOrchestrator?: (sessionID: string, text: string) => Promise<void>
  /** Shared execution tracker for origin tracking, locks, and idempotency. */
  executionTracker?: ExecutionTracker
}

export interface DelegateInput {
  sessionID: string
  task: string
  title?: string
  context?: string
  priority?: number
  model?: ModelRef
  routingMode?: RoutingMode
  dependsOn?: string[]
  files?: Array<{ path: string; mode?: "read" | "write" }>
  tokenBudget?: number
  maxRetries?: number
  /** Enqueue silently; the worker starts when a concurrency slot frees. */
  queueOnly?: boolean
}

export class OrchestratorController {
  private readonly tasksBySession = new Map<string, string>()
  private readonly modelsBySession = new Map<string, ModelRef>()
  private readonly warnedBudgets = new Set<string>()
  /** Workers whose completion has been reported (BUG-001 idempotency). */
  private readonly completionNotified = new Set<string>()
  private readonly promptOrchestrator?: ControllerDeps["promptOrchestrator"]
  private readonly tracker: ExecutionTracker

  constructor(private readonly deps: ControllerDeps) {
    this.promptOrchestrator = deps.promptOrchestrator
    this.tracker = deps.executionTracker ?? new ExecutionTracker()
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /** Called from the session.context hook with the request's selected model. */
  noteModel(sessionID: string, model: ModelRef): void {
    this.modelsBySession.set(sessionID, { providerID: model.providerID, id: model.id, variant: model.variant })
  }

  async orchestratorModel(sessionID: string): Promise<ModelRef> {
    const noted = this.modelsBySession.get(sessionID)
    if (noted) return noted
    const fallback = await this.deps.router.describeDefault()
    if (fallback) return fallback
    return { providerID: "opencode", id: "unknown" }
  }

  taskID(sessionID: string): string {
    let taskID = this.tasksBySession.get(sessionID)
    if (!taskID) {
      taskID = shortID("task")
      this.tasksBySession.set(sessionID, taskID)
    }
    return taskID
  }

  async delegate(input: DelegateInput): Promise<string> {
    if (!input.task || !input.task.trim()) throw new Error("task description is required")
    const taskID = this.taskID(input.sessionID)
    const orchestratorModel = await this.orchestratorModel(input.sessionID)
    const files: FileClaim[] = (input.files ?? []).map((file) => ({
      path: file.path,
      mode: file.mode ?? "read",
    }))
    const worker = await this.deps.manager.create({
      taskID,
      description: input.task,
      title: input.title,
      context: input.context,
      priority: input.priority,
      model: input.model,
      mode: input.routingMode,
      dependsOn: input.dependsOn,
      files,
      tokenBudget: input.tokenBudget,
      maxRetries: input.maxRetries,
      orchestratorSessionID: input.sessionID,
      orchestratorModel,
      queueOnly: input.queueOnly,
    })
    phantomLogger.workerRegistered(input.sessionID, shortID("exec"), worker.workerID, "orchestrator")
    return JSON.stringify({
      workerID: worker.workerID,
      taskID,
      status: worker.status,
      model: worker.model,
      message: "Worker created. Use orchestrator_list_workers or orchestrator_collect_results to monitor and collect.",
    })
  }

  /** Register a worker into the queue without emitting the creation activity burst. */
  async queueAgent(input: DelegateInput): Promise<string> {
    return this.delegate({ ...input, queueOnly: true })
  }

  async listWorkers(): Promise<string> {
    const workers = this.deps.manager.summaries()
    return JSON.stringify({ count: workers.length, workers })
  }

  async getWorkerStatus(workerID: string): Promise<string> {
    const detail = this.deps.manager.detail(workerID)
    if (!detail) throw new Error(`Unknown worker ${workerID}`)
    return JSON.stringify(detail)
  }

  async sendMessage(workerID: string, message: string): Promise<string> {
    await this.deps.manager.sendMessage(workerID, message)
    return JSON.stringify({ workerID, sent: true })
  }

  async collectResults(workerIDs?: string[]): Promise<string> {
    const results = await this.deps.manager.collect(workerIDs)
    return JSON.stringify({ count: results.length, results })
  }

  async terminateWorker(workerID: string): Promise<string> {
    const detail = this.deps.manager.detail(workerID)
    if (!detail) throw new Error(`Unknown worker ${workerID}`)
    if (["completed", "failed", "cancelled"].includes(detail.status)) {
      return JSON.stringify({ workerID, status: detail.status, unchanged: true })
    }
    const ok = await this.deps.manager.cancel(workerID)
    if (!ok) throw new Error(`Unknown worker ${workerID}`)
    return JSON.stringify({ workerID, status: "cancelled" })
  }

  async pauseWorker(workerID: string): Promise<boolean> {
    const detail = this.deps.manager.detail(workerID)
    if (!detail) return false
    if (detail.status === "paused") return true
    if (!["running", "waiting-for-tool", "waiting-for-orchestrator"].includes(detail.status)) return false
    return this.deps.manager.pause(workerID)
  }

  async resumeWorker(workerID: string): Promise<boolean> {
    const detail = this.deps.manager.detail(workerID)
    if (!detail) return false
    if (detail.status !== "paused") return false
    return this.deps.manager.resume(workerID)
  }

  /** Record a worker-initiated reply/status into activity and communications. */
  async replyFromWorker(workerID: string, message: string, type: "status" | "finding" | "question" | "assistance_request" = "status"): Promise<string> {
    const worker = this.deps.manager.list().find((w) => w.workerID === workerID)
    if (!worker) throw new Error(`Unknown worker ${workerID}`)
    // Track worker_reply origin for execution diagnostics.
    const execCtx = this.tracker.beginExecution(
      worker.sessionID ?? workerID,
      "worker_reply",
      undefined,
    )
    phantomLogger.workerActivityReceived(worker.parentSessionID ?? worker.sessionID ?? "unknown", execCtx.executionID, workerID, "worker_reply")
    await this.deps.activity.emit({
      kind: type === "finding" ? "collaboration.finding" : type === "question" ? "collaboration.message" : type === "assistance_request" ? "collaboration.message" : "orchestration.info",
      workerID,
      taskID: worker.taskID,
      sessionID: worker.sessionID,
      message: `Worker reply (${type}): ${message}`,
      detail: message.slice(0, 500),
    })
    if (this.deps.broker) {
      void this.deps.broker.send({
        taskID: worker.taskID,
        from: workerID,
        to: null,
        body: `Worker reply (${type}): ${message}`,
        type: type === "finding" ? "finding" : type === "assistance_request" ? "assistance_request" : type === "question" ? "question" : "message",
        channel: "general",
      }).catch(() => undefined) // BUG-003: never unhandled-reject
    }
    this.tracker.endExecution(execCtx.executionID)
    return JSON.stringify({ workerID, accepted: true })
  }

  /** Cancel all workers created by a given orchestrator session. */
  private async cancelSessionWorkers(sessionID: string): Promise<void> {
    const owned = this.deps.manager
      .list()
      .filter((w) => w.parentSessionID === sessionID && !this.deps.manager.terminal(w))
    for (const worker of owned) {
      try {
        await this.deps.manager.cancel(worker.workerID)
      } catch {
        // Best effort cancellation; continue cancelling others.
      }
    }
    this.tracker.clearSession(sessionID)
  }

  /** Cancel all workers created by a given orchestrator session. */
  async cancelAllForSession(sessionID: string): Promise<void> {
    await this.cancelSessionWorkers(sessionID)
  }

  /** Orchestrator tools must not be callable from worker sessions. */
  isOrchestratorSession(sessionID: string): boolean {
    return !this.deps.manager.list().some((worker) => worker.sessionID === sessionID)
  }

  /** BUG-014: resolve a worker session to its identity for session→worker binding. */
  identityForSession(sessionID: string): { workerID: string; taskID: string } | undefined {
    return this.deps.manager.identityForSession(sessionID)
  }

  /** Check if a session belongs to a registered worker. */
  private isWorkerSession(sessionID: string): boolean {
    return this.deps.manager.list().some((worker) => worker.sessionID === sessionID)
  }

  private scopedBreakdowns(records: readonly UsageRecord[]) {
    type Bucket = { input: number; output: number; total: number; estimatedCost: number; reportedCost: number }
    const bucket = (): Bucket => ({ input: 0, output: 0, total: 0, estimatedCost: 0, reportedCost: 0 })
    const add = (target: Bucket, record: UsageRecord): void => {
      target.input += record.input
      target.output += record.output
      target.total += record.total
      target.reportedCost += record.reportedCost ?? 0
      target.estimatedCost += record.estimatedCost ?? 0
    }
    const agents = new Map<string, Bucket>()
    const models = new Map<string, { provider: string; model: string; bucket: Bucket }>()
    for (const record of records) {
      const agent = record.workerID ?? "orchestrator"
      const agentBucket = agents.get(agent) ?? bucket()
      add(agentBucket, record)
      agents.set(agent, agentBucket)

      const provider = record.providerID ?? "unknown"
      const model = record.modelID ?? "unknown"
      const key = `${provider}\u0000${model}`
      const entry = models.get(key) ?? { provider, model, bucket: bucket() }
      add(entry.bucket, record)
      models.set(key, entry)
    }
    const finish = (value: Bucket) => ({
      input: value.input,
      output: value.output,
      total: value.total,
      cost: value.reportedCost + value.estimatedCost,
      estimated: value.estimatedCost > 0 && value.reportedCost === 0,
    })
    return {
      byAgent: [...agents.entries()].map(([id, value]) => ({ id, ...finish(value) })),
      byModel: [...models.values()].map(({ provider, model, bucket: value }) => ({ provider, model, ...finish(value) })),
    }
  }

  async getUsage(taskID?: string): Promise<string> {
    const records = this.deps.usage.all().filter((record) => !taskID || record.taskID === taskID)
    const totals = this.deps.usage.totals((record) => !taskID || record.taskID === taskID)
    return JSON.stringify({
      totals,
      budget: this.deps.usage.budget(taskID),
      ...this.scopedBreakdowns(records),
      recordCount: records.length,
    })
  }

  async handleEvent(event: ObservedEvent): Promise<void> {
    const data = event.data ?? {}
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
    // Construct a stable event ID for idempotency. Use the event's own id if
    // present; otherwise derive one from type + session + timestamp + payload.
    // BUG-022: two distinct events sharing type+session+ms+payload must not
    // collide; append a monotonic counter for synthetic IDs. Genuine
    // duplicates carry event.id (real hosts provide it) and still dedup.
    // Construct a stable event ID for idempotency. Use the event's own id if
    // present; otherwise derive one from type + session + timestamp + payload.
    // Real OpenCode hosts provide event.id; synthetic IDs dedup genuine
    // re-deliveries. BUG-022 collision risk for *distinct* id-less events
    // sharing type+session+ms+payload is mitigated by independent
    // idempotency (completionNotified, recordStep requestID dedup, tool
    // markToolFinished), so a collision can't double-fire side effects.
    const eventID =
      (event as { id?: string }).id ??
      `${event.type}:${sessionID ?? ""}:${event.timestamp ?? event.created ?? ""}:${JSON.stringify(data)}`

    // Idempotency: skip events we have already processed. This prevents the
    // same completion event from being handled twice and restarting an
    // orchestration cycle.
    if (this.tracker.isEventProcessed(eventID)) {
      phantomLogger.loopDetectionWarning(
        sessionID ?? "unknown",
        shortID("exec"),
        eventID,
        "system",
        "handleEvent",
        event.type,
      )
      return
    }
    this.tracker.markEventProcessed(eventID)

    // Determine execution origin from the event type and session role.
    // Only session.execution.started tracks execution lifecycle; session.step.started
    // is per-step and must not reset continuation counts or start a new tracked execution.
    let origin: ExecutionOrigin = "system"
    const isExecutionStart = event.type === "session.execution.started"
    const isExecutionEnd =
      event.type === "session.execution.succeeded" ||
      event.type === "session.execution.failed" ||
      event.type === "session.execution.interrupted"
    if (isExecutionStart || event.type === "session.step.started") {
      if (sessionID && this.isWorkerSession(sessionID)) {
        origin = "worker"
      } else if (isExecutionStart && sessionID && this.tracker.consumePendingContinuation(sessionID)) {
        // Continuation prompt triggered this execution — don't reset count.
        origin = "continuation"
      } else if (isExecutionStart) {
        // User-initiated execution — reset continuation count.
        origin = "user"
        if (sessionID) this.tracker.resetContinuationCount(sessionID)
      } else {
        origin = "orchestrator"
      }
      phantomLogger.modelRequestStarted(sessionID ?? "unknown", eventID, origin)
    }

    // Track execution lifecycle: begin on execution start, end on completion.
    let trackedExecutionID: string | undefined
    if (isExecutionStart && sessionID) {
      const ctx = this.tracker.beginExecution(sessionID, origin, eventID)
      trackedExecutionID = ctx.executionID
      phantomLogger.sessionStarted(sessionID, ctx.executionID, origin)
    }

    // Run manager event handling under a per-session lock. Independent
    // sessions (workers) execute concurrently; only the same session is
    // serialized.
    if (sessionID) {
      await this.tracker.withSessionLock(sessionID, async () => {
        await this.deps.manager.handleEvent(event)
      })
    } else {
      await this.deps.manager.handleEvent(event)
    }

    if (!sessionID) return

    const worker = this.deps.manager.list().find((entry) => entry.sessionID === sessionID)
    // Orchestrator usage before the first delegate still needs a task scope so
    // per-task budgets and warnings apply from the first accounting event.
    const taskID = worker?.taskID ?? this.taskID(sessionID)

    if (event.type === "session.execution.succeeded") {
      phantomLogger.modelResponseReceived(sessionID, eventID, origin)
    }

    // Log worker activity for observable progress (not hidden reasoning).
    if (worker) {
      phantomLogger.workerActivityReceived(
        worker.parentSessionID ?? sessionID,
        eventID,
        worker.workerID,
        "worker",
      )
    }

    // End execution tracking on completion. Find the matching tracked execution.
    if (isExecutionEnd && sessionID) {
      const current = this.tracker.currentExecution(sessionID)
      if (current) {
        this.tracker.endExecution(current.executionID)
        phantomLogger.sessionFinished(sessionID, current.executionID, current.origin)
      }
      void trackedExecutionID
    }

    // Cancellation propagation: if the orchestrator (non-worker) session is
    // interrupted, cancel all workers it created so no automatic continuations
    // or lingering workers remain.
    if (event.type === "session.execution.interrupted" && sessionID && !worker) {
      await this.cancelSessionWorkers(sessionID)
    }

    if (!worker) {
      // Non-worker (orchestrator) session events.
      if (event.type === "session.model.selected") {
        const model = data.model as ModelRef | undefined
        if (model) this.noteModel(sessionID, { providerID: model.providerID, id: model.id, variant: model.variant })
      }
      if (event.type === "session.step.ended" && data.tokens) {
        const tokens = data.tokens as Record<string, unknown>
        await this.deps.usage.recordStep({
          sessionID,
          taskID,
          requestID: typeof data.assistantMessageID === "string" ? data.assistantMessageID : shortID("orch-step"),
          timestamp: event.created ?? event.timestamp ?? this.now(),
          model: this.modelsBySession.get(sessionID),
          input: Number(tokens.input) || 0,
          output: Number(tokens.output) || 0,
          reasoning: Number(tokens.reasoning) || 0,
          cacheRead: Number((tokens.cache as Record<string, unknown>)?.read) || 0,
          cacheWrite: Number((tokens.cache as Record<string, unknown>)?.write) || 0,
          reportedCost: typeof data.cost === "number" ? data.cost : undefined,
        })
      }
      if (event.type === "session.usage.updated" && data.tokens) {
        const tokens = data.tokens as Record<string, unknown>
        await this.deps.usage.recordSessionTotal({
          sessionID,
          taskID,
          timestamp: event.created ?? event.timestamp ?? this.now(),
          model: this.modelsBySession.get(sessionID),
          input: Number(tokens.input) || 0,
          output: Number(tokens.output) || 0,
          reasoning: Number(tokens.reasoning) || 0,
          cacheRead: Number((tokens.cache as Record<string, unknown>)?.read) || 0,
          cacheWrite: Number((tokens.cache as Record<string, unknown>)?.write) || 0,
          reportedCost: typeof data.cost === "number" ? data.cost : undefined,
        })
      }
    }

    if (event.type === "session.step.ended" || event.type === "session.usage.updated") {
      await this.notifyBudget(taskID)
    }

    // Continuation: when a worker completes, evaluate whether the orchestrator
    // (parent) session should continue — evaluate results, respond to the user,
    // or delegate additional work. Continuation is only triggered by concrete
    // worker completion events, never by idle sessions. Cancelled/failed
    // workers do not trigger continuation.
    if (worker && event.type === "session.execution.succeeded" && worker.status === "completed") {
      // BUG-001 + BUG-022: exactly one completion notification per worker,
      // independent of event-id dedup.
      if (!this.completionNotified.has(worker.workerID)) {
        this.completionNotified.add(worker.workerID)
        phantomLogger.workerCompleted(
          sessionID,
          eventID,
          worker.workerID,
          origin,
        )
        await this.evaluateWorkerCompletion(worker, taskID, eventID, origin)
      }
    }
  }

  /**
   * After a worker completes, decide whether the orchestrator should continue.
   * Continuation is allowed only when there is concrete work:
   * - Sibling workers on the same task are still pending
   * - The worker returned a result that needs integration
   * Continuation is NOT triggered merely by an idle session.
   */
  private async evaluateWorkerCompletion(
    worker: import("../core/types.js").WorkerTask,
    taskID: string,
    eventID: string,
    origin: ExecutionOrigin,
  ): Promise<void> {
    const parentSessionID = worker.parentSessionID
    if (!parentSessionID) {
      phantomLogger.continuationSkipped(
        worker.sessionID ?? "unknown",
        eventID,
        origin,
        "No parent session; worker was not created by the orchestrator",
      )
      return
    }

    // Sibling workers on the same task that are still pending.
    const siblings = this.deps.manager
      .list()
      .filter((w) => w.taskID === taskID && w.workerID !== worker.workerID && !this.deps.manager.terminal(w))

    const hasPendingSiblings = siblings.length > 0
    const hasResult = !!worker.result

    const decision = this.tracker.evaluateContinuation(parentSessionID, `Worker ${worker.workerID} completed`)
    phantomLogger.continuationEvaluated(
      parentSessionID,
      eventID,
      "continuation",
      decision.shouldContinue,
      decision.reason,
    )

    if (!decision.shouldContinue) {
      phantomLogger.continuationSkipped(
        parentSessionID,
        eventID,
        origin,
        `Max continuation depth ${decision.depth} reached; session will idle`,
      )
      return
    }

    if (!hasPendingSiblings && !hasResult) {
      phantomLogger.continuationSkipped(
        parentSessionID,
        eventID,
        origin,
        "No pending siblings and no result to integrate; session will idle",
      )
      return
    }

    // Prompt the orchestrator session to evaluate results and respond.
    // Increment continuation count to enforce max depth.
    this.tracker.incrementContinuation(parentSessionID)
    this.tracker.markPendingContinuation(parentSessionID)
    const resultText = worker.result ?? "(no text result)"
    const promptText = [
      `Worker ${worker.workerID} has completed.`,
      `Result: ${resultText.slice(0, 1000)}`,
      hasPendingSiblings ? `${siblings.length} sibling worker(s) still pending on this task.` : "All workers on this task are complete.",
      "Please evaluate the results and provide your final response to the user, or delegate additional work if needed.",
    ].join("\n")

    phantomLogger.userFacingResponseDelivered(parentSessionID, eventID, "continuation")
    if (this.promptOrchestrator) {
      await this.promptOrchestrator(parentSessionID, promptText)
    }
  }

  /** Warn the orchestrator once per task when a configured limit is crossed. */
  private async notifyBudget(taskID?: string): Promise<void> {
    const key = taskID ?? "global"
    if (this.warnedBudgets.has(key)) return
    const budget = this.deps.usage.budget(taskID)
    if (!budget.blocked || !budget.reason) return
    this.warnedBudgets.add(key)
    await this.deps.activity.emit({
      kind: "budget.warning",
      taskID,
      message: `Budget limit reached: ${budget.reason}. Decide whether to stop, switch models, or ask the user.`,
    })
  }

  async snapshot(): Promise<DashboardSnapshot> {
    const workers = this.deps.manager.summaries()
    const overall = this.deps.usage.totals()
    const budget = this.deps.usage.budget()
    return {
      generatedAt: this.now(),
      enabled: this.deps.config.enabled && this.deps.config.dashboard.enabled,
      overview: {
        totalAgents: workers.length + 1,
        activeAgents: 1 + workers.filter((worker) =>
          ["initializing", "running", "waiting-for-tool", "waiting-for-orchestrator"].includes(worker.status),
        ).length,
        completedAgents: workers.filter((worker) => worker.status === "completed").length,
        failedAgents: workers.filter((worker) => worker.status === "failed").length,
        queuedTasks: workers.filter((worker) => worker.status === "queued").length,
        totalTokens: overall.total,
        estimatedCost: overall.reportedCost + overall.estimatedCost,
        costEstimated: overall.estimatedCost > 0 && overall.reportedCost === 0,
        progress: this.deps.manager.progress.overall(workers.map((worker) => worker.progress)),
      },
      workers,
      activity: this.deps.activity.list({ limit: this.deps.config.dashboard.maxActivityEntries }),
      usage: {
        perAgent: this.deps.usage.byAgent(),
        perModel: this.deps.usage.byModel(),
        overall,
      },
      budgets: budget,
      communications: this.deps.broker?.snapshot() ?? {
        enabled: false,
        channels: [],
        conversations: [],
        recentMessages: [],
        unansweredRequests: [],
        disagreements: [],
        findings: [],
        fileEvents: [],
        stats: {
          totalMessages: 0,
          sentByAgent: {},
          receivedByAgent: {},
          activeConversations: 0,
          pendingResponses: 0,
          averageResponseMs: 0,
          errors: 0,
          communicationTokens: 0,
        },
      },
    }
  }

  async listCommunications(): Promise<unknown> {
    return this.deps.broker?.snapshot() ?? {}
  }

  async listMessages(taskID?: string, limit = 100): Promise<unknown[]> {
    const all = this.deps.broker?.snapshot().recentMessages ?? []
    return taskID ? all.filter((message) => message.taskID === taskID).slice(0, limit) : all.slice(0, limit)
  }

  async listDisagreements(): Promise<unknown[]> {
    return this.deps.broker?.snapshot().disagreements ?? []
  }

  async listFindings(taskID?: string, tags?: string[]): Promise<unknown[]> {
    if (!this.deps.broker || !taskID) return []
    return this.deps.broker.queryFindings(taskID, { tags })
  }

  async resolveDisagreement(id: string, resolution: string, decidedBy = "orchestrator"): Promise<boolean> {
    if (!this.deps.broker) return false
    return this.deps.broker.resolveDisagreement(id, resolution, decidedBy)
  }

  async clearActivity(before?: number): Promise<number> {
    const removedMemory = this.deps.activity.clear({ before })
    const removedStored = await this.deps.store.clear({
      type: "activity",
      ...(before !== undefined && { before }),
    })
    return Math.max(removedMemory, removedStored)
  }
}
