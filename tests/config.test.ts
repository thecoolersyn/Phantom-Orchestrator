import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { CONFIG_VERSION, DEFAULT_CONFIG, isFutureConfigVersion, migrateConfig, validateConfig } from "../src/config/schema.js"
import {
  configDirectory,
  configPath,
  defaultStorageDirectory,
  loadConfig,
  saveConfig,
  stateDirectory,
  type LoaderEnvironment,
} from "../src/config/loader.js"

const { tempWrites } = vi.hoisted(() => ({ tempWrites: [] as string[] }))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    writeFile: ((...args: any[]) => {
      if (String(args[0]).endsWith(".tmp")) tempWrites.push(String(args[0]))
      return (actual.writeFile as (...a: any[]) => Promise<void>)(...args)
    }) as typeof actual.writeFile,
  }
})

async function tempEnv(): Promise<{ dir: string; env: LoaderEnvironment }> {
  const dir = await mkdtemp(join(tmpdir(), "porc-config-"))
  return { dir, env: { homedir: dir, platform: "darwin", env: {} } }
}

describe("configuration", () => {
  it("provides sensible defaults matching the documented schema", () => {
    const { config, warnings } = validateConfig({})
    expect(warnings).toEqual([])
    expect(config).toEqual(DEFAULT_CONFIG)
    expect(config.orchestration.maxWorkers).toBe(25)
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
    expect(config.orchestration.maxWorkers).toBe(25)
    expect(config.models.routingMode).toBe("automatic")
    expect(config.usage.maxTaskCost).toBeNull()
    expect(config.dashboard.maxActivityEntries).toBe(500)
  })

  it("does not mutate DEFAULT_CONFIG or share nested references", () => {
    const before = JSON.stringify(DEFAULT_CONFIG)
    const { config } = validateConfig({
      usage: { maxConcurrentWorkers: 2 },
      models: { phantomRouter: { headers: { Authorization: "Bearer secret-value" } } },
    })
    expect(config).not.toBe(DEFAULT_CONFIG)
    expect(config.orchestration).not.toBe(DEFAULT_CONFIG.orchestration)
    expect(config.models.phantomRouter.headers).not.toBe(DEFAULT_CONFIG.models.phantomRouter.headers)
    expect(config.models.customModels).not.toBe(DEFAULT_CONFIG.models.customModels)
    expect(config.usage).not.toBe(DEFAULT_CONFIG.usage)
    expect(config.orchestration.maxWorkers).toBe(2)
    expect(JSON.stringify(DEFAULT_CONFIG)).toBe(before)
    expect(DEFAULT_CONFIG.orchestration.maxWorkers).toBe(25)
  })

  it("falls back to defaults for non-object sections instead of throwing", () => {
    const inputs: unknown[] = [
      { orchestration: "oops" },
      { models: 5 },
      { usage: "x" },
      { orchestration: [] },
      { models: { phantomRouter: "oops" } },
    ]
    for (const input of inputs) {
      const { config, warnings } = validateConfig(input)
      expect(warnings.some((warning) => /must be an object/.test(warning))).toBe(true)
      expect(Array.isArray(config.orchestration)).toBe(false)
      expect(config.orchestration.maxWorkers).toBe(DEFAULT_CONFIG.orchestration.maxWorkers)
      expect(config.models.routingMode).toBe(DEFAULT_CONFIG.models.routingMode)
      expect(config.models.phantomRouter.baseURL).toBe(DEFAULT_CONFIG.models.phantomRouter.baseURL)
      expect(config.usage.tracking).toBe(DEFAULT_CONFIG.usage.tracking)
    }
  })

  it("preserves future config versions instead of clamping them", () => {
    const { config, warnings } = validateConfig({ version: 7, orchestration: { maxWorkers: 3 } })
    expect(config.version).toBe(7)
    expect(warnings.some((warning) => /newer than supported/.test(warning))).toBe(true)
    expect(isFutureConfigVersion(7)).toBe(true)
    expect(isFutureConfigVersion(CONFIG_VERSION)).toBe(false)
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

  it("preserves storage and security when migrating version-less configs", () => {
    const migrated = migrateConfig({
      enabled: true,
      mode: "manual",
      storage: { directory: "/data", file: "custom.jsonl" },
      security: { redactSecrets: false },
    }) as Record<string, any>
    expect(migrated.version).toBe(1)
    expect(migrated.storage).toEqual({ directory: "/data", file: "custom.jsonl" })
    expect(migrated.security).toEqual({ redactSecrets: false })
  })

  it("recovers from malformed config JSON, warns, and keeps the bad file", async () => {
    const { dir, env } = await tempEnv()
    try {
      const path = configPath(env)
      await mkdir(dirname(path), { recursive: true })
      const bad = "{ this is not json"
      await writeFile(path, bad, "utf8")
      const result = await loadConfig(env)
      expect(result.config).toEqual(DEFAULT_CONFIG)
      expect(result.warnings.some((warning) => /not valid JSON/.test(warning))).toBe(true)
      const backups = (await readdir(dirname(path))).filter((name) => name.includes(".corrupt."))
      expect(backups).toHaveLength(1)
      expect(await readFile(join(dirname(path), backups[0]), "utf8")).toBe(bad)
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual(JSON.parse(JSON.stringify(DEFAULT_CONFIG)))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("does not rewrite config files from a future version", async () => {
    const { dir, env } = await tempEnv()
    try {
      const path = configPath(env)
      await mkdir(dirname(path), { recursive: true })
      const contents = JSON.stringify({ version: 99, orchestration: { maxWorkers: 3 } }, null, 2)
      await writeFile(path, contents, "utf8")
      const result = await loadConfig(env)
      expect(result.config.version).toBe(99)
      expect(await readFile(path, "utf8")).toBe(contents)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("uses randomized temp files and removes them when a write fails", async () => {
    tempWrites.length = 0
    const { dir, env } = await tempEnv()
    try {
      const path = configPath(env)
      const config = validateConfig({}).config
      await saveConfig(config, env)
      await saveConfig(config, env)
      const temps = tempWrites.filter((name) => name.endsWith(".tmp"))
      expect(temps).toHaveLength(2)
      expect(new Set(temps).size).toBe(2)
      expect(temps.every((name) => !name.endsWith(`.${process.pid}.tmp`))).toBe(true)

      await rm(path)
      await mkdir(path)
      await expect(saveConfig(config, env)).rejects.toBeDefined()
      expect((await readdir(dirname(path))).filter((name) => name.endsWith(".tmp"))).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("redacts secret-looking phantom router headers regardless of value shape", () => {
    const { config, warnings } = validateConfig({
      models: {
        phantomRouter: {
          headers: { "X-API-Key": "plainvalue", Authorization: "plainvalue", "X-Trace-Id": "abc123" },
        },
      },
    })
    expect(config.models.phantomRouter.headers["X-API-Key"]).toBe("[redacted]")
    expect(config.models.phantomRouter.headers.Authorization).toBe("[redacted]")
    expect(config.models.phantomRouter.headers["X-Trace-Id"]).toBe("abc123")
    expect(warnings.some((warning) => /secret header/.test(warning))).toBe(true)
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
