import { describe, expect, it } from "vitest"
import { IDLE_DEBOUNCE_MS } from "../src/agents/worker-manager.js"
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
    const overflow = JSON.parse(await h.controller.delegate({ sessionID, task: "Overflow" }))
    expect(overflow.status).toBe("queued")
    expect(h.sessions.sessions.size).toBe(3)
    expect(h.manager.activeCount()).toBe(4)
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
    const rules = session.input.permissions ?? []
    expect(rules.some((rule) => rule.action === "edit" && rule.effect === "deny")).toBe(true)
    expect(rules.some((rule) => rule.action === "write" && rule.effect === "deny")).toBe(true)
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

  it("serializes concurrent delegates: one session per worker and the limit is respected", async () => {
    const h = await harness({
      models,
      providers,
      config: { orchestration: { maxWorkers: 2 }, usage: { maxConcurrentWorkers: 2 } },
    })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const attempts = await Promise.allSettled(
      Array.from({ length: 6 }, (_, index) => h.controller.delegate({ sessionID, task: `Parallel ${index}` })),
    )
    const created = attempts.filter(
      (result): result is PromiseFulfilledResult<string> => result.status === "fulfilled",
    )
    expect(created).toHaveLength(6)
    expect(attempts.every((result) => result.status === "fulfilled")).toBe(true)

    const ids = created.map((result) => JSON.parse(result.value).workerID as string)
    expect(new Set(ids).size).toBe(6)
    const statuses = ids.map((id) => h.manager.detail(id)!.status)
    expect(statuses.filter((status) => status === "running" || status === "initializing")).toHaveLength(2)
    expect(statuses.filter((status) => status === "queued")).toHaveLength(4)
    const sessions = ids
      .map((id) => h.manager.detail(id)!.sessionID!)
      .filter((session): session is string => !!session)
    expect(new Set(sessions).size).toBe(2)
    expect(h.sessions.sessions.size).toBe(2)
    expect(h.manager.activeCount()).toBe(6)
  })

  it("ignores late and duplicate events after a worker is terminal", async () => {
    const h = await harness({ models, providers, config: { orchestration: { maxRetries: 1 } } })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const created = JSON.parse(await h.controller.delegate({ sessionID, task: "Finish first" }))
    const session = h.sessions.sessions.get(h.manager.detail(created.workerID)!.sessionID!)!
    h.sessions.finish(session.id, "final answer")

    await Promise.all([
      h.manager.handleEvent({ type: "session.execution.succeeded", data: { sessionID: session.id } }),
      h.manager.handleEvent({ type: "session.execution.succeeded", data: { sessionID: session.id } }),
      h.manager.handleEvent({ type: "session.tool.called", data: { sessionID: session.id, id: "late", tool: "read" } }),
      h.manager.handleEvent({ type: "session.tool.success", data: { sessionID: session.id, tool: "read" } }),
      h.manager.handleEvent({ type: "session.step.started", data: { sessionID: session.id } }),
      h.manager.handleEvent({ type: "session.idle", data: { sessionID: session.id } }),
    ])

    const detail = h.manager.detail(created.workerID)!
    expect(detail.status).toBe("completed")
    expect(detail.attempt).toBe(1)
    expect(detail.tools).toHaveLength(0)
    expect(h.sessions.sessions.size).toBe(1)
  })

  it("cascades failed prerequisites to descendants and rejects already-terminal dependencies", async () => {
    const h = await harness({ models, providers, config: { orchestration: { maxRetries: 0 } } })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const first = JSON.parse(await h.controller.delegate({ sessionID, task: "Prerequisite" }))
    const second = JSON.parse(
      await h.controller.delegate({ sessionID, task: "Dependent", dependsOn: [first.workerID] }),
    )
    const third = JSON.parse(
      await h.controller.delegate({ sessionID, task: "Grandchild", dependsOn: [second.workerID] }),
    )
    expect(h.manager.summary(second.workerID)?.status).toBe("queued")
    const firstSession = h.sessions.sessions.get(h.manager.detail(first.workerID)!.sessionID!)!

    await h.manager.handleEvent({
      type: "session.execution.failed",
      data: { sessionID: firstSession.id, error: { message: "boom" } },
    })

    const summaries = h.manager.summaries()
    expect(summaries.find((worker) => worker.workerID === first.workerID)?.status).toBe("failed")
    const dependent = summaries.find((worker) => worker.workerID === second.workerID)!
    expect(dependent.status).toBe("failed")
    expect(dependent.error).toContain(first.workerID)
    expect(summaries.find((worker) => worker.workerID === third.workerID)?.status).toBe("failed")
    expect(h.sessions.sessions.size).toBe(1)
    await expect(
      h.controller.delegate({ sessionID, task: "Reuse failure", dependsOn: [first.workerID] }),
    ).rejects.toThrow(/already failed/)
    await expect(
      h.controller.delegate({ sessionID, task: "Unknown dependency", dependsOn: ["missing"] }),
    ).rejects.toThrow(/unknown dependency/i)
  })

  it("routes errored aggregates through fail and keeps text from the last assistant message with text", async () => {
    const h = await harness({ models, providers, config: { orchestration: { maxRetries: 0 } } })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const created = JSON.parse(await h.controller.delegate({ sessionID, task: "Errored result" }))
    const session = h.sessions.sessions.get(h.manager.detail(created.workerID)!.sessionID!)!
    session.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "partial" }] })
    session.messages.push({ type: "assistant", finish: "error", error: { message: "provider exploded" } })

    expect((await h.manager.executor.result(session.id)).text).toBe("partial")
    await h.manager.handleEvent({ type: "session.execution.succeeded", data: { sessionID: session.id } })
    const detail = h.manager.detail(created.workerID)!
    expect(detail.status).toBe("failed")
    expect(detail.error).toContain("provider exploded")
  })

  it("does not finish on idle before the final assistant text arrives", async () => {
    const h = await harness({ models, providers, config: { orchestration: { maxRetries: 0 } } })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const created = JSON.parse(await h.controller.delegate({ sessionID, task: "Wait for text" }))
    const session = h.sessions.sessions.get(h.manager.detail(created.workerID)!.sessionID!)!

    await h.manager.handleEvent({ type: "session.idle", data: { sessionID: session.id } })
    expect(h.manager.detail(created.workerID)?.status).toBe("running")

    h.sessions.finish(session.id, "final text")
    await h.manager.handleEvent({ type: "session.execution.succeeded", data: { sessionID: session.id } })
    expect(h.manager.detail(created.workerID)?.status).toBe("completed")
  })

  it("still completes idle-only sessions after a debounce", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const created = JSON.parse(await h.controller.delegate({ sessionID, task: "Idle only" }))
    const session = h.sessions.sessions.get(h.manager.detail(created.workerID)!.sessionID!)!
    await h.manager.handleEvent({ type: "session.idle", data: { sessionID: session.id } })
    expect(h.manager.detail(created.workerID)?.status).toBe("running")
    await new Promise((resolve) => setTimeout(resolve, IDLE_DEBOUNCE_MS + 60))
    expect(h.manager.detail(created.workerID)?.status).toBe("completed")
  })

  it("falls through to terminal failed when the retry send throws", async () => {
    const h = await harness({ models, providers, config: { orchestration: { maxRetries: 1 } } })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const created = JSON.parse(await h.controller.delegate({ sessionID, task: "Broken retry" }))
    const session = h.sessions.sessions.get(h.manager.detail(created.workerID)!.sessionID!)!
    const originalPrompt = h.sessions.prompt.bind(h.sessions)
    h.sessions.prompt = async (input) => {
      if (input.text.startsWith("The previous attempt failed")) throw new Error("send unavailable")
      await originalPrompt(input)
    }

    await h.manager.handleEvent({
      type: "session.execution.failed",
      data: { sessionID: session.id, error: { message: "first failure" } },
    })
    const detail = h.manager.detail(created.workerID)!
    expect(detail.status).toBe("failed")
    expect(detail.attempt).toBe(2)
    expect(detail.error).toContain("send unavailable")
  })

  it("deduplicates tool starts by callID only and does not cancel when interrupt fails", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const created = JSON.parse(await h.controller.delegate({ sessionID, task: "Tool dedup" }))
    const session = h.sessions.sessions.get(h.manager.detail(created.workerID)!.sessionID!)!

    await Promise.all([
      h.manager.recordTool({ sessionID: session.id, tool: "read", callID: "one", status: "started" }),
      h.manager.recordTool({ sessionID: session.id, tool: "read", callID: "one", status: "started" }),
      h.manager.recordTool({ sessionID: session.id, tool: "read", callID: "two", status: "started" }),
    ])
    expect(h.manager.detail(created.workerID)!.tools).toHaveLength(2)

    h.sessions.interrupt = async () => ({ interrupted: false })
    expect(await h.controller.terminateWorker(created.workerID).catch(() => false)).toBe(false)
    expect(h.manager.detail(created.workerID)?.status).toBe("waiting-for-tool")
    expect(h.activity.list().some((event) => event.kind === "orchestration.info")).toBe(true)
  })

  it("pauses and resumes a running worker", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const created = JSON.parse(await h.controller.delegate({ sessionID, task: "Long running" }))

    // Pause a running worker
    const paused = await h.controller.pauseWorker(created.workerID)
    expect(paused).toBe(true)
    expect(h.manager.detail(created.workerID)?.status).toBe("paused")
    expect(h.activity.list().some((event) => event.kind === "worker.paused")).toBe(true)

    // Pause again is idempotent
    const pausedAgain = await h.controller.pauseWorker(created.workerID)
    expect(pausedAgain).toBe(true)

    // Resume a paused worker - it re-enters the queue and starts immediately if a slot is free
    const resumed = await h.controller.resumeWorker(created.workerID)
    expect(resumed).toBe(true)
    const status = h.manager.detail(created.workerID)?.status
    expect(["queued", "running"].includes(status ?? "")).toBe(true)
    expect(h.activity.list().some((event) => event.kind === "worker.resumed")).toBe(true)

    // Resume a non-paused worker returns false
    const notResumed = await h.controller.resumeWorker(created.workerID)
    expect(notResumed).toBe(false)

    // Unknown worker returns false
    const unknown = await h.controller.pauseWorker("unknown-worker")
    expect(unknown).toBe(false)
  })

  it("cannot pause a queued or terminal worker", async () => {
    const h = await harness({ models, providers, config: { orchestration: { maxWorkers: 1 } } })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const first = JSON.parse(await h.controller.delegate({ sessionID, task: "First" }))
    const second = JSON.parse(await h.controller.delegate({ sessionID, task: "Second" }))

    // Queued worker cannot be paused
    expect(await h.controller.pauseWorker(second.workerID)).toBe(false)
    expect(h.manager.detail(second.workerID)?.status).toBe("queued")

    // Completed worker cannot be paused
    const firstSessionID = h.manager.detail(first.workerID)!.sessionID!
    h.sessions.finish(firstSessionID, "done")
    await h.manager.handleEvent({ type: "session.execution.succeeded", data: { sessionID: firstSessionID } })
    expect(await h.controller.pauseWorker(first.workerID)).toBe(false)
  })

  it("replyFromWorker records activity and communication for worker-initiated messages", async () => {
    const h = await harness({ models, providers })
    h.controller.noteModel(sessionID, ORCHESTRATOR)
    const created = JSON.parse(await h.controller.delegate({ sessionID, task: "Report status" }))

    const result = await h.controller.replyFromWorker(created.workerID, "Progress on task", "status")
    expect(JSON.parse(result)).toEqual({ workerID: created.workerID, accepted: true })

    const activity = h.activity.list()
    expect(activity.some((event) => event.kind === "orchestration.info" && event.workerID === created.workerID)).toBe(true)
    expect(activity.some((event) => event.message.includes("Progress on task"))).toBe(true)

    // Finding type produces collaboration.finding
    await h.controller.replyFromWorker(created.workerID, "Found a bug", "finding")
    expect(h.activity.list().some((event) => event.kind === "collaboration.finding")).toBe(true)
  })

  it("replyFromWorker rejects unknown worker", async () => {
    const h = await harness({ models, providers })
    await expect(h.controller.replyFromWorker("unknown-worker", "hello")).rejects.toThrow(/unknown worker/i)
  })
})
