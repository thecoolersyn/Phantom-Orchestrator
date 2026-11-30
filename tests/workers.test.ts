import { describe, expect, it } from "vitest"
import { harness, model, ORCHESTRATOR } from "./helpers.js"

const models = [model(ORCHESTRATOR)]
const providers = [{ id: "opencode", activation: "enabled" }]
const sessionID = "orchestrator-session"

describe("worker management", () => {
  it("creates dynamic workers with unique IDs and inherits the orchestrator model in follow mode", async () => {
    const h = await harness({ models, providers, config: { models: { routingMode: "follow" } } })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const first = JSON.parse(await h.controller.delegate({ sessionID, task: "Review auth module" }))
    const second = JSON.parse(await h.controller.delegate({ sessionID, task: "Audit caching layer" }))
    expect(first.workerID).not.toBe(second.workerID)
    expect(first.model).toEqual(ORCHESTRATOR)
    expect(h.manager.summaries()).toHaveLength(2)
    expect(h.activity.list().some((event) => event.kind === "worker.created")).toBe(true)
  })

  it("runs workers in parallel up to the configured limit", async () => {
    const h = await harness({
      models,
      providers,
      config: { orchestration: { maxWorkers: 3 }, usage: { maxConcurrentWorkers: 3 } },
    })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    for (let index = 0; index < 3; index++) {
      await h.controller.delegate({ sessionID, task: `Task ${index}` })
    }
    expect(h.manager.activeCount()).toBe(3)
    expect(h.sessions.sessions.size).toBe(3)
    await expect(h.controller.delegate({ sessionID, task: "Overflow" })).rejects.toThrow(/concurrent workers/i)
  })

  it("honors task dependencies until prerequisites complete", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const first = JSON.parse(await h.controller.delegate({ sessionID, task: "Prerequisite" }))
    const second = JSON.parse(
      await h.controller.delegate({ sessionID, task: "Dependent", dependsOn: [first.workerID] }),
    )
    const dependent = h.manager.summaries().find((worker) => worker.workerID === second.workerID)
    expect(dependent?.status).toBe("queued")
    expect(h.sessions.sessions.size).toBe(1)

    const firstSession = h.sessions.sessions.get(h.manager.detail(first.workerID)!.sessionID!)!
    h.sessions.finish(firstSession.id, "done")
    await h.manager.handleEvent({ type: "session.execution.succeeded", data: { sessionID: firstSession.id } })
    expect(h.manager.summaries().find((worker) => worker.workerID === second.workerID)?.status).toBe("running")
  })

  it("retries a failed worker in its existing session, then completes", async () => {
    const h = await harness({ models, providers, config: { orchestration: { maxRetries: 1 } } })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const created = JSON.parse(await h.controller.delegate({ sessionID, task: "Flaky task" }))
    const session = h.sessions.sessions.get(h.manager.detail(created.workerID)!.sessionID!)!
    const sessionCount = h.sessions.sessions.size

    await h.manager.handleEvent({
      type: "session.execution.failed",
      data: { sessionID: session.id, error: { message: "temporary failure" } },
    })
    const worker = h.manager.detail(created.workerID)!
    expect(worker.status).toBe("running")
    expect(worker.attempt).toBe(2)
    expect(session.prompts.length).toBe(2)
    expect(h.sessions.sessions.size).toBe(sessionCount)

    h.sessions.finish(session.id, "recovered")
    await h.manager.handleEvent({ type: "session.execution.succeeded", data: { sessionID: session.id } })
    expect(h.manager.detail(created.workerID)?.status).toBe("completed")
  })

  it("cancels a worker on request", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const created = JSON.parse(await h.controller.delegate({ sessionID, task: "Long running" }))
    expect(await h.controller.terminateWorker(created.workerID)).toContain("cancelled")
    expect(h.manager.detail(created.workerID)?.status).toBe("cancelled")
    expect(h.activity.list().some((event) => event.kind === "worker.cancelled")).toBe(true)
  })

  it("detects overlapping write claims and puts the later worker in patch-only mode", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    await h.controller.delegate({ sessionID, task: "First edit", files: [{ path: "src/app.ts", mode: "write" }] })
    await h.controller.delegate({ sessionID, task: "Second edit", files: [{ path: "src/app.ts", mode: "write" }] })
    expect(h.activity.list().some((event) => event.kind === "conflict.detected")).toBe(true)
    const second = h.manager.summaries()[1]
    const session = h.sessions.sessions.get(h.manager.detail(second.workerID)!.sessionID!)!
    expect((session.input.permissions ?? []).some((rule) => rule.action === "edit" && rule.effect === "deny")).toBe(true)
    expect(session.prompts[0]).toContain("PATCH-ONLY MODE")
  })

  it("collects results and records tool activity without exposing private reasoning", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const created = JSON.parse(await h.controller.delegate({ sessionID, task: "Inspect repository" }))
    const detail = h.manager.detail(created.workerID)!
    const session = h.sessions.sessions.get(detail.sessionID!)!
    await h.manager.recordTool({
      sessionID: session.id,
      tool: "read",
      callID: "call-1",
      input: { filePath: "src/index.ts", apiKey: "sk-secretvalue" },
      status: "started",
    })
    await h.manager.recordTool({ sessionID: session.id, tool: "read", callID: "call-1", status: "completed" })
    h.sessions.finish(session.id, "Found 2 issues", 1)
    await h.manager.handleEvent({ type: "session.execution.succeeded", data: { sessionID: session.id } })
    const result = JSON.parse(await h.controller.collectResults([created.workerID]))
    expect(result.results[0].result).toBe("Found 2 issues")
    const activityText = JSON.stringify(h.activity.list())
    expect(activityText).not.toContain("sk-secretvalue")
    expect(activityText).not.toContain("chain-of-thought")
    expect(h.manager.detail(created.workerID)!.tools.length).toBe(2)
  })
})
