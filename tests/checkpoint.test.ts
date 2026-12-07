import { expect, mock, test } from 'claude-code/testing'

import * as texts from '../hooks/texts.ts'
import { checkpointCall, PATH, world, engine, HISTORY, START, TURN } from './engine.ts'

test('a checkpoint without a tracker is refused', async ($, on) => {
  engine(on, world({ tokens: 300_000 }))
  await $.session.start(START)

  const result = await $.tool.call(checkpointCall('open the PR'))

  expect(result).toEqual({
    deny: `There is no tracker at ${PATH}: write it first (Goal, Decisions, Where I am, Next, Dead ends), then call Checkpoint again.`,
  })
})

test('a taken checkpoint compacts after the turn and asks to carry on', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)

  await clock.advance(500)

  expect(w.submitted).toEqual([texts.continuation(PATH, 'open the PR')])
})

test("a taken checkpoint's compaction keeps the tracker and the next step", async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)

  await clock.advance(500)

  expect(w.instructions).toEqual([texts.instructions(PATH, 'open the PR')])
})

test('a stopped turn after a checkpoint compacts without carrying on', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete({ ...TURN, isAborted: true, reason: 'aborted' })

  await clock.advance(500)

  expect(w.submitted).toEqual([])
})

test('a headless session is asked to compact with /compact, then to carry on', async ($, on) => {
  const w = world({
    tokens: 300_000,
    files: { [PATH]: '# Goal\nship it' },
    mtimes: { [PATH]: 9_000 },
  })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)
  await clock.advance(500)
  await $.session.compact({ trigger: 'manual', instructions: texts.instructions(PATH, 'open the PR'), messages: HISTORY })
  await clock.settle()

  expect(w.submitted).toEqual([
    `/compact ${texts.instructions(PATH, 'open the PR')}`,
    texts.continuation(PATH, 'open the PR'),
  ])
})

test('an interactive checkpoint puts the tracker back as a row of the conversation', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const session = mock.session(on)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)

  await clock.advance(500)

  expect(session.appended().map((row) => row.message.content)).toEqual([
    [{ type: 'text', text: texts.trackerMessage(PATH, '# Goal\nship it', texts.compactedLine(75, 10, 'checkpoint')) }],
  ])
})

test('a checkpoint taken after a compaction inside the same turn still compacts', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.session.compact({ trigger: 'auto', messages: HISTORY })
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)

  await clock.advance(500)

  expect(w.submitted).toEqual([texts.continuation(PATH, 'open the PR')])
})

test('a compaction inside a turn does not send a continuation', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.tool.call(checkpointCall('open the PR'))
  await $.session.compact({ trigger: 'auto', messages: HISTORY })

  await clock.advance(500)

  expect(w.submitted).toEqual([])
})

test('/clear drops a continuation still waiting for its /compact', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)
  await clock.advance(500)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await $.session.compact({ trigger: 'manual', messages: HISTORY })
  await clock.settle()

  expect(w.submitted).toEqual([`/compact ${texts.instructions(PATH, 'open the PR')}`])
})

test('a later session.start queues a pending compaction again', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.tool.call(checkpointCall('open the PR'))
  await $.session.start(START)

  await clock.advance(500)

  expect(w.submitted).toEqual([texts.continuation(PATH, 'open the PR')])
})

test('a prompt queued at turn end still gives one compaction and one continuation', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)
  await $.turn.start({ text: 'queued', turnId: 't2' })
  w.busy = true
  await clock.advance(500)
  await $.turn.complete({ ...TURN, turnId: 't2' })
  w.busy = false
  await $.session.compact({ trigger: 'manual', instructions: texts.instructions(PATH, 'open the PR'), messages: HISTORY })
  await clock.advance(500)
  await clock.settle()

  expect({ compactions: w.instructions.length, submitted: w.submitted }).toEqual({
    compactions: 1,
    submitted: [`/compact ${texts.instructions(PATH, 'open the PR')}`, texts.continuation(PATH, 'open the PR')],
  })
})

test('a headless session asks for its compaction once while the /compact waits', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)
  await clock.advance(500)
  await $.turn.start({ text: 'next message', turnId: 't2' })
  await $.turn.complete({ ...TURN, turnId: 't2' })
  await clock.advance(500)

  expect(w.submitted).toEqual([`/compact ${texts.instructions(PATH, 'open the PR')}`])
})

test('/clear skips the /compact the mod queued before it', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)
  await clock.advance(500)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })

  const compacted = await $.session.compact({
    trigger: 'manual',
    instructions: texts.instructions(PATH, 'open the PR'),
    messages: HISTORY,
  })

  expect(compacted).toEqual({ skip: texts.QUEUED_SKIP })
})

test('a later session.start does not queue a second /compact while one waits', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)
  await clock.advance(500)
  await $.session.start({ ...START, isInteractive: false })

  await clock.advance(500)

  expect(w.submitted).toEqual([`/compact ${texts.instructions(PATH, 'open the PR')}`])
})

test('a /compact dropped after /clear lets go of nothing', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)
  await clock.advance(500)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  for (const release of w.held) release()
  await clock.settle()

  expect(w.files['/home/.claude/checkpoint-log.jsonl']).toEqual(undefined)
})

test('a /compact of the mod with no checkpoint waiting is skipped', async ($, on) => {
  engine(on, world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } }))
  await $.session.start({ ...START, isInteractive: false })

  const compacted = await $.session.compact({
    trigger: 'manual',
    instructions: texts.instructions(PATH, 'open the PR'),
    messages: HISTORY,
  })

  expect(compacted).toEqual({ skip: texts.QUEUED_SKIP })
})

test('a /compact left over from before a resume is skipped', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)
  await clock.advance(500)
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })

  const compacted = await $.session.compact({
    trigger: 'manual',
    instructions: texts.instructions(PATH, 'open the PR'),
    messages: HISTORY,
  })

  expect(compacted).toEqual({ skip: texts.QUEUED_SKIP })
})

test('a leftover /compact that comes during a newer checkpoint serves it with the newer next step', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)
  await clock.advance(500)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await $.tool.call(checkpointCall('write the docs'))
  await $.turn.complete({ ...TURN, turnId: 't2' })
  await clock.advance(500)
  await $.session.compact({ trigger: 'manual', instructions: texts.instructions(PATH, 'open the PR'), messages: HISTORY })
  await $.session.compact({ trigger: 'manual', instructions: texts.instructions(PATH, 'write the docs'), messages: HISTORY })
  await clock.settle()

  expect({ instructions: w.instructions, submitted: w.submitted }).toEqual({
    instructions: [texts.instructions(PATH, 'write the docs')],
    submitted: [
      `/compact ${texts.instructions(PATH, 'open the PR')}`,
      `/compact ${texts.instructions(PATH, 'write the docs')}`,
      texts.continuation(PATH, 'write the docs'),
    ],
  })
})

test('a /compact that settles without compacting frees the checkpoint', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)
  await clock.advance(500)
  for (const release of w.held) release()
  await clock.settle()

  const again = await $.tool.call(checkpointCall('open the PR'))

  expect(again).toEqual({ result: texts.taken('open the PR') })
})

test('a /compact that settles without compacting is journaled as not run', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start({ ...START, isInteractive: false })
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)
  await clock.advance(500)
  for (const release of w.held) release()
  await clock.settle()

  const entry: Record<string, unknown> = JSON.parse((w.files['/home/.claude/checkpoint-log.jsonl'] ?? '{}').trim())

  expect({ entry: { ...entry, at: 'x' }, submitted: w.submitted }).toEqual({
    entry: {
      at: 'x',
      session: 's1',
      cwd: '/w',
      trigger: 'plugin',
      cause: 'checkpoint',
      beforeTokens: 300_000,
      afterTokens: null,
      stood: false,
      injected: false,
      midTurn: false,
      trackerChars: null,
      trackerCut: false,
      boardChars: null,
      boardCut: false,
    },
    submitted: [`/compact ${texts.instructions(PATH, 'open the PR')}`],
  })
})

test('a checkpoint under the floor is refused on a 1M window', async ($, on) => {
  engine(on, world({ tokens: 140_000, compactWindow: 967_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } }))
  await $.session.start(START)

  const result = await $.tool.call(checkpointCall('open the PR'))

  expect(result).toEqual({
    deny: 'Your context is at 140K tokens, under the 150K floor: carry on, your tracker is enough.',
  })
})

test('a checkpoint past the floor on a 1M window is taken', async ($, on) => {
  engine(on, world({ tokens: 160_000, compactWindow: 967_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } }))
  mock.clock(on, { now: 5_000 })
  await $.session.start(START)

  const result = await $.tool.call(checkpointCall('open the PR'))

  expect(result).toEqual({ result: texts.taken('open the PR') })
})

test('floorTokens moves the floor', { options: { floorTokens: 100_000 } }, async ($, on) => {
  engine(on, world({ tokens: 120_000, compactWindow: 967_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 } }))
  mock.clock(on, { now: 5_000 })
  await $.session.start(START)

  const result = await $.tool.call(checkpointCall('open the PR'))

  expect(result).toEqual({ result: texts.taken('open the PR') })
})

test('a checkpoint with a tracker line over 300 characters is refused', async ($, on) => {
  const tracker = `# Goal\nship it\n# Where I am\n${'PR head 3f2a9c1 CI run 1234 '.repeat(40)}`
  engine(on, world({ tokens: 300_000, files: { [PATH]: tracker }, mtimes: { [PATH]: 9_000 } }))
  await $.session.start(START)

  const result = await $.tool.call(checkpointCall('open the PR'))

  expect(result).toEqual({
    deny: `Your tracker (${PATH}) has a line of ${'PR head 3f2a9c1 CI run 1234 '.repeat(40).length} characters, over 300: shorten it (PR heads, SHAs and CI belong in the PRs or on the board), then call Checkpoint again.`,
  })
})

test('a checkpoint with an empty tracker is refused', async ($, on) => {
  engine(on, world({ tokens: 300_000, files: { [PATH]: '  \n\n' }, mtimes: { [PATH]: 9_000 } }))
  await $.session.start(START)

  const result = await $.tool.call(checkpointCall('open the PR'))

  expect(result).toEqual({
    deny: `There is no tracker at ${PATH}: write it first (Goal, Decisions, Where I am, Next, Dead ends), then call Checkpoint again.`,
  })
})

test('a checkpoint whose tracker cannot be read is refused', async ($, on) => {
  engine(on, world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: 9_000 }, unreadable: [PATH] }))
  await $.session.start(START)

  const result = await $.tool.call(checkpointCall('open the PR'))

  expect(result).toEqual({
    deny: `There is no tracker at ${PATH}: write it first (Goal, Decisions, Where I am, Next, Dead ends), then call Checkpoint again.`,
  })
})
