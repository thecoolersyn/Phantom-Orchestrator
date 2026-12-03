import type { BudgetState, ModelRef, PhantomConfig, UsageRecord, UsageTotals } from "../core/types.js"
import { uuid } from "../utils/id.js"
import type { AnyHistoryStore } from "../storage/database.js"
import { registerQuotaSource } from "../routing/free-tier-detector.js"
import { CostCalculator } from "./cost-calculator.js"

function emptyTotals(): UsageTotals {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, reportedCost: 0, estimatedCost: 0, requests: 0 }
}

interface SessionTotalBaseline {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
  reportedCost: number
}

function emptyBaseline(): SessionTotalBaseline {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, reportedCost: 0 }
}

const TOKEN_FIELDS = ["input", "output", "reasoning", "cacheRead", "cacheWrite"] as const
type TokenField = (typeof TOKEN_FIELDS)[number]
type TokenFields = Record<TokenField, number>

/** Reconcile a cumulative snapshot into a single positive delta. */
function reconcileSnapshot(
  previous: SessionTotalBaseline | undefined,
  current: SessionTotalBaseline,
): { fields: TokenFields; total: number } | undefined {
  // The cumulative total is authoritative. A decreasing/out-of-order snapshot
  // is a regression: skip it *before* the caller commits the new baseline.
  const totalDelta = current.total - (previous?.total ?? 0)
  if (!Number.isFinite(totalDelta)) return undefined
  if (totalDelta <= 0) {
    // BUG-021: a pure reportedCost increase with no token change must not be
    // dropped. Emit a zero-token record; only a reportedCost-only delta counts.
    const reportedCostDelta = current.reportedCost - (previous?.reportedCost ?? 0)
    if (reportedCostDelta > 0) {
      const fields = {} as TokenFields
      for (const field of TOKEN_FIELDS) fields[field] = 0
      return { fields, total: 0 }
    }
    return undefined
  }

  const raw = {} as TokenFields
  let positiveSum = 0
  let reset = false
  for (const field of TOKEN_FIELDS) {
    const value = current[field] - (previous?.[field] ?? 0)
    raw[field] = value
    if (value < 0) reset = true
    else if (value > 0) positiveSum += value
  }
  if (!reset && positiveSum === totalDelta) return { fields: raw, total: totalDelta }

  // A per-field counter reset (or a field-sum/total mismatch) must not make us
  // bill more than the authoritative total delta. Scale the positive field
  // deltas so they add up to exactly that delta; if every field regressed,
  // attribute the whole delta to output rather than dropping usage.
  const fields = {} as TokenFields
  if (positiveSum > 0) {
    const scale = totalDelta / positiveSum
    for (const field of TOKEN_FIELDS) fields[field] = Math.max(0, raw[field]) * scale
  } else {
    for (const field of TOKEN_FIELDS) fields[field] = 0
    fields.output = totalDelta
  }
  return { fields, total: totalDelta }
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
  private readonly lastSessionTotal = new Map<string, SessionTotalBaseline>()

  constructor(
    private readonly config: PhantomConfig,
    private readonly store: AnyHistoryStore,
    private readonly cost: CostCalculator,
  ) {
    // Publish our spend-derived remainder so the router can consume it through
    // its default quota callback. Keyed by the shared config object; see the
    // wiring note in free-tier-detector.ts.
    registerQuotaSource(config, (providerID) => this.remainingFreeQuotaUSD(providerID))
  }

  /**
   * Remaining configured free quota for a provider, in USD. Never negative:
   * zero means exhausted so FreeTierDetector requires approval. Returns
   * undefined when the quota is unconfigured or tracking is off.
   */
  remainingFreeQuotaUSD(providerID: string): number | undefined {
    if (!this.config.usage.tracking) return undefined
    const quota = this.config.models.providers[providerID]?.freeQuotaUSD
    if (typeof quota !== "number" || !Number.isFinite(quota) || quota <= 0) return undefined
    let spent = 0
    for (const record of this.records) {
      if (record.providerID !== providerID) continue
      const value = record.reportedCost ?? record.estimatedCost ?? 0
      if (Number.isFinite(value) && value > 0) spent += value
    }
    return Math.max(0, quota - spent)
  }

  async init(): Promise<void> {
    if (!this.config.usage.tracking) return
    const history = await this.store.read<UsageRecord>({ type: "usage", limit: 20_000 })
    this.records = history.reverse().map((entry) => entry.data)
    for (const record of this.records) {
      if (record.requestID) this.seen.add(`${record.sessionID}/${record.requestID}`)
      if (record.kind === "step") this.sessionHasSteps.add(record.sessionID)
      if (record.kind === "session-total") {
        // Persisted session-total records hold deltas; replay them to restore the cumulative baseline.
        const baseline = this.lastSessionTotal.get(record.sessionID) ?? emptyBaseline()
        baseline.input += record.input
        baseline.output += record.output
        baseline.reasoning += record.reasoning
        baseline.cacheRead += record.cacheRead
        baseline.cacheWrite += record.cacheWrite
        baseline.total += record.total
        baseline.reportedCost += record.reportedCost ?? 0
        this.lastSessionTotal.set(record.sessionID, baseline)
      }
    }
  }

  all(): readonly UsageRecord[] {
    return this.records
  }

  private build(
    input: StepUsageInput,
    kind: UsageRecord["kind"],
    requestID?: string,
    explicitTotal?: number,
  ): UsageRecord {
    const cacheRead = Math.max(0, input.cacheRead ?? 0)
    const cacheWrite = Math.max(0, input.cacheWrite ?? 0)
    const reasoning = Math.max(0, input.reasoning ?? 0)
    // Reconciled session snapshots supply the authoritative total delta;
    // ordinary steps derive it from their token fields.
    const total = explicitTotal !== undefined && Number.isFinite(explicitTotal)
      ? Math.max(0, explicitTotal)
      : Math.max(0, input.input) + Math.max(0, input.output) + reasoning + cacheRead + cacheWrite
    const estimate = this.cost.calculate(
      input.model,
      { input: input.input, output: input.output, reasoning, cacheRead, cacheWrite },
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
      // BUG-013: don't mislabel an unknown-cost estimate as "catalog".
      costSource:
        estimate.source === "provider"
          ? "provider"
          : estimate.source === "user-pricing"
            ? "user-pricing"
            : estimate.source === "unknown"
              ? "unknown"
              : "catalog",
      estimated: estimate.estimated,
      kind,
    }
  }

  async recordStep(input: StepUsageInput): Promise<UsageRecord | undefined> {
    if (!this.config.usage.tracking) return undefined
    // Only dedup when a requestID exists; otherwise every step is distinct.
    const key = input.requestID ? `${input.sessionID}/${input.requestID}` : undefined
    if (key && this.seen.has(key)) return undefined
    if (key) this.seen.add(key)
    this.sessionHasSteps.add(input.sessionID)
    const record = this.build(input, "step", input.requestID)
    await this.persist(record)
    return record
  }

  /** Session totals are cumulative; only use them when no step events arrived. */
  async recordSessionTotal(input: SessionUsageInput): Promise<UsageRecord | undefined> {
    if (!this.config.usage.tracking || this.sessionHasSteps.has(input.sessionID)) return undefined
    const current: SessionTotalBaseline = {
      input: Math.max(0, input.input),
      output: Math.max(0, input.output),
      reasoning: Math.max(0, input.reasoning ?? 0),
      cacheRead: Math.max(0, input.cacheRead ?? 0),
      cacheWrite: Math.max(0, input.cacheWrite ?? 0),
      total: 0,
      reportedCost:
        typeof input.reportedCost === "number" && Number.isFinite(input.reportedCost)
          ? Math.max(0, input.reportedCost)
          : 0,
    }
    current.total = current.input + current.output + current.reasoning + current.cacheRead + current.cacheWrite
    const previous = this.lastSessionTotal.get(input.sessionID)
    const reconciled = reconcileSnapshot(previous, current)
    // Regression: never commit a decreasing/out-of-order snapshot as baseline.
    if (!reconciled) return undefined
    this.lastSessionTotal.set(input.sessionID, current)
    // reportedCost is cumulative too: charge only the increase, never the whole total again.
    const reportedCostDelta =
      typeof input.reportedCost === "number" && Number.isFinite(input.reportedCost)
        ? Math.max(0, current.reportedCost - (previous?.reportedCost ?? 0))
        : undefined
    const record = this.build(
      {
        ...input,
        ...reconciled.fields,
        reportedCost: reportedCostDelta,
      },
      "session-total",
      undefined,
      reconciled.total,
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
      // BUG-011: use a NUL separator so model IDs containing "/" (e.g.
      // "google/gemini-2.0-flash") are not truncated.
      const key = `${record.providerID ?? "unknown"}\u0000${record.modelID ?? "unknown"}`
      const totals = groups.get(key) ?? emptyTotals()
      add(totals, record)
      groups.set(key, totals)
    }
    return [...groups.entries()].map(([key, totals]) => {
      const sep = key.indexOf("\u0000")
      const provider = sep >= 0 ? key.slice(0, sep) : key
      const model = sep >= 0 ? key.slice(sep + 1) : "unknown"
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
