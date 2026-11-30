import type { ModelCandidate, ModelRef, PhantomConfig, RoutingMode } from "../core/types.js"
import { CustomModels } from "./custom-models.js"
import { FreeTierDetector } from "./free-tier-detector.js"
import { PhantomRouterAdapter } from "./phantom-router-adapter.js"
import { asRef, type DiscoveryPort, type ModelInfoLike, ProviderRegistry } from "./provider-registry.js"

export interface SelectionRequest {
  mode?: RoutingMode
  orchestrator: ModelRef
  requireTools?: boolean
  minContext?: number
  preferredProvider?: string
  preferredModel?: string
  /** Explicit model from the orchestrator or user; still checked for permission. */
  explicit?: ModelRef
  signal?: AbortSignal
}

export interface SelectionResult {
  candidate?: ModelCandidate
  reason: string
  candidates: ModelCandidate[]
}

export interface ModelRouterDependencies {
  discovery: DiscoveryPort
  config: PhantomConfig
  customModels: CustomModels
  phantomRouter: PhantomRouterAdapter
  env?: Record<string, string | undefined>
  now?: () => number
}

const CACHE_TTL_MS = 60_000

export class ModelRouter {
  private readonly registry: ProviderRegistry
  private readonly detector: FreeTierDetector
  private cache: { at: number; candidates: ModelCandidate[] } | undefined
  private inflight: Promise<ModelCandidate[]> | undefined

  constructor(private readonly deps: ModelRouterDependencies) {
    this.registry = new ProviderRegistry(deps.discovery, deps.config)
    this.detector = new FreeTierDetector(deps.config)
  }

  invalidate(): void {
    this.cache = undefined
  }

  private async discover(signal?: AbortSignal): Promise<ModelCandidate[]> {
    if (this.cache && (this.deps.now?.() ?? Date.now()) - this.cache.at < CACHE_TTL_MS) return this.cache.candidates
    if (this.inflight) return this.inflight
    this.inflight = (async () => {
      const providers = await this.registry.providers()
      const candidates: ModelCandidate[] = []
      for (const provider of providers) {
        if (!provider.available || provider.policy.disabled) continue
        for (const model of provider.models) {
          candidates.push(this.detector.classify(await this.registry.candidateFromModel(model, "opencode")))
        }
      }
      candidates.push(...this.deps.customModels.candidates().map((c) => this.detector.classify(c)))
      if (this.deps.config.models.allowPhantomRouter) {
        const probe = await this.deps.phantomRouter.probe(signal)
        candidates.push(...probe.candidates.map((c) => this.detector.classify(c)))
      }
      const seen = new Set<string>()
      const unique = candidates.filter((candidate) => {
        const key = `${candidate.ref.providerID}/${candidate.ref.id}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      this.cache = { at: this.deps.now?.() ?? Date.now(), candidates: unique }
      return unique
    })()
    try {
      return await this.inflight
    } finally {
      this.inflight = undefined
    }
  }

  private async findModel(ref: ModelRef, candidates: ModelCandidate[], models: ModelInfoLike[]): Promise<ModelCandidate | undefined> {
    const exact = candidates.find((c) => c.ref.providerID === ref.providerID && c.ref.id === ref.id)
    if (exact) return exact
    const model = this.registry.findModel(ref, models)
    if (model) return this.registry.candidateFromModel(model, "fallback")
    return undefined
  }

  async select(request: SelectionRequest): Promise<SelectionResult> {
    const all = await this.discover(request.signal)
    const mode = request.mode ?? this.deps.config.models.routingMode
    const orchestrator = await this.orchestratorCandidate(request.orchestrator, all)

    if (mode === "manual" && !request.explicit) {
      return { reason: "manual mode requires an explicit model for each worker", candidates: all }
    }
    if (request.explicit || mode === "manual") {
      const ref = request.explicit ?? request.orchestrator
      const candidate = await this.findModel(ref, all, await this.models())
      if (!candidate) {
        return {
          reason: `model ${ref.providerID}/${ref.id} is not available${
            mode === "manual" ? "; manual mode requires an explicit available model" : ""
          }`,
          candidates: all,
        }
      }
      if (candidate.requiresApproval) {
        return { reason: `${candidate.ref.providerID}/${candidate.ref.id} requires user approval: ${candidate.reason}`, candidates: all }
      }
      return { candidate, reason: `explicit model (${candidate.reason})`, candidates: all }
    }

    if (mode === "follow") {
      if (!orchestrator) return { reason: "orchestrator model is unavailable in follow mode", candidates: all }
      if (orchestrator.requiresApproval && !this.isCurrentSelection(orchestrator, request.orchestrator)) {
        return { reason: "orchestrator model requires approval", candidates: all }
      }
      return { candidate: orchestrator, reason: "follow mode: inherited orchestrator model", candidates: all }
    }

    const eligible = all.filter((candidate) => {
      if (!this.detector.isEligible(candidate)) return false
      if (request.requireTools !== false && !candidate.tools) return false
      if (request.minContext && candidate.contextWindow > 0 && candidate.contextWindow < request.minContext) return false
      if (request.preferredProvider && candidate.ref.providerID !== request.preferredProvider) return false
      if (request.preferredModel && candidate.ref.id !== request.preferredModel) return false
      return true
    })

    const pool = mode === "custom" ? this.customPreferencePool(eligible) : eligible
    const chosen = this.rank(pool, orchestrator)

    if (!chosen) {
      if (this.deps.config.models.fallbackToOrchestrator && orchestrator && !orchestrator.requiresApproval) {
        return { candidate: orchestrator, reason: `no eligible model; fell back to orchestrator (${orchestrator.reason})`, candidates: all }
      }
      return {
        reason: "no eligible model available; ask the user to configure an eligible free, custom or approved paid model",
        candidates: all,
      }
    }
    return { candidate: chosen, reason: `selected ${chosen.ref.providerID}/${chosen.ref.id}: ${this.detector.explain(chosen)}`, candidates: all }
  }

  private customPreferencePool(candidates: ModelCandidate[]): ModelCandidate[] {
    const policies = this.deps.config.models.providers
    const preferred = candidates.filter((candidate) => {
      const names = policies[candidate.ref.providerID]?.preferredModels ?? []
      return names.includes("*") || names.includes(candidate.ref.id)
    })
    return preferred.length > 0 ? preferred : candidates
  }

  private rank(candidates: ModelCandidate[], orchestrator?: ModelCandidate): ModelCandidate | undefined {
    if (candidates.length === 0) return undefined
    const score = (candidate: ModelCandidate): number => {
      let value = 100
      if (this.detector.prefersFree(candidate)) value += 1000
      if (candidate.billing === "custom-endpoint") value += 200
      if (candidate.tools) value += 80
      if (orchestrator && candidate.ref.providerID === orchestrator.ref.providerID && candidate.ref.id === orchestrator.ref.id) {
        value += 120
      }
      value += Math.min(candidate.contextWindow, 1_000_000) / 20_000
      const cost = (candidate.inputPerMillion ?? 2) + (candidate.outputPerMillion ?? 8)
      value -= cost * 8
      return value
    }
    return [...candidates].sort((left, right) => score(right) - score(left))[0]
  }

  private isCurrentSelection(candidate: ModelCandidate, ref: ModelRef): boolean {
    return candidate.ref.providerID === ref.providerID && candidate.ref.id === ref.id
  }

  private async orchestratorCandidate(ref: ModelRef, all: ModelCandidate[]): Promise<ModelCandidate | undefined> {
    return all.find((c) => c.ref.providerID === ref.providerID && c.ref.id === ref.id) ?? (await this.fallbackCandidate(ref))
  }

  private async fallbackCandidate(ref: ModelRef): Promise<ModelCandidate | undefined> {
    const model = this.registry.findModel(ref, await this.models())
    return model ? this.registry.candidateFromModel(model, "orchestrator") : undefined
  }

  private async models(): Promise<ModelInfoLike[]> {
    try {
      return [...(await this.deps.discovery.model.list())]
    } catch {
      return []
    }
  }

  async describeDefault(): Promise<ModelRef | undefined> {
    const model = await this.registry.defaultModel()
    return model ? asRef(model) : undefined
  }
}
