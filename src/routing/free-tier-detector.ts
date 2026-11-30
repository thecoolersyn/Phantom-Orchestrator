import type { ModelCandidate, PhantomConfig } from "../core/types.js"

export type QuotaRemainingUSD = (providerID: string) => number | undefined

/**
 * Runtime free-quota sources registered by the usage tracker. Keyed by the
 * shared config object so two plugin instances with different configs can
 * never observe each other's spend.
 *
 * Wiring point: TokenTracker registers itself here in its constructor, and
 * ModelRouter's default callback reads from here. index.ts already constructs
 * the tracker and the router with the *same* config object (tracker first), so
 * production wiring works without changing the plugin entrypoint. Callers
 * that hold both references may also call `router.setQuotaRemainingUSD(...)`.
 */
const quotaSources = new WeakMap<PhantomConfig, QuotaRemainingUSD>()

export function registerQuotaSource(config: PhantomConfig, source: QuotaRemainingUSD): void {
  quotaSources.set(config, source)
}

export function readQuotaSource(config: PhantomConfig, providerID: string): number | undefined {
  return quotaSources.get(config)?.(providerID)
}

/**
 * Distinguishes free models, free quotas, subscription access, pay-as-you-go
 * access and user-provided endpoints. A missing subscription is never taken as
 * evidence that an API is free.
 */
export class FreeTierDetector {
  private quotaRemainingUSD?: QuotaRemainingUSD

  /**
   * @param quotaRemainingUSD Optional source of remaining free quota, in USD,
   * per provider. Without one a configured quota is reported but not accounted;
   * with one the remaining amount is included in the reason and an exhausted
   * quota stops being treated as approval-free.
   */
  constructor(
    private readonly config: PhantomConfig,
    quotaRemainingUSD?: QuotaRemainingUSD,
  ) {
    this.quotaRemainingUSD = quotaRemainingUSD
  }

  /** Explicit override for callers that want to wire the tracker directly. */
  setQuotaRemainingUSD(callback?: QuotaRemainingUSD): void {
    this.quotaRemainingUSD = callback
  }

  classify(candidate: ModelCandidate): ModelCandidate {
    const policy = this.config.models.providers[candidate.ref.providerID]
    if (policy?.disabled) return { ...candidate, requiresApproval: true, reason: "provider disabled by policy" }
    if (policy?.subscription) {
      return {
        ...candidate,
        billing: "subscription",
        free: false,
        // An entitlement never clears an approval requirement that predates it
        // (e.g. a custom endpoint without a credential or a paid model whose
        // provider has not opted in).
        requiresApproval: candidate.requiresApproval,
        reason: "subscription-based access (configured entitlement)",
      }
    }
    const quota = policy?.freeQuotaUSD
    if (quota !== undefined && quota > 0) {
      const remaining = this.quotaRemainingUSD?.(candidate.ref.providerID)
      const exhausted = remaining !== undefined && remaining <= 0
      const detail = remaining === undefined
        ? "configured free quota"
        : exhausted
          ? "configured free quota (exhausted)"
          : `configured free quota ($${remaining.toFixed(2)} remaining)`
      if (!exhausted && candidate.billing === "unknown") {
        // Only an unknown-cost candidate can be covered by the aggregate quota.
        // Never relabel a priced (paid) model as free or clear an unrelated
        // approval requirement on this basis.
        return {
          ...candidate,
          billing: "free-quota",
          free: true,
          requiresApproval: candidate.free ? false : candidate.requiresApproval,
          reason: detail,
        }
      }
      if (exhausted) {
        // The allowance is gone: an unknown/charged candidate that was
        // previously approval-free must now be approved explicitly. An
        // inherently free model remains free regardless of the quota.
        const inherentlyFree = candidate.billing === "free"
        return {
          ...candidate,
          free: inherentlyFree && candidate.free,
          requiresApproval: inherentlyFree ? candidate.requiresApproval : true,
          reason: `${candidate.reason || "unverified billing"}; ${detail}`,
        }
      }
      // Known paid pricing and inherently free models keep their billing and
      // approval state; the quota is only surfaced in the reason.
      return { ...candidate, reason: `${candidate.reason || "unverified billing"}; ${detail}` }
    }
    if (candidate.billing === "unknown" && candidate.source === "custom") {
      return {
        ...candidate,
        billing: "custom-endpoint",
        free: false,
        // Keep any approval requirement that came from a missing credential.
        requiresApproval: candidate.requiresApproval,
        reason: "user-provided custom endpoint",
      }
    }
    return candidate
  }

  /** Eligible means the orchestrator may select it without asking the user. */
  isEligible(candidate: ModelCandidate): boolean {
    return !candidate.requiresApproval && candidate.tools
  }

  prefersFree(candidate: ModelCandidate): boolean {
    return this.config.models.preferFreeModels && (candidate.free || candidate.billing === "free-quota")
  }

  explain(candidate: ModelCandidate): string {
    const labels: Record<ModelCandidate["billing"], string> = {
      free: "free model",
      "free-quota": "configured free quota",
      subscription: "subscription-based access",
      payg: "pay-as-you-go API",
      unknown: "unverified billing",
      "custom-endpoint": "user-provided custom endpoint",
    }
    return `${labels[candidate.billing]}${candidate.requiresApproval ? " (approval required)" : ""}`
  }
}
