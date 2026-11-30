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

export interface ControllerDeps {
  config: PhantomConfig
  manager: WorkerManager
  router: ModelRouter
  activity: ActivityTracker
  usage: TokenTracker
  store: AnyHistoryStore
  broker?: CommunicationBroker
  now?: () => number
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

  constructor(private readonly deps: ControllerDeps) {}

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

  /** Orchestrator tools must not be callable from worker sessions. */
  isOrchestratorSession(sessionID: string): boolean {
    return !this.deps.manager.list().some((worker) => worker.sessionID === sessionID)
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
    await this.deps.manager.handleEvent(event)
    const data = event.data ?? {}
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
    if (!sessionID) return
    const worker = this.deps.manager.list().find((entry) => entry.sessionID === sessionID)
    // Orchestrator usage before the first delegate still needs a task scope so
    // per-task budgets and warnings apply from the first accounting event.
    const taskID = worker?.taskID ?? this.taskID(sessionID)

    if (!worker) {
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
