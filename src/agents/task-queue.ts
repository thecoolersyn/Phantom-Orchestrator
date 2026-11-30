/** Dependency-aware scheduling for queued workers. */

export interface QueueItem {
  workerID: string
  dependsOn: string[]
}

export class TaskQueue {
  private items: QueueItem[] = []

  add(item: QueueItem): void {
    if (!this.items.some((entry) => entry.workerID === item.workerID)) this.items.push(item)
  }

  remove(workerID: string): void {
    this.items = this.items.filter((item) => item.workerID !== workerID)
  }

  has(workerID: string): boolean {
    return this.items.some((item) => item.workerID === workerID)
  }

  /**
   * Items whose dependencies are satisfied. Only successfully completed
   * dependencies count: failed/cancelled tasks must never unblock a dependent.
   */
  ready(completed: Set<string>): QueueItem[] {
    return this.items.filter((item) => item.dependsOn.every((id) => completed.has(id)))
  }

  /** Detect dependency cycles before accepting a task. */
  wouldCycle(workerID: string, dependsOn: string[], existing: Map<string, QueueItem>): boolean {
    const stack = [...dependsOn]
    const seen = new Set<string>()
    while (stack.length > 0) {
      const id = stack.pop()!
      if (id === workerID) return true
      if (seen.has(id)) continue
      seen.add(id)
      const item = existing.get(id) ?? this.items.find((entry) => entry.workerID === id)
      if (item) stack.push(...item.dependsOn)
    }
    return false
  }

  size(): number {
    return this.items.length
  }
}
