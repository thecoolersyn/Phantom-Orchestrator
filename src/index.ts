import { Model, Plugin, Provider } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { WorkerManager } from "./agents/worker-manager.js"
import type { SessionPort } from "./agents/worker-executor.js"
import { loadConfig, defaultStorageDirectory } from "./config/loader.js"
import type { PhantomConfig } from "./core/types.js"
import { ActivityTracker } from "./monitoring/activity-tracker.js"
import { EventCollector, type EventSource } from "./monitoring/event-collector.js"
import { OrchestratorController } from "./orchestrator/controller.js"
import { createOrchestratorTools, ORCHESTRATOR_TOOL_IDS } from "./orchestrator/decision-tools.js"
import { ORCHESTRATOR_INSTRUCTIONS, WORKER_AGENT_DESCRIPTION, WORKER_AGENT_SYSTEM } from "./orchestrator/instructions.js"
import { Phantom } from "./rpc.js"
import { CustomModels } from "./routing/custom-models.js"
import { ModelRouter } from "./routing/model-router.js"
import { PhantomRouterAdapter } from "./routing/phantom-router-adapter.js"
import type { DiscoveryPort, ModelInfoLike, ProviderInfoLike } from "./routing/provider-registry.js"
import { HistoryStore } from "./storage/database.js"
import { jsonSafe } from "./utils/json.js"
import { CostCalculator } from "./usage/cost-calculator.js"
import { TokenTracker } from "./usage/token-tracker.js"
import { CommunicationBroker } from "./communication/broker.js"
import { createAgentCommunicationTools } from "./communication/tools.js"

function sessionPort(ctx: Context): SessionPort {
  return {
    create: async (input) => {
      const session = await ctx.session.create({
        title: input.title,
        parentID: input.parentID,
        agent: input.agent,
        model: input.model,
        metadata: input.metadata,
        permissions: input.permissions,
      } as never)
      return { id: session.id }
    },
    prompt: async (input) => {
      await ctx.session.prompt(input as never)
    },
    interrupt: async (input) => {
      const result = await ctx.session.interrupt(input as never)
      return result as { interrupted?: boolean }
    },
    wait: async (input) => {
      await ctx.session.wait(input as never)
    },
    context: async (input) => {
      const messages = await ctx.session.context(input as never)
      return messages as never
    },
    update: async (input) => {
      await ctx.session.update(input as never)
    },
    get: async (input) => {
      const session = await ctx.session.get(input as never)
      return session as { model?: { providerID: string; id: string }; agent?: string }
    },
    remove: async (input) => {
      await ctx.session.remove(input as never)
    },
  }
}

/** OpenCode client APIs return `{ location, data }` envelopes; tolerate bare arrays too. */
function unwrapList<T>(value: unknown): readonly T[] {
  if (Array.isArray(value)) return value as readonly T[]
  if (value && typeof value === "object" && "data" in value) {
    const data = (value as { data?: unknown }).data
    if (Array.isArray(data)) return data as readonly T[]
  }
  return []
}

function unwrapOne<T>(value: unknown): T | undefined {
  if (value && typeof value === "object" && "data" in value) {
    return (value as { data?: T }).data ?? undefined
  }
  return (value as T | undefined) ?? undefined
}

function discoveryPort(ctx: Context): DiscoveryPort {
  return {
    model: {
      list: async () => unwrapList<ModelInfoLike>(await ctx.model.list()),
      default: async () => unwrapOne<ModelInfoLike>(await ctx.model.default()) ?? null,
    },
    provider: {
      list: async () => unwrapList<ProviderInfoLike>(await ctx.provider.list()),
    },
  }
}

function publicConfig(config: PhantomConfig): PhantomConfig {
  const copy = JSON.parse(JSON.stringify(config)) as PhantomConfig
  for (const [key, value] of Object.entries(copy.models.phantomRouter.headers)) {
    if (/(authorization|api[_-]?key|token|secret)/i.test(key)) copy.models.phantomRouter.headers[key] = "[redacted]"
  }
  if (copy.models.phantomRouter.apiKeyEnv) copy.models.phantomRouter.apiKeyEnv = "[configured]"
  for (const model of copy.models.customModels) {
    if (model.apiKeyEnv) model.apiKeyEnv = "[configured]"
  }
  return copy
}

export default Plugin.define({
  id: "phantom.orchestrator",
  async setup(ctx) {
    const { config, warnings } = await loadConfig()
    for (const warning of warnings) console.warn(`[phantom-orchestrator] config: ${warning}`)
    if (!config.enabled) {
      console.info("[phantom-orchestrator] disabled by configuration")
      return
    }

    const store = new HistoryStore({
      directory: defaultStorageDirectory(config),
      filename: config.storage.file,
    })
    await store.init()

    const activity = new ActivityTracker(config, store)
    await activity.init()
    await activity.prune().catch(() => 0)

    const cost = new CostCalculator(config)
    const usage = new TokenTracker(config, store, cost)
    await usage.init()

    const customModels = new CustomModels(config)
    const phantomRouter = new PhantomRouterAdapter(config)
    const router = new ModelRouter({
      discovery: discoveryPort(ctx),
      config,
      customModels,
      phantomRouter,
    })

    const manager = new WorkerManager({
      config,
      sessions: sessionPort(ctx),
      activity,
      usage,
      router,
    })
    const broker = new CommunicationBroker({
      config,
      store,
      listPeers: () =>
        manager.list().map((worker) => ({
          workerID: worker.workerID,
          taskID: worker.taskID,
          status: worker.status,
          sessionID: worker.sessionID,
        })),
      deliver: async (workerID, message) => {
        try {
          await manager.sendMessage(workerID, `[agent message from ${message.from} in #${message.channel}] ${message.body}`)
          return true
        } catch {
          return false
        }
      },
      onActivity: (message, detail) => {
        void activity.emit({ kind: "collaboration.message", message, detail }).catch(() => {})
      },
      onOrchestratorNotice: (message) => {
        void activity.emit({ kind: "collaboration.disagreement", message }).catch(() => {})
      },
    })
    await broker.init()

    const controller = new OrchestratorController({ config, manager, router, activity, usage, store, broker })

    const disposers: Array<{ dispose(): Promise<void> }> = []

    // AgentEditor can only update existing agents; it cannot create one. If the
    // configured worker agent is not registered by the host, fall back to an
    // existing hidden subagent so worker sessions still get the guardrail.
    const agentRegistration = await ctx.agent.transform((editor) => {
      let id = config.orchestration.workerAgent
      if (!editor.get(id)) {
        const configured = id
        const fallback =
          editor.list().find((agent) => agent.mode === "subagent" && agent.hidden) ??
          editor.list().find((agent) => agent.mode === "subagent")
        if (fallback) {
          id = fallback.id
          config.orchestration.workerAgent = id
          console.warn(`[phantom-orchestrator] worker agent ${configured} missing; using ${id}`)
        } else {
          console.warn(`[phantom-orchestrator] worker agent ${id} is not registered; worker isolation cannot be enforced`)
        }
      }
      editor.update(id, (agent) => {
        agent.description = WORKER_AGENT_DESCRIPTION
        agent.mode = "subagent"
        agent.hidden = true
        agent.system = WORKER_AGENT_SYSTEM
      })
    })
    disposers.push(agentRegistration)
    const workerAgentID = config.orchestration.workerAgent

    const registration = customModels.registrations().filter((entry) => entry.baseURL && entry.hasCredential)
    if (registration.length > 0) {
      const providerRegistration = await ctx.provider.transform((editor) => {
        for (const entry of registration) {
          try {
            const providerID = entry.providerID as never
            const key = entry.apiKeyEnv ? process.env[entry.apiKeyEnv] : undefined
            editor.add({
              info: {
                ...Provider.Info.empty(providerID),
                name: entry.providerID,
                activation: "enabled",
                package: "@opencode/ai/providers/openai-compatible",
                settings: {
                  baseURL: entry.baseURL,
                  ...(key ? { apiKey: key } : {}),
                  ...(entry.apiKeyEnv ? { apiKeyEnv: entry.apiKeyEnv } : {}),
                },
              },
              models: entry.models.map((model) => {
                const info = Model.Info.default(providerID, model.id as never)
                return {
                  ...info,
                  name: model.name,
                  capabilities: { ...info.capabilities, tools: model.tools },
                  limit: { context: model.contextWindow, output: model.maxOutput },
                }
              }),
            })
          } catch (error) {
            console.warn(`[phantom-orchestrator] could not register custom provider ${entry.providerID}:`, error)
          }
        }
      })
      disposers.push(providerRegistration)
    }

    try {
      const models = await ctx.model.list()
      cost.updateCatalog(models as unknown as Array<{ id: string; providerID: string; cost?: { input: number; output: number }[] }>)
    } catch {
      // Catalog enrichment is optional; user pricing still applies.
    }

    const toolDefinitions = createOrchestratorTools(controller)
    const toolRegistration = await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "orchestrator",
        description: "Model-directed delegation tools; the selected model decides whether to use them.",
      })
      for (const definition of toolDefinitions) editor.add(definition as never)
    })
    disposers.push(toolRegistration)

    const agentToolDefinitions = createAgentCommunicationTools({
      broker,
      resolveWorker: (sessionID) => manager.identityForSession(sessionID),
    })
    const agentToolRegistration = await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "agent",
        description: "Direct worker-to-worker communication, shared channels and collaboration.",
      })
      for (const definition of agentToolDefinitions) editor.add(definition as never)
    })
    disposers.push(agentToolRegistration)

    const contextHook = await ctx.session.hook("context", (event) => {
      const selected = event.model
      controller.noteModel(event.sessionID, { providerID: selected.providerID, id: selected.id, variant: selected.variant })
      if (String(event.agent) === workerAgentID) {
        for (const id of ORCHESTRATOR_TOOL_IDS) delete event.tools[id]
        return
      }
      event.system.push({ type: "text", text: ORCHESTRATOR_INSTRUCTIONS } as never)
    })
    disposers.push(contextHook)

    const beforeHook = await ctx.tool.hook("execute.before", (event) => {
      if (ORCHESTRATOR_TOOL_IDS.includes(event.tool)) return
      void manager
        .recordTool({
          sessionID: event.sessionID,
          tool: event.tool,
          callID: event.id,
          input: event.input,
          status: "started",
          agent: String(event.agent),
        })
        .catch(() => {})
    })
    disposers.push(beforeHook)

    const afterHook = await ctx.tool.hook("execute.after", (event) => {
      if (ORCHESTRATOR_TOOL_IDS.includes(event.tool)) return
      void manager
        .recordTool({
          sessionID: event.sessionID,
          tool: event.tool,
          callID: event.id,
          input: event.input,
          status: event.status === "completed" ? "completed" : "error",
          agent: String(event.agent),
        })
        .catch(() => {})
    })
    disposers.push(afterHook)

    const rpcRegistration = await ctx.rpc.register(Phantom, {
      snapshot: async () => jsonSafe(await controller.snapshot()) as never,
      listWorkers: async () => jsonSafe(manager.summaries()) as never,
      workerDetail: async (input) => {
        const workerID = String((input as Record<string, unknown>).workerID ?? "")
        return jsonSafe(manager.detail(workerID) ?? {}) as never
      },
      listActivity: async (input) => {
        const raw = input as Record<string, unknown>
        return jsonSafe(
          activity.list({
            workerID: typeof raw.workerID === "string" ? raw.workerID : undefined,
            limit: typeof raw.limit === "number" ? raw.limit : undefined,
          }),
        ) as never
      },
      listUsage: async () =>
        jsonSafe({
          perAgent: usage.byAgent(),
          perModel: usage.byModel(),
          overall: usage.totals(),
          budget: usage.budget(),
        }) as never,
      getConfig: async () => jsonSafe(publicConfig(config)) as never,
      clearActivity: async (input) => {
        const before = (input as Record<string, unknown>).before
        return jsonSafe({ removed: await controller.clearActivity(typeof before === "number" ? before : undefined) }) as never
      },
      listCommunications: async () => jsonSafe(await controller.listCommunications()) as never,
      listMessages: async (input) => {
        const raw = input as Record<string, unknown>
        return jsonSafe(
          await controller.listMessages(
            typeof raw.taskID === "string" ? raw.taskID : undefined,
            typeof raw.limit === "number" ? raw.limit : 100,
          ),
        ) as never
      },
      listDisagreements: async () => jsonSafe(await controller.listDisagreements()) as never,
      listFindings: async (input) => {
        const raw = input as Record<string, unknown>
        return jsonSafe(
          await controller.listFindings(
            typeof raw.taskID === "string" ? raw.taskID : undefined,
            Array.isArray(raw.tags) ? (raw.tags as string[]) : undefined,
          ),
        ) as never
      },
      resolveDisagreement: async (input) => {
        const raw = input as Record<string, unknown>
        const ok = await controller.resolveDisagreement(
          String(raw.id ?? ""),
          String(raw.resolution ?? ""),
          typeof raw.decidedBy === "string" ? raw.decidedBy : undefined,
        )
        return jsonSafe({ ok }) as never
      },
    })
    disposers.push(rpcRegistration)

    // Coalesce activity into one batched RPC notification. With many workers,
    // emitting two events per activity floods the host UI and makes the whole
    // editor sluggish; the dashboard only needs a refresh signal.
    let rpcFlushScheduled = false
    let pendingActivity: Array<{ id: string; message: string }> = []
    let rpcFlushTimer: ReturnType<typeof setTimeout> | undefined
    const flushRPC = () => {
      rpcFlushScheduled = false
      const batch = pendingActivity.splice(0, 100)
      for (const item of batch) void rpcRegistration.events.emit("activity", item).catch(() => {})
      void rpcRegistration.events.emit("updated", {}).catch(() => {})
      if (pendingActivity.length > 0) scheduleRPCFlush()
    }
    const scheduleRPCFlush = () => {
      if (rpcFlushScheduled) return
      rpcFlushScheduled = true
      rpcFlushTimer = setTimeout(flushRPC, 150)
      rpcFlushTimer.unref?.()
    }
    const unsubscribeActivity = activity.onEvent((event) => {
      if (pendingActivity.length < 500) pendingActivity.push({ id: event.id, message: event.message })
      scheduleRPCFlush()
    })

    const source: EventSource = {
      subscribe: (options) => ctx.event.subscribe(options as never) as unknown as AsyncIterable<import("./monitoring/event-collector.js").ObservedEvent>,
    }
    const collector = new EventCollector(source, (event) => {
      void controller.handleEvent(event).catch((error) => {
        console.error("[phantom-orchestrator] event handling failed:", error)
      })
    })
    collector.start()

    const pruneTimer = setInterval(() => {
      void activity.prune().catch(() => 0)
    }, 60 * 60 * 1000)
    pruneTimer.unref?.()

    await activity.emit({
      kind: "orchestration.info",
      message: "Phantom Orchestrator loaded. The selected model remains the sole orchestrator; no planner agent exists.",
    })

    return () => {
      collector.stop()
      unsubscribeActivity()
      if (rpcFlushTimer) clearTimeout(rpcFlushTimer)
      pendingActivity = []
      clearInterval(pruneTimer)
      for (const registration of disposers.reverse()) void registration.dispose().catch(() => {})
    }
  },
})
