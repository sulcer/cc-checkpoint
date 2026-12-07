// Everything the model reads from this mod. PASSAGE goes in the system prompt, so it must read the same for a
// whole thread: no percents or times in it, or every turn loses the prompt cache.

import { thousands } from './policy.ts'

export const TOOL_NAME = 'Checkpoint'

export function passage(trackerPath: string, ledgerPath: string, boardPath: string, floor: number): string {
  return [
    '# Checkpoints',
    `In the main conversation (never as a subagent), keep a tracker file at ${trackerPath} for any task longer than a few steps. Keep it under about 60 lines and 6,000 characters, each line under about 200 characters (no SHAs, CI run ids or PR heads: they belong in the PRs), in five sections: Goal; Decisions (each with why); Where I am; Next; Dead ends (what failed, so it is not retried). It is not a to-do list: the task tools hold that. Update it once a turn, at its end, at a checkpoint or when you stop; not after each step. Never put secrets in it.`,
    `Keep PR, CI and running-children state on the board at ${boardPath}, never in the tracker. It is JSON, at most 6,000 characters: {"items": [{"id": "pr-123", "kind": "pr", "what": "<the work, one line>", "state": "checks red: lint", "link": "<url>", "waitingOn": "me", "updated": "<ISO time>"}]}. kind is pr, ci, child or other; link and waitingOn are optional; no other keys. Only the main conversation writes it: children and PR watchers report to you. Update a row and its updated time when its state changes; drop it once its work is merged or done and nothing waits on it.`,
    `When the person states a preference, a decision or a correction, append it to the ledger at ${ledgerPath} in the same turn, as one line in their own words: - YYYY-MM-DD "<their words>" → <the rule in one line> (where: thread or PR). Never edit or delete a line: a newer line that names an older one retires it. Keep task state out of it.`,
    'After any compaction your ledger, your tracker and your board are put back into the conversation: read them before going on.',
    `When told your context is filling, or at a good point once it is past about ${thousands(floor)} tokens, bring the tracker up to date, call ${TOOL_NAME} with what comes next, then end your turn: you will be compacted and handed your tracker to carry on. When the task is done, just answer: no checkpoint.`,
    'To hand work to a new session, write a spec or a launch prompt. Memory keeps lessons that outlive the task; task state stays in the tracker, the board, the SPEC.md or the PR.',
  ].join('\n')
}

export function reminder(tokens: number, trackerPath: string): string {
  return `[checkpoint] Your context is at ${thousands(tokens)} tokens. At the next good point (between steps, not halfway through an edit): bring your tracker (${trackerPath}) up to date, call ${TOOL_NAME} with what comes next, then end your turn. You will be compacted and handed your tracker to carry on.`
}

// How the instructions of this mod's /compact begin: the mark isModCompaction knows them by. Never change it. A
// reload must know a /compact that the code before it sent; the rest of the wording is free to change.
const COMPACT_MARK = "Keep that this task's tracker is "

export function instructions(trackerPath: string, next: string | null): string {
  const keep = `${COMPACT_MARK}${trackerPath}, that it is put back after this summary, and that it is read before going on`
  return next === null ? `${keep}.` : `${keep}; and the task in hand: ${next}`
}

// Whether a compaction's instructions, as received, are a /compact this mod asked for, whatever checkpoint and
// whichever version of this code asked: told apart by the mark, as a reload forgets what was asked.
export function isModCompaction(given: string | undefined): boolean {
  return given?.trimStart().startsWith(COMPACT_MARK) ?? false
}

const CAUSES: Record<string, string> = { 'safety-net': 'turn ended past the line', 'cold-resume': 'cold cache on resume' }

// The line the agent opens its next reply with, so the person sees the compaction: percents of the engine window.
export function compactedLine(from: number | null, to: number | null, cause: string): string {
  const span = from === null || to === null ? '' : ` ${from}% → ${to}%`
  return `Compacted${span} (${CAUSES[cause] ?? cause})`
}

export function ledgerMessage(ledgerPath: string, content: string): string {
  return `[checkpoint] The person's standing decisions and corrections, from your ledger (${ledgerPath}), word for word: check what you do next against them.\n\n<ledger>\n${content}\n</ledger>`
}

export function trackerMessage(trackerPath: string, content: string | null, line: string): string {
  const head = `[checkpoint] You were compacted. Open your next reply with this line: "${line}".`
  if (content === null) return `${head} There is no tracker at ${trackerPath} yet: if this task goes on, start one.`
  return `${head} Your tracker (${trackerPath}), as it stands:\n\n<tracker>\n${content}\n</tracker>`
}

// A section of its own, apart from the passage: a tracker that an earlier session (or one before /clear) left.
export function earlier(trackerPath: string, writtenAt: string, goal: string | null): string {
  const about = goal === null ? '' : ` Its goal: ${goal.replace(/[.\s]+$/, '')}.`
  return [
    '# Earlier tracker',
    `An earlier session left a tracker at ${trackerPath} (last written ${writtenAt}).${about} If you continue that work, read it first and keep it up to date. For other work, write a new tracker over it.`,
  ].join('\n')
}

export function continuation(trackerPath: string, next: string | null): string {
  const rest = next === null ? 'carry on with the task.' : `carry on: ${next}`
  return `[checkpoint] You were compacted at your checkpoint. Read your tracker (${trackerPath}) above, then ${rest}`
}

export const COLD_DROP =
  'checkpoint: the prompt cache went cold on a large context, so the session is compacted first; your message follows on its own.'

// The text T3 Code opens a thread handed to another session with.
const HANDOFF_MARK = 'Context handoff (delta_since_target_last_seen)'

export function isHandoff(text: string): boolean {
  return text.includes(HANDOFF_MARK)
}

// How a held prompt sent after its compaction begins: unlike a continuation, a turn that starts first leaves it owed.
const RESUMED_MARK = '[checkpoint] You were compacted before this message'

export function isResumed(text: string): boolean {
  return text.startsWith(RESUMED_MARK)
}

export function resumed(trackerPath: string, prompt: string): string {
  return `${RESUMED_MARK}, as the prompt cache had gone cold. Read your ledger and your tracker (${trackerPath}) above. The person's message, as they sent it:\n\n${prompt}`
}

export function taken(next: string): string {
  return `Checkpoint taken. End your turn now: you will be compacted, handed your tracker, and asked to carry on with: ${next}`
}

export function toolDescription(floor: number): string {
  return `Ask to be compacted at a good point: call it once your tracker is up to date, with what comes next, then end your turn. You are compacted when the turn ends, your tracker is put back, and you are asked to carry on. Not for a finished task: then just answer. Refused under about ${thousands(floor)} tokens of context, without a tracker, or when the tracker is older than the reminder.`
}

export const NEXT_DESCRIPTION = 'What comes next, in one to three lines: the tracker holds the details.'

export const QUEUED_SKIP = 'checkpoint: the compaction this mod queued is no longer needed.'

export const PRECOMPUTE_SKIP = 'checkpoint: this session compacts when the checkpoint mod decides, not ahead of time.'

export const SUBAGENT_REFUSAL = 'Only the main conversation takes checkpoints: carry on with your task.'

export const MISSING_NEXT = 'Say what comes next in `next`, then call Checkpoint again.'

// Never change it: a reload must know a trim the code before it asked for.
export const TRIM_INSTRUCTIONS = 'checkpoint: trim old tool results, no summary.'

export function isTrim(given: string | undefined): boolean {
  return given?.trimStart().startsWith(TRIM_INSTRUCTIONS) ?? false
}

export const TRIM_SKIP = 'checkpoint: no old tool result is large enough to trim.'

export function boardMessage(boardPath: string, content: string, stale: readonly string[]): string {
  const old = stale.length === 0 ? '' : ` Not updated for 24 hours: ${stale.join(', ')}.`
  return `[checkpoint] Your board (${boardPath}), word for word: the PR, CI and child state you last wrote. Check a row live (the PR, the run, the child) before you act on it or report it.${old}\n\n<board>\n${content}\n</board>`
}

export function boardProblems(boardPath: string, found: readonly string[]): string {
  return `[checkpoint] Your board (${boardPath}) has problems: ${found.join('; ')}. Fix it now: it is put back after every compaction.`
}
