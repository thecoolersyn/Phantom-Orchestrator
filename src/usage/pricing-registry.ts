import type { ModelRef, PhantomConfig } from "../core/types.js"
import { maxCostRates, type ModelCostTier } from "../routing/provider-registry.js"

export interface Pricing {
  inputPerMillion: number
  outputPerMillion: number
  /** OpenCode catalog cache rates (per million tokens); absent means use the Anthropic ratio fallback. */
  cacheReadPerMillion?: number
  cacheWritePerMillion?: number
  source: "catalog" | "user-pricing"
}

function rate(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * Read cache rates from an override without depending on the declared config
 * type. The validator may strip these unknown fields, and different config
 * versions use different spellings; all common shapes are accepted and bad
 * values are ignored (the calculator's ratio fallback then applies).
 */
function cacheRates(override: Record<string, unknown>): { read?: number; write?: number } {
  const nested =
    override.cache && typeof override.cache === "object" && !Array.isArray(override.cache)
      ? (override.cache as Record<string, unknown>)
      : undefined
  const read =
    rate(override.cacheReadPerMillion) ??
    rate(override.cacheRead) ??
    (nested ? rate(nested.read) ?? rate(nested.readPerMillion) : undefined)
  const write =
    rate(override.cacheWritePerMillion) ??
    rate(override.cacheWrite) ??
    (nested ? rate(nested.write) ?? rate(nested.writePerMillion) : undefined)
  return { read, write }
}

/** Pricing from OpenCode's model catalog, overridable by the user's config. */
export class PricingRegistry {
  private catalog = new Map<string, Pricing>()

  constructor(private readonly config: PhantomConfig) {}

  update(models: ReadonlyArray<{ id: string; providerID: string; cost?: ModelCostTier[] }>): void {
    const next = new Map<string, Pricing>()
    for (const model of models) {
      const tiers = model.cost ?? []
      if (tiers.length === 0) continue
      // Mirror ProviderRegistry's max-across-cost-tiers rule so pricing and
      // free detection cannot disagree, and retain cache rates from any tier.
      const rates = maxCostRates(tiers)
      next.set(`${model.providerID}/${model.id}`, {
        inputPerMillion: rates.input,
        outputPerMillion: rates.output,
        cacheReadPerMillion: rates.cacheRead,
        cacheWritePerMillion: rates.cacheWrite,
        source: "catalog",
      })
    }
    this.catalog = next
  }

  lookup(ref: ModelRef): Pricing | undefined {
    const keys = [`${ref.providerID}/${ref.id}`, `${ref.providerID}/*`, "*/*"]
    for (const key of keys) {
      const raw: unknown = (this.config.usage.pricingOverrides as Record<string, unknown> | undefined)?.[key]
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
      const override = raw as Record<string, unknown>
      const input = rate(override.inputPerMillion)
      const output = rate(override.outputPerMillion)
      if (input === undefined || output === undefined) continue
      const cache = cacheRates(override)
      return {
        inputPerMillion: input,
        outputPerMillion: output,
        cacheReadPerMillion: cache.read,
        cacheWritePerMillion: cache.write,
        source: "user-pricing",
      }
    }
    for (const key of keys) {
      const value = this.catalog.get(key)
      if (value) return value
    }
    return undefined
  }
}
