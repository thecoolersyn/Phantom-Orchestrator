import { appendFile, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { randomUUID } from "node:crypto"

/**
 * Lightweight append-only local store.
 *
 * OpenCode plugins must not depend on native SQLite builds across macOS,
 * Windows and Linux. JSONL with atomic compaction is portable, dependency-free
 * and sufficient for activity/usage history. The interface is narrow so a
 * SQLite-backed implementation can be substituted without touching callers.
 */

export interface StoredRecord<T = unknown> {
  id: string
  type: string
  timestamp: number
  data: T
}

export interface HistoryQuery {
  type?: string
  since?: number
  until?: number
  limit?: number
}

export interface HistoryStoreOptions {
  directory: string
  filename: string
  maxRecords?: number
}

const DEFAULT_MAX_RECORDS = 100_000

export class HistoryStore {
  private readonly path: string
  private readonly metaPath: string
  private readonly maxRecords: number
  private ready = false
  private queue: Promise<void> = Promise.resolve()

  constructor(options: HistoryStoreOptions) {
    this.path = join(options.directory, options.filename)
    this.metaPath = `${this.path}.meta.json`
    this.maxRecords = options.maxRecords ?? DEFAULT_MAX_RECORDS
  }

  async init(): Promise<void> {
    await mkdir(join(this.path, ".."), { recursive: true, mode: 0o700 })
    try {
      await stat(this.path)
    } catch {
      await writeFile(this.path, "", { mode: 0o600 })
    }
    try {
      await readFile(this.metaPath, "utf8")
    } catch {
      await writeFile(this.metaPath, JSON.stringify({ schemaVersion: 1 }), { mode: 0o600 })
    }
    this.ready = true
  }

  private assertReady(): void {
    if (!this.ready) throw new Error("HistoryStore is not initialized")
  }

  /**
   * Serialize all mutating operations. A failed operation rejects to its caller
   * but never poisons the queue: later operations still run after it settles.
   */
  private enqueue(task: () => Promise<void>): Promise<void> {
    const result = this.queue.then(task, task)
    this.queue = result.catch(() => {})
    return result
  }

  async append<T>(type: string, data: T, id: string = randomUUID(), timestamp = Date.now()): Promise<StoredRecord<T>> {
    this.assertReady()
    const record: StoredRecord<T> = { id, type, timestamp, data }
    const line = `${JSON.stringify(record)}\n`
    await this.enqueue(() => appendFile(this.path, line, { mode: 0o600 }))
    return record
  }

  async read<T = unknown>(query: HistoryQuery = {}): Promise<StoredRecord<T>[]> {
    this.assertReady()
    let text = ""
    try {
      text = await readFile(this.path, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw error
    }
    const result: StoredRecord<T>[] = []
    const lines = text.split("\n")
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index]
      if (!line.trim()) continue
      try {
        const record = JSON.parse(line) as StoredRecord<T>
        if (query.type && record.type !== query.type) continue
        if (query.since !== undefined && record.timestamp < query.since) continue
        if (query.until !== undefined && record.timestamp > query.until) continue
        result.push(record)
      } catch {
        // Corrupt tail lines are ignored instead of breaking history reads.
      }
      if (query.limit && result.length >= query.limit) break
    }
    return result
  }

  /** Remove history records, optionally by type and age. */
  async clear(options: { type?: string; before?: number } = {}): Promise<number> {
    this.assertReady()
    let removed = 0
    await this.enqueue(async () => {
      // Read inside the queue so in-flight appends are included, not lost.
      // Read *all* types: clearing activity must not drop usage history in the
      // same file, and vice versa.
      const records = await this.read()
      const kept = records.filter(
        (record) =>
          (options.type !== undefined && record.type !== options.type) ||
          (options.before !== undefined && record.timestamp >= options.before),
      )
      removed = records.length - kept.length
      const temp = `${this.path}.${randomUUID()}.tmp`
      await writeFile(temp, kept.reverse().map((record) => JSON.stringify(record)).join("\n") + (kept.length ? "\n" : ""), {
        mode: 0o600,
      })
      await rename(temp, this.path)
    })
    return removed
  }

  /** Bound disk usage by dropping the oldest records. */
  async compact(): Promise<number> {
    this.assertReady()
    let count = 0
    await this.enqueue(async () => {
      const records = await this.read({ limit: this.maxRecords })
      const text = records.reverse().map((record) => JSON.stringify(record)).join("\n")
      const temp = `${this.path}.${randomUUID()}.tmp`
      await writeFile(temp, text ? `${text}\n` : "", { mode: 0o600 })
      await rename(temp, this.path)
      count = records.length
    })
    return count
  }

  async removeFile(): Promise<void> {
    for (const path of [this.path, this.metaPath]) {
      try {
        await unlink(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
    }
  }
}

/** In-memory store used in tests and when persistence is disabled. */
export class MemoryHistoryStore {
  private records: StoredRecord[] = []
  readonly path = ":memory:"

  async init(): Promise<void> {}
  async append<T>(type: string, data: T, id: string = randomUUID(), timestamp = Date.now()): Promise<StoredRecord<T>> {
    const record = { id, type, timestamp, data }
    this.records.push(record as StoredRecord)
    return record
  }
  async read<T = unknown>(query: HistoryQuery = {}): Promise<StoredRecord<T>[]> {
    let result = [...this.records].reverse()
    if (query.type) result = result.filter((r) => r.type === query.type)
    if (query.since !== undefined) result = result.filter((r) => r.timestamp >= query.since!)
    if (query.until !== undefined) result = result.filter((r) => r.timestamp <= query.until!)
    if (query.limit) result = result.slice(0, query.limit)
    return result as StoredRecord<T>[]
  }
  async clear(options: { type?: string; before?: number } = {}): Promise<number> {
    const before = this.records.length
    // Keep records outside the requested type and, when bounded by age, the
    // recent ones (>= before), matching the file-backed store's semantics.
    this.records = this.records.filter(
      (record) =>
        (options.type !== undefined && record.type !== options.type) ||
        (options.before !== undefined && record.timestamp >= options.before),
    )
    return before - this.records.length
  }
  async compact(): Promise<number> {
    return this.records.length
  }
  async removeFile(): Promise<void> {
    this.records = []
  }
}

export type AnyHistoryStore = HistoryStore | MemoryHistoryStore
