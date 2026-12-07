// The board: PR, CI and child state as JSON, apart from the tracker, so a long PR head never crowds out the plan.

// Checked on each write; read back up to twice this, so one write over it is not cut yet.
export const BOARD_CHARS = 6_000
export const BOARD_READ_CHARS = 12_000

const STALE_MS = 24 * 60 * 60 * 1000
const KINDS = ['pr', 'ci', 'child', 'other']
const REQUIRED = ['id', 'kind', 'what', 'state', 'updated']
const KEYS = new Set([...REQUIRED, 'link', 'waitingOn'])
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/
const NOT_JSON = 'it is not valid JSON'
const NOT_ITEMS = 'it must be one object, {"items": [...]}'

export type BoardRead = { text: string; chars: number; cut: boolean; stale: string[] }

type Row = Record<string, unknown>

function rowsOf(content: string): Row[] | string {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return NOT_JSON
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return NOT_ITEMS
  const { items, ...rest } = parsed as Row
  if (!Array.isArray(items) || Object.keys(rest).length > 0) return NOT_ITEMS
  return items.map((item) => (typeof item === 'object' && item !== null && !Array.isArray(item) ? (item as Row) : {}))
}

function rowProblems(row: Row, at: number, ids: Set<string>): string[] {
  const name = `row ${at + 1}`
  const found: string[] = []
  for (const key of REQUIRED) {
    const value = row[key]
    if (value === undefined) found.push(`${name}: ${key} is missing`)
    else if (typeof value !== 'string' || value.trim() === '') found.push(`${name}: ${key} must be a non-empty string`)
  }
  if (typeof row.kind === 'string' && row.kind !== '' && !KINDS.includes(row.kind)) found.push(`${name}: kind must be pr, ci, child or other`)
  for (const key of Object.keys(row)) if (!KEYS.has(key)) found.push(`${name}: unknown key "${key}"`)
  for (const key of ['link', 'waitingOn']) {
    if (row[key] !== undefined && typeof row[key] !== 'string') found.push(`${name}: ${key} must be a string`)
  }
  if (typeof row.updated === 'string' && row.updated !== '' && !ISO_TIME.test(row.updated)) {
    found.push(`${name}: updated is not an ISO time`)
  }
  if (typeof row.id === 'string' && row.id !== '') {
    if (ids.has(row.id)) found.push(`${name}: id "${row.id}" is on another row`)
    ids.add(row.id)
  }
  return found
}

export function problems(content: string): string[] {
  const size =
    content.length > BOARD_CHARS
      ? [`it is ${content.length.toLocaleString('en-US')} characters, over ${BOARD_CHARS.toLocaleString('en-US')}: drop the rows whose work is done`]
      : []
  const rows = rowsOf(content)
  if (typeof rows === 'string') return [...size, rows]
  const ids = new Set<string>()
  return [...size, ...rows.flatMap((row, at) => rowProblems(row, at, ids))]
}

const updatedOf = (row: Row): number => (typeof row.updated === 'string' ? Date.parse(row.updated) : Number.NaN)

export function fitBoard(content: string, nowMs: number): BoardRead {
  const rows = rowsOf(content)
  const chars = content.length
  if (typeof rows === 'string') {
    if (chars <= BOARD_READ_CHARS) return { text: content, chars, cut: false, stale: [] }
    return { text: `${content.slice(0, BOARD_READ_CHARS)}\n[checkpoint: cut at ${BOARD_READ_CHARS.toLocaleString('en-US')} characters]`, chars, cut: true, stale: [] }
  }
  const stale = rows.filter((row) => nowMs - updatedOf(row) > STALE_MS).map((row) => String(row.id))
  if (chars <= BOARD_READ_CHARS) return { text: content, chars, cut: false, stale }
  const order = rows.map((_, at) => at).sort((a, b) => (updatedOf(rows[b] ?? {}) || 0) - (updatedOf(rows[a] ?? {}) || 0))
  const render = (keep: Set<number>) => {
    const kept = rows.filter((_, at) => keep.has(at))
    return `${JSON.stringify({ items: kept }, null, 2)}\n[checkpoint: left out the ${rows.length - kept.length} oldest rows of ${rows.length}]`
  }
  const keep = new Set<number>()
  for (const at of order) {
    keep.add(at)
    if (render(keep).length > BOARD_READ_CHARS) {
      keep.delete(at)
      break
    }
  }
  return { text: render(keep), chars, cut: true, stale }
}
