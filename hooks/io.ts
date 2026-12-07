// What the mod reads and writes through the engine: the calls it makes on `$`, the tracker read back, the pointer at
// an earlier tracker, the journal and the repository's exclude list.

import type { Hook, SessionCompactResult, StateSetResult } from 'claude-code'

import { type BoardRead, fitBoard } from './board.ts'
import { appended, type Entry, JOURNAL_FILE } from './journal.ts'
import type { Policy } from './policy.ts'
import * as texts from './texts.ts'
import { excluded, fit, goalOf, minuteOf } from './tracker.ts'

type Dollar = Parameters<Hook<'session.start'>>[0]

// The calls the mod makes on one hook's `$`, kept for the calls made outside a hook's own dispatch (the compaction a
// timer starts after a turn).
export type Io = {
  tokens: () => Promise<number | null>
  window: () => Promise<number | null>
  compact: (instructions: string) => Promise<SessionCompactResult>
  submit: (text: string) => Promise<unknown>
  command: (name: string, args: string) => Promise<unknown>
  append: (text: string) => Promise<unknown>
  read: (path: string) => Promise<string>
  write: (path: string, text: string) => Promise<void>
  writeAt: (path: string, text: string, version: number) => Promise<boolean>
  version: (path: string) => Promise<number | null>
  save: (policy: Policy) => Promise<unknown>
  // Writes this load's claim on the session; with `ifVersion`, only while no other load wrote one since.
  claim: (ifVersion?: number) => Promise<StateSetResult>
  // Writes the owed continuation; with `ifVersion`, only while no other load wrote it since.
  keepOwed: (text: string | null, ifVersion?: number) => Promise<StateSetResult>
  log: (text: string) => void
  after: (ms: number, run: () => void) => void
  sessionId: () => Promise<string | null>
  home: () => Promise<string | null>
  now: () => Promise<number>
  // When this session's last model call ended, kept in the mod's store so a new process (a resume) knows it too.
  lastCall: () => Promise<number | null>
  setLastCall: (ms: number) => Promise<void>
  cwd: string
}

const LAST_CALLS_KEPT = 50
const JOURNAL_ATTEMPTS = 3

// A reload cuts the old load's kept `$` off from the engine, while a hook the old load was running (a compaction it
// began) goes on with its own `$` until it returns: that hook connects anew.
export function connect($: Dollar, cwd: string, generation: string): Io {
  return {
    tokens: () => $.session.usage().then((usage) => usage.context.tokens ?? null, () => null),
    window: () =>
      $.session
        .usage({ breakdown: 'summary' })
        .then((usage) => usage.context.breakdown?.rawMaxTokens ?? usage.context.window ?? null, () => null),
    compact: (instructions) => $.session.compact({ instructions }),
    submit: (text) => $.prompt.submit({ text }),
    command: (name, args) => $.command.run({ command: name, args }),
    append: (text) => $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } }),
    read: (path) => $.fs.read(path),
    write: (path, text) => $.fs.write(path, text),
    writeAt: (path, text, version) => $.fs.write(path, text, { ifVersion: version }).then((written) => written.isSet),
    version: (path) =>
      $.fs.stat(path).then(
        (stat) => stat.version ?? null,
        () => 0,
      ),
    save: (value) => $.state.set({ plugin: 'checkpoint', key: 'policy' }, value),
    claim: (ifVersion) =>
      $.state.set({ plugin: 'checkpoint', key: 'generation' }, generation, ifVersion === undefined ? {} : { ifVersion }),
    keepOwed: (text, ifVersion) =>
      $.state.set({ plugin: 'checkpoint', key: 'continuation' }, text, ifVersion === undefined ? {} : { ifVersion }),
    log: (text) => void $.ui.log(text),
    after: (ms, run) => void $.clock.after(ms, run),
    sessionId: () => $.session.id().then((id) => id, () => null),
    home: () => $.env.get('HOME').then((home) => home ?? null, () => null),
    now: () => $.clock.now().catch(() => Date.now()),
    lastCall: async () => {
      const id = await $.session.id().catch(() => null)
      const calls = (await $.store.get('lastCall').catch(() => undefined)) as Record<string, number> | undefined
      return id === null ? null : (calls?.[id] ?? null)
    },
    setLastCall: async (ms) => {
      const id = await $.session.id().catch(() => null)
      if (id === null) return
      const calls = ((await $.store.get('lastCall').catch(() => undefined)) ?? {}) as Record<string, number>
      const newest = Object.entries({ ...calls, [id]: ms })
        .sort(([, a], [, b]) => b - a)
        .slice(0, LAST_CALLS_KEPT)
      await $.store.set('lastCall', Object.fromEntries(newest)).catch(() => undefined)
    },
    cwd,
  }
}

// What any load recorded last in `$.state`: the policy (null: none written, or unreadable), and the continuation
// owed with the version it stands at (null: unreadable).
export async function recorded(
  $: Dollar,
): Promise<{ policy: Policy | null; owed: { text: string | null; version: number } | null }> {
  const [held, earned] = await Promise.all([
    $.state.get({ plugin: 'checkpoint', key: 'policy' }).catch(() => null),
    $.state.get({ plugin: 'checkpoint', key: 'continuation' }).catch(() => null),
  ])
  return {
    policy: held?.value ?? null,
    owed: earned === null ? null : { text: earned.value ?? null, version: earned.version },
  }
}

// The tracker as read back after a compaction is fit to this, so a runaway file cannot flood the context.
const TRACKER_MAX_CHARS = 12_000

export type TrackerRead = { text: string; chars: number; cut: boolean }

export async function readTracker(read: Io['read'], path: string): Promise<TrackerRead | null> {
  const content = (await read(path).catch(() => null))?.trim() ?? ''
  if (content === '') return null
  return { ...fit(content, TRACKER_MAX_CHARS), chars: content.length }
}

// Never cut: the person's own words, which the summary loses most often.
async function readLedger(read: Io['read'], path: string): Promise<string | null> {
  const content = await read(path).catch(() => null)
  return content === null || content.trim() === '' ? null : content.trim()
}

async function readBoard(read: Io['read'], path: string, nowMs: number): Promise<BoardRead | null> {
  const content = (await read(path).catch(() => null))?.trim() ?? ''
  return content === '' ? null : fitBoard(content, nowMs)
}

// What goes back after a compaction, in order: the ledger and the board when there are, around the tracker with the line.
export async function restored(
  read: Io['read'],
  paths: { tracker: string; ledger: string; board: string },
  line: string,
  nowMs: number,
): Promise<{ messages: string[]; tracker: TrackerRead | null; board: BoardRead | null }> {
  const [ledger, tracker, board] = await Promise.all([
    readLedger(read, paths.ledger),
    readTracker(read, paths.tracker),
    readBoard(read, paths.board, nowMs),
  ])
  const first = ledger === null ? [] : [texts.ledgerMessage(paths.ledger, ledger)]
  const last = board === null ? [] : [texts.boardMessage(paths.board, board.text, board.stale)]
  return { messages: [...first, texts.trackerMessage(paths.tracker, tracker?.text ?? null, line), ...last], tracker, board }
}

// A ledger another session wrote after this one began (a host handing the thread to a new session): put in once,
// as an appended row, which keeps the prompt cache. `ledgerSeen` keeps a reload of the mod from putting it in again.
export async function ledgerSince($: Dollar, io: Io, path: string, startedAt: number | null): Promise<void> {
  const stat = await $.fs.stat(path).catch(() => null)
  if (stat === null || stat.kind !== 'file' || startedAt === null || stat.mtimeMs <= startedAt) return
  const seen = await $.state.get({ plugin: 'checkpoint', key: 'ledgerSeen' }).catch(() => null)
  if ((seen?.value ?? Number.NEGATIVE_INFINITY) >= stat.mtimeMs) return
  const content = await readLedger(io.read, path)
  if (content === null) return
  await io.append(texts.ledgerMessage(path, content)).catch(() => null)
  await $.state.set({ plugin: 'checkpoint', key: 'ledgerSeen' }, stat.mtimeMs).catch(() => null)
}

// The section that points a session at a tracker written before it began (`before`); the session's own gets none.
export async function pointer(
  io: Io,
  stat: { kind: string; mtimeMs: number } | null,
  path: string,
  before: number | null,
): Promise<string | null> {
  if (stat === null || stat.kind !== 'file' || before === null || stat.mtimeMs >= before) return null
  const content = await readTracker(io.read, path)
  return content === null ? null : texts.earlier(path, minuteOf(stat.mtimeMs), goalOf(content.text))
}

export async function journal(io: Io, entry: Omit<Entry, 'at' | 'session' | 'cwd'>): Promise<void> {
  const home = await io.home()
  if (home === null) return
  const path = `${home}/${JOURNAL_FILE}`
  const line: Entry = { at: new Date().toISOString(), session: await io.sessionId(), cwd: io.cwd, ...entry }
  // Conditional, as sessions in other worktrees journal to the same file: a write that misses reads it again.
  for (let attempt = 0; attempt < JOURNAL_ATTEMPTS; attempt++) {
    const version = await io.version(path)
    const current = await io.read(path).catch(() => '')
    if (version === null) return void (await io.write(path, appended(current, line)).catch(() => undefined))
    if (await io.writeAt(path, appended(current, line), version).catch(() => true)) return
  }
}

// After a reload or a resume, a ledger this session wrote is not put in again as if another session had.
export async function ledgerWritten($: Dollar, path: string): Promise<void> {
  const stat = await $.fs.stat(path).catch(() => null)
  if (stat === null || stat.kind !== 'file') return
  const seen = await $.state.get({ plugin: 'checkpoint', key: 'ledgerSeen' }).catch(() => null)
  if ((seen?.value ?? Number.NEGATIVE_INFINITY) >= stat.mtimeMs) return
  await $.state.set({ plugin: 'checkpoint', key: 'ledgerSeen' }, stat.mtimeMs).catch(() => null)
}

export async function ensureExcluded(io: Io, excludePath: string): Promise<void> {
  const current = await io.read(excludePath).catch(() => '')
  const updated = excluded(current)
  if (updated !== null) await io.write(excludePath, updated).catch(() => undefined)
}
