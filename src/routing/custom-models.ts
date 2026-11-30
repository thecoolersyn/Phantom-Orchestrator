import type { CustomModelConfig, ModelCandidate, PhantomConfig } from "../core/types.js"

export interface CustomEndpointRegistration {
  providerID: string
  baseURL: string
  apiKeyEnv?: string
  hasCredential: boolean
  models: Array<{ id: string; name: string; tools: boolean; contextWindow: number; maxOutput: number }>
}

interface CustomGroup {
  registration: CustomEndpointRegistration
  /** Config entries that actually passed validation (conflicts are excluded). */
  configs: CustomModelConfig[]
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

  /**
   * Single source of truth for provider grouping and conflict rejection.
   * Both registrations() (OpenCode provider registration) and candidates()
   * (routing) derive from this so a rejected model cannot become selectable.
   */
  private groups(): CustomGroup[] {
    if (!this.config.models.allowCustomModels) return []
    const grouped = new Map<string, CustomGroup>()
    const identity = new Map<string, { baseURL: string; apiKeyEnv?: string }>()
    for (const model of this.config.models.customModels) {
      const baseURL = model.baseURL?.replace(/\/$/, "") ?? ""
      const apiKeyEnv = model.apiKeyEnv
      const existing = grouped.get(model.providerID)
      if (existing) {
        const current = identity.get(model.providerID)!
        // One OpenCode provider registration cannot carry two different
        // credentials or base URLs. Reject conflicting declarations instead of
        // silently registering every model with the first model's credential.
        const baseURLConflict = !!baseURL && !!current.baseURL && baseURL !== current.baseURL
        const keyConflict = !!apiKeyEnv && !!current.apiKeyEnv && apiKeyEnv !== current.apiKeyEnv
        if (baseURLConflict || keyConflict) {
          console.warn(
            `[phantom-orchestrator] custom model ${model.providerID}/${model.id} declares a conflicting ` +
              `apiKeyEnv/baseURL (${apiKeyEnv ?? "none"}/${baseURL || "default"} vs ` +
              `${current.apiKeyEnv ?? "none"}/${current.baseURL || "default"}); ignoring it`,
          )
          continue
        }
        // Unspecified values inherit the group's values.
        if (!current.baseURL && baseURL) {
          current.baseURL = baseURL
          existing.registration.baseURL = baseURL
        }
        if (!current.apiKeyEnv && apiKeyEnv) {
          current.apiKeyEnv = apiKeyEnv
          existing.registration.apiKeyEnv = apiKeyEnv
          existing.registration.hasCredential = !!this.env[apiKeyEnv]
        }
      } else {
        const registration: CustomEndpointRegistration = {
          providerID: model.providerID,
          baseURL,
          apiKeyEnv,
          hasCredential: apiKeyEnv ? !!this.env[apiKeyEnv] : true,
          models: [],
        }
        grouped.set(model.providerID, { registration, configs: [] })
        identity.set(model.providerID, { baseURL, apiKeyEnv })
      }
      const group = grouped.get(model.providerID)!
      group.configs.push(model)
      group.registration.models.push({
        id: model.id,
        name: model.name ?? model.id,
        tools: model.tools ?? true,
        contextWindow: model.contextWindow ?? 128_000,
        maxOutput: model.maxOutput ?? 8_000,
      })
    }
    return [...grouped.values()]
  }

  registrations(): CustomEndpointRegistration[] {
    return this.groups().map((group) => group.registration)
  }

  candidates(): ModelCandidate[] {
    return this.groups().flatMap((group) =>
      group.configs.map((model) => {
        const policy = this.config.models.providers[model.providerID]
        const paid =
          (model.inputPerMillion ?? 0) > 0 ||
          (model.outputPerMillion ?? 0) > 0 ||
          policy?.subscription === true
        const allowPaid = policy?.allowPaid === true || this.config.orchestration.requireUserApprovalForPaidModels === false
        // Use the group's resolved credential: a model without its own
        // apiKeyEnv inherits the provider endpoint's credential (or lack of it).
        const hasCredential = group.registration.hasCredential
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
      }),
    )
  }
}
