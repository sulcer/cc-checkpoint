// The checkpoint policy: pure, so every rule is tested without a session. The lines are absolute token counts, the
// same on any window: cost and context rot grow with the tokens read, not with their share of the window. No
// checkpoint under `floor`, one reminder per crossing of `remind`, and `regrowth` tokens between compactions.

import type { CheckpointPending, CheckpointPolicy } from '../types'

export type Lines = { floor: number; remind: number; regrowth: number }

export const LINES: Lines = { floor: 150_000, remind: 200_000, regrowth: 60_000 }

export type Pending = CheckpointPending

export type Policy = CheckpointPolicy

export type TrackerStat = { exists: false } | { exists: true; mtimeMs: number; chars: number; longestLine: number }

// A tracker is capped when it is written, at a checkpoint, so it never has to be cut when it is read back.
export const TRACKER_CHARS = 6_000
export const TRACKER_LINE_CHARS = 300

const SHORTEN = 'shorten it (PR heads, SHAs and CI belong in the PRs or on the board), then call Checkpoint again.'

export type Verdict = { taken: Policy } | { refused: string }

export type TurnEndReason = 'answer' | 'aborted' | 'refusal' | 'error'

export const INITIAL: Policy = {
  reminded: false,
  remindedAtMs: null,
  pending: null,
  leftAt: null,
  failedAt: null,
}

// Only for the "Compacted X% → Y%" line the person reads.
export function percentOf(tokens: number | null, engineWindow: number | null): number | null {
  if (tokens === null || engineWindow === null) return null
  return Math.round((tokens / engineWindow) * 100)
}

export function thousands(tokens: number): string {
  return `${Math.round(tokens / 1_000)}K`
}

export function afterToolResult(
  policy: Policy,
  tokens: number | null,
  nowMs: number,
  lines: Lines,
): { policy: Policy; remind: boolean } {
  if (tokens === null) return { policy, remind: false }
  if (tokens < lines.remind) {
    return { policy: { ...policy, reminded: false, remindedAtMs: null }, remind: false }
  }
  if (policy.reminded || policy.pending !== null) return { policy, remind: false }
  return { policy: { ...policy, reminded: true, remindedAtMs: nowMs }, remind: true }
}

export function checkpoint(
  policy: Policy,
  input: { tokens: number | null; tracker: TrackerStat; next: string; trackerPath: string; lines: Lines },
): Verdict {
  const { tokens, tracker, next, trackerPath, lines } = input
  if (policy.pending !== null) {
    return { refused: 'A compaction is already queued for the end of this turn: end your turn.' }
  }
  if (tokens === null) {
    return { refused: 'Your context has not been measured yet: carry on and try again after your next step.' }
  }
  if (tokens < lines.floor) {
    return {
      refused: `Your context is at ${thousands(tokens)} tokens, under the ${thousands(lines.floor)} floor: carry on, your tracker is enough.`,
    }
  }
  if (policy.leftAt !== null && tokens < policy.leftAt + lines.regrowth) {
    return {
      refused: `You were compacted to ${thousands(policy.leftAt)} tokens and are at ${thousands(tokens)}: carry on until ${thousands(policy.leftAt + lines.regrowth)}.`,
    }
  }
  if (!tracker.exists) {
    return {
      refused: `There is no tracker at ${trackerPath}: write it first (Goal, Decisions, Where I am, Next, Dead ends), then call Checkpoint again.`,
    }
  }
  if (tracker.chars > TRACKER_CHARS) {
    return { refused: `Your tracker (${trackerPath}) is ${tracker.chars} characters, over ${TRACKER_CHARS}: ${SHORTEN}` }
  }
  if (tracker.longestLine > TRACKER_LINE_CHARS) {
    return {
      refused: `Your tracker (${trackerPath}) has a line of ${tracker.longestLine} characters, over ${TRACKER_LINE_CHARS}: ${SHORTEN}`,
    }
  }
  if (policy.remindedAtMs !== null && tracker.mtimeMs < policy.remindedAtMs) {
    return {
      refused: `Your tracker (${trackerPath}) has not changed since the reminder: bring it up to date, then call Checkpoint again.`,
    }
  }
  return { taken: { ...policy, pending: { cause: 'checkpoint', next, continues: true } } }
}

export function atTurnEnd(
  policy: Policy,
  input: { tokens: number | null; reason: TurnEndReason; safetyNet: boolean; lines: Lines },
): { policy: Policy; compact: Pending | null } {
  const { tokens, reason, safetyNet, lines } = input
  if (policy.pending !== null) {
    const pending = { ...policy.pending, continues: policy.pending.continues && reason === 'answer' }
    return { policy: { ...policy, pending }, compact: pending }
  }
  if (!safetyNet || reason !== 'answer' || tokens === null || tokens < lines.remind) {
    return { policy, compact: null }
  }
  const last = Math.max(policy.leftAt ?? Number.NEGATIVE_INFINITY, policy.failedAt ?? Number.NEGATIVE_INFINITY)
  if (tokens < last + lines.regrowth) return { policy, compact: null }
  const pending: Pending = { cause: 'safety-net', next: null, continues: false }
  return { policy: { ...policy, pending }, compact: pending }
}

// The prompt cache lives an hour on a subscription: past that, the next call rewrites the whole context at full
// price, and every call after it reads it all again. One cold summary costs less.
export const CACHE_TTL_MS = 3_600_000

// Whether a person's prompt should wait for a compaction: the cache went cold (or a host handed the thread over)
// on a context past the floor. `lastCallMs` null: no call seen, so nothing is known to be cold.
export function coldResume(
  policy: Policy,
  input: { tokens: number | null; lastCallMs: number | null; nowMs: number; handoff: boolean; lines: Lines },
): boolean {
  const { tokens, lastCallMs, nowMs, handoff, lines } = input
  if (policy.pending !== null || tokens === null || tokens < lines.floor) return false
  return handoff || (lastCallMs !== null && nowMs - lastCallMs >= CACHE_TTL_MS)
}

export function afterCompaction(
  policy: Policy,
  input: { ran: boolean; before: number | null; after: number | null },
): { policy: Policy; stood: boolean } {
  const { ran, before, after } = input
  const stood = ran && (after === null || before === null || after < before)
  if (stood) return { policy: { ...INITIAL, leftAt: after }, stood }
  return { policy: { ...policy, pending: null, failedAt: before }, stood }
}
