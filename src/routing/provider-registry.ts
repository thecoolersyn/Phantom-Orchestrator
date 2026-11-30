import type { ModelCandidate, ModelRef, PhantomConfig, ProviderPolicy } from "../core/types.js"

export interface ModelCostTier {
  input: number
  output: number
  cache?: { read: number; write: number }
}

export interface ModelInfoLike {
  id: string
  modelID?: string
  providerID: string
  /** Optional OpenCode model variant; preserved when a ref is created. */
  variant?: string
  name?: string
  enabled?: boolean
  status?: string
  cost?: ModelCostTier[]
  limit?: { context: number; input?: number; output: number }
  capabilities?: { tools: boolean; input?: string[]; output?: string[] }
}

export interface ProviderInfoLike {
  id: string
  name?: string
  activation?: "auto" | "enabled" | "disabled" | string
}

/** Minimal port over the OpenCode plugin context so routing is testable. */
export interface DiscoveryPort {
  model: {
    list(): Promise<readonly ModelInfoLike[]>
    default(): Promise<ModelInfoLike | null | undefined>
  }
  provider: {
    list(): Promise<readonly ProviderInfoLike[]>
  }
}

export interface ProviderSnapshot {
  id: string
  name: string
  available: boolean
  policy: ProviderPolicy
  models: ModelInfoLike[]
}

export function asRef(model: ModelInfoLike, variant?: string): ModelRef {
  return { providerID: model.providerID, id: model.id, variant: variant ?? model.variant }
}

export interface MaxCostRates {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
}

/**
 * The advertised price and free detection must agree: take the maximum of
 * every cost tier for each rate, including cache rates. A multi-tier model
 * with one zero-cost tier must never be scored as free while any tier charges
 * money (a cache-only charge counts as money too).
 *
 * Shared with PricingRegistry so catalog pricing and routing cannot drift.
 */
export function maxCostRates(tiers: ReadonlyArray<ModelCostTier | undefined>): MaxCostRates {
  let input = 0
  let output = 0
  let cacheRead: number | undefined
  let cacheWrite: number | undefined
  for (const tier of tiers) {
    if (!tier) continue
    if (Number.isFinite(tier.input)) input = Math.max(input, tier.input)
    if (Number.isFinite(tier.output)) output = Math.max(output, tier.output)
    const read = tier.cache?.read
    const write = tier.cache?.write
    if (typeof read === "number" && Number.isFinite(read)) {
      cacheRead = cacheRead === undefined ? read : Math.max(cacheRead, read)
    }
    if (typeof write === "number" && Number.isFinite(write)) {
      cacheWrite = cacheWrite === undefined ? write : Math.max(cacheWrite, write)
    }
  }
  return { input, output, cacheRead, cacheWrite }
}

/** True when no tier charges for input, output, cache reads or cache writes. */
export function tiersAreFree(tiers: ReadonlyArray<ModelCostTier | undefined>): boolean {
  const rates = maxCostRates(tiers)
  return rates.input === 0 && rates.output === 0 && (rates.cacheRead ?? 0) === 0 && (rates.cacheWrite ?? 0) === 0
}

export class ProviderRegistry {
  constructor(
    private readonly discovery: DiscoveryPort,
    private readonly config: PhantomConfig,
  ) {}

  async providers(): Promise<ProviderSnapshot[]> {
    let rawProviders: readonly ProviderInfoLike[] = []
    let rawModels: readonly ModelInfoLike[] = []
    try {
      rawProviders = await this.discovery.provider.list()
    } catch {
      rawProviders = []
    }
    try {
      rawModels = await this.discovery.model.list()
    } catch {
      rawModels = []
    }

    const byProvider = new Map<string, ModelInfoLike[]>()
    for (const model of rawModels) {
      if (model.enabled === false || model.status === "deprecated") continue
      const list = byProvider.get(model.providerID) ?? []
      list.push(model)
      byProvider.set(model.providerID, list)
    }

    const known = new Set(rawProviders.map((p) => p.id))
    for (const providerID of byProvider.keys()) known.add(providerID)
    for (const custom of this.config.models.customModels) known.add(custom.providerID)

    return [...known].map((id) => {
      const info = rawProviders.find((p) => p.id === id)
      const available = info?.activation !== "disabled"
      return {
        id,
        name: info?.name ?? id,
        available,
        policy: this.config.models.providers[id] ?? {},
        models: byProvider.get(id) ?? [],
      }
    })
  }

  async defaultModel(): Promise<ModelInfoLike | undefined> {
    try {
      const value = await this.discovery.model.default()
      return value ?? undefined
    } catch {
      return undefined
    }
  }

  findModel(ref: ModelRef, models: ModelInfoLike[]): ModelInfoLike | undefined {
    return models.find((m) => m.providerID === ref.providerID && m.id === ref.id)
  }

  /** True only when discovery exposes the provider and neither policy nor activation disabled it. */
  async isAvailable(providerID: string): Promise<boolean> {
    const snapshot = (await this.providers()).find((provider) => provider.id === providerID)
    return !!snapshot && snapshot.available && snapshot.policy.disabled !== true
  }

  policyFor(providerID: string): ProviderPolicy {
    return this.config.models.providers[providerID] ?? {}
  }

  async candidateFromModel(
    model: ModelInfoLike,
    source: ModelCandidate["source"],
    variant?: string,
  ): Promise<ModelCandidate> {
    const policy = this.policyFor(model.providerID)
    const tiers = model.cost ?? []
    const rates = maxCostRates(tiers)
    // Free detection and the advertised price come from the same max-across-
    // tiers rule, including cache rates. A single zero-cost tier never makes a
    // multi-tier model free.
    const free = !policy.subscription && tiers.length > 0 && tiersAreFree(tiers)
    const inputPerMillion = tiers.length > 0 ? rates.input : undefined
    const outputPerMillion = tiers.length > 0 ? rates.output : undefined
    const billing: ModelCandidate["billing"] = policy.subscription
      ? "subscription"
      : tiers.length === 0
        ? "unknown"
        : free
          ? "free"
          : "payg"
    const paid = !free && billing !== "subscription"
    const allowPaid = policy.allowPaid === true || this.config.orchestration.requireUserApprovalForPaidModels === false
    return {
      ref: asRef(model, variant),
      name: model.name ?? model.id,
      source,
      billing,
      free,
      tools: model.capabilities?.tools ?? true,
      contextWindow: model.limit?.context ?? 0,
      maxOutput: model.limit?.output ?? 0,
      inputPerMillion,
      outputPerMillion,
      requiresApproval: paid && !allowPaid,
      reason: free ? "free model" : billing === "subscription" ? "subscription entitlement" : "paid API model",
    }
  }
}
