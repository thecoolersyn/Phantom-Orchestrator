import { DEFAULT_CONFIG, validateConfig } from "../src/config/schema.js"
import type { PhantomConfig, ModelRef } from "../src/core/types.js"
import { WorkerManager } from "../src/agents/worker-manager.js"
import type { SessionPort, CreateSessionInput, PermissionRule } from "../src/agents/worker-executor.js"
import type { AssistantMessageLike } from "../src/agents/result-aggregator.js"
import { ActivityTracker } from "../src/monitoring/activity-tracker.js"
import { CustomModels } from "../src/routing/custom-models.js"
import { ModelRouter } from "../src/routing/model-router.js"
import { PhantomRouterAdapter } from "../src/routing/phantom-router-adapter.js"
import type { DiscoveryPort, ModelInfoLike, ProviderInfoLike } from "../src/routing/provider-registry.js"
import { MemoryHistoryStore } from "../src/storage/database.js"
import { CostCalculator } from "../src/usage/cost-calculator.js"
import { TokenTracker } from "../src/usage/token-tracker.js"
import { OrchestratorController } from "../src/orchestrator/controller.js"

export function configWith(override: Record<string, unknown> = {}): PhantomConfig {
  return validateConfig(override).config
}

export const ORCHESTRATOR: ModelRef = { providerID: "opencode", id: "orchestrator" }

export interface FakeSession {
  id: string
  input: CreateSessionInput
  prompts: string[]
  messages: AssistantMessageLike[]
  permissions: PermissionRule[]
}

export class FakeSessions implements SessionPort {
  sessions = new Map<string, FakeSession>()
  private counter = 0

  async create(input: CreateSessionInput): Promise<{ id: string }> {
    const id = `session-${++this.counter}`
    this.sessions.set(id, { id, input, prompts: [], messages: [], permissions: input.permissions ?? [] })
    return { id }
  }

  async prompt(input: { sessionID: string; text: string }): Promise<void> {
    const session = this.sessions.get(input.sessionID)
    if (!session) throw new Error("unknown session")
    session.prompts.push(input.text)
  }

  async interrupt(): Promise<{ interrupted: boolean }> {
    return { interrupted: true }
  }

  async wait(): Promise<void> {}

  async context(input: { sessionID: string }): Promise<readonly AssistantMessageLike[]> {
    return this.sessions.get(input.sessionID)?.messages ?? []
  }

  async update(input: { sessionID: string; permissions?: PermissionRule[] }): Promise<void> {
    const session = this.sessions.get(input.sessionID)
    if (session && input.permissions) session.permissions.push(...input.permissions)
  }

  async get(input: { sessionID: string }): Promise<{ model?: ModelRef; agent?: string } | undefined> {
    const session = this.sessions.get(input.sessionID)
    return session ? { model: session.input.model, agent: session.input.agent } : undefined
  }

  async remove(input: { sessionID: string }): Promise<void> {
    this.sessions.delete(input.sessionID)
  }

  finish(sessionID: string, text: string, toolCalls = 0): void {
    const session = this.sessions.get(sessionID)
    if (!session) return
    const content: AssistantMessageLike["content"] = [{ type: "text", text }]
    for (let index = 0; index < toolCalls; index++) content.push({ type: "tool", input: {} })
    session.messages.push({ type: "assistant", finish: "stop", content })
  }
}

export function fakeDiscovery(models: ModelInfoLike[] = [], providers: ProviderInfoLike[] = []): DiscoveryPort {
  return {
    model: {
      list: async () => models,
      default: async () => models[0] ?? null,
    },
    provider: {
      list: async () => providers,
    },
  }
}

export function model(overrides: Partial<ModelInfoLike> & { id: string; providerID: string }): ModelInfoLike {
  return {
    name: overrides.id,
    enabled: true,
    capabilities: { tools: true },
    limit: { context: 128_000, output: 8_000 },
    cost: [{ input: 0, output: 0 }],
    ...overrides,
  }
}

export interface Harness {
  config: PhantomConfig
  store: MemoryHistoryStore
  activity: ActivityTracker
  usage: TokenTracker
  router: ModelRouter
  manager: WorkerManager
  controller: OrchestratorController
  sessions: FakeSessions
}

export interface HarnessOptions {
  config?: Record<string, unknown>
  models?: ModelInfoLike[]
  providers?: ProviderInfoLike[]
  sessions?: FakeSessions
  fetchImpl?: typeof fetch
  env?: Record<string, string | undefined>
}

export async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const config = configWith(options.config)
  const store = new MemoryHistoryStore()
  await store.init()
  const activity = new ActivityTracker(config, store)
  await activity.init()
  const cost = new CostCalculator(config)
  const usage = new TokenTracker(config, store, cost)
  await usage.init()
  const customModels = new CustomModels(config, options.env ?? {})
  const phantomRouter = new PhantomRouterAdapter(config, options.env ?? {}, options.fetchImpl ?? fetch)
  const router = new ModelRouter({
    discovery: fakeDiscovery(options.models ?? [model(ORCHESTRATOR)], options.providers ?? [{ id: "opencode", activation: "enabled" }]),
    config,
    customModels,
    phantomRouter,
  })
  const sessions = options.sessions ?? new FakeSessions()
  const manager = new WorkerManager({ config, sessions, activity, usage, router })
  const controller = new OrchestratorController({ config, manager, router, activity, usage, store })
  return { config, store, activity, usage, router, manager, controller, sessions }
}

export { DEFAULT_CONFIG }
