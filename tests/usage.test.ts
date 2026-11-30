import { describe, expect, it } from "vitest"
import { CostCalculator } from "../src/usage/cost-calculator.js"
import { TokenTracker } from "../src/usage/token-tracker.js"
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

  it("charges only the increase in cumulative session-reported cost", async () => {
    const h = await harness({
      models: [model(ORCHESTRATOR)],
      config: { usage: { maxTaskCost: 0.02 } },
    })
    const base = { sessionID: "cost-delta", workerID: "w-cost", taskID: "t-cost", model: ORCHESTRATOR }
    const first = await h.usage.recordSessionTotal({ ...base, input: 100, output: 40, reportedCost: 0.01 })
    const second = await h.usage.recordSessionTotal({ ...base, input: 150, output: 50, reportedCost: 0.015 })
    const repeated = await h.usage.recordSessionTotal({ ...base, input: 150, output: 50, reportedCost: 0.015 })
    expect(first?.reportedCost).toBeCloseTo(0.01)
    expect(second?.reportedCost).toBeCloseTo(0.005)
    expect(repeated).toBeUndefined()
    expect(h.usage.totals((record) => record.workerID === "w-cost").reportedCost).toBeCloseTo(0.015)
    expect(h.usage.budget("t-cost").blocked).toBe(false)
  })

  it("bills reasoning at output rate and uses catalog cache rates with fallback", () => {
    const config = configWith({
      usage: { pricingOverrides: { "opencode/metered": { inputPerMillion: 1, outputPerMillion: 2 } } },
    })
    const calculator = new CostCalculator(config)
    const ref = { providerID: "opencode", id: "catalog" }
    calculator.updateCatalog([
      { id: "catalog", providerID: "opencode", cost: [{ input: 1, output: 2, cache: { read: 0.5, write: 4 } }] },
    ])
    const estimate = calculator.calculate(
      ref,
      {
        input: 1_000_000,
        output: 1_000_000,
        reasoning: 1_000_000,
        cacheRead: 1_000_000,
        cacheWrite: 1_000_000,
      },
      undefined,
      config,
    )
    // input 1 + output 2 + reasoning 2 + cacheRead 0.5 + cacheWrite 4
    expect(estimate.usd).toBeCloseTo(9.5)

    calculator.updateCatalog([{ id: "catalog", providerID: "opencode", cost: [{ input: 1, output: 2 }] }])
    const fallback = calculator.calculate(
      ref,
      { input: 0, output: 0, cacheRead: 1_000_000, cacheWrite: 1_000_000 },
      undefined,
      config,
    )
    expect(fallback.usd).toBeCloseTo(0.1 + 1.25)

    const clamped = calculator.calculate(
      ref,
      { input: -1_000_000, output: Number.NaN, reasoning: -5, cacheRead: -100, cacheWrite: undefined },
      undefined,
      config,
    )
    expect(clamped.usd).toBe(0)
  })

  it("passes reasoning tokens into the estimated step cost", async () => {
    const h = await harness({
      models: [model(ORCHESTRATOR)],
      config: { usage: { pricingOverrides: { "opencode/orchestrator": { inputPerMillion: 1, outputPerMillion: 2 } } } },
    })
    const record = await h.usage.recordStep({
      sessionID: "reasoning-step",
      workerID: "w-reason",
      requestID: "r-reason",
      model: ORCHESTRATOR,
      input: 1_000_000,
      output: 1_000_000,
      reasoning: 1_000_000,
    })
    // input 1 + output 2 + reasoning 2 (all per-million rates)
    expect(record?.estimatedCost).toBeCloseTo(5)
  })

  it("restores cumulative session baselines from persisted history after init", async () => {
    const h = await harness({ models: [model(ORCHESTRATOR)] })
    const base = { sessionID: "restart", workerID: "w-restart", taskID: "t-restart", model: ORCHESTRATOR }
    await h.usage.recordSessionTotal({ ...base, input: 100, output: 40, reportedCost: 0.01 })
    await h.usage.recordSessionTotal({ ...base, input: 150, output: 50, reportedCost: 0.015 })
    const restarted = new TokenTracker(h.config, h.store, new CostCalculator(h.config))
    await restarted.init()
    const record = await restarted.recordSessionTotal({ ...base, input: 190, output: 60, reportedCost: 0.019 })
    expect(record).toBeDefined()
    expect(record!.input).toBe(40)
    expect(record!.output).toBe(10)
    expect(record!.total).toBe(50)
    expect(record!.reportedCost).toBeCloseTo(0.004)
  })

  it("records every step when requestID is omitted", async () => {
    const h = await harness({ models: [model(ORCHESTRATOR)] })
    const first = await h.usage.recordStep({ sessionID: "s5", workerID: "w5", model: ORCHESTRATOR, input: 10, output: 5 })
    const second = await h.usage.recordStep({ sessionID: "s5", workerID: "w5", model: ORCHESTRATOR, input: 20, output: 15 })
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    expect(h.usage.totals((record) => record.workerID === "w5").requests).toBe(2)
    expect(
      await h.usage.recordSessionTotal({ sessionID: "s5", workerID: "w5", model: ORCHESTRATOR, input: 100, output: 100 }),
    ).toBeUndefined()
  })

  it("ignores a decreasing snapshot without clobbering the cumulative baseline", async () => {
    const h = await harness({ models: [model(ORCHESTRATOR)] })
    const base = { sessionID: "regress", workerID: "w-regress", model: ORCHESTRATOR, reportedCost: 0.01 }
    const first = await h.usage.recordSessionTotal({ ...base, input: 100, output: 40 })
    const stale = await h.usage.recordSessionTotal({ ...base, input: 50, output: 20, reportedCost: 0.005 })
    const next = await h.usage.recordSessionTotal({ ...base, input: 150, output: 50, reportedCost: 0.015 })
    expect(first?.total).toBe(140)
    expect(stale).toBeUndefined()
    expect(next?.input).toBe(50)
    expect(next?.output).toBe(10)
    expect(next?.total).toBe(60)
    expect(h.usage.totals((record) => record.workerID === "w-regress").total).toBe(200)
  })

  it("reconciles per-field counter resets against the authoritative total delta", async () => {
    const h = await harness({ models: [model(ORCHESTRATOR)] })
    const base = { sessionID: "reset", workerID: "w-reset", model: ORCHESTRATOR }
    await h.usage.recordSessionTotal({ ...base, input: 100, output: 40 })
    // The input counter reset to 90 while the cumulative total grew by 10.
    // Billing the raw +20 output delta alone would overcount.
    const reconciled = await h.usage.recordSessionTotal({ ...base, input: 90, output: 60 })
    expect(reconciled?.input).toBe(0)
    expect(reconciled?.output).toBeCloseTo(10)
    expect(reconciled?.total).toBe(10)
    expect(h.usage.totals((record) => record.workerID === "w-reset").total).toBe(150)
  })

  it("prices multi-tier catalog models from the maximum of every rate including cache", () => {
    const config = configWith()
    const calculator = new CostCalculator(config)
    calculator.updateCatalog([
      {
        id: "multi",
        providerID: "opencode",
        cost: [
          { input: 1, output: 2, cache: { read: 0.5, write: 1 } },
          { input: 3, output: 4, cache: { read: 2, write: 5 } },
        ],
      },
    ])
    const estimate = calculator.calculate(
      { providerID: "opencode", id: "multi" },
      { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 },
      undefined,
      config,
    )
    // max input 3 + max output 4 + max cache read 2 + max cache write 5
    expect(estimate.usd).toBeCloseTo(14)
  })

  it("honors cache pricing overrides defensively from config shapes not in the schema", () => {
    const config = configWith({
      usage: { pricingOverrides: { "opencode/override": { inputPerMillion: 1, outputPerMillion: 2 } } },
    })
    const entry = config.usage.pricingOverrides["opencode/override"] as unknown as Record<string, unknown>
    entry.cacheReadPerMillion = 0.5
    entry.cacheWritePerMillion = 4
    const calculator = new CostCalculator(config)
    const estimate = calculator.calculate(
      { providerID: "opencode", id: "override" },
      { input: 0, output: 0, cacheRead: 1_000_000, cacheWrite: 1_000_000 },
      undefined,
      config,
    )
    expect(estimate.source).toBe("user-pricing")
    expect(estimate.usd).toBeCloseTo(4.5)

    // Nested cache shape and an invalid value (falls back to ratio pricing).
    entry.cacheReadPerMillion = "not-a-number"
    entry.cacheWritePerMillion = undefined
    entry.cache = { read: 0.25, write: 0 }
    expect(
      calculator.calculate(
        { providerID: "opencode", id: "override" },
        { input: 0, output: 0, cacheRead: 1_000_000, cacheWrite: 1_000_000 },
        undefined,
        config,
      ).usd,
    ).toBeCloseTo(0.25)
  })
})
