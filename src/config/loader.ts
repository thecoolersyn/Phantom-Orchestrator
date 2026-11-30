import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import type { PhantomConfig } from "../core/types.js"
import { migrateConfig, validateConfig, type ConfigValidation } from "./schema.js"

export interface LoaderEnvironment {
  platform?: NodeJS.Platform
  homedir?: string
  env?: Record<string, string | undefined>
}

/** Resolve the OpenCode configuration root without hardcoding platform paths. */
export function configDirectory(env: LoaderEnvironment = {}): string {
  const platform = env.platform ?? process.platform
  const home = env.homedir ?? homedir()
  const vars = env.env ?? process.env
  if (platform === "win32") {
    return vars.APPDATA || join(home, "AppData", "Roaming")
  }
  const xdg = vars.XDG_CONFIG_HOME
  return xdg && isAbsolute(xdg) ? xdg : join(home, ".config")
}

/** Resolve a private state directory for persistent activity and usage history. */
export function stateDirectory(env: LoaderEnvironment = {}): string {
  const platform = env.platform ?? process.platform
  const home = env.homedir ?? homedir()
  const vars = env.env ?? process.env
  if (platform === "win32") {
    return vars.LOCALAPPDATA || join(home, "AppData", "Local")
  }
  const xdg = vars.XDG_STATE_HOME
  return xdg && isAbsolute(xdg) ? xdg : join(home, ".local", "state")
}

export function configPath(env: LoaderEnvironment = {}): string {
  return join(configDirectory(env), "opencode", "phantom-orchestrator.json")
}

export function defaultStorageDirectory(config: PhantomConfig, env: LoaderEnvironment = {}): string {
  if (config.storage.directory) {
    return isAbsolute(config.storage.directory)
      ? config.storage.directory
      : join(configDirectory(env), "opencode", config.storage.directory)
  }
  return join(stateDirectory(env), "phantom-orchestrator")
}

async function readJSON(path: string): Promise<unknown | undefined> {
  try {
    const text = await readFile(path, "utf8")
    return JSON.parse(text)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") return undefined
    throw error
  }
}

/** Creates the configuration file with defaults when it does not exist. */
export async function ensureConfigFile(env: LoaderEnvironment = {}): Promise<string> {
  const path = configPath(env)
  if ((await readJSON(path)) === undefined) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const { DEFAULT_CONFIG } = await import("./schema.js")
    await atomicWrite(path, JSON.stringify(DEFAULT_CONFIG, null, 2))
  }
  return path
}

export async function loadConfig(env: LoaderEnvironment = {}): Promise<ConfigValidation> {
  const raw = await readJSON(configPath(env))
  const migrated = migrateConfig(raw)
  const result = validateConfig(migrated)
  if (raw !== undefined && JSON.stringify(migrated) !== JSON.stringify(raw)) {
    await saveConfig(result.config, env)
  }
  return result
}

export async function saveConfig(config: PhantomConfig, env: LoaderEnvironment = {}): Promise<void> {
  const path = configPath(env)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await atomicWrite(path, JSON.stringify(config, null, 2))
}

async function atomicWrite(path: string, contents: string): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`
  await writeFile(temp, contents, { mode: 0o600 })
  await rename(temp, path)
}
