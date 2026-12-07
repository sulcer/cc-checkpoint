import type { On, SessionMessage } from 'claude-code'

import * as texts from '../hooks/texts.ts'

// The checkpoint tool is a plain tool the mod adds through tool.list. $.tool.call's input type names only built-in
// tools and the MCP tools the engine laid types for, so the call is cast; the engine routes it by its real name.
export const checkpointCall = (next: string) => ({ tool: texts.TOOL_NAME, next }) as never

export const PATH = '/w/.checkpoint-tracker.md'
export const LEDGER = '/w/.checkpoint-ledger.md'
export const BOARD = '/w/.checkpoint-board.json'
export const EXCLUDE = '/w/.git/info/exclude'

export type World = {
  tokens: number
  // The engine's compaction window (usage's breakdown `rawMaxTokens`).
  compactWindow: number
  files: Record<string, string>
  mtimes: Record<string, number>
  // Each write moves a file's version; a write with `ifVersion` lands only on the version that stands.
  versions: Record<string, number>
  // Paths whose read fails, and a hook on each read once it is made (another session writing meanwhile).
  unreadable: string[]
  afterRead: (path: string) => void
  // The engine skips every compaction with this reason.
  compactSkip: string | null
  submitted: string[]
  instructions: (string | undefined)[]
  startedAt: number
  // A turn runs: the engine refuses a mod's compaction.
  busy: boolean
  // As in the engine, a slash command a mod runs settles once it has run: the test runs it, then releases it.
  // Released without running it, it is a /compact that never reached the hooks.
  held: (() => void)[]
}

export function world(overrides: Partial<World> = {}): World {
  return {
    tokens: 10_000,
    compactWindow: 400_000,
    files: {},
    mtimes: {},
    versions: {},
    unreadable: [],
    afterRead: () => undefined,
    compactSkip: null,
    submitted: [],
    instructions: [],
    startedAt: 0,
    busy: false,
    held: [],
    ...overrides,
  }
}

// The engine beneath the mod: a git worktree at /w, files in memory, a 1M model that compacts at `compactWindow`.
export function engine(on: On, w: World): void {
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('process.run', (_$, e) => {
    const args = e.argv.join(' ')
    const stdout = args.includes('--show-toplevel') ? '/w\n' : args.includes('--git-common-dir') ? '/w/.git\n' : ''
    return {
      value: { exitCode: stdout === '' ? 1 : 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    }
  })
  on('fs.read', (_$, e) => {
    const text = w.files[e.path]
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    if (w.unreadable.includes(e.path)) throw new Error(`EACCES ${e.path}`)
    w.afterRead(e.path)
    return { value: text }
  })
  on('fs.write', (_$, e) => {
    const version = w.versions[e.path] ?? (w.files[e.path] === undefined ? 0 : 1)
    if (e.ifVersion !== undefined && e.ifVersion !== version) return { value: { isSet: false, version } }
    w.files[e.path] = e.text
    w.versions[e.path] = version + 1
    return { value: e.ifVersion === undefined ? undefined : { isSet: true, version: version + 1 } }
  })
  on('fs.stat', (_$, e) => {
    const text = w.files[e.path]
    if (text === undefined) throw new Error(`ENOENT ${e.path}`)
    const version = w.versions[e.path] ?? 1
    return { value: { kind: 'file', size: text.length, mtimeMs: w.mtimes[e.path] ?? 0, isLink: false, version } }
  })
  on('session.usage', (_$, e) => {
    const breakdown = e.breakdown === undefined ? {} : { breakdown: { rawMaxTokens: w.compactWindow } }
    return {
      value: { startedAt: w.startedAt, context: { tokens: w.tokens, window: 1_000_000, ...breakdown }, rateLimits: [] },
    } as never
  })
  on('env.get', () => ({ value: '/home' }))
  on('session.id', () => ({ value: 's1' }))
  on('ui.log', () => ({ value: undefined }))
  on('command.run', (_$, e) => {
    w.submitted.push(`/${e.command} ${e.args}`)
    return new Promise((resolve) => w.held.push(() => resolve({})))
  })
  on('prompt.submit', (_$, e) => {
    w.submitted.push(e.text)
    return { text: e.text }
  })
  on('session.compact', (_$, e) => {
    if (w.busy) throw new Error('a turn is running')
    if (w.compactSkip !== null) return { skip: w.compactSkip }
    w.instructions.push(e.instructions)
    return {
      messages: [
        { role: 'user', text: 'SUMMARY', toolUses: [] },
        { role: 'assistant', text: 'kept', toolUses: [] },
      ],
      tokensBefore: w.tokens,
      tokensAfter: 40_000,
    }
  })
  on('tool.call', () => ({ result: {} }))
  on('turn.complete', () => ({ text: '' }))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
}

// What a reload of the mod's code finds: a fresh module, beside the values an earlier load kept in `$.state`.
// A write on a kept value moves its version, and misses when `ifVersion` names another. `writtenSince`: the kept
// values the earlier load wrote again after this load read them. `replaced`: a later load claimed the session
// after this one, so this load's claim, written on the version it knew, misses.
export function reloaded(
  on: On,
  kept: Record<string, unknown>,
  { writtenSince = [], replaced = false }: { writtenSince?: readonly string[]; replaced?: boolean } = {},
): void {
  const versions: Record<string, number> = Object.fromEntries(Object.keys(kept).map((key) => [key, 1]))
  on('state.get', (_$, e, next) => {
    const { plugin, key } = e as { plugin: string; key: string }
    if (plugin !== 'checkpoint' || !(key in kept)) return next(e)
    const read = { value: { value: kept[key], version: versions[key] } } as never
    for (const written of writtenSince) versions[written] = (versions[written] ?? 0) + 1
    return read
  })
  on('state.set', (_$, e, next) => {
    const { plugin, key, value, ifVersion } = e as { plugin: string; key: string; value: unknown; ifVersion?: number }
    if (plugin !== 'checkpoint') return next(e)
    if (replaced && key === 'generation' && ifVersion !== undefined) {
      return { value: { isSet: false, version: ifVersion + 1 } } as never
    }
    const version = versions[key]
    if (version === undefined) return next(e)
    if (ifVersion !== undefined && ifVersion !== version) return { value: { isSet: false, version } } as never
    kept[key] = value
    versions[key] = version + 1
    return { value: { isSet: true, version: version + 1 } } as never
  })
}

export const HISTORY: SessionMessage[] = [{ role: 'user', text: 'hi', toolUses: [] }]
export const START = { cwd: '/w', surface: 'desktop', isInteractive: true } as const
export const TURN = { answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' } as const

export const COMPOSE = { model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: [] } as const
export const EARLIER = Date.UTC(2026, 10, 11, 15, 40)
