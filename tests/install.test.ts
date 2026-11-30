import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import plugin from "../src/index.js"
import { ensureConfigFile, loadConfig, saveConfig } from "../src/config/loader.js"
import { validateConfig } from "../src/config/schema.js"

const packageJSON = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as Record<string, any>

describe("installation and compatibility", () => {
  it("loads as an independent V2 plugin package without modifying OpenCode internals", () => {
    expect(plugin.id).toBe("phantom.orchestrator")
    expect(typeof plugin.setup).toBe("function")
    expect(packageJSON.dependencies).toHaveProperty("@opencode/plugin")
    expect(packageJSON.exports).toHaveProperty(".")
    expect(packageJSON.exports).toHaveProperty("./rpc")
    expect(packageJSON.exports).toHaveProperty("./tui")
    expect(packageJSON.scripts).not.toHaveProperty("postinstall")
    expect(JSON.stringify(packageJSON)).not.toMatch(/opencode\/dist|patch-package/)
  })

  it("creates, migrates and reloads configuration in a user-owned directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "phantom-config-"))
    try {
      const env = { platform: "linux" as const, homedir: root, env: { XDG_CONFIG_HOME: join(root, "config") } }
      const path = await ensureConfigFile(env)
      expect(path).toContain("config/opencode/phantom-orchestrator.json")
      const loaded = await loadConfig(env)
      expect(loaded.config.enabled).toBe(true)
      loaded.config.orchestration.maxWorkers = 3
      await saveConfig(loaded.config, env)
      const reloaded = await loadConfig(env)
      expect(reloaded.config.orchestration.maxWorkers).toBe(3)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("does not require a separate server or native dependency", () => {
    const dependencies = Object.keys(packageJSON.dependencies ?? {})
    expect(dependencies).toEqual(["@opencode/plugin"])
    const native = dependencies.filter((name) => /sqlite|better-sqlite|node-gyp/.test(name))
    expect(native).toEqual([])
    const config = validateConfig({}).config
    expect(config.models.phantomRouter.baseURL).toBe("")
  })
})
