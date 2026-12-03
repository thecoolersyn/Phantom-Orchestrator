import type { DelegateInput, OrchestratorController } from "./controller.js"

export interface ToolDefinitionLike {
  name: string
  description: string
  input: Record<string, unknown>
  options: { namespace: string; codemode: boolean }
  execute: (input: unknown, context: { sessionID: string }) => Promise<{ content: string }>
}

const MODEL_SCHEMA = {
  type: "object",
  properties: {
    providerID: { type: "string" },
    id: { type: "string" },
    variant: { type: "string" },
  },
  required: ["providerID", "id"],
  additionalProperties: false,
}

const DELEGATE_SCHEMA = {
  type: "object",
  properties: {
    task: { type: "string", description: "Focused task for one worker. Required." },
    title: { type: "string", description: "Short label shown in the dashboard" },
    context: { type: "string", description: "Only the context relevant to this task; never credentials or full history" },
    priority: { type: "number", description: "Higher numbers are dispatched first" },
    model: MODEL_SCHEMA,
    routingMode: { type: "string", enum: ["follow", "automatic", "custom", "manual"] },
    dependsOn: { type: "array", items: { type: "string" }, description: "Worker IDs that must complete first" },
    files: {
      type: "array",
      items: {
        type: "object",
        properties: { path: { type: "string" }, mode: { type: "string", enum: ["read", "write"] } },
        required: ["path"],
        additionalProperties: false,
      },
      description: "File ownership claims; overlapping write claims become patch-only workers",
    },
    tokenBudget: { type: "number" },
    maxRetries: { type: "number" },
  },
  required: ["task"],
  additionalProperties: false,
}

export function createOrchestratorTools(controller: OrchestratorController): ToolDefinitionLike[] {
  const cast = (value: unknown) => value as Record<string, any>
  const tool = (
    name: string,
    description: string,
    input: Record<string, unknown>,
    execute: (input: unknown, sessionID: string) => Promise<string>,
    workerOnly = false,
  ): ToolDefinitionLike => ({
    name,
    description,
    input,
    options: { namespace: "orchestrator", codemode: true },
    execute: async (raw, context) => {
      if (workerOnly) {
        if (controller.isOrchestratorSession(context.sessionID)) {
          throw new Error("orchestrator_reply is only available inside worker sessions")
        }
      } else if (!controller.isOrchestratorSession(context.sessionID)) {
        throw new Error("orchestrator tools are only available in orchestrator sessions")
      }
      return { content: await execute(raw, context.sessionID) }
    },
  })

  return [
    tool(
      "delegate",
      "Delegation is optional. Create one dynamic worker for a focused task. Workers inherit your model unless you choose an eligible alternative; paid models require configured permission.",
      DELEGATE_SCHEMA,
      async (raw, sessionID) => {
        const input = cast(raw)
        return controller.delegate({ ...(input as DelegateInput), sessionID })
      },
    ),
    tool(
      "spawn_worker",
      "Low-level worker creation with the same arguments as delegate, useful when creating several workers in parallel.",
      DELEGATE_SCHEMA,
      async (raw, sessionID) => {
        const input = cast(raw)
        return controller.delegate({ ...(input as DelegateInput), sessionID })
      },
    ),
    tool(
      "queue_agent",
      "Enqueue a worker without emitting creation activity. It starts automatically when a running worker frees one of the 25 concurrency slots; the queue itself is unbounded.",
      DELEGATE_SCHEMA,
      async (raw, sessionID) => {
        const input = cast(raw)
        return controller.queueAgent({ ...(input as DelegateInput), sessionID })
      },
    ),
    tool(
      "list_workers",
      "List every worker with status, model, usage and progress.",
      { type: "object", additionalProperties: false },
      async () => controller.listWorkers(),
    ),
    tool(
      "list_all",
      "List every worker with status, model, usage and progress. Alias for orchestrator_list_workers.",
      { type: "object", additionalProperties: false },
      async () => controller.listWorkers(),
    ),
    tool(
      "get_worker_status",
      "Get full observable detail for one worker, including activity, tools, usage and final result.",
      { type: "object", properties: { workerID: { type: "string" } }, required: ["workerID"], additionalProperties: false },
      async (raw) => {
        const input = cast(raw)
        if (!input.workerID) throw new Error("workerID is required")
        return controller.getWorkerStatus(String(input.workerID))
      },
    ),
    tool(
      "inspect",
      "Inspect one worker in detail: current status, tool history, usage, result, and recent activity.",
      { type: "object", properties: { workerID: { type: "string" } }, required: ["workerID"], additionalProperties: false },
      async (raw) => {
        const input = cast(raw)
        if (!input.workerID) throw new Error("workerID is required")
        return controller.getWorkerStatus(String(input.workerID))
      },
    ),
    tool(
      "send_message",
      "Send additional direction to a running worker without opening its session.",
      {
        type: "object",
        properties: { workerID: { type: "string" }, message: { type: "string" } },
        required: ["workerID", "message"],
        additionalProperties: false,
      },
      async (raw) => {
        const input = cast(raw)
        if (!input.workerID || !input.message) throw new Error("workerID and message are required")
        return controller.sendMessage(String(input.workerID), String(input.message))
      },
    ),
    tool(
      "nudge",
      "Send a concise nudge to a running worker to refocus or adjust course.",
      {
        type: "object",
        properties: { workerID: { type: "string" }, message: { type: "string" } },
        required: ["workerID", "message"],
        additionalProperties: false,
      },
      async (raw) => {
        const input = cast(raw)
        if (!input.workerID || !input.message) throw new Error("workerID and message are required")
        return controller.sendMessage(String(input.workerID), String(input.message))
      },
    ),
    tool(
      "pause",
      "Pause a running worker. The worker stops executing but is not cancelled; resume with resume.",
      { type: "object", properties: { workerID: { type: "string" } }, required: ["workerID"], additionalProperties: false },
      async (raw) => {
        const input = cast(raw)
        if (!input.workerID) throw new Error("workerID is required")
        const ok = await controller.pauseWorker(String(input.workerID))
        if (!ok) throw new Error(`Unknown or non-pausable worker ${input.workerID}`)
        return JSON.stringify({ workerID: input.workerID, status: "paused", message: "Worker paused" })
      },
    ),
    tool(
      "resume",
      "Resume a paused worker. The worker re-enters the queue and starts when a concurrency slot is available.",
      { type: "object", properties: { workerID: { type: "string" } }, required: ["workerID"], additionalProperties: false },
      async (raw) => {
        const input = cast(raw)
        if (!input.workerID) throw new Error("workerID is required")
        const ok = await controller.resumeWorker(String(input.workerID))
        if (!ok) throw new Error(`Unknown or non-resumable worker ${input.workerID}`)
        return JSON.stringify({ workerID: input.workerID, status: "queued", message: "Worker resumed" })
      },
    ),
    tool(
      "terminate_worker",
      "Cancel a worker and mark it cancelled.",
      { type: "object", properties: { workerID: { type: "string" } }, required: ["workerID"], additionalProperties: false },
      async (raw) => {
        const input = cast(raw)
        if (!input.workerID) throw new Error("workerID is required")
        return controller.terminateWorker(String(input.workerID))
      },
    ),
    tool(
      "cancel",
      "Cancel a worker and mark it cancelled. Alias for terminate_worker.",
      { type: "object", properties: { workerID: { type: "string" } }, required: ["workerID"], additionalProperties: false },
      async (raw) => {
        const input = cast(raw)
        if (!input.workerID) throw new Error("workerID is required")
        return controller.terminateWorker(String(input.workerID))
      },
    ),
    tool(
      "collect_results",
      "Collect results from completed workers. Pass workerIDs or omit to collect all completed workers.",
      {
        type: "object",
        properties: { workerIDs: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
      async (raw) => {
        const input = cast(raw)
        return controller.collectResults(Array.isArray(input.workerIDs) ? input.workerIDs.map(String) : undefined)
      },
    ),
    tool(
      "get_usage",
      "Get token usage, costs, budget state, per-agent and per-model breakdowns.",
      {
        type: "object",
        properties: { taskID: { type: "string" } },
        additionalProperties: false,
      },
      async (raw) => {
        const input = cast(raw)
        return controller.getUsage(input.taskID ? String(input.taskID) : undefined)
      },
    ),
    tool(
      "reply",
      "Worker-only tool: reply to the orchestrator with a status update, finding, or question. Only callable from recognized Phantom subagent sessions.",
      {
        type: "object",
        properties: { workerID: { type: "string" }, message: { type: "string" }, type: { type: "string", enum: ["status", "finding", "question", "assistance_request"] } },
        required: ["workerID", "message"],
        additionalProperties: false,
      },
      async (raw, sessionID) => {
        const input = cast(raw)
        if (!input.workerID || !input.message) throw new Error("workerID and message are required")
        // Reverse guard: only worker sessions may call this tool.
        if (controller.isOrchestratorSession(sessionID)) {
          throw new Error("reply is only available inside worker sessions")
        }
        // BUG-014: bind workerID to the caller's session; never trust a
        // caller-supplied workerID. A worker may only reply as itself.
        const identity = controller.identityForSession(sessionID)
        if (!identity) throw new Error("calling session is not a recognized worker")
        if (identity.workerID !== String(input.workerID)) {
          throw new Error(`workerID mismatch: caller is ${identity.workerID}, cannot reply as ${input.workerID}`)
        }
        return controller.replyFromWorker(identity.workerID, String(input.message), input.type ?? "status")
      },
      true,
    ),
  ]
}

export const ORCHESTRATOR_TOOL_IDS = [
  "orchestrator_delegate",
  "orchestrator_spawn_worker",
  "orchestrator_queue_agent",
  "orchestrator_list_workers",
  "orchestrator_list_all",
  "orchestrator_get_worker_status",
  "orchestrator_inspect",
  "orchestrator_send_message",
  "orchestrator_nudge",
  "orchestrator_pause",
  "orchestrator_resume",
  "orchestrator_terminate_worker",
  "orchestrator_cancel",
  "orchestrator_collect_results",
  "orchestrator_get_usage",
  "orchestrator_reply",
]
