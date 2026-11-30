import type { ActivityEvent, PhantomConfig } from "../core/types.js"
import type { AnyHistoryStore } from "../storage/database.js"
import { shortID } from "../utils/id.js"
import { redact, truncate } from "../utils/redact.js"

export type ActivityInput = Omit<ActivityEvent, "id" | "timestamp"> & { timestamp?: number }

export class ActivityTracker {
  private entries: ActivityEvent[] = []
  private listeners = new Set<(event: ActivityEvent) => void>()

  constructor(
    private readonly config: PhantomConfig,
    private readonly store: AnyHistoryStore,
  ) {}

  async init(): Promise<void> {
    const history = await this.store.read<ActivityEvent>({ type: "activity", limit: this.config.dashboard.maxActivityEntries })
    // store.read() is already newest-first, matching emit()'s unshift.
    this.entries = history.map((entry) => entry.data)
  }

  onEvent(listener: (event: ActivityEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async emit(input: ActivityInput): Promise<ActivityEvent> {
    const event: ActivityEvent = {
      ...input,
      id: shortID("act"),
      timestamp: input.timestamp ?? Date.now(),
      message: redact(input.message, this.config.security.redactSecrets),
      detail: input.detail ? redact(input.detail, this.config.security.redactSecrets) : undefined,
    }
    this.entries.unshift(event)
    if (this.entries.length > this.config.dashboard.maxActivityEntries) {
      this.entries.length = this.config.dashboard.maxActivityEntries
    }
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // A broken dashboard subscriber must not break orchestration.
      }
    }
    try {
      await this.store.append("activity", event, event.id, event.timestamp)
    } catch {
      // Activity still appears in the live dashboard if persistence fails.
    }
    return event
  }

  list(options: { workerID?: string; taskID?: string; limit?: number; since?: number } = {}): ActivityEvent[] {
    let result = this.entries
    if (options.workerID) result = result.filter((e) => e.workerID === options.workerID)
    if (options.taskID) result = result.filter((e) => e.taskID === options.taskID)
    if (options.since !== undefined) result = result.filter((e) => e.timestamp >= options.since!)
    if (options.limit) result = result.slice(0, options.limit)
    return result
  }

  clear(options: { before?: number } = {}): number {
    const before = this.entries.length
    this.entries = options.before === undefined ? [] : this.entries.filter((e) => e.timestamp >= options.before!)
    return before - this.entries.length
  }

  async prune(): Promise<number> {
    const cutoff = Date.now() - this.config.dashboard.historyDays * 24 * 60 * 60 * 1000
    const removed = await this.store.clear({ type: "activity", before: cutoff })
    this.clear({ before: cutoff })
    return removed
  }

  /** Short observable summary for the live feed; never model reasoning. */
  summarize(event: ActivityEvent): string {
    return truncate(event.message, 240)
  }
}
