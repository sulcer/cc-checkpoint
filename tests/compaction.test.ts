import { expect, mock, test } from 'claude-code/testing'

import { JOURNAL_MAX_LINES } from '../hooks/journal.ts'
import * as texts from '../hooks/texts.ts'
import { checkpointCall, PATH, world, engine, HISTORY, START } from './engine.ts'

test('a compaction without a tracker still gives the line to open the reply with', async ($, on) => {
  engine(on, world({ tokens: 300_000 }))
  await $.session.start(START)

  const compacted = await $.session.compact({ trigger: 'manual', messages: HISTORY })

  expect(compacted.messages?.[1]).toEqual({
    role: 'user',
    text: texts.trackerMessage(PATH, null, texts.compactedLine(75, 10, 'manual')),
    toolUses: [],
  })
})

test('an engine compaction puts the tracker back after the summary', async ($, on) => {
  engine(on, world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' } }))
  await $.session.start(START)

  const compacted = await $.session.compact({ trigger: 'auto', messages: HISTORY })

  expect(compacted).toEqual({
    tokensBefore: 300_000,
    tokensAfter: 40_000,
    messages: [
      { role: 'user', text: 'SUMMARY', toolUses: [] },
      { role: 'user', text: texts.trackerMessage(PATH, '# Goal\nship it', texts.compactedLine(75, 10, 'auto')), toolUses: [] },
      { role: 'assistant', text: 'kept', toolUses: [] },
    ],
  })
})

test("an engine compaction's summarizer is told about the tracker", async ($, on) => {
  const w = world({ tokens: 300_000 })
  engine(on, w)
  await $.session.start(START)

  await $.session.compact({ trigger: 'manual', instructions: 'focus on tests', messages: HISTORY })

  expect(w.instructions).toEqual([`focus on tests\n${texts.instructions(PATH, null)}`])
})

test("Claude Code's idle summary is refused: only the mod decides when to compact", async ($, on) => {
  engine(on, world({ tokens: 300_000, files: { [PATH]: '# Goal' } }))
  await $.session.start(START)

  const compacted = await $.session.compact({ trigger: 'precompute', messages: HISTORY })

  expect(compacted).toEqual({ skip: texts.PRECOMPUTE_SKIP })
})

test("a subagent's idle summary is left to the engine", async ($, on) => {
  engine(on, world({ tokens: 300_000, files: { [PATH]: '# Goal' } }))
  await $.session.start(START)

  const compacted = await $.session.compact({ trigger: 'precompute', agentId: 'a1', messages: HISTORY })

  expect(compacted).toEqual({
    messages: [
      { role: 'user', text: 'SUMMARY', toolUses: [] },
      { role: 'assistant', text: 'kept', toolUses: [] },
    ],
    tokensBefore: 300_000,
    tokensAfter: 40_000,
  })
})

test('every compaction is journaled', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal' } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.session.compact({ trigger: 'auto', messages: HISTORY })
  await clock.settle()

  const lines = (w.files['/home/.claude/checkpoint-log.jsonl'] ?? '').trim().split('\n')
  const entry: Record<string, unknown> = JSON.parse(lines[0] ?? '{}')

  expect({ ...entry, at: 'x' }).toEqual({
    at: 'x',
    session: 's1',
    cwd: '/w',
    trigger: 'auto',
    cause: null,
    beforeTokens: 300_000,
    afterTokens: 40_000,
    stood: true,
    injected: true,
    midTurn: false,
    trackerChars: 6,
    trackerCut: false,
    boardChars: null,
    boardCut: false,
  })
})

test('a native auto-compact inside a turn is labelled auto while a checkpoint waits', async ($, on) => {
  engine(on, world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } }))
  mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call(checkpointCall('open the PR'))

  const compacted = await $.session.compact({ trigger: 'auto', messages: HISTORY })

  expect(compacted.messages?.[1]).toEqual({
    role: 'user',
    text: texts.trackerMessage(PATH, '# Goal\nship it', texts.compactedLine(75, 10, 'auto')),
    toolUses: [],
  })
})

test('a compaction without a tracker is journaled as not put back', async ($, on) => {
  const w = world({ tokens: 300_000 })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.session.compact({ trigger: 'auto', messages: HISTORY })
  await clock.settle()

  const entry: Record<string, unknown> = JSON.parse((w.files['/home/.claude/checkpoint-log.jsonl'] ?? '{}').trim())

  expect({ ...entry, at: 'x' }).toEqual({
    at: 'x',
    session: 's1',
    cwd: '/w',
    trigger: 'auto',
    cause: null,
    beforeTokens: 300_000,
    afterTokens: 40_000,
    stood: true,
    injected: false,
    midTurn: false,
    trackerChars: null,
    trackerCut: false,
    boardChars: null,
    boardCut: false,
  })
})

test('a long tracker is trimmed when put back, and the journal says so', async ($, on) => {
  const where = Array.from({ length: 30 }, (_, i) => `- step ${i} ${'z'.repeat(500)}`).join('\n')
  const tracker = `# Goal\nship it\n# Where I am\n${where}\n# Next\nopen the PR\n# Dead ends\nclose and reopen`
  const w = world({ tokens: 300_000, files: { [PATH]: tracker } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  const compacted = await $.session.compact({ trigger: 'auto', messages: HISTORY })
  await clock.settle()

  const entry: Record<string, unknown> = JSON.parse((w.files['/home/.claude/checkpoint-log.jsonl'] ?? '{}').trim())
  const text = compacted.messages?.[1]?.text ?? ''

  expect({
    next: text.includes('# Next\nopen the PR\n# Dead ends\nclose and reopen'),
    trackerChars: entry.trackerChars,
    trackerCut: entry.trackerCut,
  }).toEqual({ next: true, trackerChars: tracker.length, trackerCut: true })
})

const JOURNAL = '/home/.claude/checkpoint-log.jsonl'

test('a journal line another session wrote meanwhile is kept', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal', [JOURNAL]: '{"n":1}\n' } })
  engine(on, w)
  let raced = false
  w.afterRead = (path) => {
    if (path !== JOURNAL || raced) return
    raced = true
    w.files[JOURNAL] = '{"n":1}\n{"other":true}\n'
    w.versions[JOURNAL] = (w.versions[JOURNAL] ?? 1) + 1
  }
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.session.compact({ trigger: 'auto', messages: HISTORY })
  await clock.settle()

  const lines = (w.files[JOURNAL] ?? '').trim().split('\n')

  expect([lines[0], lines[1], lines.length]).toEqual(['{"n":1}', '{"other":true}', 3])
})

test('the journal keeps only its newest lines', async ($, on) => {
  const old = Array.from({ length: JOURNAL_MAX_LINES }, (_, i) => `{"n":${i}}`).join('\n')
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal', [JOURNAL]: `${old}\n` } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.session.compact({ trigger: 'auto', messages: HISTORY })
  await clock.settle()

  const lines = (w.files[JOURNAL] ?? '').trim().split('\n')

  expect([lines.length, lines[0], JSON.parse(lines.at(-1) ?? '{}').trigger]).toEqual([JOURNAL_MAX_LINES, '{"n":1}', 'auto'])
})
