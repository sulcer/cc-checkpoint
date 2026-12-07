import { expect, mock, test } from 'claude-code/testing'

import { BOARD_READ_CHARS, fitBoard, problems } from '../hooks/board.ts'
import * as texts from '../hooks/texts.ts'
import { BOARD, checkpointCall, EXCLUDE, engine, HISTORY, LEDGER, PATH, START, TURN, world } from './engine.ts'

const NOW = Date.UTC(2026, 10, 30, 12, 0)
const HOUR = 60 * 60 * 1000
const iso = (ms: number) => new Date(ms).toISOString()

const PR = {
  id: 'pr-1',
  kind: 'pr',
  what: 'Search API, stack layer 1 of 3',
  state: 'checks red: lint',
  link: 'https://github.com/example/repo/pull/1',
  waitingOn: 'me',
  updated: iso(NOW - HOUR),
}
const CHILD = { id: 'child-a1', kind: 'child', what: 'Port the fetcher tests', state: 'running', updated: iso(NOW - 30 * HOUR) }
const VALID = JSON.stringify({ items: [PR, CHILD] }, null, 2)

test('a board of rows in the schema has no problems', () => {
  expect(problems(VALID)).toEqual([])
})

test('a board that is not JSON is one problem', () => {
  expect(problems('{"items": [')).toEqual(['it is not valid JSON'])
})

test('a board that is not one object of items is one problem', () => {
  expect(problems('[1, 2]')).toEqual(['it must be one object, {"items": [...]}'])
})

test('each row outside the schema is named with what is wrong', () => {
  const rows = [
    { id: 'a', kind: 'pr', what: 'x', state: 'y' },
    { id: 'b', kind: 'job', what: 'x', state: 'y', updated: iso(NOW), head: '3f2a9c1' },
    { id: 'c', kind: 'ci', what: '', state: 'y', updated: 'yesterday' },
    { id: 'a', kind: 'other', what: 'x', state: 'y', updated: iso(NOW) },
  ]

  expect(problems(JSON.stringify({ items: rows }))).toEqual([
    'row 1: updated is missing',
    'row 2: kind must be pr, ci, child or other',
    'row 2: unknown key "head"',
    'row 3: what must be a non-empty string',
    'row 3: updated is not an ISO time',
    'row 4: id "a" is on another row',
  ])
})

test('a board over 6,000 characters is a problem', () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({ ...PR, id: `pr-${i}` }))
  const content = JSON.stringify({ items: rows }, null, 2)

  expect(problems(content)).toEqual([`it is ${content.length.toLocaleString('en-US')} characters, over 6,000: drop the rows whose work is done`])
})

test('a board read back is word for word, with the rows not updated for 24 hours', () => {
  expect(fitBoard(VALID, NOW)).toEqual({ text: VALID, chars: VALID.length, cut: false, stale: ['child-a1'] })
})

test('a board over the read cap keeps its newest rows, in their order, and counts the rest', () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ ...PR, id: `pr-${i}`, updated: iso(NOW - (100 - i) * 60_000) }))
  const read = fitBoard(JSON.stringify({ items: rows }, null, 2), NOW)
  const [json = '', marker] = read.text.split('\n[checkpoint: ')
  const kept: string[] = JSON.parse(json).items.map((row: { id: string }) => row.id)

  expect({ cut: read.cut, fits: read.text.length <= BOARD_READ_CHARS, kept, marker }).toEqual({
    cut: true,
    fits: true,
    kept: rows.slice(100 - kept.length).map((row) => row.id),
    marker: `left out the ${100 - kept.length} oldest rows of 100]`,
  })
})

test('a board that is not JSON is cut at the read cap', () => {
  const content = 'x'.repeat(BOARD_READ_CHARS + 500)

  expect(fitBoard(content, NOW)).toEqual({
    text: `${'x'.repeat(BOARD_READ_CHARS)}\n[checkpoint: cut at 12,000 characters]`,
    chars: content.length,
    cut: true,
    stale: [],
  })
})

test('an engine compaction puts the board back after the tracker', async ($, on) => {
  engine(on, world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it', [BOARD]: VALID } }))
  mock.clock(on, { now: NOW })
  await $.session.start(START)

  const compacted = await $.session.compact({ trigger: 'auto', messages: HISTORY })

  expect(compacted.messages).toEqual([
    { role: 'user', text: 'SUMMARY', toolUses: [] },
    { role: 'user', text: texts.trackerMessage(PATH, '# Goal\nship it', texts.compactedLine(75, 10, 'auto')), toolUses: [] },
    { role: 'user', text: texts.boardMessage(BOARD, VALID, ['child-a1']), toolUses: [] },
    { role: 'assistant', text: 'kept', toolUses: [] },
  ])
})

test('a checkpoint compaction puts the board back after the tracker', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal\nship it', [BOARD]: VALID }, mtimes: { [PATH]: NOW } })
  engine(on, w)
  const session = mock.session(on)
  const clock = mock.clock(on, { now: NOW })
  await $.session.start(START)
  await $.tool.call(checkpointCall('open the PR'))
  await $.turn.complete(TURN)

  await clock.advance(500)

  expect(session.appended().map((row) => row.message.content)).toEqual([
    [{ type: 'text', text: texts.trackerMessage(PATH, '# Goal\nship it', texts.compactedLine(75, 10, 'checkpoint')) }],
    [{ type: 'text', text: texts.boardMessage(BOARD, VALID, ['child-a1']) }],
  ])
})

test('a compaction journals the length of the board put back and whether it was cut', async ($, on) => {
  const w = world({ tokens: 300_000, files: { [PATH]: '# Goal', [BOARD]: VALID } })
  engine(on, w)
  const clock = mock.clock(on, { now: NOW })
  await $.session.start(START)
  await $.session.compact({ trigger: 'auto', messages: HISTORY })
  await clock.settle()

  const entry: Record<string, unknown> = JSON.parse((w.files['/home/.claude/checkpoint-log.jsonl'] ?? '{}').trim())

  expect({ boardChars: entry.boardChars, boardCut: entry.boardCut }).toEqual({ boardChars: VALID.length, boardCut: false })
})

test('a write of the board with problems gets them back on its result', async ($, on) => {
  engine(on, world({ files: { [PATH]: '# Goal', [BOARD]: '{"items": [' } }))
  mock.clock(on, { now: NOW })
  await $.session.start(START)

  const result = await $.tool.call({ tool: 'Write', file_path: BOARD, content: '{"items": [' } as never)

  expect(result).toEqual({ result: {}, context: [texts.boardProblems(BOARD, ['it is not valid JSON'])] })
})

test('an edit of the board with problems gets them back on its result', async ($, on) => {
  engine(on, world({ files: { [PATH]: '# Goal', [BOARD]: '[]' } }))
  mock.clock(on, { now: NOW })
  await $.session.start(START)

  const result = await $.tool.call({ tool: 'Edit', file_path: BOARD, old_string: '{}', new_string: '[]' } as never)

  expect(result).toEqual({ result: {}, context: [texts.boardProblems(BOARD, ['it must be one object, {"items": [...]}'])] })
})

test('a write of a valid board gets nothing added', async ($, on) => {
  engine(on, world({ files: { [PATH]: '# Goal', [BOARD]: VALID } }))
  mock.clock(on, { now: NOW })
  await $.session.start(START)

  const result = await $.tool.call({ tool: 'Write', file_path: BOARD, content: VALID } as never)

  expect(result).toEqual({ result: {} })
})

test('a write of another file is not checked as a board', async ($, on) => {
  engine(on, world({ files: { [PATH]: '# Goal', '/w/notes.json': '{' } }))
  mock.clock(on, { now: NOW })
  await $.session.start(START)

  const result = await $.tool.call({ tool: 'Write', file_path: '/w/notes.json', content: '{' } as never)

  expect(result).toEqual({ result: {} })
})

test('the system prompt keeps PR, CI and child state on the board, not in the tracker', () => {
  expect(texts.passage(PATH, LEDGER, BOARD, 150_000)).toContain(
    `Keep PR, CI and running-children state on the board at ${BOARD}, never in the tracker`,
  )
})

test('starting a session keeps the board out of git too', async ($, on) => {
  const w = world({ files: { [EXCLUDE]: '/.checkpoint-tracker.md\n/.checkpoint-ledger.md\n' } })
  engine(on, w)

  await $.session.start(START)

  expect(w.files[EXCLUDE]).toBe('/.checkpoint-tracker.md\n/.checkpoint-ledger.md\n/.checkpoint-board.json\n')
})
