// Where the tracker and the ledger live: the git worktree's root (else the session's directory), as dotfiles that
// the repository's local exclude list keeps out of git. One each per worktree, so they outlive /clear and new sessions.

export const TRACKER_FILE = '.checkpoint-tracker.md'
export const LEDGER_FILE = '.checkpoint-ledger.md'
export const BOARD_FILE = '.checkpoint-board.json'
const EXCLUDE_LINES = [`/${TRACKER_FILE}`, `/${LEDGER_FILE}`, `/${BOARD_FILE}`]

type Run = (
  argv: readonly string[],
  init?: { cwd?: string; timeoutMs?: number },
) => Promise<{ exitCode: number; stdout: string }>

export type TrackerPlace = { path: string; ledger: string; board: string; exclude: string | null }

async function git(run: Run, cwd: string, args: readonly string[]): Promise<string | null> {
  const ran = await run(['git', ...args], { cwd, timeoutMs: 5_000 }).catch(() => null)
  if (ran === null || ran.exitCode !== 0) return null
  const out = ran.stdout.trim()
  return out === '' ? null : out
}

export async function locate(run: Run, cwd: string): Promise<TrackerPlace> {
  const root = (await git(run, cwd, ['rev-parse', '--show-toplevel'])) ?? cwd
  const common = await git(run, cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  return {
    path: `${root}/${TRACKER_FILE}`,
    ledger: `${root}/${LEDGER_FILE}`,
    board: `${root}/${BOARD_FILE}`,
    exclude: common === null ? null : `${common}/info/exclude`,
  }
}

// The first line under the tracker's Goal heading, cut to one line's length; null without one.
export function goalOf(content: string): string | null {
  const lines = content.split('\n').map((line) => line.trim())
  const at = lines.findIndex((line) => /^#+\s*goal\b/i.test(line))
  if (at === -1) return null
  const line = lines.slice(at + 1).find((text) => text !== '')
  if (line === undefined || line.startsWith('#')) return null
  return line.length > 160 ? `${line.slice(0, 157)}...` : line
}

// When a file was written, as a stable minute in UTC (it goes in the system prompt).
export function minuteOf(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

// The exclude file's text with the tracker's, the ledger's and the board's lines added, or null when it has them all.
export function excluded(current: string): string | null {
  const present = new Set(current.split('\n').map((line) => line.trim()))
  const missing = EXCLUDE_LINES.filter((line) => !present.has(line))
  if (missing.length === 0) return null
  const lead = current === '' || current.endsWith('\n') ? current : `${current}\n`
  return `${lead}${missing.map((line) => `${line}\n`).join('')}`
}

export type Section = { heading: string | null; body: string[] }

// The tracker cut at its markdown headings; what comes before the first heading has none.
export function sections(content: string): Section[] {
  const parts: Section[] = []
  let current: Section = { heading: null, body: [] }
  for (const line of content.split('\n')) {
    if (/^#{1,6}\s/.test(line)) {
      if (current.heading !== null || current.body.length > 0) parts.push(current)
      current = { heading: line, body: [] }
    } else {
      current.body.push(line)
    }
  }
  parts.push(current)
  return parts
}

// The sections that steer the next step: kept whole however long the tracker is.
const STEERING = /^(goal|decisions|next|running children|dead ends)\b/i
const HISTORY = /^where i am\b/i

function titleOf(heading: string | null): string {
  return heading?.replace(/^#+\s*/, '').trim() ?? ''
}

function render(parts: readonly Section[]): string {
  return parts.map((part) => [...(part.heading === null ? [] : [part.heading]), ...part.body].join('\n')).join('\n')
}

// The tracker within `max` characters: every heading kept, the steering sections whole, and the history ("Where I
// am", then any other section) trimmed from its oldest lines, which a marker counts. `cut`: anything was dropped.
export function fit(content: string, max: number): { text: string; cut: boolean } {
  if (content.length <= max) return { text: content, cut: false }
  const parts = sections(content)
  const trimmable = parts
    .filter((part) => part.heading !== null && !STEERING.test(titleOf(part.heading)))
    .sort((a, b) => Number(HISTORY.test(titleOf(b.heading))) - Number(HISTORY.test(titleOf(a.heading))))
  for (const part of trimmable) {
    const body = part.body
    for (let dropped = 1; dropped <= body.length && render(parts).length > max; dropped += 1) {
      part.body = [`[trimmed ${dropped} lines of history: see git and PRs]`, ...body.slice(dropped)]
    }
    if (render(parts).length <= max) break
  }
  const text = render(parts)
  // Steering sections alone past twice the limit: a runaway file, cut rather than flood the context.
  if (text.length > max * 2) return { text: `${text.slice(0, max * 2)}\n[... cut at ${max * 2} characters]`, cut: true }
  return { text, cut: true }
}
