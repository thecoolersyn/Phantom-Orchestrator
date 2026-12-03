import { Model, Plugin, Provider } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { WorkerManager } from "./agents/worker-manager.js"
import type { SessionPort } from "./agents/worker-executor.js"
import { loadConfig, defaultStorageDirectory } from "./config/loader.js"
import type { OrchestratorMode, PhantomConfig } from "./core/types.js"
import { ActivityTracker } from "./monitoring/activity-tracker.js"
import { EventCollector, type EventSource } from "./monitoring/event-collector.js"
import { OrchestratorController } from "./orchestrator/controller.js"
import { createOrchestratorTools, ORCHESTRATOR_TOOL_IDS } from "./orchestrator/decision-tools.js"
import { ORCHESTRATOR_INSTRUCTIONS, WORKER_AGENT_DESCRIPTION, WORKER_AGENT_SYSTEM } from "./orchestrator/instructions.js"
import { ExecutionTracker, phantomLogger } from "./orchestrator/execution-tracker.js"
import {
  PromptInjector,
  classifyPromptSource,
  constructOrchestratorNote,
  isOrchestratorAgent,
  isOrchestratorModeActive,
  PHANTOM_INTERNAL_METADATA_KEY,
  PHANTOM_INJECTION_METADATA_KEY,
  PHANTOM_ORIGIN_METADATA_KEY,
  PHANTOM_PROMPT_INJECTION_LOG,
  ORCHESTRATOR_AGENT_ID,
  type OriginalUserMessage,
} from "./orchestrator/prompt-injection.js"
import { Phantom } from "./rpc.js"
import { CustomModels } from "./routing/custom-models.js"
import { ModelRouter } from "./routing/model-router.js"
import { PhantomRouterAdapter } from "./routing/phantom-router-adapter.js"
import type { DiscoveryPort, ModelInfoLike, ProviderInfoLike } from "./routing/provider-registry.js"
import { HistoryStore } from "./storage/database.js"
import { jsonSafe } from "./utils/json.js"
import { shortID } from "./utils/id.js"
import { CostCalculator } from "./usage/cost-calculator.js"
import { TokenTracker } from "./usage/token-tracker.js"
import { CommunicationBroker } from "./communication/broker.js"
import { createAgentCommunicationTools } from "./communication/tools.js"

/** Derive a stable key for the latest user message in a context request. */
function currentUserMessageKey(messages: readonly unknown[] | undefined): string {
  if (!Array.isArray(messages) || messages.length === 0) return ""
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as { type?: string; role?: string; id?: unknown; metadata?: Record<string, unknown> } | undefined
    if (!message) continue
    // Skip Phantom-internal messages; they are not new user requests.
    if ((message.metadata ?? {}).phantomInternal === true) continue
    if ((message.metadata ?? {}).phantomOrigin === "continuation") continue
    const isUser = message.type === "user" || message.role === "user"
    if (!isUser) continue
    if (typeof message.id === "string") return message.id
    if (typeof message.metadata?.id === "string") return message.metadata.id
    const text = extractMessageText(message)
    return `txt:${text.length}:${text.slice(0, 64)}`
  }
  return ""
}

function extractMessageText(message: unknown): string {
  const m = message as { content?: unknown; text?: unknown }
  if (typeof m.text === "string") return m.text
  if (typeof m.content === "string") return m.content
  if (Array.isArray(m.content)) {
    return m.content
      .map((part) => (typeof (part as { text?: unknown })?.text === "string" ? (part as { text: string }).text : ""))
      .join(" ")
  }
  return ""
}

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
      // sessionPort is used for worker sessions + internal sends. Mark internal
      // origin so the `prompt` hook never injects the parent note here.
      await ctx.session.prompt({
        ...(input as Record<string, unknown>),
        metadata: {
          [PHANTOM_INTERNAL_METADATA_KEY]: true,
          [PHANTOM_ORIGIN_METADATA_KEY]: "worker",
          ...((input.metadata ?? {}) as Record<string, unknown>),
        },
      } as never)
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

    const controller = new OrchestratorController({
      config,
      manager,
      router,
      activity,
      usage,
      store,
      broker,
      // Prompt the orchestrator (parent) session after worker completion so
      // results are integrated and a user-facing response is delivered.
      promptOrchestrator: async (sessionID, text) => {
        await ctx.session.prompt({
          sessionID,
          text,
          delivery: "steer",
          // Internal orchestration continuation: NOT a new user request.
          // Must not trigger duplicate orchestrator-note injection.
          metadata: {
            [PHANTOM_INTERNAL_METADATA_KEY]: true,
            [PHANTOM_ORIGIN_METADATA_KEY]: "continuation",
            [PHANTOM_INJECTION_METADATA_KEY]: "injected",
          },
        } as never)
      },
      // Shared execution tracker for origin tracking, per-session locks,
      // idempotency, and continuation guards.
      executionTracker: new ExecutionTracker(),
    })

    const disposers: Array<{ dispose(): Promise<void> }> = []

    /** Orchestration mode tracked for the native agent and mode commands. */
    let orchestratorMode: OrchestratorMode = config.orchestration.mode === "manual" ? "manual" : "automatic"
    manager.setOrchestratorMode(orchestratorMode)

    // Mandatory orchestrator prompt injection tracking (exactly-once per user request).
    const promptInjector = new PromptInjector()
    /** sessionID -> messageID ("" if unknown) for pending new user requests. */
    const pendingMessageIDs = new Map<string, string>()

    // Register native primary agent "phantom-orchestrator" in the /agents selector.
    const orchestratorAgentRegistration = await ctx.agent.transform((editor) => {
      const existing = editor.get(ORCHESTRATOR_AGENT_ID)
      if (existing) {
        editor.update(ORCHESTRATOR_AGENT_ID, (agent) => {
          agent.name = "Phantom Orchestrator" as never
          agent.mode = "primary"
          agent.hidden = false
          agent.description = "Native orchestrator agent that delegates work to dynamic workers and monitors their progress."
          agent.system = ORCHESTRATOR_INSTRUCTIONS
        })
      } else {
        editor.update(ORCHESTRATOR_AGENT_ID, (agent) => {
          agent.name = "Phantom Orchestrator" as never
          agent.mode = "primary"
          agent.hidden = false
          agent.description = "Native orchestrator agent that delegates work to dynamic workers and monitors their progress."
          agent.system = ORCHESTRATOR_INSTRUCTIONS
        })
      }
    })
    disposers.push(orchestratorAgentRegistration)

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

    // Mode commands: /orchestrator-mode, /normal-mode, /orchestrator-status
    const commandRegistration = await ctx.command.transform((editor) => {
      editor.add({
        name: "orchestrator-mode",
        description: "Switch Phantom Orchestrator to orchestration mode: the selected model delegates work to workers and monitors them.",
        execute: async () => {
          orchestratorMode = "automatic"
          manager.setOrchestratorMode("automatic") // BUG-007
          await activity.emit({
            kind: "orchestration.info",
            message: "Orchestrator mode set to automatic: delegation and worker monitoring are active.",
          })
        },
      })
      editor.add({
        name: "normal-mode",
        description: "Switch Phantom Orchestrator to normal mode: no orchestrator note injection and worker creation is disabled; work directly.",
        execute: async () => {
          orchestratorMode = "normal"
          manager.setOrchestratorMode("normal") // BUG-007
          await activity.emit({
            kind: "orchestration.info",
            message: "Orchestrator mode set to normal: no automatic delegation; worker creation is disabled until orchestrator mode is re-enabled.",
          })
        },
      })
      editor.add({
        name: "orchestrator-status",
        description: "Show the current Phantom Orchestrator mode, worker count, and activity summary.",
        execute: async (input) => {
          const workers = manager.summaries()
          const active = workers.filter((w) =>
            ["initializing", "running", "waiting-for-tool", "waiting-for-orchestrator", "paused"].includes(w.status),
          ).length
          const completed = workers.filter((w) => w.status === "completed").length
          const failed = workers.filter((w) => w.status === "failed").length
          const paused = workers.filter((w) => w.status === "paused").length
          await ctx.session.prompt({
            sessionID: input.sessionID,
            text: [
              `PHANTOM ORCHESTRATOR STATUS`,
              `Mode: ${orchestratorMode}`,
              `Workers: ${workers.length} total, ${active} active, ${completed} completed, ${failed} failed, ${paused} paused`,
              `Native agent: phantom-orchestrator (primary, visible in /agents)`,
            ].join("\n"),
            delivery: "steer",
            // Internal orchestration status notice: not a new user request.
            metadata: {
              [PHANTOM_INTERNAL_METADATA_KEY]: true,
              [PHANTOM_ORIGIN_METADATA_KEY]: "system",
              [PHANTOM_INJECTION_METADATA_KEY]: "injected",
            },
          } as never)
        },
      })
    })
    disposers.push(commandRegistration)

    // Mandatory orchestrator prompt injection.
    //
    // Step 1-3: `prompt` hook (earliest interception, before model submission)
    // captures the complete original user message verbatim (text, files,
    // agents, skills, metadata), constructs the orchestrator note using the
    // current runtime tool inventory, and marks injection pending.
    // Step 4: `context` hook (non-user-facing) submits note + original in the
    // same logical model execution, exactly once per new user request.
    //
    // No second competing prompt execution is created; augmentation only.
    const promptHook = await ctx.session.hook("prompt", async (event) => {
      try {
        const sessionID = String(event.sessionID)
        const messageID = event.messageID ? String(event.messageID) : ""
        const md = (event.metadata ?? {}) as Record<string, unknown>

        // SessionPrompt has no `agent` field; query the session for active agent.
        let activeAgentID = ""
        try {
          const info = (await ctx.session.get({ sessionID } as never)) as { agent?: string }
          activeAgentID = String(info?.agent ?? "")
        } catch {
          // Unknown active agent; treat conservatively below.
        }

        const isWorkerSession =
          activeAgentID === workerAgentID || manager.list().some((w) => w.sessionID === sessionID)

        // Internal orchestration messages must not trigger duplicate injection.
        const source = classifyPromptSource({
          sessionID,
          metadata: md,
          delivery: typeof event.delivery === "string" ? event.delivery : undefined,
          isWorkerSession,
          activeAgentID,
          workerAgentID,
        })

        const orchestratorActive =
          isOrchestratorModeActive(orchestratorMode) &&
          isOrchestratorAgent(activeAgentID, workerAgentID) &&
          !isWorkerSession

        if (source !== "user" || !orchestratorActive) {
          promptInjector.markSkipped(sessionID, messageID)
          return // pass through unchanged
        }

        // Preserve original verbatim; do NOT mutate event.prompt.
        const original: OriginalUserMessage = {
          text: typeof event.prompt?.text === "string" ? event.prompt.text : "",
          files: Array.isArray(event.prompt?.files) ? (event.prompt.files as unknown[]) : undefined,
          agents: Array.isArray((event.prompt as { agents?: unknown[] })?.agents)
            ? (event.prompt as { agents?: unknown[] }).agents
            : undefined,
          skills: Array.isArray((event.prompt as { skills?: unknown[] })?.skills)
            ? (event.prompt as { skills?: unknown[] }).skills
            : undefined,
          metadata: md,
        }

        // Capture + construct (tools inventory filled in at context time).
        promptInjector.captureUserRequest(sessionID, messageID, activeAgentID, true, original, [], "user")
        pendingMessageIDs.set(sessionID, messageID)
      } catch (error) {
        // Failure handling: never silently submit without the note; log with
        // session + execution identifiers; no recursive retry.
        const sessionID = String((event as { sessionID?: unknown })?.sessionID ?? "unknown")
        const messageID = (event as { messageID?: unknown })?.messageID
        console.error(
          `${PHANTOM_PROMPT_INJECTION_LOG} injection failed session=${sessionID} messageID=${String(messageID ?? "")} error=${String(error)}`,
        )
        // Safe explicit fallback: leave original untouched; rely on context
        // injection attempt; do not create a recursive retry.
      }
    })
    disposers.push(promptHook)

    const contextHook = await ctx.session.hook("context", (event) => {
      const selected = event.model
      const sessionID = String(event.sessionID)
      controller.noteModel(sessionID, { providerID: selected.providerID, id: selected.id, variant: selected.variant })
      const isWorkerSession = String(event.agent) === workerAgentID || manager.list().some((w) => w.sessionID === sessionID)

      // Worker executions receive worker-specific instructions + task, NOT the
      // parent orchestrator note; strip orchestrator tools.
      if (isWorkerSession) {
        for (const id of ORCHESTRATOR_TOOL_IDS) delete event.tools[id]
        return
      }

      // Normal mode: no orchestrator note. Respect explicit agent changes.
      if (!isOrchestratorModeActive(orchestratorMode)) return
      if (!isOrchestratorAgent(String(event.agent), workerAgentID)) return

      // Exactly-once per new user request. `context` has no messageID; use the
      // pending messageID captured by `prompt`, else derive from messages.
      const pending = pendingMessageIDs.get(sessionID)
      const messageID = pending ?? currentUserMessageKey(event.messages)
      if (promptInjector.isInjected(sessionID, messageID)) return // not on tool finish/continuation
      // Only inject for a NEW USER REQUEST. With no pending `prompt`-captured
      // request, once we've injected for this session this is a tool-finish /
      // continuation / internal model step — skip duplicate injection.
      if (pending === undefined && promptInjector.hasAnyInjected(sessionID)) return

      try {
        const note = constructOrchestratorNote(Object.keys(event.tools ?? {}))
        const injectionCtx = promptInjector.context(sessionID, messageID)
        event.system.push({
          type: "text",
          text: note.text,
          metadata: {
            phantomInjected: true,
            origin: "system",
            injectionStatus: "injected",
            executionID: injectionCtx?.executionID,
            sessionID,
            messageID,
            activeAgentID: String(event.agent),
            orchestratorModeActive: true,
          },
        } as never)
        promptInjector.markInjected(sessionID, messageID)
        pendingMessageIDs.delete(sessionID)
        phantomLogger.userPromptReceived(sessionID, injectionCtx?.executionID ?? shortID("exec"), "user")
      } catch (error) {
        // Failure handling: do NOT silently submit without note; log; no recursive retry.
        promptInjector.markFailed(sessionID, messageID, error)
        console.error(
          `${PHANTOM_PROMPT_INJECTION_LOG} injection failed session=${sessionID} messageID=${messageID} error=${String(error)}`,
        )
      }
    })
    disposers.push(contextHook)

    // Subagent interception: register any natively forked child session as a
    // Phantom worker so the orchestrator can observe and manage it.
    const forkHook = await ctx.session.hook("fork", async (event) => {
      const { sessionID } = event
      let parentID: string | undefined
      try {
        const info = await ctx.session.get({ sessionID } as never)
        parentID = (info as { parentID?: string }).parentID
      } catch {
        return
      }
      if (!parentID) return
      const parentWorker = manager.list().find((w) => w.sessionID === parentID)
      if (!parentWorker) return
      try {
        // BUG-018: bind the worker to the forked sessionID; do NOT spawn a
        // second session. Events from the forked session then match.
        const worker = await manager.adoptSession({
          sessionID,
          taskID: parentWorker.taskID,
          description: `Subagent child of ${parentWorker.workerID}`,
          title: `Subagent`,
          model: parentWorker.model,
          mode: "follow",
          files: [],
          orchestratorSessionID: parentID,
          orchestratorModel: parentWorker.model,
        })
        await activity.emit({
          kind: "worker.started",
          workerID: worker.workerID,
          taskID: parentWorker.taskID,
          sessionID,
          model: parentWorker.model,
          message: `Native subagent session ${sessionID} registered as worker ${worker.workerID}`,
        })
        phantomLogger.workerRegistered(parentID, shortID("exec"), worker.workerID, "worker")
      } catch {
        // A fork that cannot be registered as a worker is still observed.
      }
    })
    disposers.push(forkHook)

    const beforeHook = await ctx.tool.hook("execute.before", (event) => {
      if (ORCHESTRATOR_TOOL_IDS.includes(event.tool)) return
      phantomLogger.toolExecutionStarted(
        event.sessionID,
        shortID("exec"),
        event.id,
        "worker",
        event.tool,
      )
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
    phantomLogger.sessionStarted("orchestrator", shortID("exec"), "system")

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
