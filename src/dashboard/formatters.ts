import type {
  AgentMessage,
  CommunicationChannel,
  CommunicationConversation,
  CommunicationStats,
  DeliveryStatus,
  Disagreement,
  FileCoordinationEvent,
  MessageType,
  SharedFinding,
} from "../communication/types.js"
import type { WorkerStatus } from "../core/types.js"

export function formatMoney(value: number, estimated: boolean): string {
  const text = value < 0.01 && value > 0 ? value.toFixed(6) : value.toFixed(4)
  return `${estimated ? "~$" : "$"}${text}`
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes}m${seconds % 60}s`
}

export function statusColor(status: WorkerStatus): string {
  switch (status) {
    case "completed":
      return "green"
    case "failed":
    case "cancelled":
      return "red"
    case "running":
    case "initializing":
      return "cyan"
    case "queued":
      return "yellow"
    default:
      return "gray"
  }
}

export function statusLabel(status: WorkerStatus): string {
  switch (status) {
    case "waiting-for-tool":
      return "Waiting for tool"
    case "waiting-for-orchestrator":
      return "Waiting for orchestrator"
    case "queued":
      return "Queued"
    case "initializing":
      return "Initializing"
    case "running":
      return "Running"
    case "paused":
      return "Paused"
    case "completed":
      return "Completed"
    case "failed":
      return "Failed"
    case "cancelled":
      return "Cancelled"
    default:
      return status
  }
}

/* -------------------------------------------------------------------------- */
/* Agent communications: compact, single-line renderers for the Solid TUI.     */
/* All helpers are pure so they can be reused and tested without a renderer.  */
/* -------------------------------------------------------------------------- */

const truncate = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`

export function formatClock(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString()
}

export function formatRecipients(to: AgentMessage["to"]): string {
  if (to === null) return "broadcast"
  return Array.isArray(to) ? to.join(",") : to
}

export function deliveryStatusColor(status: DeliveryStatus): string {
  switch (status) {
    case "read":
    case "delivered":
      return "green"
    case "pending":
      return "yellow"
    case "failed":
      return "red"
    case "cancelled":
      return "gray"
  }
}

export function messageTypeColor(type: MessageType): string {
  switch (type) {
    case "question":
    case "assistance_request":
    case "review_request":
      return "yellow"
    case "disagreement":
      return "red"
    case "finding":
    case "proposal":
      return "cyan"
    case "ack":
      return "green"
    default:
      return "gray"
  }
}

/** time from→to type task status body – one line per message. */
export function messageLine(message: AgentMessage): string {
  const body = message.body.replace(/\s+/g, " ")
  return `${formatClock(message.timestamp)} ${truncate(message.from, 14)}→${truncate(formatRecipients(message.to), 18)} ${message.type} task=${truncate(message.taskID, 12)} ${message.status} ${truncate(body, 48)}`
}

export function communicationStatsLine(stats: CommunicationStats): string {
  return `msgs=${stats.totalMessages} convs=${stats.activeConversations} pending=${stats.pendingResponses} errors=${stats.errors} tokens=${stats.communicationTokens} avg=${formatDuration(stats.averageResponseMs)}`
}

export function agentActivityLines(stats: CommunicationStats): string[] {
  const ids = new Set([...Object.keys(stats.sentByAgent), ...Object.keys(stats.receivedByAgent)])
  const lines = [...ids].slice(0, 12).map((id) => {
    const sent = stats.sentByAgent[id] ?? 0
    const received = stats.receivedByAgent[id] ?? 0
    return `${truncate(id, 18).padEnd(18)} sent=${String(sent).padEnd(5)} received=${received}`
  })
  return lines.length > 0 ? lines : ["No agent communication activity yet."]
}

export function channelLine(channel: CommunicationChannel): string {
  return `#${truncate(channel.name, 16).padEnd(16)} members=${String(channel.members.length).padEnd(3)} ${truncate(channel.purpose, 40)} [${channel.id}]`
}

export function conversationLine(conversation: CommunicationConversation): string {
  return `${truncate(conversation.from, 14)} → ${truncate(conversation.to, 14)}  msgs=${String(conversation.messageCount).padEnd(4)} last=${formatClock(conversation.lastMessageAt)}`
}

/** Dynamic text graph: one directed edge per conversation (topology only). */
export function communicationGraphLines(conversations: CommunicationConversation[]): string[] {
  const lines = conversations.slice(0, 10).map((conversation) =>
    `${truncate(conversation.from, 14)} → ${truncate(conversation.to, 14)} [${conversation.messageCount}]`,
  )
  return lines.length > 0 ? lines : ["No communication edges yet."]
}

export function disagreementLine(disagreement: Disagreement): string {
  const status = disagreement.status === "resolved" ? "RESOLVED" : "OPEN"
  const authors = disagreement.proposals.map((proposal) => truncate(proposal.author, 12)).join(",")
  const resolution = disagreement.resolution
    ? ` resolution=${truncate(disagreement.resolution, 32)}`
    : ""
  return `${status} "${truncate(disagreement.topic, 36)}" proposals=${disagreement.proposals.length} [${authors}]${resolution}`
}

export function findingLine(finding: SharedFinding): string {
  const tags = finding.tags.length > 0 ? ` #${finding.tags.slice(0, 3).join(" #")}` : ""
  return `${formatClock(finding.timestamp)} ${truncate(finding.author, 12)} "${truncate(finding.title, 30)}" ${truncate(finding.detail, 52)}${tags}`
}

export function fileEventLine(event: FileCoordinationEvent): string {
  const detail = event.detail ? ` ${truncate(event.detail, 36)}` : ""
  return `${formatClock(event.timestamp)} ${truncate(event.workerID, 14)} ${event.action} ${truncate(event.path, 42)}${detail}`
}
