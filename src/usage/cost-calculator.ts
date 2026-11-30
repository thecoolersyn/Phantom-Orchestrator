import type { ModelRef, PhantomConfig } from "../core/types.js"
import { PricingRegistry } from "./pricing-registry.js"

export interface TokenLike {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
}

export interface CostEstimate {
  usd: number
  source: "provider" | "catalog" | "user-pricing" | "unknown"
  estimated: boolean
}

export class CostCalculator {
  private readonly pricing: PricingRegistry

  constructor(config: PhantomConfig) {
    this.pricing = new PricingRegistry(config)
    this.updateCatalog([])
  }

  get registry(): PricingRegistry {
    return this.pricing
  }

  updateCatalog(models: ReadonlyArray<{ id: string; providerID: string; cost?: { input: number; output: number }[] }>): void {
    this.pricing.update(models)
  }

  /** Provider-reported cost always wins; estimates are labeled as estimates. */
  calculate(ref: ModelRef | undefined, tokens: TokenLike, reportedCost?: number, config?: PhantomConfig): CostEstimate {
    if (typeof reportedCost === "number" && Number.isFinite(reportedCost)) {
      return { usd: reportedCost, source: "provider", estimated: false }
    }
    if (!ref || !config?.usage.trackEstimatedCost) {
      return { usd: 0, source: "unknown", estimated: true }
    }
    const pricing = this.pricing.lookup(ref)
    if (!pricing) return { usd: 0, source: "unknown", estimated: true }
    const input = Math.max(0, tokens.input - (tokens.cacheRead ?? 0))
    const usd =
      (input * pricing.inputPerMillion +
        tokens.output * pricing.outputPerMillion +
        (tokens.cacheRead ?? 0) * pricing.inputPerMillion * 0.1 +
        (tokens.cacheWrite ?? 0) * pricing.inputPerMillion * 1.25) /
      1_000_000
    return { usd, source: pricing.source, estimated: true }
  }

  format(estimate: CostEstimate): string {
    const value = estimate.usd < 0.01 && estimate.usd > 0 ? estimate.usd.toFixed(6) : estimate.usd.toFixed(4)
    return `${estimate.estimated ? "~$" : "$"}${value}`
  }
}
