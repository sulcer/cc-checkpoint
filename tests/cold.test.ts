import { expect, mock, test } from 'claude-code/testing'

import * as texts from '../hooks/texts.ts'
import { engine, HISTORY, LEDGER, PATH, reloaded, START, TURN, world } from './engine.ts'

const HOUR = 3_600_000
const typed = (text: string) => ({ text, wait: false, origin: { kind: 'sdk' } }) as const
const TRACKED = { [PATH]: '# Goal\nship it', [LEDGER]: '- 2026-11-20 "no force push" → never force-push' }

test('a prompt after the cache went cold on a large context is held while the session compacts', async ($, on) => {
  engine(on, world({ tokens: 500_000, compactWindow: 1_000_000, files: { ...TRACKED } }))
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.turn.complete(TURN)
  await clock.advance(2 * HOUR)

  const submitted = await $.prompt.submit(typed('status?'))

  expect(submitted).toEqual({ drop: texts.COLD_DROP })
})

test('a cold resume compacts with the ledger and tracker back, then sends the held prompt', async ($, on) => {
  const w = world({ tokens: 500_000, compactWindow: 1_000_000, files: { ...TRACKED } })
  engine(on, w)
  const session = mock.session(on)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.turn.complete(TURN)
  await clock.advance(2 * HOUR)
  await $.prompt.submit(typed('status?'))

  await clock.advance(500)
  await clock.settle()

  expect({
    compactions: w.instructions.length,
    appended: session.appended().map((row) => (row.message.content as unknown as { text: string }[])[0]?.text.slice(0, 40)),
    submitted: w.submitted,
  }).toEqual({
    compactions: 1,
    appended: [
      texts.ledgerMessage(LEDGER, TRACKED[LEDGER]).slice(0, 40),
      texts.trackerMessage(PATH, '# Goal\nship it', texts.compactedLine(50, 4, 'cold-resume')).slice(0, 40),
    ],
    submitted: [texts.resumed(PATH, 'status?')],
  })
})

test('a cold resume is journaled as one', async ($, on) => {
  const w = world({ tokens: 500_000, compactWindow: 1_000_000, files: { ...TRACKED } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.turn.complete(TURN)
  await clock.advance(2 * HOUR)
  await $.prompt.submit(typed('status?'))
  await clock.advance(500)
  await clock.settle()

  const entry: Record<string, unknown> = JSON.parse((w.files['/home/.claude/checkpoint-log.jsonl'] ?? '{}').trim())

  expect({ trigger: entry.trigger, cause: entry.cause, stood: entry.stood }).toEqual({
    trigger: 'plugin',
    cause: 'cold-resume',
    stood: true,
  })
})

test('the held prompt, sent again after the compaction, goes through', async ($, on) => {
  const w = world({ tokens: 500_000, compactWindow: 1_000_000, files: { ...TRACKED } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.turn.complete(TURN)
  await clock.advance(2 * HOUR)
  await $.prompt.submit(typed('status?'))
  await clock.advance(500)
  await clock.settle()

  const again = await $.prompt.submit(typed('status?'))

  expect(again).toEqual({ text: 'status?' })
})

test('a prompt while the cache is warm goes through', async ($, on) => {
  engine(on, world({ tokens: 500_000, compactWindow: 1_000_000, files: { ...TRACKED } }))
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.turn.complete(TURN)
  await clock.advance(10 * 60_000)

  const submitted = await $.prompt.submit(typed('status?'))

  expect(submitted).toEqual({ text: 'status?' })
})

test('a cold prompt on a context under the floor goes through', async ($, on) => {
  engine(on, world({ tokens: 120_000, compactWindow: 1_000_000, files: { ...TRACKED } }))
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.turn.complete(TURN)
  await clock.advance(2 * HOUR)

  const submitted = await $.prompt.submit(typed('status?'))

  expect(submitted).toEqual({ text: 'status?' })
})

test("a host's context handoff on a large context is held as a cold resume", async ($, on) => {
  engine(on, world({ tokens: 500_000, compactWindow: 1_000_000, files: { ...TRACKED } }))
  mock.clock(on, { now: 5_000 })
  await $.session.start(START)

  const submitted = await $.prompt.submit(typed('Context handoff (delta_since_target_last_seen):\n- PR merged'))

  expect(submitted).toEqual({ drop: texts.COLD_DROP })
})

test("a plugin's own prompt is never held", async ($, on) => {
  engine(on, world({ tokens: 500_000, compactWindow: 1_000_000, files: { ...TRACKED } }))
  mock.clock(on, { now: 5_000 })
  await $.session.start(START)

  const submitted = await $.prompt.submit({
    text: 'Context handoff (delta_since_target_last_seen): x',
    wait: false,
    origin: { kind: 'plugin', name: 'other' },
  } as never)

  expect(submitted).toEqual({ text: 'Context handoff (delta_since_target_last_seen): x' })
})

test('a session with no call yet is not held', async ($, on) => {
  engine(on, world({ tokens: 500_000, compactWindow: 1_000_000, files: { ...TRACKED } }))
  mock.clock(on, { now: 5_000 })
  await $.session.start(START)

  const submitted = await $.prompt.submit(typed('status?'))

  expect(submitted).toEqual({ text: 'status?' })
})

test('a headless cold resume asks for /compact, then sends the held prompt', async ($, on) => {
  const w = world({ tokens: 500_000, compactWindow: 1_000_000, files: { ...TRACKED } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await $.turn.complete(TURN)
  await clock.advance(2 * HOUR)
  await $.prompt.submit(typed('status?'))
  await clock.advance(500)
  await $.session.compact({ trigger: 'manual', instructions: texts.instructions(PATH, null), messages: HISTORY })
  await clock.settle()

  expect(w.submitted).toEqual([`/compact ${texts.instructions(PATH, null)}`, texts.resumed(PATH, 'status?')])
})

test("a cold resume whose /compact never compacts still sends the person's prompt", async ($, on) => {
  const w = world({ tokens: 500_000, compactWindow: 1_000_000, files: { ...TRACKED } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await $.turn.complete(TURN)
  await clock.advance(2 * HOUR)
  await $.prompt.submit(typed('status?'))
  await clock.advance(500)
  for (const release of w.held) release()
  await clock.settle()

  expect(w.submitted).toEqual([`/compact ${texts.instructions(PATH, null)}`, 'status?'])
})

test('a cold resume whose compaction is skipped still sends the person\'s prompt', async ($, on) => {
  const w = world({ tokens: 500_000, compactWindow: 1_000_000, files: { ...TRACKED }, compactSkip: 'not now' })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await $.turn.complete(TURN)
  await clock.advance(2 * HOUR)
  await $.prompt.submit(typed('status?'))
  await clock.advance(500)
  await $.session.compact({ trigger: 'manual', instructions: texts.instructions(PATH, null), messages: HISTORY })
  await clock.settle()

  expect(w.submitted).toEqual([`/compact ${texts.instructions(PATH, null)}`, 'status?'])
})

test('a held prompt still owed when a turn starts is sent, not dropped', async ($, on) => {
  const w = world({ tokens: 40_000, files: { ...TRACKED } })
  engine(on, w)
  reloaded(on, { continuation: texts.resumed(PATH, 'status?') })
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await $.turn.start({ text: 'a queued message', turnId: 't2' })

  await clock.advance(0)
  await clock.settle()

  expect(w.submitted).toEqual([texts.resumed(PATH, 'status?')])
})
