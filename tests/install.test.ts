import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import plugin from "../src/index.js"
import { ORCHESTRATOR_INSTRUCTIONS } from "../src/orchestrator/instructions.js"

const EXPECTED_ORCHESTRATOR_TOOL_NAMES = [
  "delegate",
  "spawn_worker",
  "queue_agent",
  "list_workers",
  "list_all",
  "get_worker_status",
  "inspect",
  "send_message",
  "nudge",
  "pause",
  "resume",
  "terminate_worker",
  "cancel",
  "collect_results",
  "get_usage",
  "reply",
]

const EXPECTED_AGENT_TOOL_NAMES = [
  "agent_send_message",
  "agent_broadcast_message",
  "agent_list_peers",
  "agent_get_messages",
  "agent_request_assistance",
  "agent_reply_to_request",
  "agent_share_finding",
  "agent_propose_change",
  "agent_request_review",
  "agent_announce_files",
  "agent_release_files",
  "agent_report_conflict",
  "agent_share_patch",
]

const EXPECTED_TOOL_NAMES = [...EXPECTED_ORCHESTRATOR_TOOL_NAMES, ...EXPECTED_AGENT_TOOL_NAMES]

function registration() {
  return { dispose: vi.fn(async () => {}) }
}

async function setupWithMock() {
  const tools = new Map<string, any>()
  const agents = new Map<string, any>([
    ["phantom.worker", { id: "phantom.worker", mode: "subagent", hidden: false }],
  ])
  const hooks = new Map<string, Array<(event: any) => any>>()
  const rpcHandlers = new Map<string, (input: any) => Promise<any>>()
  const emitted: unknown[] = []
  const rpcRegistration = {
    events: { emit: vi.fn(async (_name: string, value: unknown) => emitted.push(value)) },
    dispose: vi.fn(async () => {}),
  }
  const ctx = {
    agent: {
      transform: async (callback: (editor: any) => void) => {
        callback({
          get: (id: string) => agents.get(id),
          list: () => [...agents.values()],
          update: (id: string, update: (agent: any) => void) => {
            const agent = agents.get(id)
            if (agent) update(agent)
          },
          remove: () => {},
          default: () => {},
        })
        return registration()
      },
    },
    provider: {
      transform: async (callback: (editor: any) => void) => {
        callback({ add: () => {}, update: () => {}, list: () => [], get: () => undefined })
        return registration()
      },
      list: async () => ({ location: {}, data: [] }),
    },
    model: {
      list: async () => ({ location: {}, data: [] }),
      default: async () => ({ location: {}, data: undefined }),
    },
    tool: {
      transform: async (callback: (editor: any) => void) => {
        callback({
          namespace: () => {},
          add: (definition: any) => tools.set(definition.name, definition),
          get: (name: string) => tools.get(name),
          list: () => [...tools.values()],
          update: () => {},
          remove: () => {},
        })
        return registration()
      },
      hook: async (name: string, callback: (event: any) => any) => {
        hooks.set(name, [...(hooks.get(name) ?? []), callback])
        return registration()
      },
    },
    command: {
      transform: async (callback: (editor: any) => void) => {
        callback({
          add: (definition: any) => {},
          list: () => [],
        })
        return registration()
      },
    },
    session: {
      hook: async (name: string, callback: (event: any) => any) => {
        hooks.set(name, [...(hooks.get(name) ?? []), callback])
        return registration()
      },
      create: vi.fn(),
      prompt: vi.fn(),
      interrupt: vi.fn(),
      wait: vi.fn(),
      context: vi.fn(),
      update: vi.fn(),
      get: vi.fn(),
      remove: vi.fn(),
    },
    rpc: {
      register: async (_definition: unknown, handlers: Record<string, (input: any) => Promise<any>>) => {
        for (const [name, handler] of Object.entries(handlers)) rpcHandlers.set(name, handler)
        return rpcRegistration
      },
    },
    event: {
      subscribe: (options: { signal?: AbortSignal }) =>
        (async function* () {
          if (!options?.signal) return
          await new Promise<void>((resolve) => {
            if (options.signal!.aborted) return resolve()
            options.signal!.addEventListener("abort", () => resolve(), { once: true })
          })
        })(),
    },
  }

  const dispose = await plugin.setup!(ctx as never)
  return { ctx, tools, agents, hooks, rpcHandlers, rpcRegistration, emitted, dispose }
}

describe("plugin installation", () => {
  let sandbox: string
  let previousConfigHome: string | undefined
  let previousStateHome: string | undefined

  beforeEach(async () => {
    sandbox = await mkdtemp(join(tmpdir(), "phantom-install-"))
    previousConfigHome = process.env.XDG_CONFIG_HOME
    previousStateHome = process.env.XDG_STATE_HOME
    process.env.XDG_CONFIG_HOME = sandbox
    process.env.XDG_STATE_HOME = sandbox
    const configDir = join(sandbox, "opencode")
    await mkdir(configDir, { recursive: true })
    await writeFile(
      join(configDir, "phantom-orchestrator.json"),
      JSON.stringify({
        models: {
          phantomRouter: {
            apiKeyEnv: "PHANTOM_TEST_KEY",
            headers: { Authorization: "Bearer secret-token", "api-key": "secret-value" },
          },
        },
      }),
    )
  })

  afterEach(async () => {
    if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previousConfigHome
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousStateHome
    await rm(sandbox, { recursive: true, force: true })
  })

  it("exports a plugin with a setup hook", () => {
    expect(plugin.id).toBe("phantom.orchestrator")
    expect(typeof plugin.setup).toBe("function")
  })

  it("registers the worker agent, all orchestrator tools, hooks and RPC handlers", async () => {
    const { tools, agents, hooks, rpcHandlers, dispose } = await setupWithMock()

    expect([...tools.keys()].sort()).toEqual([...EXPECTED_TOOL_NAMES].sort())
    expect(agents.size).toBeGreaterThan(0)
    expect(hooks.get("context")).toHaveLength(1)
    expect(hooks.get("fork")).toHaveLength(1)
    expect(hooks.get("execute.before")).toHaveLength(1)
    expect(hooks.get("execute.after")).toHaveLength(1)
    expect([...rpcHandlers.keys()].sort()).toEqual(
      [
        "snapshot",
        "listWorkers",
        "workerDetail",
        "listActivity",
        "listUsage",
        "getConfig",
        "clearActivity",
        "listCommunications",
        "listMessages",
        "listDisagreements",
        "listFindings",
        "resolveDisagreement",
      ].sort(),
    )
    expect(typeof dispose).toBe("function")
    await dispose?.()
  })

  it("strips orchestrator tools for worker sessions and injects instructions otherwise", async () => {
    const { agents, hooks, dispose } = await setupWithMock()
    const contextHook = hooks.get("context")![0]!
    const workerAgentID = [...agents.keys()][0]!

    const workerTools: Record<string, unknown> = Object.fromEntries(
      EXPECTED_ORCHESTRATOR_TOOL_NAMES.map((name) => [`orchestrator_${name}`, {}]),
    )
    const workerEvent = {
      sessionID: "worker-session",
      agent: workerAgentID,
      model: { providerID: "opencode", id: "free", variant: "fast" },
      tools: workerTools,
      system: [] as unknown[],
    }
    contextHook(workerEvent)
    expect(Object.keys(workerTools)).toHaveLength(0)
    expect(workerEvent.system).toHaveLength(0)

    const orchestratorTools: Record<string, unknown> = { orchestrator_delegate: {} }
    const orchestratorEvent = {
      sessionID: "orchestrator-session",
      agent: "primary",
      model: { providerID: "opencode", id: "free" },
      tools: orchestratorTools,
      system: [] as unknown[],
    }
    contextHook(orchestratorEvent)
    expect(orchestratorTools).toHaveProperty("orchestrator_delegate")
    expect(orchestratorEvent.system).toHaveLength(1)
    const injected = orchestratorEvent.system[0] as { type: string; text: string }
    expect(injected.type).toBe("text")
    expect(injected.text).toContain("[ORCHESTRATOR SYSTEM NOTE]")
    expect(injected.text).toContain("[AVAILABLE TOOLS]")
    expect(injected.text).toContain(ORCHESTRATOR_INSTRUCTIONS)
    expect(injected.text).toContain("[ORIGINAL USER REQUEST]")

    await dispose?.()
  })

  it("redacts provider credentials in the getConfig RPC handler", async () => {
    const { rpcHandlers, dispose } = await setupWithMock()
    const parsed = await rpcHandlers.get("getConfig")!({})
    expect(parsed.models.phantomRouter.apiKeyEnv).toBe("[configured]")
    for (const value of Object.values(parsed.models.phantomRouter.headers as Record<string, unknown>)) {
      expect(value).toBe("[redacted]")
    }
    await dispose?.()
  })
})

describe("mandatory orchestrator prompt injection", () => {
  async function makeEvents(agent = "phantom-orchestrator") {
    const { hooks, dispose, ctx } = await setupWithMock()
    const promptHook = hooks.get("prompt")![0]!
    const contextHook = hooks.get("context")![0]!
    return { promptHook, contextHook, dispose, ctx }
  }

  function contextEvent(sessionID: string, agent = "phantom-orchestrator") {
    return {
      sessionID,
      agent,
      model: { providerID: "opencode", id: "free" },
      tools: { orchestrator_delegate: {} },
      system: [] as unknown[],
      messages: [] as unknown[],
    }
  }

  // 1. Selecting orchestrator mode + message injects note before request.
  it("selecting orchestrator mode injects note before the request", async () => {
    const { promptHook, contextHook, dispose } = await makeEvents()
    await promptHook({ sessionID: "s1", messageID: "m1", prompt: { text: "hello" }, delivery: "steer" })
    const ev = contextEvent("s1")
    contextHook(ev)
    expect(ev.system.length).toBe(1)
    const text = (ev.system[0] as { text: string }).text
    expect(text).toContain("[ORCHESTRATOR SYSTEM NOTE]")
    expect(text.indexOf("[ORCHESTRATOR SYSTEM NOTE]")).toBeLessThan(text.indexOf("[ORIGINAL USER REQUEST]"))
    await dispose?.()
  })

  // 2. Sending a second user message injects the note again.
  it("a second user message injects the note again", async () => {
    const { promptHook, contextHook, dispose } = await makeEvents()
    await promptHook({ sessionID: "s1", messageID: "m1", prompt: { text: "first" }, delivery: "steer" })
    contextHook(contextEvent("s1"))
    const ev2 = contextEvent("s1")
    await promptHook({ sessionID: "s1", messageID: "m2", prompt: { text: "second" }, delivery: "steer" })
    contextHook(ev2)
    expect(ev2.system.length).toBe(1)
    await dispose?.()
  })

  // 3. Starting a new session in orchestrator mode injects.
  it("a new session in orchestrator mode injects", async () => {
    const { promptHook, contextHook, dispose } = await makeEvents()
    await promptHook({ sessionID: "new-session", messageID: "m1", prompt: { text: "hi" }, delivery: "steer" })
    const ev = contextEvent("new-session")
    contextHook(ev)
    expect(ev.system.length).toBe(1)
    await dispose?.()
  })

  // 4. Resuming an orchestrator session injects for next NEW user request.
  it("resuming injects for the next new user request", async () => {
    const { promptHook, contextHook, dispose } = await makeEvents()
    await promptHook({ sessionID: "s1", messageID: "m1", prompt: { text: "first" }, delivery: "steer" })
    contextHook(contextEvent("s1"))
    await promptHook({ sessionID: "s1", messageID: "m9", prompt: { text: "resume request" }, delivery: "steer" })
    const ev = contextEvent("s1")
    contextHook(ev)
    expect(ev.system.length).toBe(1)
    await dispose?.()
  })

  // 5. Worker tool calls do not trigger duplicate parent-note injection.
  it("worker tool calls do not trigger duplicate parent-note injection", async () => {
    const { contextHook, dispose } = await makeEvents()
    const parent = contextEvent("s1")
    contextHook(parent)
    expect(parent.system.length).toBe(1)
    // tool finish fires context again for same request — already injected
    const again = contextEvent("s1")
    contextHook(again)
    expect(again.system.length).toBe(0)
    // worker session gets no parent note + orchestrator tools stripped
    const workerEv = { sessionID: "w1", agent: "phantom.worker", model: { providerID: "opencode", id: "free" }, tools: { orchestrator_delegate: {} }, system: [] as unknown[] }
    contextHook(workerEv)
    expect(workerEv.system.length).toBe(0)
    expect(workerEv.tools).not.toHaveProperty("orchestrator_delegate")
    await dispose?.()
  })

  // 6. Worker responses do not trigger duplicate injection.
  it("worker responses do not trigger duplicate injection", async () => {
    const { promptHook, contextHook, dispose } = await makeEvents()
    await promptHook({ sessionID: "s1", messageID: "m1", prompt: { text: "go" }, delivery: "steer" })
    contextHook(contextEvent("s1"))
    // worker session event
    const workerEv = { sessionID: "w1", agent: "phantom.worker", model: { providerID: "opencode", id: "free" }, tools: {}, system: [] as unknown[] }
    contextHook(workerEv)
    expect(workerEv.system.length).toBe(0)
    await dispose?.()
  })

  // 7. Continuation events do not trigger duplicate injection.
  it("continuation events do not trigger duplicate injection", async () => {
    const { promptHook, contextHook, dispose } = await makeEvents()
    await promptHook({ sessionID: "s1", messageID: "m1", prompt: { text: "go" }, delivery: "steer" })
    contextHook(contextEvent("s1"))
    // Phantom-internal continuation prompt (not a new user request)
    await promptHook({ sessionID: "s1", messageID: "m2", prompt: { text: "worker done" }, delivery: "steer", metadata: { phantomInternal: true, phantomOrigin: "continuation", phantomInjection: "injected" } })
    const ev = contextEvent("s1")
    contextHook(ev)
    expect(ev.system.length).toBe(0) // no duplicate parent-note injection
    await dispose?.()
  })

  // 8. Build does not unexpectedly replace the orchestrator.
  it("does not auto-switch agent / Build does not replace orchestrator", async () => {
    const { promptHook, contextHook, dispose, ctx } = await makeEvents()
    const switchAgent = vi.fn()
    ;(ctx as { session: { switchAgent?: unknown } }).session.switchAgent = switchAgent
    await promptHook({ sessionID: "s1", messageID: "m1", prompt: { text: "hi" }, delivery: "steer" })
    contextHook(contextEvent("s1"))
    // Parent orchestrator is never replaced; switchAgent is never called.
    expect(switchAgent).not.toHaveBeenCalled()
    await dispose?.()
  })

  // 9. Original attachments and message content remain intact.
  it("original attachments and message content remain intact", async () => {
    const { promptHook, dispose } = await makeEvents()
    const original = { text: "look at this", files: [{ uri: "file:///x.png", source: { type: "uri", uri: "file:///x.png" }, name: "x.png" }], agents: [], skills: [] }
    const frozen = JSON.parse(JSON.stringify(original))
    await promptHook({ sessionID: "s1", messageID: "m1", prompt: original, delivery: "steer" })
    // event.prompt not mutated
    expect(original).toEqual(frozen)
    await dispose?.()
  })

  // 10. Normal mode does not receive the orchestrator note.
  it("normal mode does not receive the orchestrator note", async () => {
    // Pure guard: normal mode => inactive => no injection.
    const { isOrchestratorModeActive } = await import("../src/orchestrator/prompt-injection.js")
    expect(isOrchestratorModeActive("normal")).toBe(false)
    expect(isOrchestratorModeActive("automatic")).toBe(true)
    expect(isOrchestratorModeActive("manual")).toBe(true)
  })
})
