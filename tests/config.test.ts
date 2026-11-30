import { describe, expect, it } from "vitest"
import { DEFAULT_CONFIG, migrateConfig, validateConfig } from "../src/config/schema.js"
import { configDirectory, defaultStorageDirectory, stateDirectory } from "../src/config/loader.js"

describe("configuration", () => {
  it("provides sensible defaults matching the documented schema", () => {
    const { config, warnings } = validateConfig({})
    expect(warnings).toEqual([])
    expect(config).toEqual(DEFAULT_CONFIG)
    expect(config.orchestration.maxWorkers).toBe(5)
    expect(config.orchestration.requireUserApprovalForPaidModels).toBe(true)
    expect(config.models.routingMode).toBe("automatic")
    expect(config.usage.tracking).toBe(true)
    expect(config.dashboard.enabled).toBe(true)
  })

  it("validates and falls back invalid known values", () => {
    const { config, warnings } = validateConfig({
      orchestration: { maxWorkers: -3 },
      models: { routingMode: "telepathic" },
      usage: { maxTaskCost: "free" },
      dashboard: { maxActivityEntries: 0 },
    })
    expect(warnings.length).toBeGreaterThan(0)
    expect(config.orchestration.maxWorkers).toBe(5)
    expect(config.models.routingMode).toBe("automatic")
    expect(config.usage.maxTaskCost).toBeNull()
    expect(config.dashboard.maxActivityEntries).toBe(500)
  })

  it("keeps concurrency limits consistent", () => {
    const { config } = validateConfig({
      orchestration: { maxWorkers: 9 },
      usage: { maxConcurrentWorkers: 2 },
    })
    expect(config.orchestration.maxWorkers).toBe(2)
    expect(config.usage.maxConcurrentWorkers).toBe(2)
  })

  it("migrates a legacy flat config without dropping settings", () => {
    const migrated = migrateConfig({ version: 0, enabled: true, mode: "manual", routingMode: "follow" }) as Record<string, any>
    expect(migrated.version).toBe(1)
    expect(migrated.orchestration.mode).toBe("manual")
    expect(migrated.models.routingMode).toBe("follow")
  })

  it("resolves cross-platform config and state paths from environment, not hardcoded paths", () => {
    expect(configDirectory({ platform: "win32", homedir: "C:\\Users\\tester", env: { APPDATA: "C:\\Roam" } })).toBe("C:\\Roam")
    expect(configDirectory({ platform: "linux", homedir: "/home/tester", env: { XDG_CONFIG_HOME: "/xdg/config" } })).toBe(
      "/xdg/config",
    )
    expect(configDirectory({ platform: "darwin", homedir: "/Users/tester", env: {} })).toBe("/Users/tester/.config")
    expect(stateDirectory({ platform: "win32", homedir: "C:\\Users\\tester", env: { LOCALAPPDATA: "C:\\Local" } })).toBe(
      "C:\\Local",
    )
    expect(stateDirectory({ platform: "linux", homedir: "/home/tester", env: { XDG_STATE_HOME: "/xdg/state" } })).toBe(
      "/xdg/state",
    )
    const config = validateConfig({}).config
    expect(defaultStorageDirectory(config, { platform: "darwin", homedir: "/Users/tester", env: {} })).toBe(
      "/Users/tester/.local/state/phantom-orchestrator",
    )
  })

  it("never stores API key values in configuration", () => {
    const { config } = validateConfig({
      models: {
        phantomRouter: { apiKeyEnv: "PHANTOM_API_KEY", headers: { Authorization: "Bearer secret-value" } },
        customModels: [{ providerID: "custom", id: "m", apiKeyEnv: "CUSTOM_KEY" }],
      },
    })
    const text = JSON.stringify(config)
    expect(text).toContain("PHANTOM_API_KEY")
    expect(text).not.toContain("secret-value")
    expect(text).not.toContain("sk-")
  })
})
