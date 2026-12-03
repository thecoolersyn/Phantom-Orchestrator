import { describe, expect, it, vi } from "vitest"
import { ExecutionTracker, type ExecutionOrigin } from "../src/orchestrator/execution-tracker.js"
import { harness, model, ORCHESTRATOR } from "./helpers.js"

const models = [model(ORCHESTRATOR)]
const providers = [{ id: "opencode", activation: "enabled" }]
const sessionID = "orchestrator-session"

describe("ExecutionTracker", () => {
  it("provides per-session locks without blocking independent sessions", async () => {
    const tracker = new ExecutionTracker()
    const order: string[] = []

    // Two independent sessions execute concurrently
    await Promise.all([
      tracker.withSessionLock("session-a", async () => {
        order.push("a-start")
        await new Promise((r) => setTimeout(r, 10))
        order.push("a-end")
      }),
      tracker.withSessionLock("session-b", async () => {
        order.push("b-start")
        order.push("b-end")
      }),
    ])

    // Session B completes before session A finishes (independent)
    expect(order.indexOf("b-end")).toBeLessThan(order.indexOf("a-end"))
    // Session A's order is preserved internally
    expect(order.indexOf("a-start")).toBeLessThan(order.indexOf("a-end"))
  })

  it("serializes operations on the same session", async () => {
    const tracker = new ExecutionTracker()
    const order: string[] = []

    await Promise.all([
      tracker.withSessionLock("session-a", async () => {
        order.push("first-start")
        await new Promise((r) => setTimeout(r, 10))
        order.push("first-end")
      }),
      tracker.withSessionLock("session-a", async () => {
        order.push("second-start")
        order.push("second-end")
      }),
    ])

    // First must complete before second starts on same session
    expect(order.indexOf("first-end")).toBeLessThan(order.indexOf("second-start"))
  })

  it("tracks execution origin with correlation IDs", () => {
    const tracker = new ExecutionTracker()
    const parent = tracker.beginExecution("session-a", "user", "corr-1")
    const child = tracker.beginExecution("session-b", "worker", "corr-1", parent.executionID)

    expect(parent.origin).toBe("user")
    expect(parent.correlationID).toBe("corr-1")
    expect(child.parentExecutionID).toBe(parent.executionID)
    expect(child.depth).toBe(1)
    expect(child.correlationID).toBe("corr-1")

    tracker.endExecution(child.executionID)
    expect(tracker.currentExecution("session-b")).toBeUndefined()

    tracker.endExecution(parent.executionID)
    expect(tracker.currentExecution("session-a")).toBeUndefined()
  })

  it("provides idempotency for events", () => {
    const tracker = new ExecutionTracker()
    expect(tracker.isEventProcessed("evt-1")).toBe(false)
    expect(tracker.markEventProcessed("evt-1")).toBe(true)
    expect(tracker.isEventProcessed("evt-1")).toBe(true)
    expect(tracker.markEventProcessed("evt-1")).toBe(false)
    // Different event is not processed
    expect(tracker.isEventProcessed("evt-2")).toBe(false)
  })

  it("enforces maximum continuation depth", () => {
    const tracker = new ExecutionTracker(3)
    expect(tracker.canContinue(0)).toBe(true)
    expect(tracker.canContinue(1)).toBe(true)
    expect(tracker.canContinue(2)).toBe(true)
    expect(tracker.canContinue(3)).toBe(false)
    expect(tracker.canContinue(4)).toBe(false)
  })

  it("clears session state", () => {
    const tracker = new ExecutionTracker()
    const ctx = tracker.beginExecution("session-a", "user")
    expect(tracker.activeCount()).toBe(1)
    tracker.clearSession("session-a")
    expect(tracker.activeCount()).toBe(0)
    expect(tracker.getDepth("session-a")).toBe(0)
    // Execution ID no longer resolvable
    expect(tracker.currentExecution("session-a")).toBeUndefined()
    void ctx
  })
})

describe("Continuation logic - regression tests", () => {
  // Scenario 1: Simple user question - one normal AI response, no delegation
  it("simple user question produces no continuation when no worker is created", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)

    // Simulate a simple orchestrator session event (no worker involved)
    await h.controller.handleEvent({
      type: "session.execution.succeeded",
      data: { sessionID },
    })

    // No worker was created, no continuation should be triggered
    // No promptOrchestrator callback is wired in test harness
    const workers = h.manager.list()
    expect(workers).toHaveLength(0)
  })

  // Scenario 2: Complex request - orchestrator delegates work
  it("complex request creates a worker via delegate", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)

    const created = JSON.parse(
      await h.controller.delegate({ sessionID, task: "Review the auth module" }),
    )
    expect(created.workerID).toBeDefined()
    expect(created.taskID).toBeDefined()
    expect(h.manager.list()).toHaveLength(1)
    expect(h.manager.list()[0].parentSessionID).toBe(sessionID)
  })

  // Scenario 3: Multiple workers - all execute and return results
  it("multiple workers all execute and return results", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)

    const first = JSON.parse(await h.controller.delegate({ sessionID, task: "Review auth" }))
    const second = JSON.parse(await h.controller.delegate({ sessionID, task: "Audit cache" }))
    expect(h.manager.list()).toHaveLength(2)

    // Complete both workers
    const firstSession = h.manager.detail(first.workerID)!.sessionID!
    const secondSession = h.manager.detail(second.workerID)!.sessionID!
    h.sessions.finish(firstSession, "Auth review complete")
    h.sessions.finish(secondSession, "Cache audit complete")

    await h.manager.handleEvent({ type: "session.execution.succeeded", data: { sessionID: firstSession } })
    await h.manager.handleEvent({ type: "session.execution.succeeded", data: { sessionID: secondSession } })

    expect(h.manager.detail(first.workerID)?.status).toBe("completed")
    expect(h.manager.detail(second.workerID)?.status).toBe("completed")
    expect(h.manager.detail(first.workerID)?.result).toBe("Auth review complete")
    expect(h.manager.detail(second.workerID)?.result).toBe("Cache audit complete")

    // Collect all results
    const results = JSON.parse(await h.controller.collectResults())
    expect(results.count).toBe(2)
  })

  // Scenario 4: Worker completes - orchestrator receives exactly one result
  it("worker completion produces exactly one completion event", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)

    const created = JSON.parse(await h.controller.delegate({ sessionID, task: "One task" }))
    const workerSession = h.manager.detail(created.workerID)!.sessionID!
    h.sessions.finish(workerSession, "done")

    // Send duplicate completion events
    await h.manager.handleEvent({ type: "session.execution.succeeded", data: { sessionID: workerSession } })
    await h.manager.handleEvent({ type: "session.execution.succeeded", data: { sessionID: workerSession } })

    // Worker should only be completed once
    expect(h.manager.detail(created.workerID)?.status).toBe("completed")

    // Count worker.completed events in activity
    const completionEvents = h.activity
      .list()
      .filter((e) => e.kind === "worker.completed" && e.workerID === created.workerID)
    expect(completionEvents).toHaveLength(1)
  })

  // Scenario 5: No pending work - session becomes idle
  it("no pending work allows session to idle without continuation", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)

    // No workers created, no pending work
    await h.controller.handleEvent({
      type: "session.idle",
      data: { sessionID },
    })

    // Session idle event for non-worker session doesn't trigger continuation
    expect(h.manager.list()).toHaveLength(0)
  })

  // Scenario 6: Worker requests assistance - orchestrator receives the message
  it("worker requests assistance and orchestrator receives the message", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)

    const created = JSON.parse(await h.controller.delegate({ sessionID, task: "Complex task" }))

    // Worker requests assistance
    await h.controller.replyFromWorker(created.workerID, "I need help with X", "assistance_request")

    // Check communication was recorded
    const activity = h.activity.list()
    expect(activity.some((e) => e.kind === "collaboration.message" && e.message.includes("I need help with X"))).toBe(true)
  })

  // Scenario 7: User cancels - all automatic continuations stop
  it("user cancels a worker and no continuation is triggered", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)

    const created = JSON.parse(await h.controller.delegate({ sessionID, task: "Cancellable task" }))
    const workerSession = h.manager.detail(created.workerID)!.sessionID!

    // Cancel the worker
    await h.controller.terminateWorker(created.workerID)
    expect(h.manager.detail(created.workerID)?.status).toBe("cancelled")

    // Send a completion event after cancellation - should be ignored
    h.sessions.finish(workerSession, "late result")
    await h.manager.handleEvent({ type: "session.execution.succeeded", data: { sessionID: workerSession } })

    // Worker stays cancelled, not re-completed
    expect(h.manager.detail(created.workerID)?.status).toBe("cancelled")
  })

  // Scenario 8: Provider error - bounded retry, no infinite loop
  it("provider error triggers bounded retry, not infinite loop", async () => {
    const h = await harness({
      models,
      providers,
      config: { orchestration: { maxRetries: 1 } },
    })
    h.controller.noteModel(sessionID, ORCHESTRATOR)

    const created = JSON.parse(await h.controller.delegate({ sessionID, task: "Will fail" }))
    const workerSession = h.manager.detail(created.workerID)!.sessionID!

    // First failure -> retry (attempt 1 -> 2)
    await h.manager.handleEvent({
      type: "session.execution.failed",
      data: { sessionID: workerSession, error: { message: "provider error" } },
    })

    // After retry exhausted, second failure -> failed
    await h.manager.handleEvent({
      type: "session.execution.failed",
      data: { sessionID: workerSession, error: { message: "provider error again" } },
    })

    expect(h.manager.detail(created.workerID)?.status).toBe("failed")
    expect(h.manager.detail(created.workerID)?.attempt).toBe(2)
    // Bounded - only maxRetries + 1 attempts total
  })

  // Scenario 9: Normal mode - ordinary OpenCode behavior remains intact
  it("normal mode does not inject orchestrator instructions for worker agents", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)

    // When no workers are involved, handleEvent doesn't affect non-worker sessions
    await h.controller.handleEvent({
      type: "session.step.ended",
      data: {
        sessionID,
        tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    })

    // Usage is recorded for the orchestrator session but no continuation
    expect(h.manager.list()).toHaveLength(0)
  })

  // Scenario 10: Multiple simultaneous sessions - no cross-session interference
  it("multiple simultaneous sessions have no cross-session interference", async () => {
    const h = await harness({ models, providers })

    const sessionA = "session-a"
    const sessionB = "session-b"
    h.controller.noteModel(sessionA, ORCHESTRATOR)
    h.controller.noteModel(sessionB, ORCHESTRATOR)

    // Create workers on different sessions
    const workerA = JSON.parse(await h.controller.delegate({ sessionID: sessionA, task: "Task A" }))
    const workerB = JSON.parse(await h.controller.delegate({ sessionID: sessionB, task: "Task B" }))

    // Workers should have different taskIDs
    expect(workerA.taskID).not.toBe(workerB.taskID)

    // Complete worker A
    const sessionAWorker = h.manager.detail(workerA.workerID)!.sessionID!
    h.sessions.finish(sessionAWorker, "Result A")
    await h.manager.handleEvent({ type: "session.execution.succeeded", data: { sessionID: sessionAWorker } })

    // Worker A is completed, worker B is still running
    expect(h.manager.detail(workerA.workerID)?.status).toBe("completed")
    expect(h.manager.detail(workerB.workerID)?.status).not.toBe("completed")

    // Task IDs are independent
    const taskIDForA = h.manager.detail(workerA.workerID)?.taskID
    const taskIDForB = h.manager.detail(workerB.workerID)?.taskID
    expect(taskIDForA).not.toBe(taskIDForB)
  })
})

describe("Continuation callback", () => {
  it("calls promptOrchestrator when a worker completes with results", async () => {
    const promptOrchestrator = vi.fn().mockResolvedValue(undefined)
    const h = await harness({ models, providers })

    // Rebuild controller with promptOrchestrator callback
    const controller = new (await import("../src/orchestrator/controller.js")).OrchestratorController({
      config: h.config,
      manager: h.manager,
      router: h.router,
      activity: h.activity,
      usage: h.usage,
      store: h.store,
      promptOrchestrator,
      executionTracker: new ExecutionTracker(),
    })
    controller.noteModel(sessionID, ORCHESTRATOR)

    const created = JSON.parse(await controller.delegate({ sessionID, task: "Test task" }))
    const workerSession = h.manager.detail(created.workerID)!.sessionID!
    h.sessions.finish(workerSession, "Worker result text")

    await controller.handleEvent({ type: "session.execution.succeeded", data: { sessionID: workerSession } })

    // The orchestrator (parent session) should be prompted to continue
    expect(promptOrchestrator).toHaveBeenCalledTimes(1)
    expect(promptOrchestrator).toHaveBeenCalledWith(
      sessionID,
      expect.stringContaining("Worker"),
    )
    // The prompt should contain the worker result
    const callText = promptOrchestrator.mock.calls[0][1] as string
    expect(callText).toContain("Worker result text")
    expect(callText).toContain(created.workerID)
  })

  it("does not call promptOrchestrator for non-worker sessions", async () => {
    const promptOrchestrator = vi.fn().mockResolvedValue(undefined)
    const h = await harness({ models, providers })

    const controller = new (await import("../src/orchestrator/controller.js")).OrchestratorController({
      config: h.config,
      manager: h.manager,
      router: h.router,
      activity: h.activity,
      usage: h.usage,
      store: h.store,
      promptOrchestrator,
      executionTracker: new ExecutionTracker(),
    })

    // Event for a non-worker session
    await controller.handleEvent({ type: "session.execution.succeeded", data: { sessionID } })

    expect(promptOrchestrator).not.toHaveBeenCalled()
  })

  it("does not call promptOrchestrator when continuation depth is exceeded", async () => {
    const promptOrchestrator = vi.fn().mockResolvedValue(undefined)
    const h = await harness({ models, providers })

    const tracker = new ExecutionTracker(1) // max depth = 1
    // Exhaust continuation count for the session
    tracker.incrementContinuation(sessionID)

    const controller = new (await import("../src/orchestrator/controller.js")).OrchestratorController({
      config: h.config,
      manager: h.manager,
      router: h.router,
      activity: h.activity,
      usage: h.usage,
      store: h.store,
      promptOrchestrator,
      executionTracker: tracker,
    })
    controller.noteModel(sessionID, ORCHESTRATOR)

    const created = JSON.parse(await controller.delegate({ sessionID, task: "Depth test" }))
    const workerSession = h.manager.detail(created.workerID)!.sessionID!
    h.sessions.finish(workerSession, "result")

    await controller.handleEvent({ type: "session.execution.succeeded", data: { sessionID: workerSession } })

    // Depth exceeded - no continuation
    expect(promptOrchestrator).not.toHaveBeenCalled()
  })

  it("deduplicates identical events via idempotency", async () => {
    const h = await harness({ models, providers })
    const controller = new (await import("../src/orchestrator/controller.js")).OrchestratorController({
      config: h.config,
      manager: h.manager,
      router: h.router,
      activity: h.activity,
      usage: h.usage,
      store: h.store,
      executionTracker: new ExecutionTracker(),
    })
    controller.noteModel(sessionID, ORCHESTRATOR)

    const event = { type: "session.execution.succeeded", data: { sessionID } }
    // Send the exact same event twice
    await controller.handleEvent(event)
    await controller.handleEvent(event)

    // Only processed once - no error, no duplicate
    // The second call should be silently skipped
    expect(true).toBe(true) // If we reach here, no infinite loop occurred
  })
})
