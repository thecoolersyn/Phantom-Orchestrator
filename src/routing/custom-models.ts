import type { ModelCandidate, PhantomConfig } from "../core/types.js"

export interface CustomEndpointRegistration {
  providerID: string
  baseURL: string
  apiKeyEnv?: string
  hasCredential: boolean
  models: Array<{ id: string; name: string; tools: boolean; contextWindow: number; maxOutput: number }>
}

/**
 * Reads user-defined models from configuration. Credentials are referenced by
 * environment-variable name only; their values are never copied into state.
 */
export class CustomModels {
  constructor(
    private readonly config: PhantomConfig,
    private readonly env: Record<string, string | undefined> = process.env,
  ) {}

  registrations(): CustomEndpointRegistration[] {
    if (!this.config.models.allowCustomModels) return []
    const grouped = new Map<string, CustomEndpointRegistration>()
    for (const model of this.config.models.customModels) {
      const existing =
        grouped.get(model.providerID) ?? {
          providerID: model.providerID,
          baseURL: model.baseURL ?? "",
          apiKeyEnv: model.apiKeyEnv,
          hasCredential: model.apiKeyEnv ? !!this.env[model.apiKeyEnv] : true,
          models: [],
        }
      existing.models.push({
        id: model.id,
        name: model.name ?? model.id,
        tools: model.tools ?? true,
        contextWindow: model.contextWindow ?? 128_000,
        maxOutput: model.maxOutput ?? 8_000,
      })
      if (model.baseURL && !existing.baseURL) existing.baseURL = model.baseURL
      grouped.set(model.providerID, existing)
    }
    return [...grouped.values()]
  }

  candidates(): ModelCandidate[] {
    if (!this.config.models.allowCustomModels) return []
    return this.config.models.customModels.map((model) => {
      const policy = this.config.models.providers[model.providerID]
      const paid =
        (model.inputPerMillion ?? 0) > 0 ||
        (model.outputPerMillion ?? 0) > 0 ||
        policy?.subscription === true
      const allowPaid = policy?.allowPaid === true || this.config.orchestration.requireUserApprovalForPaidModels === false
      const hasCredential = !model.apiKeyEnv || !!this.env[model.apiKeyEnv]
      return {
        ref: { providerID: model.providerID, id: model.id },
        name: model.name ?? model.id,
        source: "custom" as const,
        billing: model.billing ?? (paid ? "payg" : "custom-endpoint"),
        free: false,
        tools: model.tools ?? true,
        contextWindow: model.contextWindow ?? 128_000,
        maxOutput: model.maxOutput ?? 8_000,
        inputPerMillion: model.inputPerMillion,
        outputPerMillion: model.outputPerMillion,
        requiresApproval: !hasCredential || (paid && !allowPaid) || policy?.disabled === true,
        reason: !hasCredential
          ? "custom endpoint credential environment variable is not set"
          : paid && !allowPaid
            ? "paid custom endpoint requires approval"
            : "user-provided custom endpoint",
      }
    })
  }
}
