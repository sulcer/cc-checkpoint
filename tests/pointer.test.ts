import { expect, mock, test } from 'claude-code/testing'

import * as texts from '../hooks/texts.ts'
import { BOARD, PATH, LEDGER, EXCLUDE, world, engine, START, COMPOSE, EARLIER } from './engine.ts'

test('the system prompt gains the tracker passage', async ($, on) => {
  engine(on, world())
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'x', scope: 'shared' }] }))
  await $.session.start(START)

  const composed = await $.prompt.compose({
    model: 'm',
    promptModel: 'm',
    surfaces: [],
    tools: [],
    outputStyle: null,
    traits: [],
  })

  expect(composed).toEqual({
    sections: [
      { id: 'intro', text: 'x', scope: 'shared' },
      { id: 'checkpoint:tracker', text: texts.passage(PATH, LEDGER, BOARD, 150_000), scope: 'session' },
    ],
  })
})

test('a tracker an earlier session left is pointed at in the system prompt', async ($, on) => {
  engine(on, world({ startedAt: EARLIER + 60_000, files: { [PATH]: '# Goal\nship it\n# Next\nopen the PR' }, mtimes: { [PATH]: EARLIER } }))
  on('prompt.compose', () => ({ sections: [] }))
  await $.session.start(START)

  const composed = await $.prompt.compose(COMPOSE)

  expect(composed).toEqual({
    sections: [
      { id: 'checkpoint:tracker', text: texts.passage(PATH, LEDGER, BOARD, 150_000), scope: 'session' },
      { id: 'checkpoint:earlier', text: texts.earlier(PATH, '2026-11-11 15:40 UTC', 'ship it'), scope: 'session' },
    ],
  })
})

test('a tracker without a goal is pointed at without one', async ($, on) => {
  engine(on, world({ startedAt: EARLIER + 60_000, files: { [PATH]: '# Next\nopen the PR' }, mtimes: { [PATH]: EARLIER } }))
  on('prompt.compose', () => ({ sections: [] }))
  await $.session.start(START)

  const composed = await $.prompt.compose(COMPOSE)

  expect(composed.sections[1]).toEqual({
    id: 'checkpoint:earlier',
    text: texts.earlier(PATH, '2026-11-11 15:40 UTC', null),
    scope: 'session',
  })
})

test('after /clear the fresh session is pointed at the tracker', async ($, on) => {
  engine(on, world({ startedAt: EARLIER - 60_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: EARLIER } }))
  mock.clock(on, { now: EARLIER + 60_000 })
  on('prompt.compose', () => ({ sections: [] }))
  await $.session.start(START)
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })

  const composed = await $.prompt.compose(COMPOSE)

  expect(composed.sections[1]).toEqual({
    id: 'checkpoint:earlier',
    text: texts.earlier(PATH, '2026-11-11 15:40 UTC', 'ship it'),
    scope: 'session',
  })
})

test('a goal that ends a sentence is pointed at with one full stop', () => {
  expect(texts.earlier('/t', 'x', 'Ship it.')).toBe(
    '# Earlier tracker\nAn earlier session left a tracker at /t (last written x). Its goal: Ship it. If you continue that work, read it first and keep it up to date. For other work, write a new tracker over it.',
  )
})

test('a tracker this session wrote is not pointed at', async ($, on) => {
  engine(on, world({ startedAt: EARLIER - 60_000, files: { [PATH]: '# Goal\nship it' }, mtimes: { [PATH]: EARLIER } }))
  on('prompt.compose', () => ({ sections: [] }))
  await $.session.start(START)

  const composed = await $.prompt.compose(COMPOSE)

  expect(composed).toEqual({ sections: [{ id: 'checkpoint:tracker', text: texts.passage(PATH, LEDGER, BOARD, 150_000), scope: 'session' }] })
})

test('starting a session keeps the tracker out of git', async ($, on) => {
  const w = world({ files: { [EXCLUDE]: '# git ls-files --others\n' } })
  engine(on, w)

  await $.session.start(START)

  expect(w.files[EXCLUDE]).toBe('# git ls-files --others\n/.checkpoint-tracker.md\n/.checkpoint-ledger.md\n/.checkpoint-board.json\n')
})
