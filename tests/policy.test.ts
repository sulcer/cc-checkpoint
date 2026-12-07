import { expect, test } from 'claude-code/testing'

import {
  afterCompaction,
  afterToolResult,
  atTurnEnd,
  checkpoint,
  INITIAL,
  LINES,
  percentOf,
  type Policy,
} from '../hooks/policy.ts'

const REMINDED: Policy = { ...INITIAL, reminded: true, remindedAtMs: 1_000 }
const TRACKER = { exists: true, mtimeMs: 2_000, chars: 400, longestLine: 80 } as const
const PATH = '/w/.checkpoint-tracker.md'

// percentOf

test('an unmeasured context has no percent', () => {
  expect(percentOf(null, 1_000_000)).toBe(null)
})

test('the percent is of the engine window', () => {
  expect(percentOf(677_000, 967_000)).toBe(70)
})

test('without a window there is no percent', () => {
  expect(percentOf(200_000, null)).toBe(null)
})

// the lines

test('the default lines are absolute token counts', () => {
  expect(LINES).toEqual({ floor: 150_000, remind: 200_000, regrowth: 60_000 })
})

// afterToolResult

test('under the line nothing is reminded', () => {
  expect(afterToolResult(INITIAL, 199_000, 5_000, LINES)).toEqual({ policy: INITIAL, remind: false })
})

test('crossing the line reminds once and records when', () => {
  expect(afterToolResult(INITIAL, 200_000, 5_000, LINES)).toEqual({
    policy: { ...INITIAL, reminded: true, remindedAtMs: 5_000 },
    remind: true,
  })
})

test('the line is the same on any window size', () => {
  expect(afterToolResult(INITIAL, 210_000, 5_000, LINES).remind).toBe(true)
})

test('a reminder already given above the line is not repeated', () => {
  expect(afterToolResult(REMINDED, 340_000, 5_000, LINES)).toEqual({ policy: REMINDED, remind: false })
})

test('dropping under the line re-arms the reminder', () => {
  expect(afterToolResult(REMINDED, 120_000, 5_000, LINES)).toEqual({ policy: INITIAL, remind: false })
})

test('a queued compaction holds the reminder back', () => {
  const pending: Policy = { ...INITIAL, pending: { cause: 'checkpoint', next: 'x', continues: true } }
  expect(afterToolResult(pending, 320_000, 5_000, LINES)).toEqual({ policy: pending, remind: false })
})

test('an unmeasured context changes nothing', () => {
  expect(afterToolResult(REMINDED, null, 5_000, LINES)).toEqual({ policy: REMINDED, remind: false })
})

test('the reminder follows lines from the options', () => {
  expect(afterToolResult(INITIAL, 60_000, 5_000, { floor: 30_000, remind: 50_000, regrowth: 10_000 }).remind).toBe(true)
})

// checkpoint

const input = (tokens: number | null, tracker = TRACKER as Parameters<typeof checkpoint>[1]['tracker']) =>
  ({ tokens, tracker, next: 'n', trackerPath: PATH, lines: LINES }) as const

test('a checkpoint is refused while a compaction is queued', () => {
  const pending: Policy = { ...INITIAL, pending: { cause: 'safety-net', next: null, continues: false } }
  expect(checkpoint(pending, input(320_000))).toEqual({
    refused: 'A compaction is already queued for the end of this turn: end your turn.',
  })
})

test('a checkpoint is refused before the context is measured', () => {
  expect(checkpoint(INITIAL, input(null))).toEqual({
    refused: 'Your context has not been measured yet: carry on and try again after your next step.',
  })
})

test('a checkpoint is refused under the floor', () => {
  expect(checkpoint(INITIAL, input(140_000))).toEqual({
    refused: 'Your context is at 140K tokens, under the 150K floor: carry on, your tracker is enough.',
  })
})

test('a checkpoint just past the floor on a 1M window is taken', () => {
  expect(checkpoint(INITIAL, input(160_000))).toEqual({
    taken: { ...INITIAL, pending: { cause: 'checkpoint', next: 'n', continues: true } },
  })
})

test('a checkpoint is refused until the context regrew past the last compaction', () => {
  const left: Policy = { ...INITIAL, leftAt: 110_000 }
  expect(checkpoint(left, input(160_000))).toEqual({
    refused: 'You were compacted to 110K tokens and are at 160K: carry on until 170K.',
  })
})

test('a checkpoint is refused without a tracker', () => {
  expect(checkpoint(INITIAL, input(300_000, { exists: false }))).toEqual({
    refused: `There is no tracker at ${PATH}: write it first (Goal, Decisions, Where I am, Next, Dead ends), then call Checkpoint again.`,
  })
})

test('a checkpoint is refused when the tracker is older than the reminder', () => {
  expect(checkpoint(REMINDED, input(300_000, { ...TRACKER, mtimeMs: 500 }))).toEqual({
    refused: `Your tracker (${PATH}) has not changed since the reminder: bring it up to date, then call Checkpoint again.`,
  })
})

test('a checkpoint after the reminder with a fresh tracker is taken', () => {
  expect(checkpoint(REMINDED, { ...input(300_000), next: 'open the PR' })).toEqual({
    taken: { ...REMINDED, pending: { cause: 'checkpoint', next: 'open the PR', continues: true } },
  })
})

test('a checkpoint is refused with a tracker over 6,000 characters', () => {
  expect(checkpoint(INITIAL, input(300_000, { ...TRACKER, chars: 9_000 }))).toEqual({
    refused: `Your tracker (${PATH}) is 9000 characters, over 6000: shorten it (PR heads, SHAs and CI belong in the PRs or on the board), then call Checkpoint again.`,
  })
})

test('a checkpoint is refused with a tracker line over 300 characters', () => {
  expect(checkpoint(INITIAL, input(300_000, { ...TRACKER, longestLine: 900 }))).toEqual({
    refused: `Your tracker (${PATH}) has a line of 900 characters, over 300: shorten it (PR heads, SHAs and CI belong in the PRs or on the board), then call Checkpoint again.`,
  })
})

// atTurnEnd

const TAKEN: Policy = { ...REMINDED, pending: { cause: 'checkpoint', next: 'n', continues: true } }
const turnEnd = (tokens: number | null, reason: 'answer' | 'aborted' | 'error', safetyNet: boolean) =>
  ({ tokens, reason, safetyNet, lines: LINES }) as const

test('a turn that answers after a checkpoint compacts and continues', () => {
  expect(atTurnEnd(TAKEN, turnEnd(300_000, 'answer', false))).toEqual({
    policy: TAKEN,
    compact: { cause: 'checkpoint', next: 'n', continues: true },
  })
})

test('a stopped turn after a checkpoint compacts without continuing', () => {
  const stopped: Policy = { ...REMINDED, pending: { cause: 'checkpoint', next: 'n', continues: false } }
  expect(atTurnEnd(TAKEN, turnEnd(300_000, 'aborted', false))).toEqual({
    policy: stopped,
    compact: { cause: 'checkpoint', next: 'n', continues: false },
  })
})

test('a failed turn after a checkpoint compacts without continuing', () => {
  const failed: Policy = { ...REMINDED, pending: { cause: 'checkpoint', next: 'n', continues: false } }
  expect(atTurnEnd(TAKEN, turnEnd(300_000, 'error', false))).toEqual({
    policy: failed,
    compact: { cause: 'checkpoint', next: 'n', continues: false },
  })
})

test('without the safety net a turn past the line is left alone', () => {
  expect(atTurnEnd(INITIAL, turnEnd(320_000, 'answer', false))).toEqual({ policy: INITIAL, compact: null })
})

test('the safety net compacts a turn that ends past the line', () => {
  const pending = { cause: 'safety-net', next: null, continues: false } as const
  expect(atTurnEnd(INITIAL, turnEnd(210_000, 'answer', true))).toEqual({
    policy: { ...INITIAL, pending },
    compact: pending,
  })
})

test('the safety net waits for regrowth past the last compaction', () => {
  const left: Policy = { ...INITIAL, leftAt: 160_000 }
  expect(atTurnEnd(left, turnEnd(210_000, 'answer', true))).toEqual({ policy: left, compact: null })
})

test('the safety net waits for regrowth past a compaction that did not shrink', () => {
  const failed: Policy = { ...INITIAL, failedAt: 205_000 }
  expect(atTurnEnd(failed, turnEnd(250_000, 'answer', true))).toEqual({ policy: failed, compact: null })
})

test('the safety net leaves a stopped turn alone', () => {
  expect(atTurnEnd(INITIAL, turnEnd(360_000, 'aborted', true))).toEqual({ policy: INITIAL, compact: null })
})

test('the safety net leaves a turn under the line alone', () => {
  expect(atTurnEnd(INITIAL, turnEnd(190_000, 'answer', true))).toEqual({ policy: INITIAL, compact: null })
})

// afterCompaction

test('a compaction that shrank the context re-arms everything', () => {
  const before: Policy = { ...TAKEN, failedAt: 205_000 }
  expect(afterCompaction(before, { ran: true, before: 210_000, after: 40_000 })).toEqual({
    policy: { ...INITIAL, leftAt: 40_000 },
    stood: true,
  })
})

test('a compaction that left the context no smaller did not stand', () => {
  const before: Policy = { ...TAKEN, leftAt: 40_000 }
  expect(afterCompaction(before, { ran: true, before: 210_000, after: 210_000 })).toEqual({
    policy: { ...REMINDED, leftAt: 40_000, failedAt: 210_000 },
    stood: false,
  })
})

test('a compaction that did not run did not stand', () => {
  expect(afterCompaction(TAKEN, { ran: false, before: 210_000, after: null })).toEqual({
    policy: { ...REMINDED, failedAt: 210_000 },
    stood: false,
  })
})

test('a compaction that ran without a size stood', () => {
  expect(afterCompaction(TAKEN, { ran: true, before: 210_000, after: null })).toEqual({
    policy: INITIAL,
    stood: true,
  })
})
