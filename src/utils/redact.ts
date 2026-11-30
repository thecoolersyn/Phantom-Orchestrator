/**
 * Secret-safe formatting for activity entries, logs and RPC payloads.
 * The plugin never stores API keys or provider headers.
 */

const SECRET_KEY = /(api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|secret|passwd|password|credential)/i
const SECRET_VALUE = /(sk-[a-z0-9_-]{8,}|ghp_[a-z0-9]{8,}|gho_[a-z0-9]{8,}|xox[baprs]-[a-z0-9-]{8,}|Bearer\s+[^\s]+)/gi

const MAX_DETAIL = 2000

export function redact(text: string, enabled = true): string {
  let value = String(text)
  if (!enabled) return truncate(value)
  value = value.replace(SECRET_VALUE, "[redacted]")
  value = value.replace(SECRET_KEY, "[redacted-key]")
  return truncate(value)
}

export function truncate(text: string, max = MAX_DETAIL): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}… [truncated ${text.length - max} chars]`
}

/** Summarize tool input without logging prompts, source code or credentials. */
export function summarizeToolInput(input: unknown, enabled = true): string | undefined {
  if (input === undefined || input === null) return undefined
  if (typeof input === "string") return redact(input, enabled).slice(0, 300)
  if (typeof input !== "object") return undefined
  const obj = input as Record<string, unknown>
  const parts: string[] = []
  for (const key of ["filePath", "path", "url", "command", "pattern", "query", "name", "id"]) {
    const value = obj[key]
    if (typeof value === "string") parts.push(`${key}=${redact(value, enabled).slice(0, 160)}`)
  }
  if (parts.length === 0) parts.push(`keys=${Object.keys(obj).slice(0, 8).join(",")}`)
  return truncate(parts.join(" "), 400)
}

/** Extract a file path from common tool inputs without including file contents. */
export function toolFilePath(tool: string, input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined
  const obj = input as Record<string, unknown>
  const value = obj.filePath ?? obj.path ?? obj.file ?? obj.filename
  if (typeof value !== "string") return undefined
  if (/(read|write|edit|patch|apply|save)/i.test(tool)) return value
  return undefined
}

/** Filesystem helpers receive absolute paths; keep only a short relative form. */
export function displayPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^.*?\/([^/]+\/[^/]+)$/, "$1")
}
