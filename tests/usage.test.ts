import { describe, expect, it } from "vitest"
import { CostCalculator } from "../src/usage/cost-calculator.js"
import { configWith, harness, model, ORCHESTRATOR } from "./helpers.js"

const tokens = { input: 1000, output: 500, reasoning: 100, cacheRead: 200, cacheWrite: 50 }

describe("usage and cost tracking", () => {
  it("accumulates provider-reported tokens per agent and model and deduplicates steps", async () => {
    const h = await harness({ models: [model(ORCHESTRATOR)] })
    const base = { sessionID: "s1", workerID: "w1", taskID: "t1", requestID: "r1", model: ORCHESTRATOR, ...tokens }
    await h.usage.recordStep(base)
    await h.usage.recordStep(base)
    const totals = h.usage.totals((record) => record.workerID === "w1")
    expect(totals.requests).toBe(1)
    expect(totals.input).toBe(1000)
    expect(totals.output).toBe(500)
    expect(totals.reasoning).toBe(100)
    expect(totals.cacheRead).toBe(200)
    expect(totals.cacheWrite).toBe(50)
    expect(totals.total).toBe(1850)
    expect(h.usage.byAgent().find((entry) => entry.id === "w1")?.total).toBe(1850)
    expect(h.usage.byModel().find((entry) => entry.model === "orchestrator")?.requests).toBe(1)
  })

  it("labels user estimates and prefers actual provider cost", () => {
    const config = configWith({
      usage: { pricingOverrides: { "opencode/orchestrator": { inputPerMillion: 3, outputPerMillion: 9 } } },
    })
    const calculator = new CostCalculator(config)
    const estimate = calculator.calculate(ORCHESTRATOR, { input: 1_000_000, output: 1_000_000 }, undefined, config)
    expect(estimate.estimated).toBe(true)
    expect(estimate.source).toBe("user-pricing")
    expect(estimate.usd).toBeCloseTo(12)
    const reported = calculator.calculate(ORCHESTRATOR, { input: 1, output: 1 }, 0.42, config)
    expect(reported).toEqual({ usd: 0.42, source: "provider", estimated: false })
    expect(calculator.format(estimate)).toContain("~$")
    expect(calculator.format(reported)).toBe("$0.4200")
  })

  it("uses session totals only when step events are unavailable", async () => {
    const h = await harness({ models: [model(ORCHESTRATOR)] })
    await h.usage.recordSessionTotal({
      sessionID: "s2",
      workerID: "w2",
      model: ORCHESTRATOR,
      input: 100,
      output: 40,
      reportedCost: 0.01,
    })
    await h.usage.recordSessionTotal({
      sessionID: "s2",
      workerID: "w2",
      model: ORCHESTRATOR,
      input: 150,
      output: 50,
      reportedCost: 0.015,
    })
    expect(h.usage.totals((record) => record.workerID === "w2").total).toBe(200)
    await h.usage.recordStep({ sessionID: "s2", workerID: "w2", requestID: "step-1", model: ORCHESTRATOR, input: 10, output: 10 })
    await h.usage.recordSessionTotal({ sessionID: "s2", workerID: "w2", model: ORCHESTRATOR, input: 300, output: 100 })
    expect(h.usage.totals((record) => record.workerID === "w2").total).toBe(220)
  })

  it("blocks new workers when budgets are reached", async () => {
    const h = await harness({
      models: [model(ORCHESTRATOR)],
      config: { usage: { maxTaskCost: 0.01, maxWorkerTokens: 100 } },
    })
    await h.usage.recordStep({
      sessionID: "s3",
      workerID: "w3",
      taskID: "t3",
      requestID: "r3",
      model: ORCHESTRATOR,
      input: 200,
      output: 100,
      reportedCost: 0.02,
    })
    const budget = h.usage.budget("t3")
    expect(budget.blocked).toBe(true)
    expect(budget.reason).toMatch(/cost|token budget/i)
    h.controller.noteModel("orch", ORCHESTRATOR)
    await expect(h.controller.delegate({ sessionID: "orch", task: "Should be blocked" })).rejects.toThrow(/Budget limit/i)
    expect(h.manager.summaries()).toHaveLength(0)
  })

  it("warns the orchestrator once when a budget is crossed during execution", async () => {
    const h = await harness({
      models: [model(ORCHESTRATOR)],
      config: { usage: { maxTaskCost: 0.001 } },
    })
    h.controller.noteModel("orch", ORCHESTRATOR)
    const taskID = h.controller.taskID("orch")
    const event = {
      type: "session.step.ended",
      created: Date.now(),
      data: {
        sessionID: "orch",
        assistantMessageID: "step-warning",
        cost: 0.005,
        tokens: { input: 10, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    }
    await h.controller.handleEvent(event)
    await h.controller.handleEvent(event)
    const warnings = h.activity.list().filter((entry) => entry.kind === "budget.warning" && entry.taskID === taskID)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]!.message).toContain("Decide whether to stop")
  })

  it("persists usage history in the local store", async () => {
    const h = await harness({ models: [model(ORCHESTRATOR)] })
    const record = await h.usage.recordStep({
      sessionID: "s4",
      workerID: "w4",
      requestID: "r4",
      model: ORCHESTRATOR,
      input: 5,
      output: 5,
    })
    const stored = await h.store.read({ type: "usage", limit: 1 })
    expect(stored[0]?.data).toEqual(record)
  })

  it("reports daily and monthly limits without inventing charges", async () => {
    const config = configWith({ usage: { dailyCostLimit: 0.001, monthlyCostLimit: 100 } })
    const calculator = new CostCalculator(config)
    const estimate = calculator.calculate(ORCHESTRATOR, { input: 1, output: 1 }, undefined, config)
    expect(estimate.usd).toBe(0)
    expect(estimate.source).toBe("unknown")
  })
})
