import type { ModelCandidate, ModelRef, PhantomConfig, RoutingMode } from "../core/types.js"
import { CustomModels } from "./custom-models.js"
import { FreeTierDetector, readQuotaSource } from "./free-tier-detector.js"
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
  /** Discard cached discovery before selecting (e.g. after config/provider changes). */
  refresh?: boolean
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
  /**
   * Remaining free quota in USD per provider. Injected into FreeTierDetector so
   * an exhausted quota is no longer presented as approval-free and the
   * remaining amount appears in selection reasons. The usage tracker owns the
   * spend data; pass its provider-level remainder here when available.
   */
  quotaRemainingUSD?: (providerID: string) => number | undefined
}

const CACHE_TTL_MS = 60_000

export class ModelRouter {
  private readonly registry: ProviderRegistry
  private readonly detector: FreeTierDetector
  private cache: { at: number; candidates: ModelCandidate[] } | undefined
  private inflight: Promise<ModelCandidate[]> | undefined
  /** Bumped on every invalidate() so stale discovery cannot repopulate the cache. */
  private generation = 0

  constructor(private readonly deps: ModelRouterDependencies) {
    this.registry = new ProviderRegistry(deps.discovery, deps.config)
    // Default to the tracker's registered quota source. TokenTracker registers
    // itself against the shared config object in its constructor (index.ts
    // constructs it before the router with the same config), so an exhausted
    // free quota is honoured in production without editing the entrypoint.
    // An explicit dependency still wins for tests and custom wiring.
    const fallback = (providerID: string): number | undefined => readQuotaSource(deps.config, providerID)
    this.detector = new FreeTierDetector(deps.config, deps.quotaRemainingUSD ?? fallback)
  }

  /** Directly wire a remaining-quota source (e.g. `usage.remainingFreeQuotaUSD`). */
  setQuotaRemainingUSD(callback: (providerID: string) => number | undefined): void {
    this.detector.setQuotaRemainingUSD(callback)
  }

  /**
   * Drop cached and in-flight discovery. Call this when providers, custom
   * models or policies change; in-flight results from before the call are
   * ignored for cache purposes. Quota changes need no invalidation because
   * classification is re-run on every select(). SelectionRequest.refresh wires
   * this into select() for callers without a direct router reference.
   */
  invalidate(): void {
    this.generation += 1
    this.cache = undefined
    this.inflight = undefined
  }

  private async discover(signal?: AbortSignal): Promise<ModelCandidate[]> {
    const now = () => this.deps.now?.() ?? Date.now()
    if (this.cache && now() - this.cache.at < CACHE_TTL_MS) return this.cache.candidates
    if (this.inflight) return this.inflight
    const generation = this.generation
    const pending = (async () => {
      const providers = await this.registry.providers()
      const candidates: ModelCandidate[] = []
      for (const provider of providers) {
        if (!provider.available || provider.policy.disabled) continue
        for (const model of provider.models) {
          candidates.push(await this.registry.candidateFromModel(model, "opencode"))
        }
      }
      candidates.push(...this.deps.customModels.candidates())
      if (this.deps.config.models.allowPhantomRouter) {
        const probe = await this.deps.phantomRouter.probe(signal)
        if (probe.errorKind === "unreachable") {
          console.warn(`[phantom-orchestrator] phantom router discovery failed: ${probe.reason}`)
        }
        candidates.push(...probe.candidates)
      }
      const seen = new Set<string>()
      const unique = candidates.filter((candidate) => {
        const key = `${candidate.ref.providerID}/${candidate.ref.id}/${candidate.ref.variant ?? ""}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      // A stale in-flight discovery must never write into a freshly invalidated cache.
      if (generation === this.generation) this.cache = { at: now(), candidates: unique }
      return unique
    })()
    this.inflight = pending
    try {
      return await pending
    } finally {
      if (generation === this.generation) this.inflight = undefined
    }
  }

  private refMatches(ref: ModelRef, candidate: ModelRef): boolean {
    if (ref.providerID !== candidate.providerID || ref.id !== candidate.id) return false
    return ref.variant === undefined || candidate.variant === undefined || ref.variant === candidate.variant
  }

  private withVariant(candidate: ModelCandidate, ref: ModelRef): ModelCandidate {
    if (!ref.variant || candidate.ref.variant === ref.variant) return candidate
    return { ...candidate, ref: { ...candidate.ref, variant: ref.variant } }
  }

  private async fallbackFromModel(
    ref: ModelRef,
    source: ModelCandidate["source"],
    models?: ModelInfoLike[],
  ): Promise<ModelCandidate | undefined> {
    const model = this.registry.findModel(ref, models ?? (await this.models()))
    if (!model) return undefined
    // Discovery candidates already skip unavailable providers and disabled
    // models; fallbacks must apply the same filters.
    if (model.enabled === false || model.status === "deprecated") return undefined
    if (!(await this.registry.isAvailable(model.providerID))) return undefined
    return this.detector.classify(await this.registry.candidateFromModel(model, source, ref.variant))
  }

  private async findModel(ref: ModelRef, candidates: ModelCandidate[], models: ModelInfoLike[]): Promise<ModelCandidate | undefined> {
    const exact = candidates.find((c) => this.refMatches(ref, c.ref))
    if (exact) return this.withVariant(exact, ref)
    return this.fallbackFromModel(ref, "fallback", models)
  }

  async select(request: SelectionRequest): Promise<SelectionResult> {
    if (request.refresh) this.invalidate()
    // Classify on every selection, not once per cached discovery: spend and
    // quota change between selections, so an exhausted allowance must take
    // effect immediately rather than waiting for the cache TTL.
    const all = (await this.discover(request.signal)).map((candidate) => this.detector.classify(candidate))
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
      // The orchestrator ref always matches itself; comparing it to the request
      // cannot decide approval. A paid orchestrator model must be blocked here.
      if (orchestrator.requiresApproval) {
        return {
          reason: `orchestrator model ${orchestrator.ref.providerID}/${orchestrator.ref.id} requires approval: ${orchestrator.reason}`,
          candidates: all,
        }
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

    if (mode === "custom") {
      const preference = this.customPreferencePool(eligible)
      // An unmatched preference is an explicit dead end, not permission to
      // silently route to every other candidate.
      if (preference.reason) return { reason: preference.reason, candidates: all }
      const chosen = this.rank(preference.pool, orchestrator)
      if (!chosen) {
        return {
          reason: "no eligible model available; ask the user to configure an eligible free, custom or approved paid model",
          candidates: all,
        }
      }
      return { candidate: chosen, reason: `selected ${chosen.ref.providerID}/${chosen.ref.id}: ${this.detector.explain(chosen)}`, candidates: all }
    }

    const chosen = this.rank(eligible, orchestrator)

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

  private customPreferencePool(candidates: ModelCandidate[]): { pool: ModelCandidate[]; reason?: string } {
    const policies = this.deps.config.models.providers
    const configured = Object.values(policies).some((policy) => (policy.preferredModels?.length ?? 0) > 0)
    if (!configured) return { pool: candidates }
    const preferred = candidates.filter((candidate) => {
      const names = policies[candidate.ref.providerID]?.preferredModels ?? []
      return names.includes("*") || names.includes(candidate.ref.id)
    })
    if (preferred.length === 0) {
      return { pool: [], reason: "custom mode: no eligible model matches configured preferredModels" }
    }
    return { pool: preferred }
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

  private async orchestratorCandidate(ref: ModelRef, all: ModelCandidate[]): Promise<ModelCandidate | undefined> {
    const exact = all.find((c) => this.refMatches(ref, c.ref))
    if (exact) return this.withVariant(exact, ref)
    return this.fallbackCandidate(ref)
  }

  private async fallbackCandidate(ref: ModelRef): Promise<ModelCandidate | undefined> {
    return this.fallbackFromModel(ref, "orchestrator")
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
