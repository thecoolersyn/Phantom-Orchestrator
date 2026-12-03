/**
 * Execution origin tracking, per-session execution locks, idempotency, and
 * continuation guards for Phantom Orchestrator.
 *
 * Every model execution is tagged with an identifiable origin so internal
 * Phantom operations can never accidentally trigger another orchestration
 * cycle that the user did not request.
 */

import { shortID } from "../utils/id.js"

export type ExecutionOrigin =
  | "user"
  | "orchestrator"
  | "worker"
  | "worker_reply"
  | "continuation"
  | "system"

export interface ExecutionContext {
  executionID: string
  sessionID: string
  origin: ExecutionOrigin
  correlationID?: string
  parentExecutionID?: string
  depth: number
  timestamp: number
}

export interface ContinuationDecision {
  shouldContinue: boolean
  reason: string
  depth: number
}

export class ExecutionTracker {
  /** Per-session serialization locks. Only one execution per session at a time. */
  private readonly locks = new Map<string, Promise<void>>()
  /** Active executions keyed by execution ID. */
  private readonly activeExecutions = new Map<string, ExecutionContext>()
  /** Processed event IDs for idempotency (bounded LRU). */
  private readonly processedEvents = new Set<string>()
  /** Max continuation depth per session. */
  private readonly maxDepth: number
  /** Current continuation depth per session (nested execution depth). */
  private readonly sessionDepths = new Map<string, number>()
  /** Persistent continuation count per session (not reset by endExecution). */
  private readonly continuationCounts = new Map<string, number>()
  /** Sessions with a pending continuation prompt (used to distinguish origin). */
  private readonly pendingContinuations = new Set<string>()

  constructor(maxDepth = 5) {
    this.maxDepth = maxDepth
  }

  private now(): number {
    return Date.now()
  }

  /**
   * Acquire a per-session execution lock, run the operation, then release.
   * This is NOT a global lock: independent sessions execute concurrently.
   */
  async withSessionLock<T>(sessionID: string, operation: () => Promise<T>): Promise<T> {
    let current = this.locks.get(sessionID)
    if (!current) {
      current = Promise.resolve()
      this.locks.set(sessionID, current)
    }
    const previous = current
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    this.locks.set(sessionID, next)
    await previous
    try {
      return await operation()
    } finally {
      release()
      // BUG-016: prune the lock entry when no later caller has replaced it.
      if (this.locks.get(sessionID) === next) this.locks.delete(sessionID)
    }
  }

  /** Begin tracking an execution. Returns the execution context. */
  beginExecution(
    sessionID: string,
    origin: ExecutionOrigin,
    correlationID?: string,
    parentExecutionID?: string,
  ): ExecutionContext {
    const executionID = shortID("exec")
    const parent = parentExecutionID ?? this.currentExecution(sessionID)?.executionID
    const parentDepth = parent ? (this.activeExecutions.get(parent)?.depth ?? 0) : 0
    // BUG-016: derive depth from the resolved parent (explicit or current).
    const depth = parent ? parentDepth + 1 : 0
    const context: ExecutionContext = {
      executionID,
      sessionID,
      origin,
      correlationID,
      parentExecutionID: parent,
      depth,
      timestamp: this.now(),
    }
    this.activeExecutions.set(executionID, context)
    this.sessionDepths.set(sessionID, Math.max(this.sessionDepths.get(sessionID) ?? 0, depth))
    return context
  }

  /** End tracking an execution. */
  endExecution(executionID: string): void {
    const ctx = this.activeExecutions.get(executionID)
    this.activeExecutions.delete(executionID)
    if (ctx) {
      // Recompute session depth from remaining active executions
      let maxDepth = 0
      for (const c of this.activeExecutions.values()) {
        if (c.sessionID === ctx.sessionID) maxDepth = Math.max(maxDepth, c.depth)
      }
      if (maxDepth === 0) {
        this.sessionDepths.delete(ctx.sessionID)
      } else {
        this.sessionDepths.set(ctx.sessionID, maxDepth)
      }
    }
  }

  /** Get the current (innermost) execution context for a session, if any. */
  currentExecution(sessionID: string): ExecutionContext | undefined {
    let result: ExecutionContext | undefined
    for (const ctx of this.activeExecutions.values()) {
      if (ctx.sessionID === sessionID && (!result || ctx.depth > result.depth)) {
        result = ctx
      }
    }
    return result
  }

  /** Check if an event has already been processed (idempotency). */
  isEventProcessed(eventID: string): boolean {
    return this.processedEvents.has(eventID)
  }

  /** Mark an event as processed. Returns false if it was already processed. */
  markEventProcessed(eventID: string): boolean {
    if (this.processedEvents.has(eventID)) return false
    this.processedEvents.add(eventID)
    if (this.processedEvents.size > 10_000) {
      const first = this.processedEvents.values().next().value
      if (first !== undefined) this.processedEvents.delete(first)
    }
    return true
  }

  /** Check if continuation at the given depth is allowed. */
  canContinue(depth: number): boolean {
    return depth < this.maxDepth
  }

  /** Get the current continuation depth for a session. */
  getDepth(sessionID: string): number {
    return this.sessionDepths.get(sessionID) ?? 0
  }

  /** Get the persistent continuation count for a session. */
  getContinuationCount(sessionID: string): number {
    return this.continuationCounts.get(sessionID) ?? 0
  }

  /** Increment and return the continuation count for a session. */
  incrementContinuation(sessionID: string): number {
    const count = (this.continuationCounts.get(sessionID) ?? 0) + 1
    this.continuationCounts.set(sessionID, count)
    return count
  }

  /** Reset continuation count for a session. */
  resetContinuationCount(sessionID: string): void {
    this.continuationCounts.delete(sessionID)
  }

  /** Mark a session as having a pending continuation prompt. */
  markPendingContinuation(sessionID: string): void {
    this.pendingContinuations.add(sessionID)
  }

  /** Consume and clear the pending continuation flag for a session. Returns true if it was pending. */
  consumePendingContinuation(sessionID: string): boolean {
    if (!this.pendingContinuations.has(sessionID)) return false
    this.pendingContinuations.delete(sessionID)
    return true
  }

  /** Check if continuation count is below max depth. */
  canContinueContinuation(sessionID: string): boolean {
    return this.getContinuationCount(sessionID) < this.maxDepth
  }

  /** Evaluate whether continuation is allowed given the current state. */
  evaluateContinuation(sessionID: string, reason: string): ContinuationDecision {
    const count = this.getContinuationCount(sessionID)
    const shouldContinue = count < this.maxDepth
    return { shouldContinue, reason, depth: count }
  }

  /** Clear all state for a session (called when a session terminates). */
  clearSession(sessionID: string): void {
    for (const [id, ctx] of this.activeExecutions.entries()) {
      if (ctx.sessionID === sessionID) this.activeExecutions.delete(id)
    }
    this.sessionDepths.delete(sessionID)
    this.continuationCounts.delete(sessionID)
    this.pendingContinuations.delete(sessionID)
    this.locks.delete(sessionID) // BUG-016
  }

  /** Number of active executions (for diagnostics). */
  activeCount(): number {
    return this.activeExecutions.size
  }
}

/**
 * Structured logger for Phantom Orchestrator execution diagnostics.
 * Every log line includes session ID, execution ID, event ID, origin, and timestamp.
 */
export class PhantomLogger {
  private readonly enabled: boolean

  constructor(enabled = true) {
    this.enabled = enabled
  }

  private format(
    sessionID: string,
    executionID: string,
    eventID: string | undefined,
    origin: ExecutionOrigin,
    message: string,
  ): string {
    const ts = new Date().toISOString()
    const exec = executionID ? `exec=${executionID}` : "exec=none"
    const ev = eventID ? `event=${eventID}` : "event=none"
    return `[PHANTOM] ${ts} session=${sessionID} ${exec} ${ev} origin=${origin} ${message}`
  }

  sessionStarted(sessionID: string, executionID: string, origin: ExecutionOrigin): void {
    if (!this.enabled) return
    console.log(this.format(sessionID, executionID, undefined, origin, "Session started"))
  }

  userPromptReceived(sessionID: string, executionID: string, origin: ExecutionOrigin): void {
    if (!this.enabled) return
    console.log(this.format(sessionID, executionID, undefined, origin, "User prompt received"))
  }

  modelRequestStarted(sessionID: string, executionID: string, origin: ExecutionOrigin): void {
    if (!this.enabled) return
    console.log(this.format(sessionID, executionID, undefined, origin, "Orchestrator model request started"))
  }

  modelResponseReceived(sessionID: string, executionID: string, origin: ExecutionOrigin): void {
    if (!this.enabled) return
    console.log(this.format(sessionID, executionID, undefined, origin, "Model response received"))
  }

  toolExecutionStarted(sessionID: string, executionID: string, eventID: string, origin: ExecutionOrigin, tool: string): void {
    if (!this.enabled) return
    console.log(this.format(sessionID, executionID, eventID, origin, `Tool execution started: ${tool}`))
  }

  workerRegistered(sessionID: string, executionID: string, workerID: string, origin: ExecutionOrigin): void {
    if (!this.enabled) return
    console.log(this.format(sessionID, executionID, undefined, origin, `Worker registered: ${workerID}`))
  }

  workerActivityReceived(sessionID: string, executionID: string, workerID: string, origin: ExecutionOrigin): void {
    if (!this.enabled) return
    console.log(this.format(sessionID, executionID, undefined, origin, `Worker activity received: ${workerID}`))
  }

  workerCompleted(sessionID: string, executionID: string, workerID: string, origin: ExecutionOrigin): void {
    if (!this.enabled) return
    console.log(this.format(sessionID, executionID, undefined, origin, `Worker completed: ${workerID}`))
  }

  continuationEvaluated(
    sessionID: string,
    executionID: string,
    origin: ExecutionOrigin,
    shouldContinue: boolean,
    reason: string,
  ): void {
    if (!this.enabled) return
    console.log(
      this.format(
        sessionID,
        executionID,
        undefined,
        origin,
        `Continuation evaluated: continue=${shouldContinue} reason=${reason}`,
      ),
    )
  }

  continuationSkipped(sessionID: string, executionID: string, origin: ExecutionOrigin, reason: string): void {
    if (!this.enabled) return
    console.log(this.format(sessionID, executionID, undefined, origin, `Continuation skipped: ${reason}`))
  }

  userFacingResponseDelivered(sessionID: string, executionID: string, origin: ExecutionOrigin): void {
    if (!this.enabled) return
    console.log(this.format(sessionID, executionID, undefined, origin, "User-facing response delivered"))
  }

  sessionFinished(sessionID: string, executionID: string, origin: ExecutionOrigin): void {
    if (!this.enabled) return
    console.log(this.format(sessionID, executionID, undefined, origin, "Session finished"))
  }

  loopDetectionWarning(
    sessionID: string,
    executionID: string,
    eventID: string | undefined,
    origin: ExecutionOrigin,
    functionName: string,
    eventType: string,
  ): void {
    if (!this.enabled) return
    console.warn(
      this.format(
        sessionID,
        executionID,
        eventID,
        origin,
        `LOOP DETECTED: repeated execution in ${functionName} triggered by ${eventType}`,
      ),
    )
  }
}

export const phantomLogger = new PhantomLogger()
