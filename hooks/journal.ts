// One line per main-loop compaction, to judge the mod by: what triggered it, the size before and after,
// whether the tracker went back in and how long it was (whether it had to be trimmed), and whether it landed
// inside a running turn.

export const JOURNAL_FILE = '.claude/checkpoint-log.jsonl'
export const JOURNAL_MAX_LINES = 5_000

export type Entry = {
  at: string
  session: string | null
  cwd: string
  trigger: string
  cause: string | null
  beforeTokens: number | null
  afterTokens: number | null
  stood: boolean
  injected: boolean
  midTurn: boolean
  trackerChars: number | null
  trackerCut: boolean
  boardChars: number | null
  boardCut: boolean
  trimmedChars?: number
}

export function appended(current: string, entry: Entry): string {
  const lines = [...current.split('\n').filter((line) => line !== ''), JSON.stringify(entry)]
  return `${lines.slice(-JOURNAL_MAX_LINES).join('\n')}\n`
}
