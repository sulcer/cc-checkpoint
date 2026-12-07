// A mod changes past messages only by answering a compaction itself: an unchanged message keeps its handle, and the cache.

import type { SessionMessage, ToolResultSummary } from 'claude-code'

// keepTurns: the newest turns left whole. minChars: a result this short is kept. headChars: what a trimmed one keeps.
export type TrimOptions = { keepTurns: number; minChars: number; headChars: number }

export const TRIM: TrimOptions = { keepTurns: 2, minChars: 2_000, headChars: 300 }

export type TrimPlan = { messages: SessionMessage[]; results: number; trimmedChars: number }

const STUB_MARK = '[checkpoint: trimmed this old '

export function stub(head: string, tool: string, chars: number): string {
  return `${head}\n${STUB_MARK}${tool} result from ${chars.toLocaleString('en-US')} characters to its first ${head.length.toLocaleString('en-US')}. Run it again if you need the rest.]`
}

// The rows a slash command leaves (each trim's /compact among them) are no prompt: counted, they would age real turns.
const COMMAND_ECHO = /^\s*<(local-command-caveat|command-name|local-command-stdout|local-command-stderr)>/

// A turn opens with a prompt: a user message with text and no tool results.
function opensTurn(message: SessionMessage): boolean {
  return message.role === 'user' && message.text !== '' && (message.toolResults ?? []).length === 0 && !COMMAND_ECHO.test(message.text)
}

export function planTrim(messages: readonly SessionMessage[], options: TrimOptions): TrimPlan {
  const opens = messages.flatMap((message, at) => (opensTurn(message) ? [at] : []))
  const keptFrom = opens.length > options.keepTurns ? (opens[opens.length - options.keepTurns] ?? 0) : 0
  const tools = new Map(messages.flatMap((message) => message.toolUses.map((use) => [use.tool_use_id, use.tool] as const)))
  let results = 0
  let trimmedChars = 0
  const out = messages.map((message, at) => {
    const found = message.toolResults ?? []
    if (at >= keptFrom || message.role !== 'user' || found.length === 0) return message
    const cut = (result: ToolResultSummary): ToolResultSummary | null => {
      if (result.isError || result.text.length < options.minChars || result.text.includes(STUB_MARK)) return null
      const text = stub(result.text.slice(0, options.headChars), tools.get(result.tool_use_id) ?? 'tool', result.text.length)
      return { tool_use_id: result.tool_use_id, text, isError: false }
    }
    const rebuilt = found.map((result) => cut(result))
    if (rebuilt.every((result) => result === null)) return message
    const toolResults = found.map((result, i) => {
      const short = rebuilt[i]
      if (short === null || short === undefined) return result
      results += 1
      trimmedChars += result.text.length - short.text.length
      return short
    })
    return { role: message.role, text: message.text, toolUses: [], toolResults }
  })
  return { messages: out, results, trimmedChars }
}
