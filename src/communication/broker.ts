/** Persistent, task-scoped message broker for direct agent-to-agent collaboration. */

import { randomUUID } from "node:crypto"
import type { PhantomConfig } from "../core/types.js"
import type { AnyHistoryStore } from "../storage/database.js"
import type {
  AgentMessage,
  CommunicationChannel,
  CommunicationConversation,
  CommunicationSnapshot,
  CommunicationStats,
  Disagreement,
  FileCoordinationEvent,
  MessageType,
  Proposal,
  SharedFinding,
} from "./types.js"

export interface CommunicationPeer {
  workerID: string
  taskID: string
  status: string
  sessionID?: string
}

export interface CommunicationDeps {
  config: PhantomConfig
  store: AnyHistoryStore
  now?: () => number
  listPeers: () => CommunicationPeer[]
  /** Actually inject a message into the recipient's worker session. */
  deliver: (workerID: string, message: AgentMessage) => Promise<boolean>
  onActivity?: (message: string, detail?: string) => void
  onOrchestratorNotice?: (message: string) => void
}

type PersistedKind = "message" | "channel" | "finding" | "disagreement" | "file"
interface PersistedValue {
  kind: PersistedKind
  value: AgentMessage | CommunicationChannel | SharedFinding | Disagreement | FileCoordinationEvent
}

const DEFAULT_CHANNELS: Array<[string, string]> = [
  ["general", "General collaboration"],
  ["research", "Findings and discoveries"],
  ["architecture", "Design discussions"],
  ["implementation", "Development coordination"],
  ["review", "Code review and feedback"],
  ["debugging", "Troubleshooting"],
]

export class CommunicationBroker {
  private readonly messages = new Map<string, AgentMessage>()
  private readonly channels = new Map<string, CommunicationChannel>()
  private readonly findings = new Map<string, SharedFinding>()
  private readonly disagreements = new Map<string, Disagreement>()
  private readonly fileEvents = new Map<string, FileCoordinationEvent>()
  private readonly sendTimes = new Map<string, number[]>()
  private readonly duplicateTimes = new Map<string, { id: string; at: number }>()
  private readonly threadEdges = new Map<string, number>()
  private readonly responseTimes: number[] = []
  private errors = 0
  private communicationTokens = 0
  private initialized = false

  constructor(private readonly deps: CommunicationDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private get settings() {
    return this.deps.config.communication
  }

  async init(): Promise<void> {
    if (this.initialized) return
    this.initialized = true
    const history = await this.deps.store.read<PersistedValue>({ type: "communication" })
    // Store reads newest-first; replay oldest-first so later status updates win.
    for (const record of [...history].reverse()) {
      const value = record.data
      if (!value || typeof value !== "object" || !value.kind) continue
      this.apply(value, false)
    }
  }

  private apply(value: PersistedValue, persist: boolean): void {
    switch (value.kind) {
      case "message": {
        const message = value.value as AgentMessage
        const previous = this.messages.get(message.id)
        this.messages.set(message.id, { ...previous, ...message })
        break
      }
      case "channel":
        this.channels.set((value.value as CommunicationChannel).id, value.value as CommunicationChannel)
        break
      case "finding":
        this.findings.set((value.value as SharedFinding).id, value.value as SharedFinding)
        break
      case "disagreement":
        this.disagreements.set((value.value as Disagreement).id, value.value as Disagreement)
        break
      case "file":
        this.fileEvents.set((value.value as FileCoordinationEvent).id, value.value as FileCoordinationEvent)
        break
    }
    if (persist) void this.persist(value).catch(() => undefined)
  }

  private persist(value: PersistedValue): Promise<unknown> {
    return this.deps.store.append("communication", value, randomUUID(), this.now()).catch(() => undefined)
  }

  private notify(message: string, detail?: string): void {
    try {
      this.deps.onActivity?.(message, detail)
    } catch {
      // Activity listeners must never break communication or cause
      // unhandled rejections (BUG-003).
    }
  }

  /** Fire-and-forget send that never produces an unhandled rejection (BUG-003). */
  private safeSend(input: Parameters<CommunicationBroker["send"]>[0]): void {
    void this.send(input).catch(() => undefined)
  }

  /** Create the default channel workspace for a task (idempotent). */
  ensureTaskWorkspace(taskID: string, createdBy = "orchestrator"): CommunicationChannel[] {
    const existing = [...this.channels.values()].filter((channel) => channel.taskID === taskID)
    if (existing.length > 0) return existing
    const created: CommunicationChannel[] = []
    for (const [name, purpose] of DEFAULT_CHANNELS) {
      const channel: CommunicationChannel = {
        id: `${taskID}:${name}`,
        taskID,
        name,
        purpose,
        createdBy,
        members: [],
        timestamp: this.now(),
      }
      this.channels.set(channel.id, channel)
      void this.persist({ kind: "channel", value: channel }).catch(() => undefined)
      created.push(channel)
    }
    return created
  }

  createChannel(taskID: string, name: string, purpose: string, createdBy: string, members: string[] = []): CommunicationChannel {
    this.ensureTaskWorkspace(taskID, createdBy)
    const id = `${taskID}:${name}`
    const existing = this.channels.get(id)
    if (existing) return existing
    const channel: CommunicationChannel = { id, taskID, name, purpose, createdBy, members, timestamp: this.now() }
    this.channels.set(id, channel)
    void this.persist({ kind: "channel", value: channel }).catch(() => undefined)
    this.notify(`Channel #${name} created by ${createdBy}`, purpose)
    return channel
  }

  joinChannel(channelID: string, workerID: string): boolean {
    const channel = this.channels.get(channelID)
    if (!channel) return false
    if (!channel.members.includes(workerID)) {
      channel.members.push(workerID)
      void this.persist({ kind: "channel", value: channel }).catch(() => undefined)
    }
    return true
  }

  listChannels(taskID: string): CommunicationChannel[] {
    return [...this.channels.values()].filter((channel) => channel.taskID === taskID)
  }

  listPeers(workerID?: string): CommunicationPeer[] {
    const peers = this.deps.listPeers()
    if (!workerID) return peers
    const self = peers.find((peer) => peer.workerID === workerID)
    if (!self) return peers.filter((peer) => peer.status === "running" || peer.status === "initializing")
    return peers.filter(
      (peer) => peer.workerID !== workerID && peer.taskID === self.taskID && peer.status !== "cancelled" && peer.status !== "failed",
    )
  }

  private validateTask(taskID: string): void {
    this.ensureTaskWorkspace(taskID)
    const count = [...this.messages.values()].filter((message) => message.taskID === taskID).length
    if (count >= this.settings.maxMessagesPerTask) {
      throw new Error(`Communication budget reached for task ${taskID} (${count}/${this.settings.maxMessagesPerTask} messages)`)
    }
  }

  private validateSend(from: string, to: string | string[] | null, body: string, replyTo?: string): void {
    if (typeof body !== "string" || !body.trim()) throw new Error("message body is required")
    if (body.length > this.settings.maxMessageChars) {
      throw new Error(`Message too long (${body.length} > ${this.settings.maxMessageChars} characters)`)
    }
    if (replyTo && !this.messages.has(replyTo)) throw new Error(`Unknown message ${replyTo} in replyTo`)
    const key = `${from}|${Array.isArray(to) ? to.join(",") : to ?? "*"}|${body}`
    const duplicate = this.duplicateTimes.get(key)
    const now = this.now()
    if (duplicate && now - duplicate.at < 10_000) throw new Error(`Duplicate message suppressed (${duplicate.id})`)
    this.duplicateTimes.set(key, { id: key, at: now })
    const times = (this.sendTimes.get(from) ?? []).filter((time) => now - time < 60_000)
    if (times.length >= this.settings.rateLimitPerMinute) {
      throw new Error(`Rate limit reached for ${from}: ${this.settings.rateLimitPerMinute} messages/minute`)
    }
    times.push(now)
    this.sendTimes.set(from, times)

    if (replyTo) {
      let depth = 0
      let cursor: AgentMessage | undefined = this.messages.get(replyTo)
      const seen = new Set<string>()
      const participants = new Set<string>([from])
      while (cursor && !seen.has(cursor.id)) {
        seen.add(cursor.id)
        participants.add(cursor.from)
        if (!cursor.replyTo) break
        depth++
        cursor = this.messages.get(cursor.replyTo)
      }
      if (depth >= this.settings.maxThreadDepth) throw new Error(`Thread depth limit reached (${depth})`)
      if (participants.size > this.settings.maxCollaborationDepth) {
        throw new Error(`Collaboration depth limit reached (${participants.size} participants in one thread)`)
      }
    }
    if (to && !Array.isArray(to) && to !== from) {
      const pair = [from, to].sort().join("|")
      const edges = (this.threadEdges.get(pair) ?? 0) + 1
      this.threadEdges.set(pair, edges)
      if (edges > this.settings.maxMessagesPerTask / 2) {
        throw new Error(`Loop detected in conversation ${pair}: too many exchanges without resolution`)
      }
    }
  }

  private async deliver(message: AgentMessage): Promise<void> {
    const recipients = message.to === null ? this.listPeers().filter((peer) => peer.taskID === message.taskID && peer.workerID !== message.from).map((peer) => peer.workerID) : Array.isArray(message.to) ? message.to : [message.to]
    let delivered = recipients.length === 0
    for (const workerID of recipients) {
      for (let attempt = 0; attempt <= this.settings.deliveryRetries; attempt++) {
        message.attempts = attempt + 1
        try {
          if (await this.deps.deliver(workerID, message)) {
            delivered = true
            break
          }
        } catch {
          // Retry below.
        }
        if (attempt < this.settings.deliveryRetries) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, Math.min(1000 * (attempt + 1), this.settings.deliveryTimeoutMs))
            timer.unref?.()
          })
        }
      }
    }
    // BUG-015: don't overwrite a "read" status with delivered/failed. If the
    // recipient already retrieved (and read) the message, leave it read.
    if (message.status !== "read") {
      message.status = delivered ? "delivered" : "failed"
    }
    if (!delivered) {
      this.errors++
      message.error = "message could not be delivered to any recipient"
    }
    this.apply({ kind: "message", value: message }, true)
    this.notify(
      delivered ? `Message ${message.id} delivered` : `Message ${message.id} failed to deliver`,
      `${message.from} -> ${message.to === null ? "channel" : message.to}`,
    )
  }

  async send(input: {
    taskID: string
    from: string
    to: string | string[] | null
    body: string
    type?: MessageType
    channel?: string
    replyTo?: string
    evidence?: string[]
    files?: string[]
    tokens?: { input: number; output: number; reasoning: number }
  }): Promise<AgentMessage> {
    if (!this.settings.enabled) throw new Error("Agent communication is disabled in configuration")
    if (!this.initialized) await this.init()
    this.validateTask(input.taskID)
    this.validateSend(input.from, input.to, input.body, input.replyTo)
    const channel = input.channel ?? "general"
    const message: AgentMessage = {
      id: `msg-${randomUUID().slice(0, 12)}`,
      taskID: input.taskID,
      channel,
      from: input.from,
      to: input.to,
      replyTo: input.replyTo,
      threadID: input.replyTo ? (this.messages.get(input.replyTo)?.threadID ?? input.replyTo) : `thread-${randomUUID().slice(0, 8)}`,
      type: input.type ?? "message",
      body: input.body,
      evidence: input.evidence,
      files: input.files,
      timestamp: this.now(),
      status: "pending",
      attempts: 0,
      ackBy: [],
      tokens: input.tokens,
    }
    this.messages.set(message.id, message)
    await this.persist({ kind: "message", value: message })
    if (input.tokens) this.communicationTokens += input.tokens.input + input.tokens.output + input.tokens.reasoning
    if (input.replyTo) {
      const original = this.messages.get(input.replyTo)
      if (original) this.responseTimes.push(Math.max(0, this.now() - original.timestamp))
    }
    this.notify(`Message from ${input.from}`, message.body.slice(0, 200))
    void this.deliver(message).catch(() => undefined)
    return message
  }

  getMessages(workerID: string, options: { taskID?: string; channel?: string; since?: number; limit?: number; unreadOnly?: boolean } = {}): AgentMessage[] {
    const peers = this.deps.listPeers()
    const self = peers.find((peer) => peer.workerID === workerID)
    const taskID = options.taskID ?? self?.taskID
    const result = [...this.messages.values()]
      .filter((message) => {
        if (taskID && message.taskID !== taskID) return false
        if (options.channel && message.channel !== options.channel) return false
        if (options.since !== undefined && message.timestamp < options.since) return false
        if (message.from === workerID) return false
        const addressed = message.to === null || (Array.isArray(message.to) ? message.to.includes(workerID) : message.to === workerID)
        if (!addressed) return false
        if (options.unreadOnly && message.status === "read") return false
        return true
      })
      .sort((a, b) => a.timestamp - b.timestamp)
      .slice(0, options.limit ?? 50)
    for (const message of result) {
      if (message.status !== "read") {
        message.status = "read"
        this.apply({ kind: "message", value: message }, true)
      }
    }
    return result
  }

  getMessage(messageID: string): AgentMessage | undefined {
    return this.messages.get(messageID)
  }

  async acknowledge(messageID: string, workerID: string): Promise<boolean> {
    const message = this.messages.get(messageID)
    if (!message) return false
    message.ackBy = [...(message.ackBy ?? []), workerID]
    message.status = "read"
    await this.persist({ kind: "message", value: message })
    return true
  }

  publishFinding(input: { taskID: string; author: string; title: string; detail: string; tags?: string[]; files?: string[]; channel?: string }): SharedFinding {
    this.ensureTaskWorkspace(input.taskID, input.author)
    const finding: SharedFinding = {
      id: `find-${randomUUID().slice(0, 12)}`,
      taskID: input.taskID,
      author: input.author,
      title: input.title,
      detail: input.detail,
      tags: input.tags ?? [],
      files: input.files ?? [],
      channel: input.channel,
      timestamp: this.now(),
    }
    this.findings.set(finding.id, finding)
    void this.persist({ kind: "finding", value: finding }).catch(() => undefined)
    this.safeSend({ taskID: input.taskID, from: input.author, to: null, body: `Finding: ${input.title}\n${input.detail}`, type: "finding", channel: input.channel, files: input.files })
    this.notify(`Finding shared by ${input.author}`, input.title)
    return finding
  }

  queryFindings(taskID: string, options: { tags?: string[]; author?: string; limit?: number } = {}): SharedFinding[] {
    const tags = new Set(options.tags ?? [])
    return [...this.findings.values()]
      .filter((finding) => finding.taskID === taskID)
      .filter((finding) => (options.author ? finding.author === options.author : true))
      .map((finding) => ({ finding, score: finding.tags.filter((tag) => tags.has(tag)).length * 10 + finding.timestamp / 1e12 }))
      .sort((a, b) => b.score - a.score)
      .slice(0, options.limit ?? 20)
      .map((entry) => entry.finding)
  }

  async proposeChange(input: { taskID: string; author: string; topic: string; proposal: string; rationale: string; evidence?: string[]; channel?: string }): Promise<{ proposal: Proposal; disagreement?: Disagreement }> {
    this.ensureTaskWorkspace(input.taskID, input.author)
    const proposal: Proposal = {
      author: input.author,
      proposal: input.proposal,
      rationale: input.rationale,
      evidence: input.evidence ?? [],
      timestamp: this.now(),
    }
    let disagreement = [...this.disagreements.values()].find((item) => item.taskID === input.taskID && item.topic === input.topic && item.status === "open")
    if (!disagreement) {
      disagreement = {
        id: `dis-${randomUUID().slice(0, 12)}`,
        taskID: input.taskID,
        topic: input.topic,
        channel: input.channel ?? "architecture",
        proposals: [],
        reviewers: [],
        status: "open",
        timestamp: this.now(),
      }
      this.disagreements.set(disagreement.id, disagreement)
    } else if (disagreement.proposals.some((item) => item.author === input.author)) {
      throw new Error(`${input.author} already proposed an alternative for ${input.topic}`)
    }
    disagreement.proposals.push(proposal)
    await this.persist({ kind: "disagreement", value: disagreement })
    this.safeSend({ taskID: input.taskID, from: input.author, to: null, body: `Proposal on ${input.topic}: ${input.proposal}\nRationale: ${input.rationale}`, type: disagreement.proposals.length > 1 ? "disagreement" : "proposal", channel: disagreement.channel, evidence: input.evidence })
    this.deps.onOrchestratorNotice?.(`Disagreement on ${input.topic}: ${disagreement.proposals.length} competing proposals. Orchestrator decision required.`)
    this.notify(`Proposal on ${input.topic} from ${input.author}`, input.proposal.slice(0, 200))
    return { proposal, disagreement }
  }

  async resolveDisagreement(id: string, resolution: string, decidedBy = "orchestrator"): Promise<boolean> {
    const disagreement = this.disagreements.get(id)
    if (!disagreement) return false
    disagreement.status = "resolved"
    disagreement.resolution = resolution
    disagreement.decidedBy = decidedBy
    disagreement.resolvedAt = this.now()
    await this.persist({ kind: "disagreement", value: disagreement })
    this.safeSend({ taskID: disagreement.taskID, from: decidedBy, to: null, body: `Decision on ${disagreement.topic}: ${resolution}`, type: "message", channel: disagreement.channel })
    this.notify(`Orchestrator decided ${disagreement.topic}`, resolution)
    return true
  }

  recordFileEvent(input: { taskID: string; workerID: string; path: string; action: FileCoordinationEvent["action"]; detail?: string }): FileCoordinationEvent {
    const event: FileCoordinationEvent = {
      id: `file-${randomUUID().slice(0, 12)}`,
      ...input,
      timestamp: this.now(),
    }
    this.fileEvents.set(event.id, event)
    void this.persist({ kind: "file", value: event }).catch(() => undefined)
    this.notify(`File ${input.action} by ${input.workerID}`, input.path)
    return event
  }

  snapshot(): CommunicationSnapshot {
    const messages = [...this.messages.values()]
    const conversations = new Map<string, CommunicationConversation>()
    for (const message of messages) {
      const to = Array.isArray(message.to) ? message.to.join(",") : message.to ?? "channel"
      const key = `${message.from}->${to}`
      const entry = conversations.get(key) ?? { key, from: message.from, to, messageCount: 0, lastMessageAt: 0 }
      entry.messageCount++
      entry.lastMessageAt = Math.max(entry.lastMessageAt, message.timestamp)
      conversations.set(key, entry)
    }
    const sentByAgent: Record<string, number> = {}
    const receivedByAgent: Record<string, number> = {}
    for (const message of messages) {
      sentByAgent[message.from] = (sentByAgent[message.from] ?? 0) + 1
      const recipients = message.to === null ? [] : Array.isArray(message.to) ? message.to : [message.to]
      for (const recipient of recipients) receivedByAgent[recipient] = (receivedByAgent[recipient] ?? 0) + 1
    }
    const unansweredRequests = messages.filter(
      (message) =>
        (message.type === "assistance_request" || message.type === "review_request" || message.type === "question") &&
        !messages.some((reply) => reply.replyTo === message.id),
    )
    const responseTimes = this.responseTimes
    const stats: CommunicationStats = {
      totalMessages: messages.length,
      sentByAgent,
      receivedByAgent,
      activeConversations: conversations.size,
      pendingResponses: unansweredRequests.length,
      averageResponseMs: responseTimes.length ? Math.round(responseTimes.reduce((sum, value) => sum + value, 0) / responseTimes.length) : 0,
      errors: this.errors,
      communicationTokens: this.communicationTokens,
    }
    return {
      enabled: this.settings.enabled,
      channels: [...this.channels.values()],
      conversations: [...conversations.values()].sort((a, b) => b.lastMessageAt - a.lastMessageAt),
      recentMessages: messages.sort((a, b) => b.timestamp - a.timestamp).slice(0, 100),
      unansweredRequests,
      disagreements: [...this.disagreements.values()],
      findings: [...this.findings.values()],
      fileEvents: [...this.fileEvents.values()],
      stats,
    }
  }

  /** Cancellation support: mark pending messages for a task cancelled. */
  cancelTask(taskID: string): number {
    let cancelled = 0
    for (const message of this.messages.values()) {
      if (message.taskID === taskID && message.status === "pending") {
        message.status = "cancelled"
        void this.persist({ kind: "message", value: message }).catch(() => undefined)
        cancelled++
      }
    }
    return cancelled
  }
}
