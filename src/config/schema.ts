import type { BillingKind, PhantomConfig, ProviderPolicy } from "../core/types.js"
import { isSecretKeyName, redact } from "../utils/redact.js"

export const CONFIG_VERSION = 1

/** A config written by a newer build must never be downgraded or rewritten. */
export function isFutureConfigVersion(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > CONFIG_VERSION
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Fresh object/array at every level so validation can never mutate the defaults. */
function deepClone<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => deepClone(item)) as T
  if (isPlainObject(value)) {
    const copy: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) copy[key] = deepClone(child)
    return copy as T
  }
  return value
}

/**
 * Drop overrides whose shape contradicts the schema (a section must be an
 * object, a list must be an array) so validation falls back to defaults
 * instead of writing properties onto a string/array. Unknown keys survive.
 */
function sanitizeInput(raw: unknown, template: unknown, path: string, warnings: string[]): unknown {
  if (Array.isArray(template)) {
    if (raw === undefined || raw === null) return raw
    if (!Array.isArray(raw)) {
      warnings.push(`${path} must be an array; using defaults`)
      return undefined
    }
    return raw.map((item, index) => sanitizeInput(item, template[0], `${path}[${index}]`, warnings))
  }
  if (!isPlainObject(template)) return deepClone(raw)
  if (raw === undefined || raw === null) return raw
  if (!isPlainObject(raw)) {
    warnings.push(`${path} must be an object; using defaults`)
    return undefined
  }
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    result[key] = key in template
      ? sanitizeInput(value, (template as Record<string, unknown>)[key], path ? `${path}.${key}` : key, warnings)
      : deepClone(value)
  }
  return result
}

function asSection(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {}
}

export const DEFAULT_CONFIG: PhantomConfig = {
  version: CONFIG_VERSION,
  enabled: true,
  orchestration: {
    mode: "automatic",
    maxWorkers: 25,
    parallelExecution: true,
    allowDynamicWorkers: true,
    requireUserApprovalForPaidModels: true,
    maxRetries: 1,
    workerAgent: "phantom.worker",
    maxRetainedWorkers: 200,
  },
  models: {
    routingMode: "automatic",
    preferFreeModels: true,
    allowCustomModels: true,
    allowPhantomRouter: true,
    fallbackToOrchestrator: true,
    phantomRouter: {
      enabled: false,
      baseURL: "",
      apiKeyEnv: "",
      modelsPath: "/models",
      timeoutMs: 5000,
      aliases: {},
      headers: {},
    },
    customModels: [],
    providers: {},
  },
  usage: {
    tracking: true,
    trackPerAgent: true,
    trackPerProvider: true,
    trackEstimatedCost: true,
    maxTaskCost: null,
    maxWorkerTokens: null,
    maxConcurrentWorkers: null,
    dailyCostLimit: null,
    monthlyCostLimit: null,
    pricingOverrides: {},
  },
  dashboard: {
    enabled: true,
    liveActivity: true,
    showTokenUsage: true,
    showCost: true,
    maxActivityEntries: 500,
    historyDays: 30,
  },
  storage: {
    directory: undefined,
    file: "phantom-orchestrator.jsonl",
  },
  security: {
    redactSecrets: true,
    shareContextOnlyWhenRequested: true,
    allowDestructiveTools: false,
  },
  communication: {
    enabled: true,
    maxMessagesPerTask: 500,
    maxMessageChars: 8000,
    rateLimitPerMinute: 30,
    maxThreadDepth: 12,
    deliveryRetries: 3,
    deliveryTimeoutMs: 3000,
    maxCollaborationDepth: 4,
  },
}

/** Deep merge plain objects; arrays and scalars from the override win. */
function merge<T>(base: T, override: unknown): T {
  if (override === undefined || override === null) return base
  if (Array.isArray(base) || Array.isArray(override) || typeof base !== "object" || typeof override !== "object") {
    return override as T
  }
  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  for (const [key, value] of Object.entries(override as Record<string, unknown>)) {
    result[key] = key in result ? merge(result[key], value) : value
  }
  return result as T
}

export interface ConfigValidation {
  config: PhantomConfig
  warnings: string[]
}

const ROUTING_MODES = new Set(["follow", "automatic", "custom", "manual"])
const BILLING_KINDS = new Set(["free", "subscription", "payg", "free-quota", "unknown", "custom-endpoint"])

function num(value: unknown, name: string, warnings: string[], min = 0): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    warnings.push(`${name} must be a finite number >= ${min}; using default`)
    return undefined
  }
  return value
}

function bool(value: unknown, name: string, warnings: string[]): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "boolean") {
    warnings.push(`${name} must be a boolean; using default`)
    return undefined
  }
  return value
}

// BUG-005: invalid known values must fall back to defaults, not be retained
// from a pre-validation merge. These helpers assign `num ?? default`.
// `null`/`undefined` (absent) also resolve to the provided default.

/** Read a numeric known key, resetting invalid/absent values to `fallback`. */
function numOr(value: unknown, name: string, warnings: string[], fallback: number, min = 0): number {
  return num(value, name, warnings, min) ?? fallback
}

/** Read a boolean known key, resetting invalid/absent values to `fallback`. */
function boolOr(value: unknown, name: string, warnings: string[], fallback: boolean): boolean {
  return bool(value, name, warnings) ?? fallback
}

/**
 * Validate and normalize user configuration. Unknown keys are preserved so
 * future settings survive a round trip, but invalid known values fall back.
 */
export function validateConfig(input: unknown): ConfigValidation {
  const warnings: string[] = []
  const sanitized = sanitizeInput(input, DEFAULT_CONFIG, "", warnings)
  const raw = asSection(sanitized)
  const config = merge(deepClone(DEFAULT_CONFIG), raw)

  const version = num(raw.version, "version", warnings, 0)
  config.version = version === undefined ? CONFIG_VERSION : Math.floor(version)
  if (isFutureConfigVersion(config.version)) {
    warnings.push(
      `config version ${config.version} is newer than supported version ${CONFIG_VERSION}; preserving it for forward compatibility`,
    )
  }

  const orch = asSection(raw.orchestration)
  const orchMode = orch.mode
  if (orchMode !== undefined && !new Set(["automatic", "manual"]).has(String(orchMode))) {
    warnings.push("orchestration.mode must be automatic or manual; using automatic")
    config.orchestration.mode = "automatic"
  }
  const maxWorkers = num(orch.maxWorkers, "orchestration.maxWorkers", warnings, 1)
  config.orchestration.maxWorkers = Math.floor(maxWorkers ?? DEFAULT_CONFIG.orchestration.maxWorkers)
  const maxRetries = num(orch.maxRetries, "orchestration.maxRetries", warnings, 0)
  config.orchestration.maxRetries = Math.floor(maxRetries ?? DEFAULT_CONFIG.orchestration.maxRetries)
  const maxRetained = num(orch.maxRetainedWorkers, "orchestration.maxRetainedWorkers", warnings, 1)
  config.orchestration.maxRetainedWorkers = Math.floor(maxRetained ?? DEFAULT_CONFIG.orchestration.maxRetainedWorkers)
  for (const key of ["parallelExecution", "allowDynamicWorkers", "requireUserApprovalForPaidModels"] as const) {
    config.orchestration[key] = boolOr(orch[key], `orchestration.${key}`, warnings, DEFAULT_CONFIG.orchestration[key])
  }
  if (typeof orch.workerAgent === "string" && orch.workerAgent) config.orchestration.workerAgent = orch.workerAgent

  const models = asSection(raw.models)
  const routingMode = models.routingMode
  if (routingMode !== undefined && !ROUTING_MODES.has(String(routingMode))) {
    warnings.push("models.routingMode is invalid; using automatic")
    config.models.routingMode = "automatic"
  }
  for (const key of ["preferFreeModels", "allowCustomModels", "allowPhantomRouter", "fallbackToOrchestrator"] as const) {
    config.models[key] = boolOr(models[key], `models.${key}`, warnings, DEFAULT_CONFIG.models[key])
  }

  const router = asSection(models.phantomRouter)
  if (typeof router.baseURL === "string") config.models.phantomRouter.baseURL = router.baseURL
  if (typeof router.apiKeyEnv === "string") config.models.phantomRouter.apiKeyEnv = router.apiKeyEnv
  if (router.modelsPath !== undefined) {
    if (typeof router.modelsPath === "string" && router.modelsPath.startsWith("/") && router.modelsPath.length > 1) {
      config.models.phantomRouter.modelsPath = router.modelsPath
    } else {
      // BUG-005: invalid modelsPath falls back to default, not retained.
      warnings.push("models.phantomRouter.modelsPath must be a string starting with /; using default")
      config.models.phantomRouter.modelsPath = DEFAULT_CONFIG.models.phantomRouter.modelsPath
    }
  }
  const timeout = num(router.timeoutMs, "models.phantomRouter.timeoutMs", warnings, 100)
  config.models.phantomRouter.timeoutMs = timeout ?? DEFAULT_CONFIG.models.phantomRouter.timeoutMs
  config.models.phantomRouter.enabled = boolOr(router.enabled, "models.phantomRouter.enabled", warnings, DEFAULT_CONFIG.models.phantomRouter.enabled)
  if (router.aliases && typeof router.aliases === "object" && !Array.isArray(router.aliases)) {
    config.models.phantomRouter.aliases = Object.fromEntries(
      Object.entries(router.aliases as Record<string, unknown>).filter(([, v]) => typeof v === "string"),
    ) as Record<string, string>
  }
  if (router.headers && typeof router.headers === "object" && !Array.isArray(router.headers)) {
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(router.headers as Record<string, unknown>)) {
      if (typeof value !== "string") continue
      if (isSecretKeyName(key)) {
        warnings.push(`models.phantomRouter.headers.${key} looks like a secret header; use apiKeyEnv instead`)
        headers[key] = "[redacted]"
        continue
      }
      headers[key] = redact(value)
    }
    config.models.phantomRouter.headers = headers
  }

  if (Array.isArray(models.customModels)) {
    config.models.customModels = models.customModels
      .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
      .map((m, index) => {
        if (typeof m.providerID !== "string" || typeof m.id !== "string") {
          warnings.push(`models.customModels[${index}] needs providerID and id; skipped`)
          return null
        }
        const billing: BillingKind =
          typeof m.billing === "string" && BILLING_KINDS.has(m.billing) ? (m.billing as BillingKind) : "custom-endpoint"
        return {
          providerID: m.providerID,
          id: m.id,
          name: typeof m.name === "string" ? m.name : undefined,
          baseURL: typeof m.baseURL === "string" ? m.baseURL : undefined,
          apiKeyEnv: typeof m.apiKeyEnv === "string" ? m.apiKeyEnv : undefined,
          tools: m.tools === undefined ? true : m.tools === true,
          contextWindow: num(m.contextWindow, `customModels.${m.id}.contextWindow`, warnings, 1),
          maxOutput: num(m.maxOutput, `customModels.${m.id}.maxOutput`, warnings, 1),
          inputPerMillion: num(m.inputPerMillion, `customModels.${m.id}.inputPerMillion`, warnings, 0),
          outputPerMillion: num(m.outputPerMillion, `customModels.${m.id}.outputPerMillion`, warnings, 0),
          billing,
        }
      })
      .filter((m): m is NonNullable<typeof m> => m !== null)
  }

  if (models.providers && typeof models.providers === "object" && !Array.isArray(models.providers)) {
    const policies: Record<string, ProviderPolicy> = {}
    for (const [providerID, rawPolicy] of Object.entries(models.providers as Record<string, unknown>)) {
      if (!rawPolicy || typeof rawPolicy !== "object" || Array.isArray(rawPolicy)) continue
      const policy = rawPolicy as Record<string, unknown>
      policies[providerID] = {
        allowPaid: policy.allowPaid === true,
        subscription: policy.subscription === true,
        freeQuotaUSD: num(policy.freeQuotaUSD, `providers.${providerID}.freeQuotaUSD`, warnings, 0),
        preferredModels: Array.isArray(policy.preferredModels)
          ? policy.preferredModels.filter((x): x is string => typeof x === "string")
          : undefined,
        disabled: policy.disabled === true,
      }
    }
    config.models.providers = policies
  }

  const usage = asSection(raw.usage)
  for (const key of ["tracking", "trackPerAgent", "trackPerProvider", "trackEstimatedCost"] as const) {
    config.usage[key] = boolOr(usage[key], `usage.${key}`, warnings, DEFAULT_CONFIG.usage[key])
  }
  for (const key of [
    "maxTaskCost",
    "maxWorkerTokens",
    "maxConcurrentWorkers",
    "dailyCostLimit",
    "monthlyCostLimit",
  ] as const) {
    if (usage[key] === null || usage[key] === undefined) {
      config.usage[key] = null
    } else {
      const value = num(usage[key], `usage.${key}`, warnings, key === "maxConcurrentWorkers" ? 1 : 0)
      config.usage[key] =
        value === undefined ? null : key === "maxConcurrentWorkers" ? Math.floor(value) : value
    }
  }
  if (usage.pricingOverrides && typeof usage.pricingOverrides === "object" && !Array.isArray(usage.pricingOverrides)) {
    const overrides: Record<
      string,
      { inputPerMillion: number; outputPerMillion: number; cacheReadPerMillion?: number; cacheWritePerMillion?: number }
    > = {}
    for (const [key, value] of Object.entries(usage.pricingOverrides as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue
      const v = value as Record<string, unknown>
      const input = num(v.inputPerMillion, `pricingOverrides.${key}.inputPerMillion`, warnings, 0)
      const output = num(v.outputPerMillion, `pricingOverrides.${key}.outputPerMillion`, warnings, 0)
      if (input === undefined || output === undefined) continue
      const cacheRead = num(v.cacheReadPerMillion, `pricingOverrides.${key}.cacheReadPerMillion`, warnings, 0)
      const cacheWrite = num(v.cacheWritePerMillion, `pricingOverrides.${key}.cacheWritePerMillion`, warnings, 0)
      overrides[key] = {
        inputPerMillion: input,
        outputPerMillion: output,
        ...(cacheRead !== undefined && { cacheReadPerMillion: cacheRead }),
        ...(cacheWrite !== undefined && { cacheWritePerMillion: cacheWrite }),
      }
    }
    config.usage.pricingOverrides = overrides
  }

  const dashboard = asSection(raw.dashboard)
  for (const key of ["enabled", "liveActivity", "showTokenUsage", "showCost"] as const) {
    config.dashboard[key] = boolOr(dashboard[key], `dashboard.${key}`, warnings, DEFAULT_CONFIG.dashboard[key])
  }
  const maxActivity = num(dashboard.maxActivityEntries, "dashboard.maxActivityEntries", warnings, 1)
  config.dashboard.maxActivityEntries = Math.floor(maxActivity ?? DEFAULT_CONFIG.dashboard.maxActivityEntries)
  const historyDays = num(dashboard.historyDays, "dashboard.historyDays", warnings, 1)
  config.dashboard.historyDays = Math.floor(historyDays ?? DEFAULT_CONFIG.dashboard.historyDays)

  const storage = asSection(raw.storage)
  if (typeof storage.directory === "string" && storage.directory) config.storage.directory = storage.directory
  if (typeof storage.file === "string" && storage.file) config.storage.file = storage.file

  const security = asSection(raw.security)
  for (const key of ["redactSecrets", "shareContextOnlyWhenRequested", "allowDestructiveTools"] as const) {
    config.security[key] = boolOr(security[key], `security.${key}`, warnings, DEFAULT_CONFIG.security[key])
  }

  const communication = asSection(raw.communication)
  for (const key of ["enabled"] as const) {
    config.communication[key] = boolOr(communication[key], `communication.${key}`, warnings, DEFAULT_CONFIG.communication[key])
  }
  for (const key of [
    "maxMessagesPerTask",
    "maxMessageChars",
    "rateLimitPerMinute",
    "maxThreadDepth",
    "deliveryTimeoutMs",
    "maxCollaborationDepth",
  ] as const) {
    // BUG-005: invalid known values fall back to defaults, not retained.
    config.communication[key] = Math.floor(numOr(communication[key], `communication.${key}`, warnings, DEFAULT_CONFIG.communication[key], 1))
  }
  // deliveryRetries allows 0 (no retry); invalid values fall back to default. (BUG-005)
  config.communication.deliveryRetries = Math.floor(
    numOr(communication.deliveryRetries, "communication.deliveryRetries", warnings, DEFAULT_CONFIG.communication.deliveryRetries, 0),
  )

  const maxConcurrent = config.usage.maxConcurrentWorkers ?? config.orchestration.maxWorkers
  if (config.orchestration.maxWorkers !== maxConcurrent) {
    config.orchestration.maxWorkers = Math.min(config.orchestration.maxWorkers, maxConcurrent)
  }

  return { config, warnings }
}

/** Migrate older persisted config shapes without losing user settings. */
export function migrateConfig(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw
  const input = raw as Record<string, unknown>
  let migrated = input
  if (typeof input.version !== "number" || input.version < 1) {
    // v0 used a flat layout.
    const legacy = input as Record<string, unknown>
    migrated = {
      ...legacy,
      version: 1,
      enabled: legacy.enabled,
      orchestration: legacy.orchestration ?? {
        mode: legacy.mode,
        maxWorkers: legacy.maxWorkers,
        requireUserApprovalForPaidModels: legacy.requireUserApprovalForPaidModels,
      },
      models: legacy.models ?? { routingMode: legacy.routingMode, preferFreeModels: legacy.preferFreeModels },
      usage: legacy.usage,
      dashboard: legacy.dashboard,
    }
  }
  return migrated
}
