import { describe, expect, it, vi } from "vitest"
import { PhantomRouterAdapter } from "../src/routing/phantom-router-adapter.js"
import { FreeTierDetector } from "../src/routing/free-tier-detector.js"
import { configWith, harness, model, ORCHESTRATOR } from "./helpers.js"

const freeModel = model({ id: "free-small", providerID: "free", cost: [{ input: 0, output: 0 }] })
const paidModel = model({ id: "expensive", providerID: "paid", cost: [{ input: 5, output: 15 }] })
const orchModel = model({ id: "orchestrator", providerID: "opencode", cost: [{ input: 0, output: 0 }] })
const models = [orchModel, freeModel, paidModel]
const providers = [
  { id: "opencode", activation: "enabled" },
  { id: "free", activation: "enabled" },
  { id: "paid", activation: "enabled" },
]

describe("model routing", () => {
  it("follow mode inherits the orchestrator model without switching providers", async () => {
    const h = await harness({ models, providers, config: { models: { routingMode: "follow" } } })
    const result = await h.router.select({ orchestrator: ORCHESTRATOR, mode: "follow" })
    expect(result.candidate?.ref).toEqual(ORCHESTRATOR)
    expect(result.reason).toContain("follow mode")
  })

  it("automatic mode prefers an eligible free model with sufficient capability", async () => {
    const paidOrchestrator = model({ id: "orchestrator", providerID: "opencode", cost: [{ input: 5, output: 15 }] })
    const h = await harness({ models: [paidOrchestrator, freeModel, paidModel], providers })
    const result = await h.router.select({ orchestrator: ORCHESTRATOR })
    expect(result.candidate?.ref.providerID).toBe("free")
    expect(result.candidate?.free).toBe(true)
  })

  it("custom mode honors preferred providers and models", async () => {
    const h = await harness({
      models,
      providers,
      config: {
        models: {
          routingMode: "custom",
          providers: { paid: { allowPaid: true, preferredModels: ["expensive"] } },
        },
      },
    })
    const result = await h.router.select({ orchestrator: ORCHESTRATOR })
    expect(result.candidate?.ref).toEqual({ providerID: "paid", id: "expensive" })
  })

  it("manual mode requires an explicit available model", async () => {
    const h = await harness({ models, providers, config: { models: { routingMode: "manual" } } })
    const missing = await h.router.select({ orchestrator: ORCHESTRATOR })
    expect(missing.candidate).toBeUndefined()
    const explicit = await h.router.select({
      orchestrator: ORCHESTRATOR,
      explicit: { providerID: "free", id: "free-small" },
    })
    expect(explicit.candidate?.ref.providerID).toBe("free")
  })

  it("never routes to a paid model without configured permission", async () => {
    const blocked = await harness({ models, providers })
    const blockedResult = await blocked.router.select({
      orchestrator: ORCHESTRATOR,
      explicit: { providerID: "paid", id: "expensive" },
    })
    expect(blockedResult.candidate).toBeUndefined()
    expect(blockedResult.reason).toContain("approval")

    const allowed = await harness({
      models,
      providers,
      config: { models: { providers: { paid: { allowPaid: true } } } },
    })
    const allowedResult = await allowed.router.select({
      orchestrator: ORCHESTRATOR,
      explicit: { providerID: "paid", id: "expensive" },
    })
    expect(allowedResult.candidate?.ref.providerID).toBe("paid")
  })

  it("does not treat missing credentials or unknown billing as free", async () => {
    const config = configWith({
      models: {
        customModels: [{ providerID: "custom", id: "local", apiKeyEnv: "MISSING_KEY", billing: "unknown" }],
      },
    })
    const detector = new FreeTierDetector(config)
    const candidate = {
      ref: { providerID: "custom", id: "local" },
      name: "local",
      source: "custom" as const,
      billing: "custom-endpoint" as const,
      free: false,
      tools: true,
      contextWindow: 1000,
      maxOutput: 100,
      requiresApproval: true,
      reason: "credential env var missing",
    }
    expect(detector.classify(candidate).requiresApproval).toBe(true)
    expect(detector.isEligible(candidate)).toBe(false)
  })

  it("classifies configured free quota separately from free models and subscriptions", () => {
    const detector = new FreeTierDetector(
      configWith({ models: { providers: { quota: { freeQuotaUSD: 10 }, sub: { subscription: true } } } }),
    )
    const base = {
      ref: { providerID: "quota", id: "x" },
      name: "x",
      source: "opencode" as const,
      billing: "payg" as const,
      free: false,
      tools: true,
      contextWindow: 1,
      maxOutput: 1,
      requiresApproval: false,
      reason: "",
    }
    expect(detector.classify(base).billing).toBe("free-quota")
    expect(detector.classify({ ...base, ref: { providerID: "sub", id: "x" } }).billing).toBe("subscription")
    expect(detector.explain({ ...base, billing: "payg" })).toContain("pay-as-you-go")
  })

  it("adapts an OpenAI-compatible Phantom Router endpoint without inventing an API", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: "router-model", owned_by: "phantom" }] }),
    })) as unknown as typeof fetch
    const adapter = new PhantomRouterAdapter(
      configWith({
        models: {
          allowPhantomRouter: true,
          phantomRouter: { enabled: true, baseURL: "http://127.0.0.1:9999/v1", apiKeyEnv: "PHANTOM_KEY", aliases: { "router-model": "Fast Free" } },
        },
      }),
      { PHANTOM_KEY: "secret" },
      fetchMock,
    )
    const probe = await adapter.probe()
    expect(probe.ok).toBe(true)
    expect(probe.candidates[0]?.name).toBe("Fast Free")
    expect(probe.candidates[0]?.ref).toEqual({ providerID: "phantom", id: "router-model" })
    expect(JSON.stringify(probe)).not.toContain("secret")
  })

  it("reports missing Phantom Router credentials instead of guessing", async () => {
    const adapter = new PhantomRouterAdapter(
      configWith({ models: { phantomRouter: { enabled: true, baseURL: "http://localhost:1/v1", apiKeyEnv: "NOPE" } } }),
      {},
    )
    const probe = await adapter.probe()
    expect(probe.ok).toBe(false)
    expect(probe.reason).toContain("not set")
  })

  it("excludes models without tool support when tools are required", async () => {
    const h = await harness({
      models: [orchModel, model({ id: "no-tools", providerID: "free", capabilities: { tools: false } })],
      providers,
    })
    const result = await h.router.select({ orchestrator: ORCHESTRATOR, requireTools: true })
    expect(result.candidate?.ref).toEqual(ORCHESTRATOR)
  })
})
