import type { ModelRef, PhantomConfig } from "../core/types.js"
import type { ModelCostTier } from "../routing/provider-registry.js"

export interface Pricing {
  inputPerMillion: number
  outputPerMillion: number
  source: "catalog" | "user-pricing"
}

/** Pricing from OpenCode's model catalog, overridable by the user's config. */
export class PricingRegistry {
  private catalog = new Map<string, Pricing>()

  constructor(private readonly config: PhantomConfig) {}

  update(models: ReadonlyArray<{ id: string; providerID: string; cost?: ModelCostTier[] }>): void {
    const next = new Map<string, Pricing>()
    for (const model of models) {
      const tier = model.cost?.[0]
      if (!tier) continue
      next.set(`${model.providerID}/${model.id}`, {
        inputPerMillion: tier.input,
        outputPerMillion: tier.output,
        source: "catalog",
      })
    }
    this.catalog = next
  }

  lookup(ref: ModelRef): Pricing | undefined {
    const keys = [`${ref.providerID}/${ref.id}`, `${ref.providerID}/*`, "*/*"]
    for (const key of keys) {
      const override = this.config.usage.pricingOverrides[key]
      if (override) {
        return {
          inputPerMillion: override.inputPerMillion,
          outputPerMillion: override.outputPerMillion,
          source: "user-pricing",
        }
      }
    }
    for (const key of keys) {
      const value = this.catalog.get(key)
      if (value) return value
    }
    return undefined
  }
}
