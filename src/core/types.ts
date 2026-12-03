/**
 * Shared domain types for Phantom Orchestrator.
 *
 * These types intentionally avoid SDK branded types so the plugin's internal
 * state can be serialized to its own JSON/JSONL store and sent over RPC.
 */

import type {
  CommunicationConfig,
  CommunicationSnapshot,
} from "../communication/types.js"

export type { CommunicationConfig, CommunicationSnapshot } from "../communication/types.js"

export type RoutingMode = "follow" | "automatic" | "custom" | "manual"

export type OrchestratorMode = "automatic" | "manual" | "normal"

export interface InterventionResult {
  workerID: string
  status: string
  message: string
}

export type WorkerStatus =
  | "queued"
  | "initializing"
  | "running"
  | "waiting-for-tool"
  | "waiting-for-orchestrator"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled"

export type ModelSource = "orchestrator" | "opencode" | "custom" | "phantom-router" | "fallback"

export type BillingKind = "free" | "subscription" | "payg" | "free-quota" | "unknown" | "custom-endpoint"

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

export interface ModelCandidate {
  ref: ModelRef
  name: string
  source: ModelSource
  billing: BillingKind
  free: boolean
  tools: boolean
  contextWindow: number
  maxOutput: number
  /** USD per million tokens, when known. Undefined means unknown, not free. */
  inputPerMillion?: number
  outputPerMillion?: number
  /** True when selecting this model needs explicit user permission. */
  requiresApproval: boolean
  /** Human-readable reason used in activity entries; never contains credentials. */
  reason: string
}

export interface UsageRecord {
  id: string
  timestamp: number
  workerID?: string
  sessionID: string
  taskID?: string
  requestID?: string
  providerID?: string
  modelID?: string
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
  /** OpenCode-reported cost in USD when available. */
  reportedCost?: number
  /** Plugin-estimated cost in USD. */
  estimatedCost?: number
  costSource: "provider" | "catalog" | "user-pricing" | "unknown"
  estimated: boolean
  kind: "step" | "session-total"
}

export interface UsageTotals {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
  reportedCost: number
  estimatedCost: number
  requests: number
}

export type ActivityKind =
  | "worker.created"
  | "task.assigned"
  | "model.selected"
  | "model.changed"
  | "worker.started"
  | "worker.paused"
  | "worker.resumed"
  | "tool.invoked"
  | "tool.finished"
  | "file.read"
  | "file.modified"
  | "worker.waiting"
  | "worker.completed"
  | "worker.failed"
  | "worker.cancelled"
  | "results.returned"
  | "budget.warning"
  | "budget.blocked"
  | "conflict.detected"
  | "message.sent"
  | "collaboration.message"
  | "collaboration.disagreement"
  | "collaboration.finding"
  | "collaboration.file"
  | "orchestration.info"

export interface ActivityEvent {
  id: string
  timestamp: number
  kind: ActivityKind
  workerID?: string
  taskID?: string
  sessionID?: string
  model?: ModelRef
  message: string
  /** Sanitized, size-limited observable detail. Never chain-of-thought. */
  detail?: string
}

export interface FileClaim {
  path: string
  mode: "read" | "write"
}

export interface WorkerTask {
  taskID: string
  workerID: string
  title: string
  description: string
  context?: string
  model: ModelRef
  modelSource: ModelSource
  provider: string
  priority: number
  status: WorkerStatus
  sessionID?: string
  parentSessionID?: string
  dependsOn: string[]
  files: FileClaim[]
  tokenBudget?: number
  retries: number
  maxRetries: number
  attempt: number
  createdAt: number
  startedAt?: number
  completedAt?: number
  error?: string
  result?: string
  progress: number
  resultReturned: boolean
}

export interface WorkerSummary {
  workerID: string
  taskID: string
  title: string
  task: string
  model: string
  provider: string
  status: WorkerStatus
  progress: number
  input: number
  output: number
  total: number
  cost: number
  costEstimated: boolean
  durationMs: number
  dependsOn: string[]
  files: string[]
  error?: string
}

export interface WorkerDetail extends WorkerSummary {
  description: string
  context?: string
  sessionID?: string
  modelSource: ModelSource
  priority: number
  tokenBudget?: number
  attempt: number
  maxRetries: number
  createdAt: number
  startedAt?: number
  completedAt?: number
  result?: string
  activity: ActivityEvent[]
  usage: UsageRecord[]
  tools: ToolExecutionSummary[]
}

export interface ToolExecutionSummary {
  timestamp: number
  tool: string
  status: "started" | "completed" | "error"
  file?: string
}

export interface BudgetState {
  blocked: boolean
  reason?: string
  taskCostUSD: number
  taskTokenTotal: number
  dailyCostUSD: number
  monthlyCostUSD: number
}

export interface DashboardSnapshot {
  generatedAt: number
  enabled: boolean
  overview: {
    totalAgents: number
    activeAgents: number
    completedAgents: number
    failedAgents: number
    queuedTasks: number
    totalTokens: number
    estimatedCost: number
    costEstimated: boolean
    progress: number
  }
  workers: WorkerSummary[]
  activity: ActivityEvent[]
  usage: {
    perAgent: Array<{ id: string; input: number; output: number; total: number; cost: number; estimated: boolean }>
    perModel: Array<{ model: string; provider: string; input: number; output: number; total: number; cost: number; estimated: boolean; requests: number }>
    overall: UsageTotals
  }
  budgets: BudgetState
  communications: CommunicationSnapshot
}

export interface PhantomRouterConfig {
  enabled: boolean
  baseURL: string
  /** Name of the environment variable holding the API key. Never the key itself. */
  apiKeyEnv?: string
  modelsPath: string
  timeoutMs: number
  aliases: Record<string, string>
  headers: Record<string, string>
}

export interface CustomModelConfig {
  providerID: string
  id: string
  name?: string
  baseURL?: string
  apiKeyEnv?: string
  tools?: boolean
  contextWindow?: number
  maxOutput?: number
  inputPerMillion?: number
  outputPerMillion?: number
  billing?: BillingKind
}

export interface ProviderPolicy {
  /** Allow models that cost money for this provider. */
  allowPaid?: boolean
  /** Treat this provider as subscription-entitled (no per-token charge at runtime). */
  subscription?: boolean
  /** Free quota in USD, tracked by the plugin when the provider cannot report it. */
  freeQuotaUSD?: number
  /** Preferred models for custom/manual routing. */
  preferredModels?: string[]
  /** Never route to this provider. */
  disabled?: boolean
}

export interface PhantomConfig {
  version: number
  enabled: boolean
  orchestration: {
    mode: "automatic" | "manual"
    maxWorkers: number
    parallelExecution: boolean
    allowDynamicWorkers: boolean
    requireUserApprovalForPaidModels: boolean
    maxRetries: number
    workerAgent: string
    /** Keep at most this many terminal workers in memory; older ones remain in history. */
    maxRetainedWorkers: number
  }
  models: {
    routingMode: RoutingMode
    preferFreeModels: boolean
    allowCustomModels: boolean
    allowPhantomRouter: boolean
    fallbackToOrchestrator: boolean
    phantomRouter: PhantomRouterConfig
    customModels: CustomModelConfig[]
    providers: Record<string, ProviderPolicy>
  }
  usage: {
    tracking: boolean
    trackPerAgent: boolean
    trackPerProvider: boolean
    trackEstimatedCost: boolean
    maxTaskCost: number | null
    maxWorkerTokens: number | null
    maxConcurrentWorkers: number | null
    dailyCostLimit: number | null
    monthlyCostLimit: number | null
    pricingOverrides: Record<
      string,
      { inputPerMillion: number; outputPerMillion: number; cacheReadPerMillion?: number; cacheWritePerMillion?: number }
    >
  }
  dashboard: {
    enabled: boolean
    liveActivity: boolean
    showTokenUsage: boolean
    showCost: boolean
    maxActivityEntries: number
    historyDays: number
  }
  storage: {
    directory?: string
    file: string
  }
  security: {
    redactSecrets: boolean
    shareContextOnlyWhenRequested: boolean
    allowDestructiveTools: boolean
  }
  communication: CommunicationConfig
}
