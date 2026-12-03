import { describe, expect, it, vi } from "vitest"
import type { ModelCandidate } from "../src/core/types.js"
import { CustomModels } from "../src/routing/custom-models.js"
import { FreeTierDetector } from "../src/routing/free-tier-detector.js"
import { ModelRouter } from "../src/routing/model-router.js"
import { PhantomRouterAdapter, PHANTOM_ROUTER_PROVIDER_ID } from "../src/routing/phantom-router-adapter.js"
import type { DiscoveryPort, ModelInfoLike } from "../src/routing/provider-registry.js"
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
      (providerID) => (providerID === "quota" ? 4 : undefined),
    )
    const base = {
      ref: { providerID: "quota", id: "x" },
      name: "x",
      source: "opencode" as const,
      billing: "unknown" as const,
      free: false,
      tools: true,
      contextWindow: 1,
      maxOutput: 1,
      requiresApproval: false,
      reason: "",
    }
    const quota = detector.classify(base)
    expect(quota.billing).toBe("free-quota")
    expect(quota.reason).toContain("$4.00 remaining")
    expect(detector.classify({ ...base, ref: { providerID: "sub", id: "x" } }).billing).toBe("subscription")
    expect(detector.classify({ ...base, billing: "free", free: true }).billing).toBe("free")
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
    expect(probe.candidates[0]?.ref).toEqual({
      providerID: PHANTOM_ROUTER_PROVIDER_ID,
      id: "router-model",
      variant: undefined,
    })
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

  it("does not return a disabled provider's model through a fallback candidate", async () => {
    const h = await harness({
      models,
      providers: providers.map((provider) =>
        provider.id === "opencode" ? { ...provider, activation: "disabled" } : provider,
      ),
      config: { models: { routingMode: "follow", providers: { paid: { disabled: true } } } },
    })
    const follow = await h.router.select({ orchestrator: ORCHESTRATOR, mode: "follow" })
    expect(follow.candidate).toBeUndefined()
    expect(follow.reason).toContain("unavailable")

    const explicit = await h.router.select({
      orchestrator: ORCHESTRATOR,
      explicit: { providerID: "paid", id: "expensive" },
    })
    expect(explicit.candidate).toBeUndefined()
    expect(explicit.reason).toContain("not available")
  })

  it("blocks a paid orchestrator model in follow mode even though its ref matches", async () => {
    const paidOrchestrator = model({ ...ORCHESTRATOR, cost: [{ input: 5, output: 15 }] })
    const blocked = await harness({
      models: [paidOrchestrator, freeModel],
      providers,
      config: { models: { routingMode: "follow" } },
    })
    const result = await blocked.router.select({ orchestrator: ORCHESTRATOR, mode: "follow" })
    expect(result.candidate).toBeUndefined()
    expect(result.reason).toContain("approval")

    const approved = await harness({
      models: [paidOrchestrator, freeModel],
      providers,
      config: { models: { routingMode: "follow", providers: { opencode: { allowPaid: true } } } },
    })
    const allowed = await approved.router.select({ orchestrator: ORCHESTRATOR, mode: "follow" })
    expect(allowed.candidate?.ref.providerID).toBe("opencode")
  })

  it("never marks a paid model approval-free because of an aggregate free quota", () => {
    const config = configWith({ models: { providers: { quota: { freeQuotaUSD: 20 } } } })
    const paid = {
      ref: { providerID: "quota", id: "paid" },
      name: "paid",
      source: "opencode" as const,
      billing: "payg" as const,
      free: false,
      tools: true,
      contextWindow: 100,
      maxOutput: 100,
      requiresApproval: true,
      reason: "paid API model",
      inputPerMillion: 5,
      outputPerMillion: 15,
    }
    const withQuota = new FreeTierDetector(config, (providerID) => (providerID === "quota" ? 3.5 : undefined))
    const classified = withQuota.classify(paid)
    expect(classified.billing).toBe("payg")
    expect(classified.free).toBe(false)
    expect(classified.requiresApproval).toBe(true)
    expect(classified.reason).toContain("$3.50 remaining")

    const exhausted = new FreeTierDetector(config, () => 0).classify({ ...paid, billing: "unknown", requiresApproval: false })
    expect(exhausted.billing).toBe("unknown")
    expect(exhausted.reason).toContain("exhausted")
  })

  it("rejects conflicting custom-model credentials with a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const config = configWith({
        models: {
          customModels: [
            { providerID: "custom", id: "a", apiKeyEnv: "KEY_A", baseURL: "http://a/v1" },
            { providerID: "custom", id: "b", apiKeyEnv: "KEY_B", baseURL: "http://b/v1" },
          ],
        },
      })
      const registrations = new CustomModels(config, { KEY_A: "a", KEY_B: "b" }).registrations()
      expect(registrations).toHaveLength(1)
      expect(registrations[0]?.apiKeyEnv).toBe("KEY_A")
      expect(registrations[0]?.models.map((entry) => entry.id)).toEqual(["a"])
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("conflicting"))
    } finally {
      warn.mockRestore()
    }
  })

  it("invalidates cached and in-flight discovery", async () => {
    const config = configWith()
    let currentModels: ModelInfoLike[] = [model(ORCHESTRATOR)]
    let releaseFirstList: (() => void) | undefined
    let listCalls = 0
    let listReady!: () => void
    const firstListReady = new Promise<void>((resolve) => {
      listReady = resolve
    })
    const discovery: DiscoveryPort = {
      model: {
        list: async () => {
          listCalls += 1
          if (listCalls === 1) {
            const firstModels = currentModels
            listReady()
            return new Promise<readonly ModelInfoLike[]>((resolve) => {
              releaseFirstList = () => resolve(firstModels)
            })
          }
          return currentModels
        },
        default: async () => currentModels[0] ?? null,
      },
      provider: { list: async () => [{ id: "opencode", activation: "enabled" }] },
    }
    const router = new ModelRouter({
      discovery,
      config,
      customModels: new CustomModels(config, {}),
      phantomRouter: new PhantomRouterAdapter(config, {}),
    })

    const first = router.select({ orchestrator: ORCHESTRATOR })
    await firstListReady
    router.invalidate()
    currentModels = [model(ORCHESTRATOR), model({ id: "fresh", providerID: "free" })]
    releaseFirstList?.()
    const stale = await first
    expect(stale.candidates.some((candidate) => candidate.ref.id === "fresh")).toBe(false)

    const refreshed = await router.select({ orchestrator: ORCHESTRATOR })
    expect(refreshed.candidates.some((candidate) => candidate.ref.id === "fresh")).toBe(true)

    // Without invalidation the cached catalog is reused even if discovery changes.
    currentModels = [model(ORCHESTRATOR)]
    const cached = await router.select({ orchestrator: ORCHESTRATOR })
    expect(cached.candidates.some((candidate) => candidate.ref.id === "fresh")).toBe(true)
    const forced = await router.select({ orchestrator: ORCHESTRATOR, refresh: true })
    expect(forced.candidates.some((candidate) => candidate.ref.id === "fresh")).toBe(false)
  })

  it("prices multi-tier models from the same tiers used for free detection", async () => {
    const mixed = model({
      id: "mixed",
      providerID: "free",
      cost: [
        { input: 0, output: 0 },
        { input: 5, output: 15 },
      ],
    })
    const h = await harness({
      models: [orchModel, mixed],
      providers,
      config: { models: { providers: { free: { allowPaid: true } } } },
    })
    const result = await h.router.select({ orchestrator: ORCHESTRATOR, explicit: { providerID: "free", id: "mixed" } })
    expect(result.candidate?.free).toBe(false)
    expect(result.candidate?.inputPerMillion).toBe(5)
    expect(result.candidate?.outputPerMillion).toBe(15)
  })

  it("custom mode fails closed when no eligible model matches preferredModels", async () => {
    const h = await harness({
      models,
      providers,
      config: { models: { routingMode: "custom", providers: { free: { preferredModels: ["missing"] } } } },
    })
    const result = await h.router.select({ orchestrator: ORCHESTRATOR })
    expect(result.candidate).toBeUndefined()
    expect(result.reason).toContain("preferredModels")
  })

  it("honors an already-aborted signal in Phantom Router discovery", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [] }),
    })) as unknown as typeof fetch
    const adapter = new PhantomRouterAdapter(
      configWith({
        models: { allowPhantomRouter: true, phantomRouter: { enabled: true, baseURL: "http://127.0.0.1:9999/v1" } },
      }),
      {},
      fetchMock,
    )
    const controller = new AbortController()
    controller.abort()
    const probe = await adapter.probe(controller.signal)
    expect(probe.ok).toBe(false)
    expect(probe.reason).toContain("cancelled")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("preserves explicit model variants", async () => {
    const variantModel = model({ ...ORCHESTRATOR, variant: "fast" })
    const h = await harness({ models: [variantModel], providers })
    const result = await h.router.select({
      orchestrator: ORCHESTRATOR,
      explicit: { providerID: "opencode", id: "orchestrator", variant: "fast" },
    })
    expect(result.candidate?.ref).toEqual({ providerID: "opencode", id: "orchestrator", variant: "fast" })
    expect((await h.router.describeDefault())?.variant).toBe("fast")
  })

  it("uses a fixed local provider ID so a remote owned_by cannot select local policy", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: "router-model", owned_by: "paid" }] }),
    })) as unknown as typeof fetch
    const endpoint = { enabled: true, baseURL: "http://127.0.0.1:9999/v1" }
    const untrusted = configWith({
      models: {
        allowPhantomRouter: true,
        phantomRouter: endpoint,
        // Remote claims to be "paid", which is allowPaid + subscription locally.
        providers: { paid: { allowPaid: true, subscription: true } },
      },
    })
    const probe = await new PhantomRouterAdapter(untrusted, {}, fetchMock).probe()
    expect(probe.ok).toBe(true)
    expect(probe.candidates[0]?.ref.providerID).toBe(PHANTOM_ROUTER_PROVIDER_ID)
    expect(probe.candidates[0]?.requiresApproval).toBe(true)
    expect(probe.candidates[0]?.billing).toBe("unknown")

    const explicitlyAllowed = configWith({
      models: {
        allowPhantomRouter: true,
        phantomRouter: endpoint,
        providers: { [PHANTOM_ROUTER_PROVIDER_ID]: { allowPaid: true } },
      },
    })
    const allowed = await new PhantomRouterAdapter(explicitlyAllowed, {}, fetchMock).probe()
    expect(allowed.candidates[0]?.requiresApproval).toBe(false)
  })

  it("requires approval for unknown-cost Phantom Router models unless paid models are allowed", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: "router-model" }] }),
    })) as unknown as typeof fetch
    const endpoint = { enabled: true, baseURL: "http://127.0.0.1:9999/v1" }
    const probe = (models: Record<string, unknown> = {}, orchestration: Record<string, unknown> = {}) =>
      new PhantomRouterAdapter(
        configWith({ models: { allowPhantomRouter: true, phantomRouter: endpoint, ...models }, orchestration }),
        {},
        fetchMock,
      ).probe()
    expect((await probe()).candidates[0]?.requiresApproval).toBe(true)
    expect((await probe({}, { requireUserApprovalForPaidModels: false })).candidates[0]?.requiresApproval).toBe(false)
    expect(
      (await probe({ providers: { [PHANTOM_ROUTER_PROVIDER_ID]: { subscription: true } } })).candidates[0]?.requiresApproval,
    ).toBe(false)
  })

  it("requires approval for unknown-cost Phantom Router models unless paid models are allowed", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: "router-model" }] }),
    })) as unknown as typeof fetch
    const endpoint = { enabled: true, baseURL: "http://127.0.0.1:9999/v1" }
    const probe = (models: Record<string, unknown> = {}, orchestration: Record<string, unknown> = {}) =>
      new PhantomRouterAdapter(
        configWith({ models: { allowPhantomRouter: true, phantomRouter: endpoint, ...models }, orchestration }),
        {},
        fetchMock,
      ).probe()
    expect((await probe()).candidates[0]?.requiresApproval).toBe(true)
    expect((await probe({}, { requireUserApprovalForPaidModels: false })).candidates[0]?.requiresApproval).toBe(false)
    expect(
      (await probe({ providers: { [PHANTOM_ROUTER_PROVIDER_ID]: { subscription: true } } })).candidates[0]?.requiresApproval,
    ).toBe(false)
  })

  it("treats ECONNREFUSED from the Phantom Router endpoint as unreachable, not a crash", async () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9999/v1/models"), { code: "ECONNREFUSED" })
    const fetchMock = vi.fn(async () => {
      throw refused
    }) as unknown as typeof fetch
    const adapter = new PhantomRouterAdapter(
      configWith({
        models: {
          allowPhantomRouter: true,
          phantomRouter: { enabled: true, baseURL: "http://127.0.0.1:9999/v1", timeoutMs: 5000 },
        },
      }),
      {},
      fetchMock,
    )
    const probe = await adapter.probe()
    expect(probe.ok).toBe(false)
    expect(probe.errorKind).toBe("unreachable")
    expect(probe.reason).toContain("not reachable")
    expect(probe.reason).toContain("connection refused")
    expect(probe.candidates).toEqual([])
    expect(probe.endpoint).toBe("http://127.0.0.1:9999/v1")
  })

  it("treats a DNS failure from the Phantom Router endpoint as unreachable", async () => {
    const notFound = Object.assign(new Error("getaddrinfo ENOTFOUND phantom.local"), { code: "ENOTFOUND" })
    const fetchMock = vi.fn(async () => {
      throw notFound
    }) as unknown as typeof fetch
    const adapter = new PhantomRouterAdapter(
      configWith({
        models: {
          allowPhantomRouter: true,
          phantomRouter: { enabled: true, baseURL: "http://phantom.local/v1" },
        },
      }),
      {},
      fetchMock,
    )
    const probe = await adapter.probe()
    expect(probe.ok).toBe(false)
    expect(probe.errorKind).toBe("unreachable")
    expect(probe.reason).toContain("not reachable")
    expect(probe.candidates).toEqual([])
  })

  it("treats a request timeout from the Phantom Router endpoint as unreachable", async () => {
    const timedOut = Object.assign(new Error("fetch failed"), { code: "ETIMEDOUT" })
    const fetchMock = vi.fn(async () => {
      throw timedOut
    }) as unknown as typeof fetch
    const adapter = new PhantomRouterAdapter(
      configWith({
        models: {
          allowPhantomRouter: true,
          phantomRouter: { enabled: true, baseURL: "http://127.0.0.1:9999/v1", timeoutMs: 1000 },
        },
      }),
      {},
      fetchMock,
    )
    const probe = await adapter.probe()
    expect(probe.ok).toBe(false)
    expect(probe.errorKind).toBe("unreachable")
    expect(probe.reason).toContain("not reachable")
    expect(probe.reason).toContain("timeoutMs")
    expect(probe.candidates).toEqual([])
  })

  it("subscription policy does not clear a pre-existing approval requirement", () => {
    const detector = new FreeTierDetector(configWith({ models: { providers: { sub: { subscription: true } } } }))
    const candidate: ModelCandidate = {
      ref: { providerID: "sub", id: "x" },
      name: "x",
      source: "custom",
      billing: "payg",
      free: false,
      tools: true,
      contextWindow: 100,
      maxOutput: 100,
      requiresApproval: true,
      reason: "credential env var missing",
    }
    const classified = detector.classify(candidate)
    expect(classified.billing).toBe("subscription")
    expect(classified.requiresApproval).toBe(true)
    expect(detector.isEligible(classified)).toBe(false)
  })

  it("wires the tracker's remaining quota into the router without touching the entrypoint", async () => {
    const ref = { providerID: "quota", id: "metered" }
    const h = await harness({
      models: [model(ORCHESTRATOR), model({ ...ref, cost: [] })],
      providers: [...providers, { id: "quota", activation: "enabled" }],
      config: { models: { providers: { quota: { freeQuotaUSD: 10, allowPaid: true } } } },
    })
    const before = await h.router.select({ orchestrator: ORCHESTRATOR, explicit: ref })
    expect(before.candidate?.billing).toBe("free-quota")
    expect(before.candidate?.requiresApproval).toBe(false)

    await h.usage.recordStep({ sessionID: "quota-session", model: ref, input: 1, output: 1, reportedCost: 11 })
    expect(h.usage.remainingFreeQuotaUSD("quota")).toBe(0)

    // No invalidate()/refresh(): quota is re-evaluated at selection time.
    const after = await h.router.select({ orchestrator: ORCHESTRATOR, explicit: ref })
    expect(after.candidate).toBeUndefined()
    expect(after.reason).toContain("approval")
  })

  it("excludes custom models whose declaration was rejected as conflicting", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const config = configWith({
        models: {
          customModels: [
            { providerID: "custom", id: "a", apiKeyEnv: "KEY_A" },
            { providerID: "custom", id: "b", apiKeyEnv: "KEY_B" },
          ],
        },
      })
      const custom = new CustomModels(config, { KEY_A: "a", KEY_B: "b" })
      expect(custom.registrations()[0]?.models.map((entry) => entry.id)).toEqual(["a"])
      expect(custom.candidates().map((candidate) => candidate.ref.id)).toEqual(["a"])
    } finally {
      warn.mockRestore()
    }
  })

  it("treats a cache charge as paid even when input and output tiers are zero", async () => {
    const cached = model({
      id: "cached",
      providerID: "free",
      cost: [
        { input: 0, output: 0, cache: { read: 0, write: 0 } },
        { input: 0, output: 0, cache: { read: 0.5, write: 1 } },
      ],
    })
    const h = await harness({ models: [model(ORCHESTRATOR), cached], providers })
    const result = await h.router.select({ orchestrator: ORCHESTRATOR, explicit: { providerID: "free", id: "cached" } })
    const candidate = result.candidates.find((entry) => entry.ref.id === "cached")
    expect(candidate?.free).toBe(false)
    expect(candidate?.billing).toBe("payg")
    expect(candidate?.requiresApproval).toBe(true)
  })
})
