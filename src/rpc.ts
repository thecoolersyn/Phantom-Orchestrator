import { Rpc } from "@opencode/plugin/rpc"

const empty = { type: "object", additionalProperties: false } as const

/**
 * Typed contract shared by the server plugin and the TUI dashboard.
 * Handlers are implemented in src/index.ts; importing this module has no
 * side effects and does not load the server plugin.
 */
export const Phantom = Rpc.define({
  id: "phantom",
  methods: {
    snapshot: { input: empty, output: { type: "object", additionalProperties: true } },
    listWorkers: { input: empty, output: { type: "array", items: { type: "object", additionalProperties: true } } },
    workerDetail: {
      input: { type: "object", properties: { workerID: { type: "string" } }, required: ["workerID"], additionalProperties: false },
      output: { type: "object", additionalProperties: true },
    },
    listActivity: {
      input: {
        type: "object",
        properties: { workerID: { type: "string" }, limit: { type: "number" } },
        additionalProperties: false,
      },
      output: { type: "array", items: { type: "object", additionalProperties: true } },
    },
    listUsage: { input: empty, output: { type: "object", additionalProperties: true } },
    getConfig: { input: empty, output: { type: "object", additionalProperties: true } },
    clearActivity: {
      input: { type: "object", properties: { before: { type: "number" } }, additionalProperties: false },
      output: { type: "object", properties: { removed: { type: "number" } }, required: ["removed"], additionalProperties: false },
    },
    listCommunications: { input: empty, output: { type: "object", additionalProperties: true } },
    listMessages: {
      input: { type: "object", properties: { taskID: { type: "string" }, limit: { type: "number" } }, additionalProperties: false },
      output: { type: "array", items: { type: "object", additionalProperties: true } },
    },
    listDisagreements: { input: empty, output: { type: "array", items: { type: "object", additionalProperties: true } } },
    listFindings: {
      input: { type: "object", properties: { taskID: { type: "string" }, tags: { type: "array", items: { type: "string" } } }, additionalProperties: false },
      output: { type: "array", items: { type: "object", additionalProperties: true } },
    },
    resolveDisagreement: {
      input: {
        type: "object",
        properties: { id: { type: "string" }, resolution: { type: "string" }, decidedBy: { type: "string" } },
        required: ["id", "resolution"],
        additionalProperties: false,
      },
      output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
    },
  },
  events: {
    activity: {
      schema: { type: "object", properties: { id: { type: "string" }, message: { type: "string" } }, required: ["id", "message"], additionalProperties: true },
    },
    updated: { schema: empty },
  },
})
