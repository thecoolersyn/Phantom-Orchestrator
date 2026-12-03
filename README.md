# Phantom Orchestrator

A model-directed, multi-agent orchestration plugin for [OpenCode](https://opencode.ai/) v2.

**The model you already selected is the orchestrator.** Phantom Orchestrator gives it tools to create dynamic workers, choose eligible models, monitor activity, track usage, and integrate results. There is **no planner, architect, coordinator, or supervisor agent**, and delegation is never forced.

## Status

Verified against OpenCode v2.4.3 on macOS:

- Loads as an independent local plugin with `server`, `tui`, and `rpc` features active.
- Registers the hidden `phantom.worker` subagent and all eight `orchestrator_*` tools.
- RPC dashboard snapshot responds over OpenCode's own API.
- No OpenCode installation files are patched, replaced, or required to be modified.
- `npm run typecheck` and `npm test` (114 tests) pass with mocked providers — no API credits consumed.

## Architecture

```text
src/
├── index.ts                     server plugin: registrations, hooks, RPC, event bridge
├── rpc.ts                       typed RPC contract shared with the TUI
├── tui.tsx                      native TUI dashboard panel + phantom.dashboard.toggle keymap
├── orchestrator/
│   ├── controller.ts            task/session ownership and tool implementations
│   ├── decision-tools.ts        orchestrator_* tool definitions
│   └── instructions.ts          instructions injected into the selected model only
├── agents/
│   ├── worker-manager.ts        lifecycle, dependencies, retries, conflicts, budgets
│   ├── worker-executor.ts       child-session lifecycle port
│   ├── task-queue.ts            dependency-aware scheduling
│   └── result-aggregator.ts     final-report extraction
├── routing/
│   ├── model-router.ts          follow / automatic / custom / manual selection
│   ├── provider-registry.ts     OpenCode model + provider discovery
│   ├── free-tier-detector.ts    free / quota / subscription / pay-as-you-go classes
│   ├── custom-models.ts         user-defined endpoints (env-var credentials only)
│   └── phantom-router-adapter.ts OpenAI-compatible /models discovery adapter
├── monitoring/                  activity feed, event collector, progress
├── usage/                       token accounting, cost, pricing catalog
├── dashboard/                   display formatters shared with the TUI
├── storage/                     portable append-only JSONL history
├── config/                      schema, validation, migration, cross-platform paths
└── utils/                       secret redaction, IDs, strict-JSON boundary
```

Workers are real OpenCode **child sessions** using a dynamically registered hidden subagent. The `session.context` hook injects orchestration instructions only into non-worker sessions and removes `orchestrator_*` tools from worker sessions, so workers cannot re-delegate or take over.

Usage is read from OpenCode's own provider-reported events (`session.step.ended`, `session.usage.updated`). Costs from the provider are reported as actual; estimated costs are explicitly prefixed with `~` and labeled as estimates.

## Install

Requirements: OpenCode v2.4.x with plugin support (Node/Bun runtime provided by OpenCode).

### Local plugin (recommended)

Clone or copy this repository, then either:

**A. Auto-discovered directory** — place or symlink it under `.opencode/plugins/`:

```sh
git clone <this-repo> ~/.config/opencode/plugins/phantom-orchestrator
```

or, for one project:

```sh
mkdir -p .opencode/plugins
ln -s /path/to/PORC .opencode/plugins/phantom-orchestrator
```

**B. Explicit config** — add to `opencode.json(c)` (global or project):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/PORC"]
}
```

Use **one** of these methods. Configuring both loads the plugin twice and duplicates registrations.

OpenCode watches config and plugin files, so changes reload automatically; use `/reload` to force a reload. No server restart and no separate orchestration service are required.

### Published package

When published to npm:

```sh
opencode plugin add opencode-phantom-orchestrator
```

## Configuration

Created on first load at:

- macOS/Linux: `$XDG_CONFIG_HOME/opencode/phantom-orchestrator.json` (default `~/.config/opencode/...`)
- Windows: `%APPDATA%\opencode\phantom-orchestrator.json`

State/history is stored under `$XDG_STATE_HOME/phantom-orchestrator` (macOS/Linux) or `%LOCALAPPDATA%\phantom-orchestrator` (Windows). All paths are resolved through the platform environment; nothing is hardcoded.

```json
{
  "version": 1,
  "enabled": true,
  "orchestration": {
    "mode": "automatic",
    "maxWorkers": 25,
    "parallelExecution": true,
    "allowDynamicWorkers": true,
    "requireUserApprovalForPaidModels": true,
    "maxRetries": 1,
    "workerAgent": "phantom.worker",
    "maxRetainedWorkers": 200
  },
  "models": {
    "routingMode": "automatic",
    "preferFreeModels": true,
    "allowCustomModels": true,
    "allowPhantomRouter": true,
    "fallbackToOrchestrator": true,
    "phantomRouter": {
      "enabled": false,
      "baseURL": "",
      "apiKeyEnv": "PHANTOM_ROUTER_API_KEY",
      "modelsPath": "/models",
      "timeoutMs": 5000,
      "aliases": {},
      "headers": {}
    },
    "customModels": [],
    "providers": {}
  },
  "usage": {
    "tracking": true,
    "trackPerAgent": true,
    "trackPerProvider": true,
    "trackEstimatedCost": true,
    "maxTaskCost": null,
    "maxWorkerTokens": null,
    "maxConcurrentWorkers": null,
    "dailyCostLimit": null,
    "monthlyCostLimit": null,
    "pricingOverrides": {}
  },
  "dashboard": {
    "enabled": true,
    "liveActivity": true,
    "showTokenUsage": true,
    "showCost": true,
    "maxActivityEntries": 500,
    "historyDays": 30
  },
  "storage": {},
  "security": {
    "redactSecrets": true,
    "shareContextOnlyWhenRequested": true,
    "allowDestructiveTools": false
  },
  "communication": {
    "enabled": true,
    "maxMessagesPerTask": 500,
    "maxMessageChars": 8000,
    "rateLimitPerMinute": 30,
    "maxThreadDepth": 12,
    "deliveryRetries": 3,
    "deliveryTimeoutMs": 3000,
    "maxCollaborationDepth": 4
  }
}
```

Invalid known values fall back to defaults with a console warning. A flat legacy (`version < 1`) config is migrated in place.

### Routing modes

| Mode | Behavior |
|---|---|
| `follow` | Workers inherit the orchestrator's provider and model ID. No automatic provider switching. |
| `automatic` | Chooses among eligible models; prioritizes capability, availability, and free/cost-efficient options. |
| `custom` | Selects from provider `preferredModels` lists you configure, with fallback to the orchestrator. |
| `manual` | Requires an explicit model per worker; otherwise the tool explains that a user choice is needed. |

You can set different `providers.<id>` policies (e.g. `allowPaid`, `subscription`, `freeQuotaUSD`, `preferredModels`, `disabled`) without mixing credentials between providers.

**Paid models:** absent payment permission never means "free". A model is treated as free only from its catalog cost, a configured free quota, or an explicitly marked subscription entitlement. Pay-as-you-go models are excluded unless you set `allowPaid: true` for that provider or disable `requireUserApprovalForPaidModels`. If no eligible model exists, the orchestrator is told to ask you instead of silently charging.

### Custom endpoints and Phantom Router

- `models.customModels[]` defines user-provided models. Set `apiKeyEnv` to the **name** of an environment variable; key values are never stored in plugin state, activity, or logs. Endpoints with `baseURL` are registered through `ctx.provider.transform` using OpenCode's `openai-compatible` provider.
- **Phantom Router:** its source was not available in the inspected installation, so no API structure was invented. The adapter reads only the OpenAI-compatible `GET {baseURL}/models` discovery endpoint, plus `aliases` and `apiKeyEnv` from this plugin's config. It does not duplicate Phantom Router's routing or credential responsibilities. If it is unavailable, OpenCode providers and custom models continue to work normally.

## Orchestrator tools

All tools are namespaced as `orchestrator_*` and are optional:

| Tool | Purpose |
|---|---|
| `orchestrator_delegate` | Create one worker with a focused task, context, file claims, dependencies, and optional model. |
| `orchestrator_spawn_worker` | Same creation path, for launching several workers in parallel. |
| `orchestrator_queue_agent` | Enqueue a worker silently; the queue is unbounded and dispatch happens as concurrency slots free (default cap 25). |
| `orchestrator_list_workers` | List all workers with status, model, usage, and progress. |
| `orchestrator_get_worker_status` | Full observable detail: activity, tools, usage, errors, result. |
| `orchestrator_send_message` | Send extra direction to a running worker. |
| `orchestrator_collect_results` | Collect completed worker reports. |
| `orchestrator_terminate_worker` | Cancel a worker. |
| `orchestrator_get_usage` | Token/cost totals, budget state, per-agent and per-model breakdowns. |

Example orchestrator decision: a straightforward question is answered directly; an audit request may become several workers (security, performance, tests) with eligible models; overlapping file claims put later workers in patch-only mode so the orchestrator integrates diffs.

## Agent collaboration

Workers are not isolated. Every worker gets real `agent_*` tools (namespaced `agent`) and can initiate collaboration without orchestrator relay:

| Tool | Purpose |
|---|---|
| `agent_send_message` | Direct one-to-one message, persisted and injected into the recipient's session. |
| `agent_broadcast_message` | Broadcast to all task peers or one shared channel. |
| `agent_list_peers` | Discover active peers and shared channels. |
| `agent_get_messages` | Retrieve asynchronous messages addressed to this worker. |
| `agent_request_assistance` | Ask another worker for help. |
| `agent_reply_to_request` | Reply in a thread; response times are tracked. |
| `agent_share_finding` | Publish a finding to task-scoped shared knowledge. |
| `agent_propose_change` | Propose an alternative; conflicting proposals are preserved and escalated. |
| `agent_request_review` | Request a code or reasoning review from a peer. |
| `agent_announce_files` / `agent_release_files` | Announce and release file ownership. |
| `agent_report_conflict` | Report a conflicting file claim. |
| `agent_share_patch` | Share a unified diff for review. |

Each task gets six shared channels: `general`, `research`, `architecture`, `implementation`, `review`, `debugging`. The orchestrator can create more channels. Workers cannot see other tasks' channels or private contexts; private context never becomes globally accessible. Disagreements are recorded with both proposals, evidence, and reviewer input — the orchestrator makes the final decision via `phantom.resolveDisagreement`. File intent, claims, releases, conflicts, and patch sharing are recorded as coordination events, complementing the existing patch-only file-claim rules.

Messages are persisted in the same JSONL history under type `communication`, with task scoping, size/rate/duplicate/thread limits, delivery retries, timeouts, loop detection, and a per-task message budget. Communication metrics are tracked separately from token usage; reported token counts on messages contribute to `communicationTokens`. Only the orchestrator can create workers or change task boundaries — workers cannot spawn workers.

## Unified dashboard

OpenCode v2 supports native TUI extensions, so the dashboard uses a **TUI route** rather than an unsupported GUI hack or external server.

- Run `/phantom.dashboard.toggle` (or find **Phantom Orchestrator: toggle dashboard panel** in the command palette) to open it.
- It shows: totals and progress; a live worker table (ID, task, model, provider, status, progress, input/output/total tokens, cost, duration); a live activity feed with timestamps and worker IDs; per-worker detail (task, tools, usage, errors, result); usage by model; and an **Agent Communications** section with channels, conversations, recent messages, unanswered requests, disagreements, findings, file events, and a live communication graph.
- Status indicators: Queued, Initializing, Running, Waiting for tool, Waiting for orchestrator, Completed, Failed, Cancelled.
- Only observable actions, tool calls, status, and explicitly reported explanations are shown. **Private chain-of-thought is never displayed or claimed.**
- The dashboard polls state and subscribes to live `activity`/`updated` RPC events; a `PHANTOM:<n>` status chip is also added to the home footer.

For external clients, the RPC contract is importable from `opencode-phantom-orchestrator/rpc` (`phantom.snapshot`, `listWorkers`, `workerDetail`, `listActivity`, `listUsage`, `getConfig`, `clearActivity`, `listCommunications`, `listMessages`, `listDisagreements`, `listFindings`, `resolveDisagreement`; events `activity` and `updated`). The dashboard binds to `127.0.0.1` through OpenCode's own API — it does not expose a separate public endpoint.

## Privacy and security

- API keys are referenced by environment-variable **name** only. Inline secret-like headers are redacted during config validation with a warning.
- Activity entries are redacted and size-limited; tool input summaries contain paths/names, not file contents or prompts.
- Workers receive only the task context the orchestrator passes; no automatic full-history forwarding.
- Provider credentials stay in their own providers and are never sent to workers.
- Overlapping write claims produce patch-only instructions plus deny permissions on those paths.
- New workers are blocked when configured budgets are reached; the orchestrator is notified and decides whether to stop, switch models, or ask you.
- History is local, file-mode-restricted, pruned by `historyDays`, and clearable via `phantom.clearActivity`.

## Testing

```sh
npm run typecheck
npm test
```

Tests cover configuration defaults/migration/cross-platform paths, routing modes, free-tier eligibility, missing credentials, paid-model approval, Phantom Router discovery, dynamic workers, parallel execution, dependencies, retries, cancellation, file conflicts, live activity, token accounting, cost estimates, dashboard synchronization, and persistence. Providers are mocked; no real API credits are used.

## Limitations

- Workers share the project workspace. File-conflict detection and deny permissions reduce interference, but this is not a filesystem sandbox; patch-only mode is the safe path for overlapping writes.
- Model billing classes come from OpenCode's catalog and your config. The plugin cannot verify an account's actual entitlement; configure `subscription`/`freeQuotaUSD`/`allowPaid` per provider accordingly.
- The Phantom Router adapter implements only OpenAI-compatible model discovery. If Phantom Router exposes a different contract, configure its models through `customModels` or OpenCode providers instead.
- Cost estimates depend on catalog or user pricing; provider-reported cost is used whenever available, and estimates are labeled.
- TUI dashboard requires an OpenCode TUI build with OpenTUI support (v2.4.x). A GUI panel is not shipped; the TUI route is the supported native alternative.

## License

MIT — see [LICENSE](LICENSE).
