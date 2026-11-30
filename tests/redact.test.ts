import { describe, expect, it } from "vitest"
import { isSecretKeyName, redact } from "../src/utils/redact.js"
import { shortID } from "../src/utils/id.js"

describe("redaction", () => {
  it("redacts the whole key=value pair, not just the label", () => {
    expect(redact("apiKey=supersecretvalue123")).toBe("[redacted]")
    expect(redact("Authorization: supersecretvalue123")).toBe("[redacted]")
    expect(redact("token : supersecretvalue123")).toBe("[redacted]")
    expect(redact("apiKey=supersecretvalue123")).not.toContain("supersecretvalue123")
  })

  it("keeps ordinary prose readable", () => {
    expect(redact("password policy is enforced")).toBe("password policy is enforced")
    expect(redact("The secret is safe with us")).toBe("The secret is safe with us")
    expect(redact("apiKeyEnv=PHANTOM_API_KEY")).toBe("apiKeyEnv=PHANTOM_API_KEY")
  })

  it("redacts well-known credential token formats", () => {
    for (const token of [
      "github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz",
      "npm_abcdefghijklmnopqrstuvwxyz0123456789",
      "AKIAIOSFODNN7EXAMPLE",
      "AIzaSyD-1234567890abcdefghijklmnopqrstu",
      "Basic dXNlcjpwYXNzd29yZA==",
      "Bearer abcdef123456",
    ]) {
      expect(redact(token)).toBe("[redacted]")
    }
  })

  it("recognizes secret-looking field names and honors the disable flag", () => {
    expect(isSecretKeyName("X-Api-Key")).toBe(true)
    expect(isSecretKeyName("Content-Type")).toBe(false)
    expect(isSecretKeyName("Client-Secret")).toBe(true)
    expect(redact("apiKey=supersecretvalue123", false)).toBe("apiKey=supersecretvalue123")
  })

  it("redacts prefixed and compound secret labels", () => {
    for (const line of [
      "client_secret=supersecretvalue123",
      "db_password=hunter2secret",
      "github_token=ghp_abcdefghijklmnopqrstuvwxyz",
      "auth_token=abcdef123456",
      "my_api_key=abcdef123456",
      "X-API-KEY: abcdef123456",
      "set-cookie: sessionid=abcdef123456",
      "cookie=abcdef123456",
      "private_key=abcdef123456",
      "client-secret=abcdef123456",
      "auth-token=abcdef123456",
      "session-token=abcdef123456",
    ]) {
      expect(redact(line), line).toBe("[redacted]")
    }
  })

  it("redacts unlabelled Stripe, GitLab and JWT credentials", () => {
    for (const token of [
      "sk_live_51H8abc123def456ghi789",
      "rk_live_51H8abc123def456ghi789",
      "glpat-abcdefghijklmnopqrst",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuvwxyz",
    ]) {
      expect(redact(token), token).toBe("[redacted]")
    }
  })

  it("never double-redacts into [redacted]]", () => {
    expect(redact("apiKey=sk_live_51H8abc123def456")).toBe("[redacted]")
    expect(redact("Authorization: Bearer abcdef123456")).toBe("[redacted]")
    expect(redact("token=[redacted]")).toBe("token=[redacted]")
    expect(redact(redact("apiKey=supersecretvalue123"))).toBe("[redacted]")
    expect(redact("apiKey=sk_live_51H8abc123def456")).not.toContain("]]")
  })

  it("keeps prose with secret words readable", () => {
    for (const prose of [
      "client_secret policy documentation",
      "private-key exchange is enabled",
      "my_api_key_env=PHANTOM_API_KEY",
      "tokenization is enabled",
    ]) {
      expect(redact(prose), prose).toBe(prose)
    }
  })
})

describe("identifiers", () => {
  it("uses at least 12 bytes of randomness", () => {
    expect(shortID()).toMatch(/^[0-9a-f]{24,}$/)
    expect(shortID("task")).toMatch(/^task-[0-9a-f]{24,}$/)
    const ids = new Set(Array.from({ length: 32 }, () => shortID()))
    expect(ids.size).toBe(32)
  })
})
