import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { For, Show, createEffect, createSignal, onCleanup, onMount } from "solid-js"
import type { ActivityEvent, DashboardSnapshot, WorkerDetail } from "./core/types.js"
import {
  agentActivityLines,
  channelLine,
  communicationGraphLines,
  communicationStatsLine,
  conversationLine,
  deliveryStatusColor,
  disagreementLine,
  fileEventLine,
  findingLine,
  formatDuration,
  formatMoney,
  messageLine,
  messageTypeColor,
  statusColor,
} from "./dashboard/formatters.js"
import { Phantom } from "./rpc.js"

function Dashboard(props: { routeWorkerID?: string }) {
  const context = usePlugin()
  const [snapshot, setSnapshot] = createSignal<DashboardSnapshot | undefined>()
  const [selected, setSelected] = createSignal<string | undefined>(props.routeWorkerID)
  const [detail, setDetail] = createSignal<WorkerDetail | undefined>()
  const [error, setError] = createSignal<string | undefined>()

  const rpc = () => context.client.rpc(Phantom)

  // Monotonic request token: only the newest workerDetail response may update
  // the panel. A late response for a previous selection must never win.
  let detailRequest = 0

  const clearSelection = () => {
    detailRequest++
    setSelected(undefined)
    setDetail(undefined)
  }

  const loadDetail = async (workerID: string) => {
    const request = ++detailRequest
    try {
      const next = (await rpc().workerDetail({ workerID })) as unknown as WorkerDetail
      if (request === detailRequest && selected() === workerID) setDetail(next)
    } catch {
      if (request === detailRequest) setDetail(undefined)
    }
  }

  const selectWorker = (workerID: string) => {
    setSelected(workerID)
    void loadDetail(workerID)
  }

  const load = async () => {
    try {
      const next = (await rpc().snapshot({})) as unknown as DashboardSnapshot
      setSnapshot(next)
      setError(undefined)
      const current = selected()
      // A worker that disappeared must not leave a stale detail panel behind.
      if (current && !next.workers.some((worker) => worker.workerID === current)) clearSelection()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  // Route data from `/phantom <id>` arrives through the page render input and
  // is forwarded here as a reactive prop. Handling it in an effect (instead of
  // only in onMount) also covers re-navigation to this page with a new ID.
  createEffect(() => {
    const workerID = props.routeWorkerID
    if (workerID) {
      setSelected(workerID)
      setDetail(undefined)
      void loadDetail(workerID)
    } else {
      clearSelection()
    }
  })

  onMount(() => {
    void load()
    const timer = setInterval(() => void load(), 1000)
    let unsubscribers: Array<() => void> = []
    try {
      unsubscribers = [
        rpc().events.on("activity", () => void load()),
        rpc().events.on("updated", () => void load()),
      ]
    } catch {
      // Live events are optional; polling still refreshes the dashboard.
    }
    onCleanup(() => {
      clearInterval(timer)
      for (const unsubscribe of unsubscribers) unsubscribe()
    })
  })

  const fg = () => context.theme.text.base
  const dim = () => context.theme.text.muted ?? context.theme.text.base
  const data = () => snapshot()
  const comm = () => data()?.communications
  const activity = (): ActivityEvent[] => data()?.activity ?? []
  const currentDetail = () => detail()

  return (
    <box flexDirection="column" padding={1} gap={1}>
      <box flexDirection="row" gap={2}>
        <text fg={fg()}>
          {"PHANTOM ORCHESTRATOR — Unified Agent Dashboard"}
        </text>
        <Show when={error()}>
          <text fg="red">{`RPC error: ${error()}`}</text>
        </Show>
      </box>

      <Show when={data()} fallback={<text fg={dim()}>Loading orchestration state…</text>}>
        <box flexDirection="row" gap={2} flexWrap="wrap">
          <text fg={fg()}>
            {`Agents ${data()!.overview.totalAgents}  Active ${data()!.overview.activeAgents}  Completed ${data()!.overview.completedAgents}  Failed ${data()!.overview.failedAgents}  Queued ${data()!.overview.queuedTasks}`}
          </text>
          <text fg={fg()}>
            {`Tokens ${data()!.overview.totalTokens}  Cost ${formatMoney(data()!.overview.estimatedCost, data()!.overview.costEstimated)}  Progress ${data()!.overview.progress}%`}
          </text>
          <Show when={data()!.budgets.blocked}>
            <text fg="red">{`BUDGET BLOCKED: ${data()!.budgets.reason}`}</text>
          </Show>
        </box>

        <box flexDirection="row" gap={1}>
          <box width={68} flexDirection="column" gap={0}>
            <text fg={fg()}>
              {"LIVE AGENT MONITOR (enter worker ID in /phantom <id> for detail)"}
            </text>
            <text fg={dim()}>
              {"ID                 MODEL                   STATUS         TOKENS   COST     DURATION  PROGRESS"}
            </text>
            <For
              each={data()!.workers}
              fallback={<text fg={dim()}>No workers yet. The selected model will delegate only when useful.</text>}
            >
              {(worker) => (
                <text
                  fg={statusColor(worker.status)}
                  onMouseDown={() => selectWorker(worker.workerID)}
                >
                  {`${worker.workerID.padEnd(18)} ${worker.model.slice(0, 22).padEnd(23)} ${worker.status.padEnd(14)} ${String(worker.total).padEnd(8)} ${formatMoney(worker.cost, worker.costEstimated).padEnd(8)} ${formatDuration(worker.durationMs).padEnd(9)} ${worker.progress}%`}
                </text>
              )}
            </For>
          </box>

          <box flexDirection="column" gap={0}>
            <text fg={fg()}>
              {"AGENT DETAIL"}
            </text>
            <Show when={currentDetail()} fallback={<text fg={dim()}>Select a worker to inspect its task, tools, usage and result.</text>}>
              {(worker) => (
                <box flexDirection="column" gap={0}>
                  <text fg={fg()}>{`${worker().workerID}  ${worker().model} (${worker().provider})`}</text>
                  <text fg={dim()}>{`Task: ${worker().description}`}</text>
                  <text fg={dim()}>{`Status: ${worker().status}  Attempt ${worker().attempt}/${worker().maxRetries + 1}`}</text>
                  <text fg={dim()}>{`Input ${worker().input}  Output ${worker().output}  Total ${worker().total}  Cost ${formatMoney(worker().cost, worker().costEstimated)}`}</text>
                  <Show when={worker().error}>
                    <text fg="red">{`Error: ${worker().error}`}</text>
                  </Show>
                  <Show when={worker().result}>
                    <text fg={fg()}>{`Result: ${worker().result!.slice(0, 600)}`}</text>
                  </Show>
                  <Show when={worker().tools.length > 0}>
                    <text fg={dim()}>{`Tools: ${worker().tools.slice(-5).map((tool) => tool.tool).join(", ")}`}</text>
                  </Show>
                </box>
              )}
            </Show>
          </box>
        </box>

        <box flexDirection="column" gap={0}>
          <text fg={fg()}>
            {"LIVE ACTIVITY FEED (observable actions only — no hidden reasoning)"}
          </text>
          <For each={activity().slice(0, 40)} fallback={<text fg={dim()}>No activity recorded yet.</text>}>
            {(event) => (
              <box flexDirection="row" gap={1}>
                <text fg={dim()}>{new Date(event.timestamp).toLocaleTimeString()}</text>
                <text fg={fg()}>{`${event.workerID ?? "orchestrator"}  ${event.kind}: ${event.message}`}</text>
              </box>
            )}
          </For>
        </box>

        <box flexDirection="column" gap={0}>
          <text fg={fg()}>
            {"USAGE BY MODEL"}
          </text>
          <For each={data()!.usage.perModel.slice(0, 12)} fallback={<text fg={dim()}>No model usage yet.</text>}>
            {(entry) => (
              <text fg={fg()}>
                {`${entry.provider}/${entry.model}  requests=${entry.requests}  in=${entry.input}  out=${entry.output}  total=${entry.total}  cost=${formatMoney(entry.cost, entry.estimated)}`}
              </text>
            )}
          </For>
        </box>

        <box flexDirection="column" gap={0}>
          <text fg={fg()}>
            {"AGENT COMMUNICATIONS"}
          </text>
          <Show when={comm()} fallback={<text fg={dim()}>No communication snapshot available.</text>}>
            {(communications) => (
              <box flexDirection="column" gap={0}>
                <text fg={dim()}>
                  {`${communications().enabled ? "ENABLED" : "DISABLED"}  ${communicationStatsLine(communications().stats)}`}
                </text>
                <box flexDirection="row" gap={2}>
                  <box width={64} flexDirection="column" gap={0}>
                    <text fg={dim()}>{"ACTIVE AGENTS (sent / received)"}</text>
                    <For each={agentActivityLines(communications().stats)}>
                      {(line) => <text fg={fg()}>{line}</text>}
                    </For>

                    <text fg={dim()}>{"CHANNELS"}</text>
                    <For each={communications().channels.slice(0, 6)} fallback={<text fg={dim()}>{"No channels yet."}</text>}>
                      {(channel) => <text fg={fg()}>{channelLine(channel)}</text>}
                    </For>

                    <text fg={dim()}>{"CONVERSATIONS"}</text>
                    <For each={communications().conversations.slice(0, 5)} fallback={<text fg={dim()}>{"None."}</text>}>
                      {(conversation) => <text fg={fg()}>{conversationLine(conversation)}</text>}
                    </For>

                    <text fg={dim()}>{"COMMUNICATION GRAPH (edges from conversations)"}</text>
                    <For each={communicationGraphLines(communications().conversations)}>
                      {(line) => <text fg={fg()}>{line}</text>}
                    </For>
                  </box>

                  <box flexDirection="column" gap={0}>
                    <text fg={dim()}>{"RECENT MESSAGES (time from→to type task status body)"}</text>
                    <For each={communications().recentMessages.slice(0, 10)} fallback={<text fg={dim()}>{"No messages yet."}</text>}>
                      {(message) => <text fg={deliveryStatusColor(message.status)}>{messageLine(message)}</text>}
                    </For>

                    <text fg={dim()}>{"UNANSWERED REQUESTS"}</text>
                    <For each={communications().unansweredRequests.slice(0, 5)} fallback={<text fg={dim()}>{"None."}</text>}>
                      {(message) => <text fg={messageTypeColor(message.type)}>{messageLine(message)}</text>}
                    </For>

                    <text fg={dim()}>{"DISAGREEMENTS"}</text>
                    <For each={communications().disagreements.slice(0, 5)} fallback={<text fg={dim()}>{"None."}</text>}>
                      {(disagreement) => <text fg={fg()}>{disagreementLine(disagreement)}</text>}
                    </For>

                    <text fg={dim()}>{"SHARED FINDINGS"}</text>
                    <For each={communications().findings.slice(0, 5)} fallback={<text fg={dim()}>{"None."}</text>}>
                      {(finding) => <text fg={fg()}>{findingLine(finding)}</text>}
                    </For>

                    <text fg={dim()}>{"FILE COORDINATION EVENTS"}</text>
                    <For each={communications().fileEvents.slice(0, 5)} fallback={<text fg={dim()}>{"None."}</text>}>
                      {(event) => <text fg={fg()}>{fileEventLine(event)}</text>}
                    </For>
                  </box>
                </box>
              </box>
            )}
          </Show>
        </box>
      </Show>
    </box>
  )
}

export default Plugin.define({
  id: "phantom.dashboard",
  setup(context) {
    const unregister = context.ui.router.register({
      name: "phantom.dashboard",
      // The router passes slash-command route data to `render` as `input.data`.
      // `/phantom <id>` therefore becomes a reactive `routeWorkerID` prop that
      // selects and loads that worker's detail in the dashboard.
      render: (input) => (
        <Dashboard
          routeWorkerID={typeof input.data?.workerID === "string" ? input.data.workerID : undefined}
        />
      ),
    })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "phantom.dashboard.open",
          title: "Phantom Orchestrator: unified agent dashboard",
          group: "Phantom",
          palette: true,
          slash: { name: "phantom", aliases: ["orchestrator", "agents"], arguments: true },
          run: (input?: string) => {
            context.ui.router.navigate({ type: "plugin", name: "phantom.dashboard", data: input ? { workerID: input } : undefined })
          },
        },
      ],
      bindings: ["phantom.dashboard.open"],
    }))

    const unregisterSlot = context.ui.slot({
      append: "home.footer.status",
      render: () => {
        const [active, setActive] = createSignal(0)
        onMount(() => {
          const refresh = async () => {
            try {
              const snapshot = (await context.client.rpc(Phantom).snapshot({})) as unknown as DashboardSnapshot
              // The orchestrator itself is counted in snapshot.activeAgents; clamp
              // so a zero/absent orchestrator can never show a negative footer.
              setActive(Math.max(0, snapshot.overview.activeAgents - 1))
            } catch {
              setActive(0)
            }
          }
          void refresh()
          const timer = setInterval(() => void refresh(), 3000)
          onCleanup(() => clearInterval(timer))
        })
        return <text fg={context.theme.text.muted ?? context.theme.text.base}>{`PHANTOM:${active()}`}</text>
      },
    })

    return () => {
      unregister()
      unregisterSlot()
    }
  },
})
