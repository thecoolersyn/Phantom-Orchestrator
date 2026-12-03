import { describe, expect, it } from "vitest"
import { harness, model, ORCHESTRATOR, configWith } from "./helpers.js"
import { validateConfig, DEFAULT_CONFIG } from "../src/config/schema.js"
import { jsonSafe } from "../src/utils/json.js"
import { CommunicationBroker } from "../src/communication/broker.js"
import { MemoryHistoryStore } from "../src/storage/database.js"

const models = [model(ORCHESTRATOR)]
const providers = [{ id: "opencode", activation: "enabled" }]
const sessionID = "orchestrator-session"

describe("bug fixes from reports.md", () => {
  // ---- BUG-001 ----
  it("BUG-001: pausing interrupts the session, ignores events, keeps concurrency slot", async () => {
    const h = await harness({ models, providers, config: { orchestration: { maxWorkers: 1 } } })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const a = JSON.parse(await h.controller.delegate({ sessionID, task: "A" }))
    const b = JSON.parse(await h.controller.delegate({ sessionID, task: "B" }))
    const aSess = h.manager.detail(a.workerID)!.sessionID!

    expect(await h.controller.pauseWorker(a.workerID)).toBe(true)
    expect(h.manager.detail(a.workerID)?.status).toBe("paused")
    // slot retained; queued worker not dispatched while paused
    expect(h.manager.detail(b.workerID)?.status).toBe("queued")

    const usageBefore = h.usage.all().length
    await h.manager.handleEvent({ type: "session.tool.called", data: { sessionID: aSess, tool: "x", id: "c1" } })
    h.sessions.finish(aSess, "done")
    await h.manager.handleEvent({ type: "session.execution.succeeded", data: { sessionID: aSess } })
    await h.manager.handleEvent({ type: "session.step.ended", data: { sessionID: aSess, tokens: { input: 10, output: 5 } } })
    await h.manager.handleEvent({ type: "session.execution.interrupted", data: { sessionID: aSess } })
    expect(h.manager.detail(a.workerID)?.status).toBe("paused")
    expect(h.usage.all().length).toBe(usageBefore)
  })

  // ---- BUG-002 ----
  it("BUG-002: resume reuses the existing session; no second session; stale events don't leak", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const a = JSON.parse(await h.controller.delegate({ sessionID, task: "A" }))
    const aSess = h.manager.detail(a.workerID)!.sessionID!
    const sessionCount = h.sessions.sessions.size

    await h.controller.pauseWorker(a.workerID)
    expect(await h.controller.resumeWorker(a.workerID)).toBe(true)
    expect(h.sessions.sessions.size).toBe(sessionCount)
    expect(h.manager.detail(a.workerID)?.sessionID).toBe(aSess)

    h.sessions.finish(aSess, "done")
    await h.manager.handleEvent({ type: "session.execution.succeeded", data: { sessionID: aSess } })
    expect(h.manager.detail(a.workerID)?.status).toBe("completed")
  })

  // ---- BUG-003 ----
  it("BUG-003: no unhandled promise rejection on fire-and-forget send", async () => {
    const store = new MemoryHistoryStore(); await store.init()
    const broker = new CommunicationBroker({
      config: configWith({ communication: { maxMessagesPerTask: 1 } }),
      store, listPeers: () => [], deliver: async () => true,
    })
    await broker.init()
    const unhandled: unknown[] = []
    const onU = (e: unknown) => { unhandled.push(e) }
    process.on("unhandledRejection", onU)
    await broker.send({ taskID: "t", from: "a", to: null, body: "first" })
    expect(broker.publishFinding({ taskID: "t", author: "a", title: "x", detail: "y" }).id).toBeTruthy()
    await new Promise((r) => setTimeout(r, 10))
    process.off("unhandledRejection", onU)
    expect(unhandled.length).toBe(0)
  })

  // ---- BUG-004 ----
  it("BUG-004: sendMessage rejects terminal workers; no usage recorded for terminal sessions", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const a = JSON.parse(await h.controller.delegate({ sessionID, task: "A" }))
    const aSess = h.manager.detail(a.workerID)!.sessionID!
    h.sessions.finish(aSess, "done")
    await h.manager.handleEvent({ type: "session.execution.succeeded", data: { sessionID: aSess } })
    expect(h.manager.detail(a.workerID)?.status).toBe("completed")

    await expect(h.controller.sendMessage(a.workerID, "more")).rejects.toThrow(/terminal/i)
    const before = h.usage.all().length
    await h.manager.handleEvent({ type: "session.step.ended", data: { sessionID: aSess, tokens: { input: 100, output: 50 } } })
    await h.manager.handleEvent({ type: "session.usage.updated", data: { sessionID: aSess, tokens: { input: 100, output: 50 } } })
    expect(h.usage.all().length).toBe(before)
  })

  // ---- BUG-005 ----
  it("BUG-005: invalid known config values fall back to defaults", () => {
    const { config } = validateConfig({
      communication: { maxMessagesPerTask: -1, maxMessageChars: -1, rateLimitPerMinute: -1, maxThreadDepth: -1, deliveryRetries: -1, deliveryTimeoutMs: -1, maxCollaborationDepth: -1 },
      models: { phantomRouter: { modelsPath: "models", enabled: "yes" }, preferFreeModels: "yes" },
      orchestration: { requireUserApprovalForPaidModels: "false", parallelExecution: "false" },
      security: { allowDestructiveTools: "no", redactSecrets: "no" },
    })
    expect(config.communication.maxMessageChars).toBe(DEFAULT_CONFIG.communication.maxMessageChars)
    expect(config.communication.maxMessagesPerTask).toBe(DEFAULT_CONFIG.communication.maxMessagesPerTask)
    expect(config.communication.deliveryRetries).toBe(DEFAULT_CONFIG.communication.deliveryRetries)
    expect(config.models.phantomRouter.modelsPath).toBe(DEFAULT_CONFIG.models.phantomRouter.modelsPath)
    expect(config.models.phantomRouter.enabled).toBe(DEFAULT_CONFIG.models.phantomRouter.enabled)
    expect(config.orchestration.parallelExecution).toBe(DEFAULT_CONFIG.orchestration.parallelExecution)
    expect(config.security.redactSecrets).toBe(DEFAULT_CONFIG.security.redactSecrets)
    // deliveryRetries=0 is valid
    expect(validateConfig({ communication: { deliveryRetries: 0 } }).config.communication.deliveryRetries).toBe(0)
  })

  // ---- BUG-006 ----
  it("BUG-006: orchestration.parallelExecution=false limits concurrency to 1", async () => {
    const h = await harness({ models, providers, config: { orchestration: { parallelExecution: false, maxWorkers: 5 } } })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const a = JSON.parse(await h.controller.delegate({ sessionID, task: "A" }))
    const b = JSON.parse(await h.controller.delegate({ sessionID, task: "B" }))
    const running = h.manager.list().filter((w) => ["running", "initializing"].includes(w.status)).length
    expect(running).toBe(1)
    expect(h.manager.detail(b.workerID)?.status).toBe("queued")
    void a
  })

  // ---- BUG-007 ----
  it("BUG-007: worker creation blocked in normal mode", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    h.manager.setOrchestratorMode("normal")
    await expect(h.controller.delegate({ sessionID, task: "X" })).rejects.toThrow(/normal mode/i)
    h.manager.setOrchestratorMode("automatic")
    await expect(h.controller.delegate({ sessionID, task: "X" })).resolves.toBeTruthy()
  })

  // ---- BUG-011 ----
  it("BUG-011: byModel preserves slash in model id", async () => {
    const h = await harness({ models, providers })
    await h.usage.recordStep({ sessionID: "s", model: { providerID: "openrouter", id: "google/gemini-2.0-flash" }, input: 10, output: 5 })
    const row = h.usage.byModel().find((r) => r.provider === "openrouter")!
    expect(row.model).toBe("google/gemini-2.0-flash")
  })

  // ---- BUG-012 ----
  it("BUG-012: jsonSafe sanitizes NaN/Infinity", () => {
    expect(jsonSafe(NaN)).toBe(0)
    expect(jsonSafe(Infinity)).toBe(0)
    expect(jsonSafe(-Infinity)).toBe(0)
    expect(JSON.stringify(jsonSafe({ a: NaN, b: Infinity }))).toBe(JSON.stringify({ a: 0, b: 0 }))
  })

  // ---- BUG-014 ----
  it("BUG-014: orchestrator_reply binds workerID to caller session", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const a = JSON.parse(await h.controller.delegate({ sessionID, task: "A" }))
    const b = JSON.parse(await h.controller.delegate({ sessionID, task: "B" }))
    const aSess = h.manager.detail(a.workerID)!.sessionID!
    // worker A cannot reply as worker B
    const replyTool = (await import("../src/orchestrator/decision-tools.js")).createOrchestratorTools(h.controller).find((t) => t.name === "reply")!
    await expect(replyTool.execute({ workerID: b.workerID, message: "spoof" }, { sessionID: aSess })).rejects.toThrow(/mismatch|not a recognized/i)
    // worker A can reply as itself
    const ok = await replyTool.execute({ workerID: a.workerID, message: "hi" }, { sessionID: aSess })
    expect(ok.content).toContain("accepted")
  })

  // ---- BUG-016 ----
  it("BUG-016: ExecutionTracker prunes locks + tracks depth", async () => {
    const { ExecutionTracker } = await import("../src/orchestrator/execution-tracker.js")
    const t = new ExecutionTracker()
    await t.withSessionLock("s", async () => {})
    expect((t as unknown as { locks: Map<string, unknown> }).locks.size).toBe(0)
    const parent = t.beginExecution("s", "user")
    const child = t.beginExecution("s", "worker", undefined, parent.executionID)
    expect(child.depth).toBeGreaterThan(0)
    t.clearSession("s")
    expect((t as unknown as { locks: Map<string, unknown> }).locks.size).toBe(0)
  })

  // ---- BUG-021 ----
  it("BUG-021: reportedCost-only increase is not dropped", async () => {
    const h = await harness({ models, providers })
    const base = { sessionID: "s9", model: ORCHESTRATOR, input: 100, output: 40 }
    await h.usage.recordSessionTotal({ ...base, reportedCost: 0.01 })
    const rec = await h.usage.recordSessionTotal({ ...base, reportedCost: 0.02 }) // no token change, cost up
    expect(rec).toBeDefined()
    expect(rec!.total).toBe(0)
  })
})
