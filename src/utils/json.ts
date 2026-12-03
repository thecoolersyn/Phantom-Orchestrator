/**
 * OpenCode RPC validates strict JSON: `undefined` is not a JSON value.
 * Plugin state contains optional fields, so sanitize at the RPC boundary.
 */
export function jsonSafe<T>(value: T): T {
  if (value === null || value === undefined) return null as T
  if (typeof value === "number") {
    // BUG-012: NaN / Infinity / -Infinity are not valid strict JSON.
    return (Number.isFinite(value) ? value : 0) as T
  }
  if (typeof value === "string" || typeof value === "boolean") return value
  if (value instanceof Date) return value.toISOString() as T
  if (Array.isArray(value)) return value.map((item) => jsonSafe(item)) as T
  if (typeof value === "object") {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined) continue
      result[key] = jsonSafe(item)
    }
    return result as T
  }
  return String(value) as T
}
