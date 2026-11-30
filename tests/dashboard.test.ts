import { describe, expect, it } from "vitest"
import { createOrchestratorTools, ORCHESTRATOR_TOOL_IDS } from "../src/orchestrator/decision-tools.js"
import { ORCHESTRATOR_INSTRUCTIONS } from "../src/orchestrator/instructions.js"
import { harness, model, ORCHESTRATOR } from "./helpers.js"

describe("unified dashboard and orchestrator surface", () => {
  it("exposes all eight requested decision tools and no planner tool", async () => {
    const h = await harness({ models: [model(ORCHESTRATOR)] })
    const tools = createOrchestratorTools(h.controller)
    const ids = tools.map((tool) => `${tool.options.namespace}_${tool.name}`)
    expect(ids.sort()).toEqual([...ORCHESTRATOR_TOOL_IDS].sort())
    expect(ids).not.toContain("orchestrator_plan")
    expect(ids.some((id) => /planner|architect|coordinator|supervisor/.test(id))).toBe(false)
  })

  it("instructs the selected model that it remains the sole orchestrator", () => {
    expect(ORCHESTRATOR_INSTRUCTIONS).toContain("No planner, architect, coordinator or supervisor agent exists")
    expect(ORCHESTRATOR_INSTRUCTIONS).toContain("Delegation is optional")
    expect(ORCHESTRATOR_INSTRUCTIONS).not.toMatch(/must delegate|always delegate/)
  })

  it("keeps dashboard state synchronized with workers, activity and usage", async () => {
    const h = await harness({ models: [model(ORCHESTRATOR)] })
    h.controller.noteModel("orch", ORCHESTRATOR)
    const created = JSON.parse(await h.controller.delegate({ sessionID: "orch", task: "Audit security" }))
    const detail = h.manager.detail(created.workerID)!
    await h.usage.recordStep({
      sessionID: detail.sessionID!,
      workerID: created.workerID,
      taskID: created.taskID,
      requestID: "req-1",
      model: ORCHESTRATOR,
      input: 400,
      output: 120,
      reportedCost: 0.003,
    })
    const snapshot = await h.controller.snapshot()
    expect(snapshot.overview.totalAgents).toBe(2)
    expect(snapshot.overview.activeAgents).toBe(2)
    expect(snapshot.workers).toHaveLength(1)
    expect(snapshot.workers[0]!.workerID).toBe(created.workerID)
    expect(snapshot.workers[0]!.input).toBe(400)
    expect(snapshot.overview.totalTokens).toBe(520)
    expect(snapshot.overview.estimatedCost).toBeCloseTo(0.003)
    expect(snapshot.overview.costEstimated).toBe(false)
    expect(snapshot.activity.some((event) => event.workerID === created.workerID)).toBe(true)
    expect(snapshot.usage.perAgent.some((entry) => entry.id === created.workerID)).toBe(true)
    expect(snapshot.usage.perModel.some((entry) => entry.model === "orchestrator")).toBe(true)
  })

  it("never includes credentials in dashboard snapshots", async () => {
    const h = await harness({
      models: [model(ORCHESTRATOR)],
      config: { models: { phantomRouter: { apiKeyEnv: "PHANTOM_KEY", headers: { Authorization: "Bearer secret" } } } },
    })
    const snapshot = JSON.stringify(await h.controller.snapshot())
    expect(snapshot).not.toContain("secret")
  })

  it("clears activity history when requested", async () => {
    const h = await harness({ models: [model(ORCHESTRATOR)] })
    await h.activity.emit({ kind: "orchestration.info", message: "hello" })
    expect(h.activity.list().length).toBeGreaterThan(0)
    expect(await h.controller.clearActivity()).toBeGreaterThan(0)
    expect(h.activity.list()).toHaveLength(0)
  })
})
