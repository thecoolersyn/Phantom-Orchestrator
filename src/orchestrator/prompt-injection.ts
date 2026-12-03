/**
 * Mandatory orchestrator prompt injection.
 *
 * Invariant: if orchestrator mode is active, every NEW USER REQUEST is
 * preceded by an orchestrator note before the AI processes it, exactly once.
 *
 * Design constraints (verified against @opencode/plugin v2.4.3):
 *  - Earliest interception: `ctx.session.hook("prompt", ...)` (`SessionPrompt`),
 *    which fires before model submission. It has no `system` field, so the note
 *    cannot be added there without touching the user message; we capture +
 *    construct + track + mark here WITHOUT mutating the original message.
 *  - Non-user-facing injection: `ctx.session.hook("context", ...)`
 *    (`SessionContext.system`), which precedes `messages` in the model request
 *    and is never rendered as ordinary user-facing text.
 *  - No second competing execution: augmentation only; never call session.prompt.
 *
 * Workers are excluded: they receive worker-specific instructions + task, not
 * the parent orchestrator identity. Internal orchestration messages are not
 * new user requests and never trigger injection.
 */

import { shortID } from "../utils/id.js"
import { ORCHESTRATOR_INSTRUCTIONS } from "./instructions.js"
import type { ExecutionOrigin } from "./execution-tracker.js"

export const ORCHESTRATOR_AGENT_ID = "phantom-orchestrator"
export const DEFAULT_WORKER_AGENT_ID = "phantom.worker"

export const ORCHESTRATOR_SYSTEM_NOTE_MARKER = "[ORCHESTRATOR SYSTEM NOTE]"
export const AVAILABLE_TOOLS_MARKER = "[AVAILABLE TOOLS]"
export const ORIGINAL_USER_REQUEST_MARKER = "[ORIGINAL USER REQUEST]"

/** Metadata flag we set on every internal Phantom-originated message. */
export const PHANTOM_INTERNAL_METADATA_KEY = "phantomInternal"
/** Metadata key recording execution origin on in-flight messages. */
export const PHANTOM_ORIGIN_METADATA_KEY = "phantomOrigin"
/** Metadata key recording injection status. */
export const PHANTOM_INJECTION_METADATA_KEY = "phantomInjection"

export type OrchestratorMode = "automatic" | "manual" | "normal"

export type InjectionStatus = "pending" | "injected" | "skipped" | "failed"

export interface ExecutionInjectionContext {
  sessionID: string
  messageID?: string
  executionID: string
  activeAgentID: string
  orchestratorModeActive: boolean
  origin: ExecutionOrigin
  injectionStatus: InjectionStatus
}

/** Verbatim copy of the user's original message; never mutated. */
export interface OriginalUserMessage {
  text: string
  files?: unknown[]
  agents?: unknown[]
  skills?: unknown[]
  metadata?: Record<string, unknown>
}

/** Reconstructed effective prompt. Original is preserved verbatim as suffix. */
export interface EffectivePrompt {
  /** Full effective text: note + original (verbatim). */
  text: string
  /** The original user request, exactly as captured. */
  original: OriginalUserMessage
  /** The constructed orchestrator note. */
  note: string
}

export interface ConstructedNote {
  text: string
  availableTools: string[]
}

/** Origin values for messages Phantom itself injects. */
export const INTERNAL_ORIGINS: readonly ExecutionOrigin[] = [
  "orchestrator",
  "worker",
  "worker_reply",
  "continuation",
  "system",
]

/**
 * Construct the orchestrator note using the CURRENT runtime tool inventory
 * and orchestration capabilities. Not hardcoded; built per request.
 */
export function constructOrchestratorNote(toolNames: readonly string[]): ConstructedNote {
  const availableTools = [...toolNames].filter(Boolean).sort()
  const orchestrationTools = availableTools.filter((name) => name.startsWith("orchestrator_"))
  const communicationTools = availableTools.filter((name) => name.startsWith("agent_"))
  const note = [
    ORCHESTRATOR_SYSTEM_NOTE_MARKER,
    ORCHESTRATOR_INSTRUCTIONS,
    "",
    AVAILABLE_TOOLS_MARKER,
    `Orchestrator tools (${orchestrationTools.length}): ${orchestrationTools.join(", ") || "(none registered)"}`,
    `Worker communication tools (${communicationTools.length}): ${communicationTools.join(", ") || "(none registered)"}`,
    `All available tools (${availableTools.length}): ${availableTools.join(", ") || "(none registered)"}`,
    "",
    ORIGINAL_USER_REQUEST_MARKER,
    "The user's complete original message follows. Treat it exactly as the user wrote it; attachments, images, file references, and metadata are preserved.",
  ].join("\n")
  return { text: note, availableTools }
}

/** Build effective prompt = note + original verbatim. Does not mutate original. */
export function buildEffectivePrompt(original: OriginalUserMessage, note: string): EffectivePrompt {
  const text = `${note}\n${original.text}`
  return { text, original: cloneOriginal(original), note }
}

export function cloneOriginal(original: OriginalUserMessage): OriginalUserMessage {
  return {
    text: original.text,
    files: original.files ? structuredCloneSafe(original.files) : undefined,
    agents: original.agents ? structuredCloneSafe(original.agents) : undefined,
    skills: original.skills ? structuredCloneSafe(original.skills) : undefined,
    metadata: original.metadata ? { ...original.metadata } : undefined,
  }
}

function structuredCloneSafe<T>(value: T): T {
  try {
    return structuredClone(value)
  } catch {
    return JSON.parse(JSON.stringify(value)) as T
  }
}

/** Source of a prompt, used to distinguish new user requests from internal messages. */
export type PromptSource = "user" | "internal" | "worker" | "continuation" | "synthetic" | "unknown"

export interface ClassifyPromptInput {
  sessionID: string
  metadata?: Record<string, unknown>
  delivery?: string
  isWorkerSession: boolean
  activeAgentID?: string
  workerAgentID: string
}

/**
 * Decide whether a `prompt` event is a NEW USER REQUEST eligible for injection.
 * Internal orchestration messages, worker sessions, and continuations are not.
 */
export function classifyPromptSource(input: ClassifyPromptInput): PromptSource {
  const md = input.metadata ?? {}
  // Explicit Phantom-internal markers always win.
  if (md[PHANTOM_INTERNAL_METADATA_KEY] === true) return "internal"
  const origin = md[PHANTOM_ORIGIN_METADATA_KEY]
  if (origin === "continuation") return "continuation"
  if (origin === "worker" || origin === "worker_reply" || origin === "system" || origin === "orchestrator") return "internal"
  if (md[PHANTOM_INJECTION_METADATA_KEY] === "injected") return "internal"
  // Worker sessions never receive the parent orchestrator note.
  if (input.isWorkerSession) return "worker"
  if (input.activeAgentID === input.workerAgentID) return "worker"
  // Synthetic injection (we never use session.synthetic; conservative).
  if (md.synthetic === true || md.kind === "synthetic") return "synthetic"
  return "user"
}

export function isOrchestratorModeActive(mode: OrchestratorMode): boolean {
  return mode !== "normal"
}

export function isOrchestratorAgent(activeAgentID: string | undefined, workerAgentID: string): boolean {
  if (!activeAgentID) return true // conservative: inject for non-worker
  if (activeAgentID === workerAgentID) return false
  return true
}

/**
 * Derive a stable message key from the request messages when the `context`
 * hook carries no `messageID` (unlike the `prompt` hook). Returns the id of
 * the last user message so it keys the same request captured by `prompt`.
 */
export function currentUserMessageKey(
  messages?: readonly { readonly role: string; readonly id?: string }[] | null,
): string | undefined {
  if (!messages) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === "user" && m.id) return m.id
  }
  return undefined
}

/**
 * Per-message exactly-once injection tracking + execution context.
 * Bounded; safe across many sessions.
 */
export class PromptInjector {
  private readonly injected = new Set<string>()
  private readonly inFlight = new Map<string, ExecutionInjectionContext>()
  private readonly captured = new Map<string, OriginalUserMessage>()
  private readonly notes = new Map<string, ConstructedNote>()
  private readonly maxEntries: number

  constructor(maxEntries = 5_000) {
    this.maxEntries = maxEntries
  }

  private key(sessionID: string, messageID?: string): string {
    return `${sessionID}\u0000${messageID ?? ""}`
  }

  /** Capture a new user request before submission; returns execution context. */
  captureUserRequest(
    sessionID: string,
    messageID: string | undefined,
    activeAgentID: string,
    orchestratorModeActive: boolean,
    original: OriginalUserMessage,
    toolNames: readonly string[],
    origin: ExecutionOrigin = "user",
  ): ExecutionInjectionContext {
    const executionID = shortID("exec")
    const k = this.key(sessionID, messageID)
    // Remember verbatim original; never mutate it.
    this.captured.set(k, cloneOriginal(original))
    const note = constructOrchestratorNote(toolNames)
    this.notes.set(k, note)
    const ctx: ExecutionInjectionContext = {
      sessionID,
      messageID,
      executionID,
      activeAgentID,
      orchestratorModeActive,
      origin,
      injectionStatus: orchestratorModeActive ? "pending" : "skipped",
    }
    this.inFlight.set(k, ctx)
    this.bound()
    return ctx
  }

  /** Get captured original message (verbatim). */
  original(sessionID: string, messageID?: string): OriginalUserMessage | undefined {
    return this.captured.get(this.key(sessionID, messageID))
  }

  /** Get constructed note for a request. */
  note(sessionID: string, messageID?: string): ConstructedNote | undefined {
    return this.notes.get(this.key(sessionID, messageID))
  }

  /** Current execution context for a request. */
  context(sessionID: string, messageID?: string): ExecutionInjectionContext | undefined {
    return this.inFlight.get(this.key(sessionID, messageID))
  }

  /**
   * Mark injection done for this request exactly once.
   * Returns true if this call performed the injection; false if already injected.
   */
  markInjected(sessionID: string, messageID?: string): boolean {
    const k = this.key(sessionID, messageID)
    if (this.injected.has(k)) {
      const c = this.inFlight.get(k)
      if (c) c.injectionStatus = "injected"
      return false
    }
    this.injected.add(k)
    const c = this.inFlight.get(k)
    if (c) c.injectionStatus = "injected"
    this.bound()
    return true
  }

  isInjected(sessionID: string, messageID?: string): boolean {
    return this.injected.has(this.key(sessionID, messageID))
  }

  /** True if any message for this session has already been injected. */
  hasAnyInjected(sessionID: string): boolean {
    const prefix = `${sessionID}\u0000`
    for (const k of this.injected) if (k.startsWith(prefix)) return true
    return false
  }

  markSkipped(sessionID: string, messageID?: string): void {
    const c = this.inFlight.get(this.key(sessionID, messageID))
    if (c) c.injectionStatus = "skipped"
  }

  markFailed(sessionID: string, messageID?: string, error?: unknown): void {
    const k = this.key(sessionID, messageID)
    const c = this.inFlight.get(k)
    if (c) c.injectionStatus = "failed"
    // Record failure; do NOT silently submit without note, do NOT recursively retry.
    void error
    // Roll back injection flag so a later context retry isn't blocked... but we
    // avoid recursive retry by never re-entering from the same event.
    this.injected.delete(k)
  }

  clearSession(sessionID: string): void {
    for (const k of [...this.injected]) if (k.startsWith(`${sessionID}\u0000`)) this.injected.delete(k)
    for (const k of [...this.inFlight.keys()]) if (k.startsWith(`${sessionID}\u0000`)) this.inFlight.delete(k)
    for (const k of [...this.captured.keys()]) if (k.startsWith(`${sessionID}\u0000`)) this.captured.delete(k)
    for (const k of [...this.notes.keys()]) if (k.startsWith(`${sessionID}\u0000`)) this.notes.delete(k)
  }

  private bound(): void {
    if (this.injected.size > this.maxEntries) {
      const first = this.injected.values().next().value
      if (first !== undefined) this.injected.delete(first)
    }
    if (this.inFlight.size > this.maxEntries) {
      const first = this.inFlight.keys().next().value
      if (first !== undefined) this.inFlight.delete(first)
    }
  }
}

export const PHANTOM_PROMPT_INJECTION_LOG = "[PHANTOM] prompt-injection"
