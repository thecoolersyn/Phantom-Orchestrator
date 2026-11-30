import type { ModelCandidate, PhantomConfig } from "../core/types.js"

interface OpenAIModelResponse {
  data?: Array<{ id?: string; owned_by?: string; context_window?: number }>
}

export interface PhantomRouterProbe {
  ok: boolean
  reason: string
  candidates: ModelCandidate[]
  endpoint: string
}

/**
 * Adapter for Phantom Router-compatible endpoints.
 *
 * Phantom Router's source was not available in the installation this plugin
 * was built against, so the adapter deliberately implements only the
 * OpenAI-compatible `/models` discovery contract and reads aliases and
 * credentials from this plugin's own configuration. It does not reimplement
 * routing, model registration, or credential storage.
 */
export class PhantomRouterAdapter {
  constructor(
    private readonly config: PhantomConfig,
    private readonly env: Record<string, string | undefined> = process.env,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get endpoint(): string {
    return this.config.models.phantomRouter.baseURL.replace(/\/$/, "")
  }

  private headers(): Record<string, string> {
    const headers = { ...this.config.models.phantomRouter.headers }
    const envName = this.config.models.phantomRouter.apiKeyEnv
    const key = envName ? this.env[envName] : undefined
    if (key) headers.Authorization = `Bearer ${key}`
    return headers
  }

  async probe(signal?: AbortSignal): Promise<PhantomRouterProbe> {
    const settings = this.config.models.phantomRouter
    if (!this.config.models.allowPhantomRouter || !settings.enabled) {
      return { ok: false, reason: "Phantom Router adapter is disabled", candidates: [], endpoint: this.endpoint }
    }
    if (!this.endpoint) {
      return { ok: false, reason: "No Phantom Router baseURL configured", candidates: [], endpoint: "" }
    }
    if (settings.apiKeyEnv && !this.env[settings.apiKeyEnv]) {
      return {
        ok: false,
        reason: `Phantom Router credential env var ${settings.apiKeyEnv} is not set`,
        candidates: [],
        endpoint: this.endpoint,
      }
    }

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), settings.timeoutMs)
    const forward = () => controller.abort()
    signal?.addEventListener("abort", forward, { once: true })
    try {
      const response = await this.fetchImpl(`${this.endpoint}${settings.modelsPath}`, {
        headers: this.headers(),
        signal: controller.signal,
      })
      if (!response.ok) {
        return { ok: false, reason: `models discovery returned HTTP ${response.status}`, candidates: [], endpoint: this.endpoint }
      }
      const payload = (await response.json()) as OpenAIModelResponse
      const models = Array.isArray(payload.data) ? payload.data : []
      const candidates = models
        .filter((model): model is { id: string; owned_by?: string; context_window?: number } => typeof model.id === "string")
        .map((model) => {
          const alias = settings.aliases[model.id]
          const providerID = model.owned_by || "phantom-router"
          const policy = this.config.models.providers[providerID]
          const paid = (policy?.allowPaid === false && policy?.subscription !== true) || policy?.subscription === true
          return {
            ref: { providerID, id: model.id },
            name: alias ?? model.id,
            source: "phantom-router" as const,
            billing: policy?.subscription ? ("subscription" as const) : paid ? ("payg" as const) : ("custom-endpoint" as const),
            free: false,
            tools: true,
            contextWindow: model.context_window ?? 128_000,
            maxOutput: 8_000,
            requiresApproval: policy?.disabled === true || (paid && policy?.allowPaid !== true),
            reason: alias ? `alias ${alias}` : "discovered from OpenAI-compatible models endpoint",
          }
        })
      return {
        ok: true,
        reason: `discovered ${candidates.length} model(s)`,
        candidates,
        endpoint: this.endpoint,
      }
    } catch (error) {
      const message = signal?.aborted ? "discovery cancelled" : error instanceof Error ? error.message : "discovery failed"
      return { ok: false, reason: message, candidates: [], endpoint: this.endpoint }
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener("abort", forward)
    }
  }
}
