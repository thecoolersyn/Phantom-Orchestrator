import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, rm, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { HistoryStore, MemoryHistoryStore } from "../src/storage/database.js"
import { ActivityTracker } from "../src/monitoring/activity-tracker.js"
import { EventCollector } from "../src/monitoring/event-collector.js"
import type { EventSource, ObservedEvent } from "../src/monitoring/event-collector.js"
import { configWith } from "./helpers.js"

const tempDirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function fileStore(maxRecords?: number): Promise<{ store: HistoryStore; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), "porc-history-"))
  tempDirs.push(dir)
  const path = join(dir, "history.jsonl")
  const store = new HistoryStore({
    directory: dir,
    filename: "history.jsonl",
    ...(maxRecords === undefined ? {} : { maxRecords }),
  })
  await store.init()
  return { store, path }
}

class FakeSource implements EventSource {
  subscriptions = 0
  completed = 0
  readonly signals: AbortSignal[] = []

  constructor(private readonly events: readonly ObservedEvent[]) {}

  subscribe(options: { types: readonly string[]; signal: AbortSignal }): AsyncIterable<ObservedEvent> {
    this.subscriptions++
    this.signals.push(options.signal)
    const events = this.events
    const signal = options.signal
    const source = this
    return {
      async *[Symbol.asyncIterator]() {
        try {
          for (const event of events) {
            if (signal.aborted) return
            yield event
          }
        } finally {
          source.completed++
        }
      },
    }
  }
}

describe("history store", () => {
  it("recovers after a failed append instead of silently dropping later writes", async () => {
    const { store, path } = await fileStore()
    await unlink(path)
    await mkdir(path) // appendFile fails with EISDIR

    await expect(store.append("activity", { n: 1 }, "bad", 1)).rejects.toThrow()

    await rm(path, { recursive: true })
    await store.append("activity", { n: 2 }, "good", 2)
    expect((await store.read({ type: "activity" })).map((record) => record.id)).toEqual(["good"])
  })

  it("clear keeps recent records with before and removes all records without it", async () => {
    const { store } = await fileStore()
    await store.append("activity", { n: 1 }, "old", 100)
    await store.append("activity", { n: 2 }, "mid", 200)
    await store.append("activity", { n: 3 }, "new", 300)

    expect(await store.clear({ before: 200 })).toBe(1)
    expect((await store.read()).map((record) => record.id)).toEqual(["new", "mid"])

    expect(await store.clear()).toBe(2)
    expect(await store.read()).toHaveLength(0)
  })

  it("clear by type preserves records of other types in the same file", async () => {
    const { store } = await fileStore()
    await store.append("activity", { n: 1 }, "act", 100)
    await store.append("usage", { n: 2 }, "usage", 200)

    expect(await store.clear({ type: "activity" })).toBe(1)
    expect((await store.read({ type: "activity" }))).toHaveLength(0)
    expect((await store.read({ type: "usage" })).map((record) => record.id)).toEqual(["usage"])
  })

  it("MemoryHistoryStore.clear keeps recent rows, not older ones", async () => {
    const store = new MemoryHistoryStore()
    await store.init()
    await store.append("activity", { n: 1 }, "old", 100)
    await store.append("activity", { n: 2 }, "new", 300)
    await store.append("usage", { n: 3 }, "other", 200)

    expect(await store.clear({ type: "activity", before: 200 })).toBe(1)
    expect((await store.read({ type: "activity" })).map((record) => record.id)).toEqual(["new"])
    expect((await store.read({ type: "usage" })).map((record) => record.id)).toEqual(["other"])
  })

  it("queues clear after in-flight appends so those writes are not lost", async () => {
    const { store } = await fileStore()
    const first = store.append("activity", { n: 1 }, "first", 100)
    const clearing = store.clear()
    const second = store.append("activity", { n: 2 }, "second", 200)
    await Promise.all([first, clearing, second])

    expect((await store.read({ type: "activity" })).map((record) => record.id)).toEqual(["second"])
  })

  it("uses unique temp files when compacting the same path concurrently", async () => {
    const { store, path } = await fileStore(1)
    await store.append("activity", { n: 1 }, "old", 1)
    await store.append("activity", { n: 2 }, "new", 2)
    const secondStore = new HistoryStore({
      directory: dirname(path),
      filename: basename(path),
      maxRecords: 1,
    })
    await secondStore.init()

    await Promise.all([store.compact(), secondStore.compact()])
    expect((await store.read({ type: "activity" })).map((record) => record.id)).toEqual(["new"])
  })
})

describe("monitoring restart behavior", () => {
  it("restores activity newest-first and keeps new events at the head", async () => {
    const store = new MemoryHistoryStore()
    await store.init()
    for (const [id, timestamp] of [
      ["old", 1],
      ["mid", 2],
      ["new", 3],
    ] as const) {
      await store.append("activity", { kind: "orchestration.info", message: id, id, timestamp }, id, timestamp)
    }

    const tracker = new ActivityTracker(configWith(), store)
    await tracker.init()
    expect(tracker.list().map((event) => event.id)).toEqual(["new", "mid", "old"])

    await tracker.emit({ kind: "orchestration.info", message: "fresh", timestamp: 4 })
    expect(tracker.list().map((event) => event.message)).toEqual(["fresh", "new", "mid", "old"])
  })

  it("continues after a handler rejection and restarts after the stream ends", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const events: ObservedEvent[] = [{ type: "session.idle" }, { type: "session.status" }]
    const source = new FakeSource(events)
    const handled: string[] = []
    let failOnce = true
    const collector = new EventCollector(source, async (event) => {
      handled.push(event.type)
      if (failOnce) {
        failOnce = false
        throw new Error("handler boom")
      }
    })

    collector.start()
    await vi.waitFor(() => expect(handled).toEqual(events.map((event) => event.type)))
    expect(source.completed).toBe(1)

    await vi.waitFor(() => {
      collector.start() // no-op until the finished loop clears its controller
      expect(source.subscriptions).toBe(2)
    })
    await vi.waitFor(() => expect(handled).toEqual([...events.map((event) => event.type), ...events.map((event) => event.type)]))
    expect(console.error).toHaveBeenCalled()

    // A third start proves the collector is restartable again; stop() must
    // abort the currently active controller.
    await vi.waitFor(() => {
      collector.start()
      expect(source.subscriptions).toBe(3)
    })
    collector.stop()
    expect(source.signals[2]!.aborted).toBe(true)
  })
})
