/** Extracts observable final results from OpenCode session messages. */

export interface AssistantMessageLike {
  type?: string
  finish?: string
  error?: { message?: string } | unknown
  content?: Array<{ type?: string; text?: string; input?: unknown }>
}

export interface AggregatedResult {
  text?: string
  error?: string
  toolCalls: number
}

export function aggregateMessages(messages: readonly AssistantMessageLike[]): AggregatedResult {
  const assistants = messages.filter((message) => message.type === "assistant")
  if (assistants.length === 0) return { toolCalls: 0 }
  const last = assistants[assistants.length - 1]
  const toolCalls = assistants.reduce(
    (sum, message) => sum + (message.content ?? []).filter((part) => part.type === "tool").length,
    0,
  )
  const text = (last.content ?? [])
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text!.trim())
    .filter((value) => value.length > 0)
    .join("\n\n")
  if (last.error) {
    const error = last.error as { message?: string }
    return { text: text || undefined, error: error.message ?? String(last.error), toolCalls }
  }
  return { text: text || undefined, toolCalls }
}

export function aggregateResults(results: Array<{ workerID: string; text?: string; error?: string }>): string {
  const lines: string[] = []
  for (const result of results) {
    lines.push(`### ${result.workerID}`)
    lines.push(result.error ? `ERROR: ${result.error}` : result.text ?? "(no text result)")
    lines.push("")
  }
  return lines.join("\n").trim()
}
