/**
 * Thin adapter over OpenCode's public plugin event stream.
 *
 * It intentionally keeps event handling structural so the collector can be
 * exercised with mocks without starting an OpenCode server.
 */

export const OBSERVED_EVENTS = [
  "session.created",
  "session.agent.selected",
  "session.model.selected",
  "session.usage.updated",
  "session.step.ended",
  "session.step.failed",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.idle",
  "session.status",
  "permission.asked",
  "filesystem.changed",
] as const

export interface ObservedEvent {
  type: string
  timestamp?: number
  created?: number
  data?: Record<string, any>
  location?: { directory?: string }
}

export type EventHandler = (event: ObservedEvent) => void | Promise<void>

export interface EventSource {
  subscribe(options: { types: readonly string[]; signal: AbortSignal }): AsyncIterable<ObservedEvent>
}

export class EventCollector {
  private controller: AbortController | undefined

  constructor(
    private readonly source: EventSource,
    private readonly handler: EventHandler,
  ) {}

  start(): void {
    if (this.controller) return
    const controller = new AbortController()
    this.controller = controller
    const signal = controller.signal
    void (async () => {
      try {
        for await (const event of this.source.subscribe({ types: OBSERVED_EVENTS, signal })) {
          if (signal.aborted) break
          try {
            await this.handler(event)
          } catch (error) {
            // One failing handler must not end the stream or drop later events.
            if (!signal.aborted) console.error("[phantom-orchestrator] event handler failed:", error)
          }
        }
      } catch (error) {
        if (!signal.aborted) console.error("[phantom-orchestrator] event stream stopped:", error)
      } finally {
        // Natural completion or a stream error must allow a fresh start; don't
        // clear a newer controller installed by stop() + start().
        if (this.controller === controller) this.controller = undefined
      }
    })()
  }

  stop(): void {
    this.controller?.abort()
    this.controller = undefined
  }
}
