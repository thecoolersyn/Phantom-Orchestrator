import type { ModelCandidate, PhantomConfig } from "../core/types.js"

/**
 * Distinguishes free models, free quotas, subscription access, pay-as-you-go
 * access and user-provided endpoints. A missing subscription is never taken as
 * evidence that an API is free.
 */
export class FreeTierDetector {
  constructor(private readonly config: PhantomConfig) {}

  classify(candidate: ModelCandidate): ModelCandidate {
    const policy = this.config.models.providers[candidate.ref.providerID]
    if (policy?.disabled) return { ...candidate, requiresApproval: true, reason: "provider disabled by policy" }
    if (policy?.subscription) {
      return {
        ...candidate,
        billing: "subscription",
        free: false,
        requiresApproval: false,
        reason: "subscription-based access (configured entitlement)",
      }
    }
    if (policy?.freeQuotaUSD !== undefined && policy.freeQuotaUSD > 0) {
      return { ...candidate, billing: "free-quota", free: true, requiresApproval: false, reason: "configured free quota" }
    }
    if (candidate.billing === "unknown" && candidate.source === "custom") {
      return { ...candidate, billing: "custom-endpoint", free: false, requiresApproval: false, reason: "user-provided custom endpoint" }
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
