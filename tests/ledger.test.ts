import { expect, mock, test } from 'claude-code/testing'

import * as texts from '../hooks/texts.ts'
import { BOARD, checkpointCall, EARLIER, EXCLUDE, engine, HISTORY, LEDGER, PATH, START, TURN, world } from './engine.ts'

const RULES = Array.from({ length: 40 }, (_, i) => `- 2026-11-2${i % 10} "never push to main ${i}" → ${'x'.repeat(50)}`).join('\n')
const TRACKER = `# Goal\nship it\n\n# Where I am\n${'y'.repeat(20_000)}`

test('a compaction puts the whole ledger back before the tracker', async ($, on) => {
  engine(on, world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it', [LEDGER]: RULES } }))
  await $.session.start(START)

  const compacted = await $.session.compact({ trigger: 'auto', messages: HISTORY })

  expect(compacted.messages?.map((m) => m.text)).toEqual([
    'SUMMARY',
    texts.ledgerMessage(LEDGER, RULES),
    texts.trackerMessage(PATH, '# Goal\nship it', texts.compactedLine(75, 10, 'auto')),
    'kept',
  ])
})

test('the ledger is never cut, however long the tracker is', async ($, on) => {
  engine(on, world({ tokens: 300_000, files: { [PATH]: TRACKER, [LEDGER]: RULES } }))
  await $.session.start(START)

  const compacted = await $.session.compact({ trigger: 'auto', messages: HISTORY })

  expect(compacted.messages?.[1]?.text).toBe(texts.ledgerMessage(LEDGER, RULES))
})

test('without a ledger only the tracker goes back', async ($, on) => {
  engine(on, world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' } }))
  await $.session.start(START)

  const compacted = await $.session.compact({ trigger: 'auto', messages: HISTORY })

  expect(compacted.messages?.map((m) => m.text)).toEqual([
    'SUMMARY',
    texts.trackerMessage(PATH, '# Goal\nship it', texts.compactedLine(75, 10, 'auto')),
    'kept',
  ])
})

test("a checkpoint's compaction appends the ledger, then the tracker", async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it', [LEDGER]: RULES }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const session = mock.session(on)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)

  await clock.advance(500)

  expect(session.appended().map((row) => row.message.content)).toEqual([
    [{ type: 'text', text: texts.ledgerMessage(LEDGER, RULES) }],
    [{ type: 'text', text: texts.trackerMessage(PATH, '# Goal\nship it', texts.compactedLine(75, 10, 'checkpoint')) }],
  ])
})

test('a ledger written after the session began is put in once at session start', async ($, on) => {
  engine(on, world({ startedAt: EARLIER - 60_000, files: { [LEDGER]: RULES }, mtimes: { [LEDGER]: EARLIER } }))
  const session = mock.session(on)
  await $.session.start(START)
  await $.session.start(START)

  expect(session.appended().map((row) => row.message.content)).toEqual([
    [{ type: 'text', text: texts.ledgerMessage(LEDGER, RULES) }],
  ])
})

test('a ledger older than the session is not put in at session start', async ($, on) => {
  engine(on, world({ startedAt: EARLIER + 60_000, files: { [LEDGER]: RULES }, mtimes: { [LEDGER]: EARLIER } }))
  const session = mock.session(on)
  await $.session.start(START)

  expect(session.appended()).toEqual([])
})

test('the system prompt tells the agent to append decisions to the ledger', () => {
  expect(texts.passage(PATH, LEDGER, BOARD, 150_000)).toContain(
    `When the person states a preference, a decision or a correction, append it to the ledger at ${LEDGER} in the same turn`,
  )
})

test('starting a session keeps the ledger out of git too', async ($, on) => {
  const w = world({ files: { [EXCLUDE]: '/.checkpoint-tracker.md\n' } })
  engine(on, w)

  await $.session.start(START)

  expect(w.files[EXCLUDE]).toBe('/.checkpoint-tracker.md\n/.checkpoint-ledger.md\n/.checkpoint-board.json\n')
})

test('a ledger this session wrote is not put in again when the mod reloads', async ($, on) => {
  const w = world({ startedAt: EARLIER - 60_000 })
  engine(on, w)
  const session = mock.session(on)
  await $.session.start(START)
  w.files[LEDGER] = RULES
  w.mtimes[LEDGER] = EARLIER
  await $.tool.call({ tool: 'Bash', command: `echo rule >> ${LEDGER}` } as never)

  await $.session.start(START)

  expect(session.appended()).toEqual([])
})
