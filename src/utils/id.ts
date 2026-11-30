/** Small, dependency-free identifier helpers. */
import { randomBytes, randomUUID } from "node:crypto"

export function shortID(prefix = ""): string {
  const id = randomBytes(16).toString("hex")
  return prefix ? `${prefix}-${id}` : id
}

export function uuid(): string {
  return randomUUID()
}

export function now(): number {
  return Date.now()
}
