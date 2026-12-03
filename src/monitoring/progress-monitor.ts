import type { WorkerStatus } from "../core/types.js"

const BASE_PROGRESS: Record<WorkerStatus, number> = {
  queued: 0,
  initializing: 10,
  running: 35,
  "waiting-for-tool": 55,
  "waiting-for-orchestrator": 70,
  completed: 100,
  failed: 100,
  cancelled: 100,
  paused: 0,
}

export class ProgressMonitor {
  progress(status: WorkerStatus, toolCalls: number, hasResult: boolean): number {
    if (status === "completed") return 100
    if (status === "running" || status === "waiting-for-tool") {
      return Math.min(95, BASE_PROGRESS[status] + Math.min(toolCalls, 10) * 5 + (hasResult ? 10 : 0))
    }
    return BASE_PROGRESS[status]
  }

  overall(values: number[]): number {
    if (values.length === 0) return 0
    return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length)
  }

  isTerminal(status: WorkerStatus): boolean {
    return status === "completed" || status === "failed" || status === "cancelled"
  }
}
