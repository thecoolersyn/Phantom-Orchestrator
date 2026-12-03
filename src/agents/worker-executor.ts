import type { ModelRef } from "../core/types.js"
import { aggregateMessages, type AssistantMessageLike } from "./result-aggregator.js"

export interface PermissionRule {
  action: string
  resource: string
  effect: "allow" | "deny" | "ask"
}

/** Patch-only deny rules cover both write and edit actions for a claimed path. */
export function fileDenyRules(paths: string[], disallowDestructive = false): PermissionRule[] {
  const patchOnly = paths.flatMap((path) => [
    { action: "write", resource: path, effect: "deny" as const },
    { action: "edit", resource: path, effect: "deny" as const },
  ])
  // BUG-008: when destructive tools are not allowed, also deny shell execution
  // for workers. Ordinary write/edit on owned files is still permitted.
  if (!disallowDestructive) return patchOnly
  return [...patchOnly, { action: "bash", resource: "*", effect: "deny" as const }]
}

export interface CreateSessionInput {
  title: string
  parentID?: string
  agent: string
  model?: ModelRef
  metadata?: Record<string, string | number | boolean>
  permissions?: PermissionRule[]
}

/** Port over OpenCode's session API, kept narrow for deterministic tests. */
export interface SessionPort {
  create(input: CreateSessionInput): Promise<{ id: string }>
  prompt(input: { sessionID: string; text: string; delivery?: "steer" | "queue"; metadata?: Record<string, unknown> }): Promise<unknown>
  interrupt(input: { sessionID: string; resume?: boolean }): Promise<unknown>
  wait(input: { sessionID: string }): Promise<void>
  context(input: { sessionID: string }): Promise<readonly AssistantMessageLike[]>
  update(input: { sessionID: string; permissions?: PermissionRule[] }): Promise<void>
  get(input: { sessionID: string }): Promise<{ model?: ModelRef; agent?: string } | undefined>
  remove(input: { sessionID: string }): Promise<void>
}

export class WorkerExecutor {
  constructor(private readonly sessions: SessionPort) {}

  async create(input: CreateSessionInput): Promise<string> {
    const session = await this.sessions.create(input)
    return session.id
  }

  async assign(sessionID: string, text: string): Promise<void> {
    await this.sessions.prompt({ sessionID, text, delivery: "steer" })
  }

  async send(sessionID: string, text: string): Promise<void> {
    await this.sessions.prompt({ sessionID, text, delivery: "steer" })
  }

  async interrupt(sessionID: string): Promise<boolean> {
    try {
      const result = (await this.sessions.interrupt({ sessionID, resume: false })) as { interrupted?: boolean } | undefined
      return result?.interrupted !== false
    } catch {
      return false
    }
  }

  async wait(sessionID: string): Promise<void> {
    await this.sessions.wait({ sessionID })
  }

  async result(sessionID: string): Promise<{ text?: string; error?: string; toolCalls: number }> {
    const messages = await this.sessions.context({ sessionID })
    return aggregateMessages(messages)
  }

  async restrictFiles(sessionID: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return
    await this.sessions.update({ sessionID, permissions: fileDenyRules(paths) })
  }
}
