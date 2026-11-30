import type { BudgetState, ModelRef, PhantomConfig, UsageRecord, UsageTotals } from "../core/types.js"
import { uuid } from "../utils/id.js"
import type { AnyHistoryStore } from "../storage/database.js"
import { CostCalculator } from "./cost-calculator.js"

function emptyTotals(): UsageTotals {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, reportedCost: 0, estimatedCost: 0, requests: 0 }
}

function add(totals: UsageTotals, record: UsageRecord): void {
  totals.input += record.input
  totals.output += record.output
  totals.reasoning += record.reasoning
  totals.cacheRead += record.cacheRead
  totals.cacheWrite += record.cacheWrite
  totals.total += record.total
  if (record.costSource === "provider") totals.reportedCost += record.reportedCost ?? 0
  else totals.estimatedCost += record.estimatedCost ?? record.reportedCost ?? 0
  totals.requests += 1
}

export interface StepUsageInput {
  sessionID: string
  requestID?: string
  timestamp?: number
  workerID?: string
  taskID?: string
  model?: ModelRef
  input: number
  output: number
  reasoning?: number
  cacheRead?: number
  cacheWrite?: number
  reportedCost?: number
  files?: string[]
}

export interface SessionUsageInput {
  sessionID: string
  timestamp?: number
  workerID?: string
  taskID?: string
  model?: ModelRef
  input: number
  output: number
  reasoning?: number
  cacheRead?: number
  cacheWrite?: number
  reportedCost?: number
}

export class TokenTracker {
  private records: UsageRecord[] = []
  private readonly seen = new Set<string>()
  private readonly sessionHasSteps = new Set<string>()
  private readonly lastSessionTotal = new Map<string, { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; total: number }>()

  constructor(
    private readonly config: PhantomConfig,
    private readonly store: AnyHistoryStore,
    private readonly cost: CostCalculator,
  ) {}

  async init(): Promise<void> {
    if (!this.config.usage.tracking) return
    const history = await this.store.read<UsageRecord>({ type: "usage", limit: 20_000 })
    this.records = history.reverse().map((entry) => entry.data)
    for (const record of this.records) {
      if (record.requestID) this.seen.add(`${record.sessionID}/${record.requestID}`)
      if (record.kind === "step") this.sessionHasSteps.add(record.sessionID)
    }
  }

  all(): readonly UsageRecord[] {
    return this.records
  }

  private build(
    input: StepUsageInput,
    kind: UsageRecord["kind"],
    requestID?: string,
  ): UsageRecord {
    const cacheRead = Math.max(0, input.cacheRead ?? 0)
    const cacheWrite = Math.max(0, input.cacheWrite ?? 0)
    const reasoning = Math.max(0, input.reasoning ?? 0)
    const total = Math.max(0, input.input) + Math.max(0, input.output) + reasoning + cacheRead + cacheWrite
    const estimate = this.cost.calculate(
      input.model,
      { input: input.input, output: input.output, cacheRead, cacheWrite },
      input.reportedCost,
      this.config,
    )
    return {
      id: uuid(),
      timestamp: input.timestamp ?? Date.now(),
      workerID: input.workerID,
      sessionID: input.sessionID,
      taskID: input.taskID,
      requestID,
      providerID: input.model?.providerID,
      modelID: input.model?.id,
      input: Math.max(0, input.input),
      output: Math.max(0, input.output),
      reasoning,
      cacheRead,
      cacheWrite,
      total,
      reportedCost: estimate.source === "provider" ? estimate.usd : undefined,
      estimatedCost: estimate.estimated ? estimate.usd : undefined,
      costSource: estimate.source === "provider" ? "provider" : estimate.source === "user-pricing" ? "user-pricing" : "catalog",
      estimated: estimate.estimated,
      kind,
    }
  }

  async recordStep(input: StepUsageInput): Promise<UsageRecord | undefined> {
    if (!this.config.usage.tracking) return undefined
    const key = `${input.sessionID}/${input.requestID}`
    if (this.seen.has(key)) return undefined
    this.seen.add(key)
    this.sessionHasSteps.add(input.sessionID)
    const record = this.build(input, "step", input.requestID)
    await this.persist(record)
    return record
  }

  /** Session totals are cumulative; only use them when no step events arrived. */
  async recordSessionTotal(input: SessionUsageInput): Promise<UsageRecord | undefined> {
    if (!this.config.usage.tracking || this.sessionHasSteps.has(input.sessionID)) return undefined
    const current = {
      input: Math.max(0, input.input),
      output: Math.max(0, input.output),
      reasoning: Math.max(0, input.reasoning ?? 0),
      cacheRead: Math.max(0, input.cacheRead ?? 0),
      cacheWrite: Math.max(0, input.cacheWrite ?? 0),
      total: 0,
    }
    current.total = current.input + current.output + current.reasoning + current.cacheRead + current.cacheWrite
    const previous = this.lastSessionTotal.get(input.sessionID)
    this.lastSessionTotal.set(input.sessionID, current)
    const delta = {
      input: current.input - (previous?.input ?? 0),
      output: current.output - (previous?.output ?? 0),
      reasoning: current.reasoning - (previous?.reasoning ?? 0),
      cacheRead: current.cacheRead - (previous?.cacheRead ?? 0),
      cacheWrite: current.cacheWrite - (previous?.cacheWrite ?? 0),
    }
    if (current.total <= (previous?.total ?? 0)) return undefined
    const record = this.build(
      {
        ...input,
        ...delta,
        input: delta.input,
        output: delta.output,
        reasoning: delta.reasoning,
        cacheRead: delta.cacheRead,
        cacheWrite: delta.cacheWrite,
      },
      "session-total",
    )
    await this.persist(record)
    return record
  }

  private async persist(record: UsageRecord): Promise<void> {
    this.records.push(record)
    try {
      await this.store.append("usage", record, record.id, record.timestamp)
    } catch {
      // In-memory accounting still works if the history file is unavailable.
    }
  }

  totals(filter: (record: UsageRecord) => boolean = () => true): UsageTotals {
    const totals = emptyTotals()
    for (const record of this.records) if (filter(record)) add(totals, record)
    return totals
  }

  byAgent(): Array<{ id: string; input: number; output: number; total: number; cost: number; estimated: boolean }> {
    const groups = new Map<string, UsageTotals>()
    for (const record of this.records) {
      const id = record.workerID ?? "orchestrator"
      const totals = groups.get(id) ?? emptyTotals()
      add(totals, record)
      groups.set(id, totals)
    }
    return [...groups.entries()].map(([id, totals]) => ({
      id,
      input: totals.input,
      output: totals.output,
      total: totals.total,
      cost: totals.reportedCost + totals.estimatedCost,
      estimated: totals.estimatedCost > 0 && totals.reportedCost === 0,
    }))
  }

  byModel(): Array<{
    model: string
    provider: string
    input: number
    output: number
    total: number
    cost: number
    estimated: boolean
    requests: number
  }> {
    const groups = new Map<string, UsageTotals>()
    for (const record of this.records) {
      const key = `${record.providerID ?? "unknown"}/${record.modelID ?? "unknown"}`
      const totals = groups.get(key) ?? emptyTotals()
      add(totals, record)
      groups.set(key, totals)
    }
    return [...groups.entries()].map(([key, totals]) => {
      const [provider, model] = key.split("/")
      return {
        model,
        provider,
        input: totals.input,
        output: totals.output,
        total: totals.total,
        cost: totals.reportedCost + totals.estimatedCost,
        estimated: totals.estimatedCost > 0 && totals.reportedCost === 0,
        requests: totals.requests,
      }
    })
  }

  /** Check configured limits before dispatching another worker. */
  budget(taskID?: string): BudgetState {
    const totalCost = (record: UsageRecord): number => {
      const reported = record.reportedCost ?? 0
      const estimated = record.estimatedCost ?? 0
      return reported > 0 ? reported : estimated
    }
    const taskRecords = taskID ? this.records.filter((r) => r.taskID === taskID) : []
    const taskCostUSD = taskRecords.reduce((sum, record) => sum + totalCost(record), 0)
    const taskTokenTotal = taskRecords.reduce((sum, record) => sum + record.total, 0)
    const now = Date.now()
    const dayStart = new Date(now)
    dayStart.setHours(0, 0, 0, 0)
    const monthStart = new Date(dayStart.getFullYear(), dayStart.getMonth(), 1).getTime()
    const dailyCostUSD = this.records
      .filter((r) => r.timestamp >= dayStart.getTime())
      .reduce((sum, record) => sum + totalCost(record), 0)
    const monthlyCostUSD = this.records
      .filter((r) => r.timestamp >= monthStart)
      .reduce((sum, record) => sum + totalCost(record), 0)

    const reasons: string[] = []
    if (this.config.usage.maxTaskCost !== null && taskCostUSD >= this.config.usage.maxTaskCost) {
      reasons.push(`task cost ${taskCostUSD.toFixed(4)} reached limit ${this.config.usage.maxTaskCost}`)
    }
    if (this.config.usage.maxWorkerTokens !== null) {
      for (const entry of this.byAgent()) {
        if (entry.id !== "orchestrator" && entry.total >= this.config.usage.maxWorkerTokens) {
          reasons.push(`worker ${entry.id} reached token budget ${this.config.usage.maxWorkerTokens}`)
        }
      }
    }
    if (this.config.usage.dailyCostLimit !== null && dailyCostUSD >= this.config.usage.dailyCostLimit) {
      reasons.push(`daily cost limit ${this.config.usage.dailyCostLimit} reached`)
    }
    if (this.config.usage.monthlyCostLimit !== null && monthlyCostUSD >= this.config.usage.monthlyCostLimit) {
      reasons.push(`monthly cost limit ${this.config.usage.monthlyCostLimit} reached`)
    }
    return {
      blocked: reasons.length > 0,
      reason: reasons.join("; ") || undefined,
      taskCostUSD,
      taskTokenTotal,
      dailyCostUSD,
      monthlyCostUSD,
    }
  }
}
