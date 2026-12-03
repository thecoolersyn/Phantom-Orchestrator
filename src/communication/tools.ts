/** Communication tools exposed to workers. Each tool resolves the caller's identity from its session. */

import type { ToolDefinitionLike } from "../orchestrator/decision-tools.js"
import type { CommunicationBroker } from "./broker.js"

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
})
const body = { type: "string", description: "Message body. Keep it concise and technical." }
const channel = { type: "string", description: "Channel name (defaults to general)." }
const to = { type: "string", description: "Recipient worker ID." }

export interface AgentToolDeps {
  broker: CommunicationBroker
  /** Map a worker session to its worker ID; unknown sessions are rejected. */
  resolveWorker: (sessionID: string) => { workerID: string; taskID: string } | undefined
}

export function createAgentCommunicationTools(deps: AgentToolDeps): ToolDefinitionLike[] {
  const tool = (
    name: string,
    description: string,
    input: Record<string, unknown>,
    execute: (sessionID: string, raw: Record<string, any>) => Promise<unknown>,
  ): ToolDefinitionLike => ({
    name,
    description,
    input,
    options: { namespace: "agent", codemode: true },
    execute: async (raw, context) => {
      const identity = deps.resolveWorker(context.sessionID)
      if (!identity) throw new Error("agent communication tools are only available inside worker sessions")
      return { content: JSON.stringify(await execute(context.sessionID, (raw ?? {}) as Record<string, any>)) }
    },
  })

  const sender = (sessionID: string) => {
    const identity = deps.resolveWorker(sessionID)
    if (!identity) throw new Error("agent communication tools are only available inside worker sessions")
    return identity
  }

  return [
    tool(
      "agent_send_message",
      "Send a direct message to another worker. Messages are persisted and injected into the recipient's session.",
      object({ to, body, channel, evidence: { type: "array", items: { type: "string" } }, files: { type: "array", items: { type: "string" } } }, ["to", "body"]),
      async (sessionID, input) => {
        const { workerID, taskID } = sender(sessionID)
        const message = await deps.broker.send({
          taskID,
          from: workerID,
          to: input.to,
          body: input.body,
          channel: input.channel,
          type: "message",
          evidence: input.evidence,
          files: input.files,
        })
        return { id: message.id, status: message.status, to: message.to }
      },
    ),
    tool(
      "agent_broadcast_message",
      "Broadcast a message to every other worker on this task, or to one shared channel.",
      object({ body, channel }),
      async (sessionID, input) => {
        const { workerID, taskID } = sender(sessionID)
        const message = await deps.broker.send({ taskID, from: workerID, to: null, body: input.body, channel: input.channel, type: "message" })
        return { id: message.id, status: message.status }
      },
    ),
    tool(
      "agent_list_peers",
      "List other active workers on this task and the shared channels you can use.",
      object({}),
      async (sessionID) => {
        const { workerID } = sender(sessionID)
        return { peers: deps.broker.listPeers(workerID), channels: deps.broker.listChannels(deps.broker.listPeers().find((peer) => peer.workerID === workerID)?.taskID ?? "") }
      },
    ),
    tool(
      "agent_get_messages",
      "Retrieve messages addressed to you. Call this whenever you start a new turn to catch asynchronous messages.",
      object({ channel: { type: "string" }, since: { type: "number" }, limit: { type: "number" }, unreadOnly: { type: "boolean" } }),
      async (sessionID, input) => {
        const { workerID } = sender(sessionID)
        return { messages: deps.broker.getMessages(workerID, input) }
      },
    ),
    tool(
      "agent_request_assistance",
      "Ask another worker for help with a specific technical problem.",
      object({ to, body, channel }, ["to", "body"]),
      async (sessionID, input) => {
        const { workerID, taskID } = sender(sessionID)
        const message = await deps.broker.send({ taskID, from: workerID, to: input.to, body: input.body, channel: input.channel, type: "assistance_request" })
        return { id: message.id, status: message.status }
      },
    ),
    tool(
      "agent_reply_to_request",
      "Reply in an existing thread. Use the message ID you received.",
      object({ messageID: { type: "string" }, body, channel }, ["messageID", "body"]),
      async (sessionID, input) => {
        const { workerID, taskID } = sender(sessionID)
        const original = deps.broker.getMessage(input.messageID)
        const message = await deps.broker.send({
          taskID,
          from: workerID,
          to: original?.from ?? "orchestrator",
          body: input.body,
          channel: input.channel ?? original?.channel,
          type: "assistance_reply",
          replyTo: input.messageID,
        })
        return { id: message.id, status: message.status }
      },
    ),
    tool(
      "agent_share_finding",
      "Publish a technical finding to shared task knowledge and notify peers.",
      object({ title: { type: "string" }, detail: { type: "string" }, tags: { type: "array", items: { type: "string" } }, files: { type: "array", items: { type: "string" } }, channel }, ["title", "detail"]),
      async (sessionID, input) => {
        const { workerID, taskID } = sender(sessionID)
        const finding = deps.broker.publishFinding({ taskID, author: workerID, title: input.title, detail: input.detail, tags: input.tags, files: input.files, channel: input.channel })
        return { id: finding.id }
      },
    ),
    tool(
      "agent_propose_change",
      "Propose an alternative approach. Conflicting proposals are preserved and escalated to the orchestrator.",
      object({ topic: { type: "string" }, proposal: { type: "string" }, rationale: { type: "string" }, evidence: { type: "array", items: { type: "string" } }, channel }, ["topic", "proposal", "rationale"]),
      async (sessionID, input) => {
        const { workerID, taskID } = sender(sessionID)
        const result = await deps.broker.proposeChange({ taskID, author: workerID, topic: input.topic, proposal: input.proposal, rationale: input.rationale, evidence: input.evidence, channel: input.channel })
        return { proposal: result.proposal, disagreement: result.disagreement?.id }
      },
    ),
    tool(
      "agent_request_review",
      "Ask another worker to review your changes or reasoning.",
      object({ to, body, files: { type: "array", items: { type: "string" } }, channel }, ["to", "body"]),
      async (sessionID, input) => {
        const { workerID, taskID } = sender(sessionID)
        const message = await deps.broker.send({ taskID, from: workerID, to: input.to, body: input.body, channel: input.channel, type: "review_request", files: input.files })
        return { id: message.id, status: message.status }
      },
    ),
    tool(
      "agent_announce_files",
      "Announce planned file modifications and request ownership before editing.",
      object({ files: { type: "array", items: { type: "string" } }, body: { type: "string" } }, ["files"]),
      async (sessionID, input) => {
        const { workerID, taskID } = sender(sessionID)
        const events = (input.files as string[]).map((path) =>
          deps.broker.recordFileEvent({ taskID, workerID, path, action: "claim", detail: input.body }),
        )
        void deps.broker.send({ taskID, from: workerID, to: null, body: input.body ?? `Claiming ${input.files.join(", ")}`, type: "file_event", files: input.files }).catch(() => undefined)
        return { events: events.map((event) => event.id) }
      },
    ),
    tool(
      "agent_release_files",
      "Notify peers that you finished editing files.",
      object({ files: { type: "array", items: { type: "string" } }, body: { type: "string" } }, ["files"]),
      async (sessionID, input) => {
        const { workerID, taskID } = sender(sessionID)
        const events = (input.files as string[]).map((path) =>
          deps.broker.recordFileEvent({ taskID, workerID, path, action: "released", detail: input.body }),
        )
        return { events: events.map((event) => event.id) }
      },
    ),
    tool(
      "agent_report_conflict",
      "Report a file ownership conflict to peers and the orchestrator.",
      object({ path: { type: "string" }, body } , ["path", "body"]),
      async (sessionID, input) => {
        const { workerID, taskID } = sender(sessionID)
        const event = deps.broker.recordFileEvent({ taskID, workerID, path: input.path, action: "conflict", detail: input.body })
        const message = await deps.broker.send({ taskID, from: workerID, to: null, body: `Conflict on ${input.path}: ${input.body}`, type: "file_event", files: [input.path] })
        return { event: event.id, message: message.id }
      },
    ),
    tool(
      "agent_share_patch",
      "Share a unified diff with peers for review without editing their files.",
      object({ to, path: { type: "string" }, patch: { type: "string" } }, ["to", "path", "patch"]),
      async (sessionID, input) => {
        const { workerID, taskID } = sender(sessionID)
        deps.broker.recordFileEvent({ taskID, workerID, path: input.path, action: "patch", detail: input.patch.slice(0, 2000) })
        const message = await deps.broker.send({ taskID, from: workerID, to: input.to, body: `Patch for ${input.path}:\n${input.patch}`, type: "file_event", files: [input.path] })
        return { id: message.id, status: message.status }
      },
    ),
  ]
}
