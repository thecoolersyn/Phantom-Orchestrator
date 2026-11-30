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
  return { providerID: model.providerID, id: model.id, variant }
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

  policyFor(providerID: string): ProviderPolicy {
    return this.config.models.providers[providerID] ?? {}
  }

  async candidateFromModel(model: ModelInfoLike, source: ModelCandidate["source"]): Promise<ModelCandidate> {
    const policy = this.policyFor(model.providerID)
    const tiers = model.cost ?? []
    const costs = tiers.map((tier) => [tier.input, tier.output] as const)
    const free = !policy.subscription && costs.every(([input, output]) => input === 0 && output === 0) && tiers.length > 0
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
      ref: asRef(model),
      name: model.name ?? model.id,
      source,
      billing,
      free,
      tools: model.capabilities?.tools ?? true,
      contextWindow: model.limit?.context ?? 0,
      maxOutput: model.limit?.output ?? 0,
      inputPerMillion: tiers[0]?.input,
      outputPerMillion: tiers[0]?.output,
      requiresApproval: paid && !allowPaid,
      reason: free ? "free model" : billing === "subscription" ? "subscription entitlement" : "paid API model",
    }
  }
}
