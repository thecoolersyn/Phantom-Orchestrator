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
  ): ToolDefinitionLike => ({
    name,
    description,
    input,
    options: { namespace: "orchestrator", codemode: true },
    execute: async (raw, context) => {
      if (!controller.isOrchestratorSession(context.sessionID)) {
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
  ]
}

export const ORCHESTRATOR_TOOL_IDS = [
  "orchestrator_delegate",
  "orchestrator_spawn_worker",
  "orchestrator_queue_agent",
  "orchestrator_list_workers",
  "orchestrator_get_worker_status",
  "orchestrator_send_message",
  "orchestrator_collect_results",
  "orchestrator_terminate_worker",
  "orchestrator_get_usage",
]
