/**
 * Secret-safe formatting for activity entries, logs and RPC payloads.
 * The plugin never stores API keys or provider headers.
 */

const SECRET_KEY_NAME = /(api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|auth[_-]?token|session[_-]?token|secret|passwd|password|credential|token|cookie|set-cookie)/i

/** Tokens that look like credentials even when they appear without a key label. */
const SECRET_VALUE = new RegExp(
  [
    "\\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}", // Stripe secret / restricted keys
    "\\bglpat-[A-Za-z0-9_-]{8,}", // GitLab personal access tokens
    "\\beyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+", // JWTs (header.payload.signature)
    "\\b(?:sk-[a-z0-9_-]{8,}|ghp_[a-z0-9]{8,}|gho_[a-z0-9]{8,}|ghs_[a-z0-9]{8,})",
    "\\bgithub_pat_[A-Za-z0-9_]{10,}",
    "\\bnpm_[A-Za-z0-9]{12,}",
    "\\bAKIA[A-Z0-9]{12,}",
    "\\bAIza[A-Za-z0-9_-]{20,}",
    "\\bxox[baprs]-[a-z0-9-]{8,}",
    "\\bBearer\\s+[^\\s]+",
    "\\bBasic\\s+[A-Za-z0-9+/=]{8,}",
  ].join("|"),
  "gi",
)

/**
 * Label part of a `key=value` / `key: value` pair. The optional word/underscore/
 * hyphen prefix lets compound and prefixed labels (`client_secret`, `db_password`,
 * `my_api_key`, `github_token`, `X-Api-Key`, ...) match instead of failing on a
 * leading `\\b` boundary. Prose is still safe: an assignment needs a `=`/`:`
 * separator directly after the label.
 */
const SECRET_LABEL = [
  "(?:[A-Za-z0-9_-]*)?",
  "(?:",
  [
    "client[_-]?secret",
    "session[_-]?token",
    "refresh[_-]?token",
    "access[_-]?token",
    "private[_-]?key",
    "auth[_-]?token",
    "authorization",
    "api[_-]?key",
    "credential",
    "password",
    "passwd",
    "secret",
    "token",
    "set-cookie",
    "cookie",
  ].join("|"),
  ")",
].join("")

/** Match the whole `key=value` / `key: value` pair, never just the label. */
const SECRET_ASSIGNMENT = new RegExp(
  [
    SECRET_LABEL,
    "[\"']?\\s*[=:]\\s*",
    // Never rematch a marker we (or a caller) already inserted -> no `[redacted]]`.
    "(?!\\[redacted\\])",
    // Quoted values, scheme credentials that contain a space, then generic values.
    "(?:\"[^\"]*\"|'[^']*'|(?:Bearer|Basic)\\s+[^\\s]+|[^\\s,;)\\]}]+)",
  ].join(""),
  "gi",
)

const MAX_DETAIL = 2000

/** True when a field/header name conventionally carries a credential. */
export function isSecretKeyName(key: string): boolean {
  return SECRET_KEY_NAME.test(key)
}

export function redact(text: string, enabled = true): string {
  let value = String(text)
  if (!enabled) return truncate(value)
  // Assignments first: a labelled pair is replaced as a whole. The lookahead
  // above keeps an already-redacted value from being matched a second time.
  value = value.replace(SECRET_ASSIGNMENT, "[redacted]")
  // Then unlabelled credential formats that need no `key=` label.
  value = value.replace(SECRET_VALUE, "[redacted]")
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
