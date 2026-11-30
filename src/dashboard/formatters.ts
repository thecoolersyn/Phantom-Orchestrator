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
    case "completed":
      return "Completed"
    case "failed":
      return "Failed"
    case "cancelled":
      return "Cancelled"
  }
}
