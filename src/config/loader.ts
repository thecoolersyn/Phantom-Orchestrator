import { randomBytes } from "node:crypto"
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import type { PhantomConfig } from "../core/types.js"
import {
  DEFAULT_CONFIG,
  isFutureConfigVersion,
  migrateConfig,
  validateConfig,
  type ConfigValidation,
} from "./schema.js"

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

type ReadResult =
  | { kind: "ok"; value: unknown }
  | { kind: "missing" }
  | { kind: "malformed"; error: unknown }
  | { kind: "error"; error: unknown }

async function readJSON(path: string): Promise<ReadResult> {
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" }
    return { kind: "error", error }
  }
  try {
    return { kind: "ok", value: JSON.parse(text) }
  } catch (error) {
    return { kind: "malformed", error }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Preserve an unreadable config file under a distinct name before writing defaults. */
async function quarantineMalformed(path: string): Promise<string> {
  const aside = `${path}.corrupt.${Date.now()}.${randomBytes(4).toString("hex")}.bak`
  await rename(path, aside)
  return aside
}

/** Creates the configuration file with defaults when it does not exist. */
export async function ensureConfigFile(env: LoaderEnvironment = {}): Promise<string> {
  const path = configPath(env)
  const read = await readJSON(path)
  if (read.kind === "ok") return path
  if (read.kind === "error") throw read.error
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  if (read.kind === "malformed") await quarantineMalformed(path)
  await atomicWrite(path, JSON.stringify(DEFAULT_CONFIG, null, 2))
  return path
}

export async function loadConfig(env: LoaderEnvironment = {}): Promise<ConfigValidation> {
  const path = configPath(env)
  const read = await readJSON(path)

  if (read.kind === "malformed") {
    const result = validateConfig(undefined)
    try {
      const aside = await quarantineMalformed(path)
      result.warnings.push(
        `config file was not valid JSON (${errorMessage(read.error)}); saved it as ${aside} and using defaults`,
      )
      await saveConfig(result.config, env)
    } catch (error) {
      result.warnings.push(
        `config file was not valid JSON (${errorMessage(read.error)}); could not move it aside (${errorMessage(error)}); using defaults without overwriting it`,
      )
    }
    return result
  }

  if (read.kind === "error") {
    const result = validateConfig(undefined)
    result.warnings.push(`could not read config file (${errorMessage(read.error)}); using defaults`)
    return result
  }

  if (read.kind === "missing") {
    // BUG-010: create the config file with defaults on first load.
    const result = validateConfig(undefined)
    try {
      await ensureConfigFile(env)
    } catch (error) {
      result.warnings.push(`could not create config file (${errorMessage(error)}); using defaults`)
    }
    return result
  }

  const raw = read.value
  const migrated = migrateConfig(raw)
  const result = validateConfig(migrated)
  const rawVersion =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).version : undefined
  if (!isFutureConfigVersion(rawVersion) && JSON.stringify(migrated) !== JSON.stringify(raw)) {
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
  const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  try {
    await writeFile(temp, contents, { mode: 0o600 })
    await rename(temp, path)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}
