/** Types for the inter-agent communication layer. Kept dependency-free. */

export type MessageType =
  | "message"
  | "question"
  | "assistance_request"
  | "assistance_reply"
  | "finding"
  | "proposal"
  | "review_request"
  | "disagreement"
  | "file_event"
  | "ack"

export type DeliveryStatus = "pending" | "delivered" | "read" | "failed" | "cancelled"

export interface AgentMessage {
  id: string
  taskID: string
  channel: string
  from: string
  to: string | string[] | null
  replyTo?: string
  threadID?: string
  type: MessageType
  body: string
  evidence?: string[]
  files?: string[]
  timestamp: number
  status: DeliveryStatus
  attempts: number
  ackBy?: string[]
  error?: string
  /** Optional provider-reported token usage for the model turn that produced the message. */
  tokens?: { input: number; output: number; reasoning: number }
}

export interface CommunicationChannel {
  id: string
  taskID: string
  name: string
  purpose: string
  createdBy: string
  members: string[]
  timestamp: number
}

export interface SharedFinding {
  id: string
  taskID: string
  author: string
  title: string
  detail: string
  tags: string[]
  files: string[]
  channel?: string
  timestamp: number
}

export interface Proposal {
  author: string
  proposal: string
  rationale: string
  evidence: string[]
  timestamp: number
}

export interface Disagreement {
  id: string
  taskID: string
  topic: string
  channel: string
  proposals: Proposal[]
  reviewers: string[]
  status: "open" | "resolved"
  resolution?: string
  decidedBy?: string
  timestamp: number
  resolvedAt?: number
}

export interface FileCoordinationEvent {
  id: string
  taskID: string
  workerID: string
  path: string
  action: "intent" | "claim" | "released" | "conflict" | "patch"
  detail?: string
  timestamp: number
}

export interface CommunicationStats {
  totalMessages: number
  sentByAgent: Record<string, number>
  receivedByAgent: Record<string, number>
  activeConversations: number
  pendingResponses: number
  averageResponseMs: number
  errors: number
  communicationTokens: number
}

export interface CommunicationConversation {
  key: string
  from: string
  to: string
  messageCount: number
  lastMessageAt: number
}

export interface CommunicationSnapshot {
  enabled: boolean
  channels: CommunicationChannel[]
  conversations: CommunicationConversation[]
  recentMessages: AgentMessage[]
  unansweredRequests: AgentMessage[]
  disagreements: Disagreement[]
  findings: SharedFinding[]
  fileEvents: FileCoordinationEvent[]
  stats: CommunicationStats
}

export interface CommunicationConfig {
  enabled: boolean
  maxMessagesPerTask: number
  maxMessageChars: number
  rateLimitPerMinute: number
  maxThreadDepth: number
  deliveryRetries: number
  deliveryTimeoutMs: number
  maxCollaborationDepth: number
}
