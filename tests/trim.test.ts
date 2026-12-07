import type { SessionMessage } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import * as texts from '../hooks/texts.ts'
import { planTrim, stub, TRIM } from '../hooks/trim.ts'
import { engine, PATH, START, TURN, world } from './engine.ts'

const BIG = 'x'.repeat(10_000)

function call(id: string, tool: string, text: string, handle = `h-${id}`): SessionMessage[] {
  return [
    { role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool, input: {} }], handle: `${handle}-a` },
    { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text, isError: false, result: { stdout: text } }], handle },
  ]
}

const prompt = (text: string): SessionMessage => ({ role: 'user', text, toolUses: [], handle: `p-${text}` })
const answer = (text: string): SessionMessage => ({ role: 'assistant', text, toolUses: [], handle: `a-${text}` })

// Four turns: the two oldest each ran one big Bash; the two newest each ran one too.
const TRANSCRIPT: SessionMessage[] = [
  prompt('one'),
  ...call('t1', 'Bash', BIG),
  answer('1'),
  prompt('two'),
  ...call('t2', 'Read', BIG),
  ...call('t2s', 'Bash', 'small'),
  answer('2'),
  prompt('three'),
  ...call('t3', 'Bash', BIG),
  answer('3'),
  prompt('four'),
  ...call('t4', 'Bash', BIG),
  answer('4'),
]

test('a result in a turn older than the kept turns is cut to its head and a stub', () => {
  const plan = planTrim(TRANSCRIPT, TRIM)

  expect(plan.messages[2]).toEqual({
    role: 'user',
    text: '',
    toolUses: [],
    toolResults: [{ tool_use_id: 't1', text: stub('x'.repeat(TRIM.headChars), 'Bash', BIG.length), isError: false }],
  })
})

test('a trim counts what it cut, over every old result', () => {
  const plan = planTrim(TRANSCRIPT, TRIM)

  expect({ results: plan.results, trimmedChars: plan.trimmedChars }).toEqual({
    results: 2,
    trimmedChars: 2 * (BIG.length - stub('x'.repeat(TRIM.headChars), 'Bash', BIG.length).length),
  })
})

test('the newest turns, small results and every other message are handed back as the engine has them', () => {
  const plan = planTrim(TRANSCRIPT, TRIM)
  const untouched = TRANSCRIPT.filter((_, at) => at !== 2 && at !== 6)

  expect(plan.messages.filter((_: SessionMessage, at: number) => at !== 2 && at !== 6)).toEqual(untouched)
})

test('a result trimmed before is not trimmed again', () => {
  const once = planTrim(TRANSCRIPT, TRIM)

  expect(planTrim(once.messages, TRIM).results).toEqual(0)
})

test('a transcript with no more turns than are kept has nothing to trim', () => {
  const plan = planTrim(TRANSCRIPT.slice(14), TRIM)

  expect(plan).toEqual({ messages: TRANSCRIPT.slice(14), results: 0, trimmedChars: 0 })
})

test('the stub names the tool and what was cut, and says how to get it back', () => {
  expect(stub('head', 'Bash', 21_392)).toEqual(
    'head\n[checkpoint: trimmed this old Bash result from 21,392 characters to its first 4. Run it again if you need the rest.]',
  )
})

const TRIM_LINES = { trimTokens: 100_000, trimAtLeastTokens: 4_000 }

test('a turn that ends past the trim line with enough to cut trims old results', { options: TRIM_LINES }, async ($, on) => {
  const w = world({ tokens: 120_000, files: { [PATH]: '# Goal' } })
  engine(on, w)
  on('session.messages', () => ({ value: TRANSCRIPT }))
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.turn.start({ text: 'go', turnId: 't1' })
  await $.turn.complete(TURN)
  await clock.advance(500)

  expect(w.submitted).toEqual([`/compact ${texts.TRIM_INSTRUCTIONS}`])
})

test('a turn under the trim line does not trim', { options: TRIM_LINES }, async ($, on) => {
  const w = world({ tokens: 90_000, files: { [PATH]: '# Goal' } })
  engine(on, w)
  on('session.messages', () => ({ value: TRANSCRIPT }))
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.turn.complete(TURN)
  await clock.advance(500)

  expect(w.submitted).toEqual([])
})

test('a trim that would cut less than the least worth a cache rewrite is not asked for', { options: { trimTokens: 100_000, trimAtLeastTokens: 20_000 } }, async ($, on) => {
  const w = world({ tokens: 120_000, files: { [PATH]: '# Goal' } })
  engine(on, w)
  on('session.messages', () => ({ value: TRANSCRIPT }))
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.turn.complete(TURN)
  await clock.advance(500)

  expect(w.submitted).toEqual([])
})

test('trimming off (trimTokens 0) never trims', { options: { trimTokens: 0, trimAtLeastTokens: 4_000 } }, async ($, on) => {
  const w = world({ tokens: 120_000, files: { [PATH]: '# Goal' } })
  engine(on, w)
  on('session.messages', () => ({ value: TRANSCRIPT }))
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.turn.complete(TURN)
  await clock.advance(500)

  expect(w.submitted).toEqual([])
})

test('the trim compaction is answered by the mod: no summary, the trimmed transcript', async ($, on) => {
  const w = world({ tokens: 120_000, files: { [PATH]: '# Goal' } })
  engine(on, w)
  await $.session.start(START)

  const compacted = await $.session.compact({ trigger: 'plugin', instructions: texts.TRIM_INSTRUCTIONS, messages: TRANSCRIPT })

  expect(compacted).toEqual({ messages: planTrim(TRANSCRIPT, TRIM).messages, tokensBefore: 120_000 })
})

test('a trim compaction with nothing to cut is skipped', async ($, on) => {
  engine(on, world({ tokens: 120_000, files: { [PATH]: '# Goal' } }))
  await $.session.start(START)

  const compacted = await $.session.compact({ trigger: 'plugin', instructions: texts.TRIM_INSTRUCTIONS, messages: TRANSCRIPT.slice(14) })

  expect(compacted).toEqual({ skip: texts.TRIM_SKIP })
})

test('a trim is journaled with what it cut', async ($, on) => {
  const w = world({ tokens: 120_000, files: { [PATH]: '# Goal' } })
  engine(on, w)
  const clock = mock.clock(on, { now: 5_000 })
  await $.session.start(START)
  await $.session.compact({ trigger: 'plugin', instructions: texts.TRIM_INSTRUCTIONS, messages: TRANSCRIPT })
  await clock.settle()

  const entry: Record<string, unknown> = JSON.parse((w.files['/home/.claude/checkpoint-log.jsonl'] ?? '{}').trim())

  expect({ ...entry, at: 'x' }).toEqual({
    at: 'x',
    session: 's1',
    cwd: '/w',
    trigger: 'plugin',
    cause: 'trim',
    beforeTokens: 120_000,
    afterTokens: null,
    stood: true,
    injected: false,
    midTurn: false,
    trackerChars: null,
    trackerCut: false,
    boardChars: null,
    boardCut: false,
    trimmedChars: planTrim(TRANSCRIPT, TRIM).trimmedChars,
  })
})

// What a /compact leaves in the transcript: three user rows that are no prompt of the person's.
const COMPACT_ECHO: SessionMessage[] = [
  { role: 'user', text: '<local-command-caveat>The command below was run directly in Claude Code</local-command-caveat>', toolUses: [], handle: 'e1' },
  { role: 'user', text: `<command-name>/compact</command-name>\n<command-args>${texts.TRIM_INSTRUCTIONS}</command-args>`, toolUses: [], handle: 'e2' },
  { role: 'user', text: '<local-command-stdout>Compacted </local-command-stdout>', toolUses: [], handle: 'e3' },
]

test('the rows a /compact leaves do not count as turns', () => {
  const echoed = [...TRANSCRIPT.slice(0, 14), ...COMPACT_ECHO, ...TRANSCRIPT.slice(14)]

  expect(planTrim(echoed, TRIM).results).toEqual(planTrim(TRANSCRIPT, TRIM).results)
})
