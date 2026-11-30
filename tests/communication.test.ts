import { describe, expect, it, vi } from "vitest"
import { CommunicationBroker, type CommunicationPeer } from "../src/communication/broker.js"
import { createAgentCommunicationTools } from "../src/communication/tools.js"
import type { AgentMessage } from "../src/communication/types.js"
import { MemoryHistoryStore } from "../src/storage/database.js"
import { configWith } from "./helpers.js"

const TASK = "task-1"
const START = 1_000_000

interface Delivery {
  workerID: string
  message: AgentMessage
}

interface Harness {
  broker: CommunicationBroker
  store: MemoryHistoryStore
  delivered: Delivery[]
  notices: string[]
  activities: string[]
  clock: { value: number }
  peers: CommunicationPeer[]
}

interface BrokerOptions {
  config?: Record<string, unknown>
  store?: MemoryHistoryStore
  peers?: CommunicationPeer[]
  deliver?: (workerID: string, message: AgentMessage) => Promise<boolean>
}

const DEFAULT_PEERS: CommunicationPeer[] = [
  { workerID: "worker-1", taskID: TASK, status: "running" },
  { workerID: "worker-2", taskID: TASK, status: "running" },
  { workerID: "worker-3", taskID: TASK, status: "running" },
  { workerID: "worker-4", taskID: "task-2", status: "running" },
]

async function makeBroker(options: BrokerOptions = {}): Promise<Harness> {
  const store = options.store ?? new MemoryHistoryStore()
  await store.init()
  const delivered: Delivery[] = []
  const notices: string[] = []
  const activities: string[] = []
  const clock = { value: START }
  const peers = (options.peers ?? DEFAULT_PEERS).map((peer) => ({ ...peer }))
  const broker = new CommunicationBroker({
    config: configWith({ communication: options.config ?? {} }),
    store,
    now: () => clock.value,
    listPeers: () => peers,
    deliver:
      options.deliver ??
      (async (workerID, message) => {
        delivered.push({ workerID, message })
        return true
      }),
    onActivity: (message) => {
      activities.push(message)
    },
    onOrchestratorNotice: (message) => {
      notices.push(message)
    },
  })
  await broker.init()
  return { broker, store, delivered, notices, activities, clock, peers }
}

/** Delivery and persistence are fire-and-forget in the broker; flush microtasks only. */
async function settle(): Promise<void> {
  for (let index = 0; index < 25; index++) await Promise.resolve()
}

async function persisted<T>(store: MemoryHistoryStore, kind: string): Promise<T[]> {
  const records = await store.read<{ kind: string; value: T }>({ type: "communication" })
  return records.map((record) => record.data).filter((entry) => entry.kind === kind).map((entry) => entry.value)
}

describe("communication broker - channels", () => {
  it("creates the six default channels once per task", async () => {
    const h = await makeBroker()
    const channels = h.broker.ensureTaskWorkspace(TASK, "worker-1")
    expect(channels.map((channel) => channel.name)).toEqual([
      "general",
      "research",
      "architecture",
      "implementation",
      "review",
      "debugging",
    ])
    expect(channels.every((channel) => channel.taskID === TASK && channel.createdBy === "worker-1" && channel.members.length === 0)).toBe(true)
    expect(h.broker.listChannels(TASK)).toHaveLength(6)
    await settle()
    expect(await persisted(h.store, "channel")).toHaveLength(6)

    // Idempotent: a second call returns the existing workspace, not a duplicate set.
    expect(h.broker.ensureTaskWorkspace(TASK)).toHaveLength(6)
    expect(h.broker.listChannels(TASK)).toHaveLength(6)
    expect(h.broker.listChannels("task-2")).toHaveLength(0)
  })
})

describe("communication broker - delivery", () => {
  it("delivers a direct message via the injected callback and persists its status", async () => {
    const h = await makeBroker()
    const message = await h.broker.send({ taskID: TASK, from: "worker-1", to: "worker-2", body: "ping" })
    // A synchronously resolving deliver callback finishes before send() resolves.
    expect(message.status).toBe("delivered")
    expect(message.attempts).toBe(1)
    await settle()

    expect(h.delivered).toHaveLength(1)
    expect(h.delivered[0].workerID).toBe("worker-2")
    expect(h.delivered[0].message.id).toBe(message.id)
    expect(h.broker.getMessage(message.id)?.status).toBe("delivered")
    expect(h.broker.getMessage(message.id)?.attempts).toBe(1)
    expect(h.activities.some((entry) => entry.includes(message.id))).toBe(true)
    expect((await persisted<AgentMessage>(h.store, "message"))[0].status).toBe("delivered")
  })

  it("broadcasts to every peer on the task except the sender", async () => {
    const h = await makeBroker({
      peers: [
        { workerID: "sender", taskID: TASK, status: "running" },
        { workerID: "alpha", taskID: TASK, status: "running" },
        { workerID: "beta", taskID: TASK, status: "running" },
        { workerID: "other-task", taskID: "task-2", status: "running" },
      ],
    })
    const message = await h.broker.send({ taskID: TASK, from: "sender", to: null, body: "broadcast" })
    await settle()

    expect(message.to).toBeNull()
    expect(h.delivered.map((entry) => entry.workerID).sort()).toEqual(["alpha", "beta"])
    expect(h.delivered.every((entry) => entry.message.id === message.id)).toBe(true)
    expect(h.broker.getMessage(message.id)?.status).toBe("delivered")
  })

  it("returns only messages addressed to the requested worker and marks them read", async () => {
    const h = await makeBroker()
    const forTwo = await h.broker.send({ taskID: TASK, from: "worker-1", to: "worker-2", body: "for-two" })
    const forThree = await h.broker.send({ taskID: TASK, from: "worker-1", to: "worker-3", body: "for-three" })
    const selfSent = await h.broker.send({ taskID: TASK, from: "worker-2", to: "worker-2", body: "self" })
    const broadcast = await h.broker.send({ taskID: TASK, from: "worker-1", to: null, body: "everyone" })
    await settle()

    const forWorkerTwo = h.broker.getMessages("worker-2")
    const ids = forWorkerTwo.map((message) => message.id)
    expect(ids).toContain(forTwo.id)
    expect(ids).toContain(broadcast.id)
    expect(ids).not.toContain(forThree.id)
    expect(ids).not.toContain(selfSent.id)
    expect(forWorkerTwo.every((message) => message.status === "read")).toBe(true)
    expect(h.broker.getMessages("worker-2", { unreadOnly: true })).toHaveLength(0)

    expect(h.broker.getMessages("worker-3").map((message) => message.id)).toContain(forThree.id)
    expect(h.broker.getMessages("worker-2", { channel: "general" }).map((message) => message.id)).toContain(forTwo.id)
    expect(h.broker.getMessages("worker-2", { channel: "research" })).toHaveLength(0)
  })

  it("acknowledges messages and records each acknowledging worker", async () => {
    const h = await makeBroker()
    const message = await h.broker.send({ taskID: TASK, from: "worker-1", to: "worker-2", body: "ack me" })
    await settle()

    expect(await h.broker.acknowledge(message.id, "worker-2")).toBe(true)
    expect(h.broker.getMessage(message.id)?.ackBy).toEqual(["worker-2"])
    expect(h.broker.getMessage(message.id)?.status).toBe("read")
    expect(await h.broker.acknowledge(message.id, "worker-3")).toBe(true)
    expect(h.broker.getMessage(message.id)?.ackBy).toEqual(["worker-2", "worker-3"])
    expect(await h.broker.acknowledge("missing-message", "worker-2")).toBe(false)
    await settle()
    expect((await persisted<AgentMessage>(h.store, "message"))[0].ackBy).toEqual(["worker-2", "worker-3"])
  })
})

describe("communication broker - collaboration", () => {
  it("links an assistance request to its reply and reports response time", async () => {
    const h = await makeBroker()
    const request = await h.broker.send({
      taskID: TASK,
      from: "worker-1",
      to: "worker-2",
      body: "need help with the router",
      type: "assistance_request",
    })
    await settle()
    expect(h.broker.snapshot().stats.pendingResponses).toBe(1)
    expect(h.broker.snapshot().unansweredRequests.map((message) => message.id)).toContain(request.id)

    h.clock.value += 5_000
    const reply = await h.broker.send({
      taskID: TASK,
      from: "worker-2",
      to: "worker-1",
      body: "sure, here is the fix",
      type: "assistance_reply",
      replyTo: request.id,
    })
    await settle()

    expect(reply.replyTo).toBe(request.id)
    expect(reply.threadID).toBe(request.threadID)
    const snapshot = h.broker.snapshot()
    expect(snapshot.stats.pendingResponses).toBe(0)
    expect(snapshot.unansweredRequests).toHaveLength(0)
    expect(snapshot.stats.averageResponseMs).toBe(5_000)
  })

  it("ranks findings by tag relevance and keeps task contexts isolated", async () => {
    const h = await makeBroker()
    const security = h.broker.publishFinding({
      taskID: TASK,
      author: "worker-1",
      title: "Auth bypass",
      detail: "JWT is accepted without signature verification",
      tags: ["security", "auth"],
      files: ["src/auth.ts"],
    })
    h.clock.value += 10
    const ui = h.broker.publishFinding({
      taskID: TASK,
      author: "worker-2",
      title: "Spacing",
      detail: "Button spacing is off by two pixels",
      tags: ["ui"],
    })
    await settle()

    expect(h.broker.queryFindings(TASK, { tags: ["auth"] }).map((finding) => finding.id)).toEqual([security.id, ui.id])
    expect(h.broker.queryFindings(TASK, { tags: ["ui"] }).map((finding) => finding.id)).toEqual([ui.id, security.id])
    expect(h.broker.queryFindings(TASK, { tags: ["ui"], limit: 1 }).map((finding) => finding.id)).toEqual([ui.id])
    expect(h.broker.queryFindings(TASK, { author: "worker-1" }).map((finding) => finding.id)).toEqual([security.id])
    // Private context from another task never leaks through a query.
    expect(h.broker.queryFindings("task-2")).toEqual([])
    expect(h.broker.snapshot().findings.map((finding) => finding.id).sort()).toEqual([security.id, ui.id].sort())
  })

  it("escalates conflicting proposals and records the orchestrator resolution", async () => {
    const h = await makeBroker()
    const first = await h.broker.proposeChange({
      taskID: TASK,
      author: "worker-1",
      topic: "storage",
      proposal: "Use SQLite",
      rationale: "durability",
    })
    expect(first.disagreement?.status).toBe("open")
    expect(first.disagreement?.proposals).toHaveLength(1)

    const second = await h.broker.proposeChange({
      taskID: TASK,
      author: "worker-2",
      topic: "storage",
      proposal: "Use JSONL",
      rationale: "portability",
    })
    expect(second.disagreement?.id).toBe(first.disagreement?.id)
    expect(second.disagreement?.proposals).toHaveLength(2)
    expect(h.notices).toHaveLength(2)
    expect(h.notices[1]).toMatch(/Orchestrator decision required/)
    await expect(
      h.broker.proposeChange({ taskID: TASK, author: "worker-2", topic: "storage", proposal: "Other", rationale: "late" }),
    ).rejects.toThrow(/already proposed/)
    await settle()

    const id = first.disagreement!.id
    expect(await h.broker.resolveDisagreement(id, "Use JSONL", "orchestrator")).toBe(true)
    const resolved = h.broker.snapshot().disagreements.find((disagreement) => disagreement.id === id)!
    expect(resolved.status).toBe("resolved")
    expect(resolved.resolution).toBe("Use JSONL")
    expect(resolved.decidedBy).toBe("orchestrator")
    expect(resolved.resolvedAt).toBe(h.clock.value)
    expect(await h.broker.resolveDisagreement("missing-disagreement", "no")).toBe(false)
  })

  it("records file coordination events", async () => {
    const h = await makeBroker()
    const intent = h.broker.recordFileEvent({ taskID: TASK, workerID: "worker-1", path: "src/auth.ts", action: "intent", detail: "editing" })
    const claim = h.broker.recordFileEvent({ taskID: TASK, workerID: "worker-1", path: "src/auth.ts", action: "claim" })
    await settle()

    expect(intent.id).toMatch(/^file-/)
    expect(claim.action).toBe("claim")
    expect(h.broker.snapshot().fileEvents.map((event) => event.id)).toEqual([intent.id, claim.id])
    expect((await persisted(h.store, "file")).length).toBeGreaterThanOrEqual(2)
  })
})

describe("communication broker - guardrails", () => {
  it("rejects empty and oversized message bodies", async () => {
    const h = await makeBroker({ config: { maxMessageChars: 10 } })
    await expect(h.broker.send({ taskID: TASK, from: "worker-1", to: "worker-2", body: "   " })).rejects.toThrow(/body is required/)
    await expect(h.broker.send({ taskID: TASK, from: "worker-1", to: "worker-2", body: "12345678901" })).rejects.toThrow(
      /Message too long/,
    )
    expect(h.broker.snapshot().stats.totalMessages).toBe(0)
  })

  it("enforces a per-sender rate limit", async () => {
    const h = await makeBroker({ config: { rateLimitPerMinute: 2 } })
    await h.broker.send({ taskID: TASK, from: "worker-1", to: "worker-2", body: "one" })
    await h.broker.send({ taskID: TASK, from: "worker-1", to: "worker-2", body: "two" })
    await expect(h.broker.send({ taskID: TASK, from: "worker-1", to: "worker-2", body: "three" })).rejects.toThrow(
      /Rate limit reached/,
    )
  })

  it("suppresses duplicate messages", async () => {
    const h = await makeBroker()
    await h.broker.send({ taskID: TASK, from: "worker-1", to: "worker-2", body: "same body" })
    await expect(h.broker.send({ taskID: TASK, from: "worker-1", to: "worker-2", body: "same body" })).rejects.toThrow(
      /Duplicate message suppressed/,
    )
    expect(h.broker.snapshot().stats.totalMessages).toBe(1)
  })

  it("rejects replies beyond the maximum thread depth", async () => {
    const h = await makeBroker({ config: { maxThreadDepth: 2 } })
    const root = await h.broker.send({ taskID: TASK, from: "worker-1", to: "worker-2", body: "root" })
    const first = await h.broker.send({ taskID: TASK, from: "worker-2", to: "worker-1", body: "r1", replyTo: root.id })
    const second = await h.broker.send({ taskID: TASK, from: "worker-1", to: "worker-2", body: "r2", replyTo: first.id })
    await expect(
      h.broker.send({ taskID: TASK, from: "worker-2", to: "worker-1", body: "r3", replyTo: second.id }),
    ).rejects.toThrow(/Thread depth limit/)
  })

  it("detects a loop between the same pair of workers", async () => {
    const h = await makeBroker({ config: { maxMessagesPerTask: 4 } })
    await h.broker.send({ taskID: TASK, from: "worker-1", to: "worker-2", body: "one" })
    await h.broker.send({ taskID: TASK, from: "worker-2", to: "worker-1", body: "two" })
    await expect(h.broker.send({ taskID: TASK, from: "worker-1", to: "worker-2", body: "three" })).rejects.toThrow(
      /Loop detected/,
    )
  })

  it("enforces the per-task message budget", async () => {
    const h = await makeBroker({ config: { maxMessagesPerTask: 2 } })
    await h.broker.send({ taskID: TASK, from: "worker-1", to: null, body: "broadcast one" })
    await h.broker.send({ taskID: TASK, from: "worker-2", to: null, body: "broadcast two" })
    await expect(h.broker.send({ taskID: TASK, from: "worker-3", to: null, body: "broadcast three" })).rejects.toThrow(
      /Communication budget reached/,
    )
  })
})

describe("communication broker - persistence and stats", () => {
  it("restores collaboration state from the store on re-init", async () => {
    const store = new MemoryHistoryStore()
    const first = await makeBroker({ store })
    first.broker.ensureTaskWorkspace(TASK)
    const message = await first.broker.send({ taskID: TASK, from: "worker-1", to: "worker-2", body: "persist me" })
    const finding = first.broker.publishFinding({ taskID: TASK, author: "worker-1", title: "Finding", detail: "Detail", tags: ["auth"] })
    const proposed = await first.broker.proposeChange({
      taskID: TASK,
      author: "worker-2",
      topic: "topic",
      proposal: "proposal",
      rationale: "rationale",
    })
    const event = first.broker.recordFileEvent({ taskID: TASK, workerID: "worker-1", path: "a.ts", action: "claim" })
    await settle()
    expect(first.broker.getMessage(message.id)?.status).toBe("delivered")

    const second = await makeBroker({ store })
    expect(second.broker.listChannels(TASK)).toHaveLength(6)
    expect(second.broker.getMessage(message.id)?.status).toBe("delivered")
    expect(second.broker.queryFindings(TASK).map((entry) => entry.id)).toContain(finding.id)
    expect(second.broker.snapshot().disagreements.map((entry) => entry.id)).toContain(proposed.disagreement!.id)
    expect(second.broker.snapshot().fileEvents.map((entry) => entry.id)).toContain(event.id)

    expect(second.broker.getMessages("worker-2").map((entry) => entry.id)).toContain(message.id)
    expect(second.broker.getMessage(message.id)?.status).toBe("read")
    await settle()
    const third = await makeBroker({ store })
    const restored = third.broker.getMessage(message.id)
    expect(restored).toMatchObject({ id: message.id, from: "worker-1", to: "worker-2", body: "persist me", threadID: message.threadID })
    expect(restored?.status).toBe("read")
    expect(third.broker.snapshot().stats.totalMessages).toBeGreaterThanOrEqual(1)
  })

  it("reports conversation, request and token stats in a snapshot", async () => {
    const h = await makeBroker()
    const question = await h.broker.send({
      taskID: TASK,
      from: "worker-1",
      to: "worker-2",
      body: "how does routing work?",
      type: "question",
      tokens: { input: 10, output: 5, reasoning: 2 },
    })
    await settle()
    expect(h.broker.snapshot().stats.pendingResponses).toBe(1)

    h.clock.value += 3_000
    const answer = await h.broker.send({
      taskID: TASK,
      from: "worker-2",
      to: "worker-1",
      body: "it uses a router",
      replyTo: question.id,
      tokens: { input: 1, output: 2, reasoning: 3 },
    })
    await settle()

    const snapshot = h.broker.snapshot()
    expect(snapshot.enabled).toBe(true)
    expect(snapshot.stats.totalMessages).toBe(2)
    expect(snapshot.stats.sentByAgent).toEqual({ "worker-1": 1, "worker-2": 1 })
    expect(snapshot.stats.receivedByAgent).toEqual({ "worker-1": 1, "worker-2": 1 })
    expect(snapshot.stats.activeConversations).toBe(2)
    expect(snapshot.conversations).toHaveLength(2)
    expect(snapshot.stats.pendingResponses).toBe(0)
    expect(snapshot.stats.averageResponseMs).toBe(3_000)
    expect(snapshot.stats.errors).toBe(0)
    expect(snapshot.stats.communicationTokens).toBe(23)
    expect(snapshot.recentMessages.map((message) => message.id)).toEqual([answer.id, question.id])
  })
})

describe("agent communication tools", () => {
  it("rejects non-worker sessions and executes tools for a resolved worker", async () => {
    const h = await makeBroker()
    const resolveWorker = vi.fn((sessionID: string) =>
      sessionID === "worker-session" ? { workerID: "worker-1", taskID: TASK } : undefined,
    )
    const tools = createAgentCommunicationTools({ broker: h.broker, resolveWorker })
    expect(tools.map((tool) => tool.name)).toContain("agent_send_message")

    for (const tool of tools) {
      await expect(tool.execute({}, { sessionID: "orchestrator-session" })).rejects.toThrow(
        /only available inside worker sessions/,
      )
    }
    expect(resolveWorker).toHaveBeenCalledWith("orchestrator-session")

    const sendTool = tools.find((tool) => tool.name === "agent_send_message")!
    const result = await sendTool.execute(
      { to: "worker-2", body: "hello from a worker" },
      { sessionID: "worker-session" },
    )
    const payload = JSON.parse(result.content)
    expect(payload.to).toBe("worker-2")
    expect(typeof payload.id).toBe("string")
    expect(payload.status).toBe("delivered")
    await settle()
    expect(h.broker.getMessage(payload.id)?.status).toBe("delivered")

    const peersTool = tools.find((tool) => tool.name === "agent_list_peers")!
    const peers = JSON.parse((await peersTool.execute({}, { sessionID: "worker-session" })).content)
    expect(peers.peers.every((peer: CommunicationPeer) => peer.workerID !== "worker-1")).toBe(true)
    expect(peers.channels).toHaveLength(6)

    const getTool = tools.find((tool) => tool.name === "agent_get_messages")!
    const inbox = JSON.parse((await getTool.execute({ unreadOnly: true }, { sessionID: "worker-session" })).content)
    expect(inbox.messages).toEqual([])
  })
})
