import { expect, mock, test } from 'claude-code/testing'

import { INITIAL } from '../hooks/policy.ts'
import * as texts from '../hooks/texts.ts'
import { checkpointCall, PATH, world, engine, HISTORY, reloaded, START, TURN } from './engine.ts'

test('a reload while its /compact waits gives one compaction and one continuation', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  reloaded(on, { policy: { ...INITIAL, pending: { cause: 'checkpoint', next: 'open the PR', continues: true } } })
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await clock.advance(500)
  const asked = { trigger: 'manual', instructions: texts.instructions(PATH, 'open the PR'), messages: HISTORY } as const
  await $.session.compact(asked)
  await $.session.compact(asked)
  await clock.settle()

  expect({ compactions: w.instructions.length, submitted: w.submitted }).toEqual({
    compactions: 1,
    submitted: [`/compact ${texts.instructions(PATH, 'open the PR')}`, texts.continuation(PATH, 'open the PR')],
  })
})

test('a reload after its /compact was dropped still compacts and carries on', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  reloaded(on, { policy: { ...INITIAL, pending: { cause: 'checkpoint', next: 'open the PR', continues: true } } })
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await clock.advance(500)
  await $.session.compact({ trigger: 'manual', instructions: texts.instructions(PATH, 'open the PR'), messages: HISTORY })
  await clock.settle()

  expect(w.submitted).toEqual([
    `/compact ${texts.instructions(PATH, 'open the PR')}`,
    texts.continuation(PATH, 'open the PR'),
  ])
})

test('a copy that a reload replaced leaves the follow-up of its compaction to the new copy', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  reloaded(on, {}, { replaced: true })
  const session = mock.session(on)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)

  await clock.advance(500)
  await clock.settle()

  expect({ submitted: w.submitted, appended: session.appended() }).toEqual({ submitted: [], appended: [] })
})

test('a /compact worded by an earlier version of the mod is still known as its own', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  reloaded(on, { policy: { ...INITIAL, pending: { cause: 'checkpoint', next: 'open the PR', continues: true } } })
  mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })

  await $.session.compact({
    trigger: 'manual',
    instructions: "Keep that this task's tracker is /w/.checkpoint-tracker.md, as an earlier version put it; and the task in hand: open the PR",
    messages: HISTORY,
  })

  expect(w.instructions).toEqual([texts.instructions(PATH, 'open the PR')])
})

test('a continuation owed when the code reloads is sent by the new load', async ($, on) => {
  const w = world({ tokens: 40_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  reloaded(on, { continuation: texts.continuation(PATH, 'open the PR') })
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })

  await clock.advance(0)
  await clock.settle()

  expect(w.submitted).toEqual([texts.continuation(PATH, 'open the PR')])
})

test('a load that a reload replaced leaves its owed continuation to the new load', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const kept: Record<string, unknown> = { continuation: null }
  reloaded(on, kept, { replaced: true })
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)
  await clock.advance(500)
  await $.session.compact({ trigger: 'manual', instructions: texts.instructions(PATH, 'open the PR'), messages: HISTORY })
  await clock.settle()

  expect({ submitted: w.submitted, owed: kept.continuation }).toEqual({
    submitted: [`/compact ${texts.instructions(PATH, 'open the PR')}`],
    owed: texts.continuation(PATH, 'open the PR'),
  })
})

test('an owed continuation is dropped once a turn starts', async ($, on) => {
  const w = world({ tokens: 40_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  reloaded(on, { continuation: texts.continuation(PATH, 'open the PR') })
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await $.turn.start({ text: 'the person asks something else', turnId: 't2' })

  await clock.advance(0)
  await clock.settle()

  expect(w.submitted).toEqual([])
})

test('/clear drops a continuation a reload left owed', async ($, on) => {
  const w = world({ tokens: 40_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  reloaded(on, { continuation: texts.continuation(PATH, 'open the PR') })
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })

  await clock.advance(0)
  await clock.settle()

  expect(w.submitted).toEqual([])
})

test('a continuation owed when the code reloads is not sent again once the earlier load sent it', async ($, on) => {
  const w = world({ tokens: 40_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  reloaded(on, { continuation: texts.continuation(PATH, 'open the PR') }, { writtenSince: ['continuation'] })
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })

  await clock.advance(0)
  await clock.settle()

  expect(w.submitted).toEqual([])
})

test('after a reload mid-compaction, the /compact asked again compacts nothing and sends the owed continuation', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const kept: Record<string, unknown> = {
    policy: { ...INITIAL, pending: { cause: 'checkpoint', next: 'open the PR', continues: true } },
    continuation: null,
  }
  reloaded(on, kept)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await clock.advance(500)
  kept.policy = { ...INITIAL, leftAt: 6 }
  kept.continuation = texts.continuation(PATH, 'open the PR')
  await $.session.compact({ trigger: 'manual', instructions: texts.instructions(PATH, 'open the PR'), messages: HISTORY })
  await clock.advance(0)
  await clock.settle()

  expect({ compactions: w.instructions.length, submitted: w.submitted }).toEqual({
    compactions: 0,
    submitted: [`/compact ${texts.instructions(PATH, 'open the PR')}`, texts.continuation(PATH, 'open the PR')],
  })
})

test('after a reload mid-compaction, a prompt before the /compact asked again drops the owed continuation', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const kept: Record<string, unknown> = {
    policy: { ...INITIAL, pending: { cause: 'checkpoint', next: 'open the PR', continues: true } },
    continuation: null,
  }
  reloaded(on, kept)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await clock.advance(500)
  kept.policy = { ...INITIAL, leftAt: 6 }
  kept.continuation = texts.continuation(PATH, 'open the PR')
  await $.turn.start({ text: 'the person asks something else', turnId: 't2' })
  await $.turn.complete({ ...TURN, turnId: 't2' })
  await $.session.compact({ trigger: 'manual', instructions: texts.instructions(PATH, 'open the PR'), messages: HISTORY })
  await clock.advance(0)
  await clock.settle()

  expect(w.submitted).toEqual([`/compact ${texts.instructions(PATH, 'open the PR')}`])
})
