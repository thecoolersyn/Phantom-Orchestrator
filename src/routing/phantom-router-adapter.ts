import type { ModelCandidate, PhantomConfig } from "../core/types.js"

interface OpenAIModelResponse {
  data?: Array<{ id?: string; owned_by?: string; context_window?: number; variant?: string }>
}

export interface PhantomRouterProbe {
  ok: boolean
  reason: string
  candidates: ModelCandidate[]
  endpoint: string
  /** Class of failure when `ok` is false, so callers can distinguish a
   *  misconfiguration from a transiently unreachable endpoint. */
  errorKind?: "disabled" | "not-configured" | "missing-credentials" | "unreachable" | "cancelled" | "other"
}

const CONNECTION_REFUSED = /econnrefused|connection refused/i
const DNS_FAILURE = /enotfound|eai_again|could not be resolved|getaddrinfo/i
const TIMEOUT_OR_RESET = /etimedout|econnreset|timed out|connection reset/i

function classifyConnectionError(error: unknown): { kind: "unreachable" | "dns" | "timeout" | "other"; message: string } {
  if (!(error instanceof Error)) return { kind: "other", message: "discovery failed" }
  const code = (error as NodeJS.ErrnoException & { code?: string }).code
  const message = error.message
  if (code === "ECONNREFUSED" || CONNECTION_REFUSED.test(message)) {
    return { kind: "unreachable", message: "connection refused" }
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || DNS_FAILURE.test(message)) {
    return { kind: "dns", message: "host could not be resolved" }
  }
  if (code === "ETIMEDOUT" || code === "ECONNRESET" || TIMEOUT_OR_RESET.test(message)) {
    return { kind: "timeout", message: "request timed out or connection was reset" }
  }
  return { kind: "other", message: message.trim() || "discovery failed" }
}

/**
 * Provider ID owned by this plugin. A remote `owned_by` value is untrusted:
 * letting it select a local provider policy would let the endpoint opt itself
 * into `subscription`/`allowPaid` and become approval-free. Only this fixed ID
 * (or an explicit config entry keyed by it) is consulted for policy.
 */
export const PHANTOM_ROUTER_PROVIDER_ID = "phantom-router"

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
      return { ok: false, reason: "Phantom Router adapter is disabled", candidates: [], endpoint: this.endpoint, errorKind: "disabled" }
    }
    if (!this.endpoint) {
      return { ok: false, reason: "No Phantom Router baseURL configured", candidates: [], endpoint: "", errorKind: "not-configured" }
    }
    if (settings.apiKeyEnv && !this.env[settings.apiKeyEnv]) {
      return {
        ok: false,
        reason: `Phantom Router credential env var ${settings.apiKeyEnv} is not set`,
        candidates: [],
        endpoint: this.endpoint,
        errorKind: "missing-credentials",
      }
    }

    const controller = new AbortController()
    // An already-aborted caller signal will never dispatch an "abort" event,
    // so abort the internal controller eagerly and skip the fetch entirely.
    if (signal?.aborted) controller.abort()
    const timeout = setTimeout(() => controller.abort(), settings.timeoutMs)
    const forward = () => controller.abort()
    signal?.addEventListener("abort", forward, { once: true })
    try {
      if (controller.signal.aborted) {
        return { ok: false, reason: "discovery cancelled", candidates: [], endpoint: this.endpoint, errorKind: "cancelled" }
      }
      const response = await this.fetchImpl(`${this.endpoint}${settings.modelsPath}`, {
        headers: this.headers(),
        signal: controller.signal,
      })
      if (!response.ok) {
        return { ok: false, reason: `models discovery returned HTTP ${response.status}`, candidates: [], endpoint: this.endpoint, errorKind: "other" }
      }
      const payload = (await response.json()) as OpenAIModelResponse
      const models = Array.isArray(payload.data) ? payload.data : []
      // Local-only policy: never derived from the remote `owned_by` field.
      const policy = this.config.models.providers[PHANTOM_ROUTER_PROVIDER_ID]
      const subscription = policy?.subscription === true
      const disabled = policy?.disabled === true
      const allowPaid =
        policy?.allowPaid === true || this.config.orchestration.requireUserApprovalForPaidModels === false
      // Models discovered here carry no pricing. Treat them as unknown-cost
      // (not free) and require approval unless the user explicitly allowed
      // paid models, granted a subscription entitlement, or disabled the
      // provider (disabled models always require approval).
      const requiresApproval = disabled || (!subscription && !allowPaid)
      const candidates = models
        .filter(
          (model): model is { id: string; owned_by?: string; context_window?: number; variant?: string } =>
            typeof model.id === "string",
        )
        .map((model) => {
          const alias = settings.aliases[model.id]
          return {
            ref: { providerID: PHANTOM_ROUTER_PROVIDER_ID, id: model.id, variant: model.variant },
            name: alias ?? model.id,
            source: "phantom-router" as const,
            billing: subscription ? ("subscription" as const) : ("unknown" as const),
            free: false,
            tools: true,
            contextWindow: model.context_window ?? 128_000,
            maxOutput: 8_000,
            requiresApproval,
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
      if (signal?.aborted) {
        return { ok: false, reason: "discovery cancelled", candidates: [], endpoint: this.endpoint, errorKind: "cancelled" }
      }
      const classified = classifyConnectionError(error)
      const hint =
        classified.kind === "unreachable"
          ? `Is the service running at ${this.endpoint}?`
          : classified.kind === "dns"
            ? "Check the baseURL in your Phantom Router configuration."
            : classified.kind === "timeout"
              ? `Try increasing models.phantomRouter.timeoutMs (currently ${settings.timeoutMs}ms).`
              : ""
      return {
        ok: false,
        reason: `phantom router at ${this.endpoint} is not reachable: ${classified.message}${hint ? ` ${hint}` : ""}`.replace(/\s+/g, " ").trim(),
        candidates: [],
        endpoint: this.endpoint,
        errorKind: "unreachable",
      }
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener("abort", forward)
    }
  }
}
