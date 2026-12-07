import type { Register, SessionMessage } from 'claude-code'

import { type BoardRead, problems } from './board.ts'
import {
  connect,
  ensureExcluded,
  type Io,
  journal,
  ledgerSince,
  ledgerWritten,
  pointer,
  recorded,
  restored,
  type TrackerRead,
} from './io.ts'
import {
  afterCompaction,
  afterToolResult,
  atTurnEnd,
  checkpoint,
  coldResume,
  INITIAL,
  LINES,
  type Lines,
  type Pending,
  percentOf,
  type Policy,
  type TrackerStat,
} from './policy.ts'
import * as texts from './texts.ts'
import { locate } from './tracker.ts'
import { planTrim, TRIM, type TrimOptions } from './trim.ts'

// The engine still counts the turn as running while its end is handled, and refuses a compaction then.
const COMPACT_AFTER_TURN_MS = 500
const CHARS_PER_TOKEN = 4

export const register: Register = (on, options) => {
  const tokensOption = (value: unknown, fallback: number): number =>
    typeof value === 'number' && value > 0 ? value : fallback
  const lines: Lines = {
    floor: tokensOption(options.floorTokens, LINES.floor),
    remind: tokensOption(options.remindTokens, LINES.remind),
    regrowth: tokensOption(options.regrowthTokens, LINES.regrowth),
  }
  const safetyNet = options.turnEndSafetyNet === true
  // A trim writes the prompt cache again from its first change: it waits until it cuts this much.
  const trimLine = typeof options.trimTokens === 'number' && options.trimTokens >= 0 ? options.trimTokens : 100_000
  const trimAtLeast = tokensOption(options.trimAtLeastTokens, 15_000)
  const trimOptions: TrimOptions = {
    ...TRIM,
    keepTurns: typeof options.trimKeepTurns === 'number' && options.trimKeepTurns >= 1 ? options.trimKeepTurns : TRIM.keepTurns,
  }

  let policy: Policy = INITIAL
  let trackerPath: string | null = null
  let ledgerPath: string | null = null
  let boardPath: string | null = null
  let earlierSection: string | null = null
  let engineWindow: number | null = null
  let io: Io | null = null
  let turnRunning = false
  // A headless session (the SDK, -p) compacts only inside a turn: a mod asks for one with /compact.
  let headless = false
  // Main-loop compactions the session.compact hook handled: the compaction a timer asked for reads it to
  // tell whether the hook saw it. And whether one stood in the running turn, whose usage still reads the
  // size from before it.
  let compactions = 0
  let compactedInTurn = false
  // A compaction this mod asked for that the session.compact hook has not seen yet: one at a time, so a turn
  // that ends while it waits (a prompt queued, an SDK host's next message) does not ask for a second.
  let asked = false
  // A /compact this mod asked for that the session.compact hook has not seen yet, served or skipped.
  let waitingForHook = false
  // This load of the mod's code: a reload starts another, which claims the session in `$.state`. The version
  // this load's claim stands at; null when it could not be made.
  const generation = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  let claimed: number | null = null
  // The continuation a checkpoint's compaction earned that is not sent yet. Kept in `$.state`: a reload between the
  // compaction and the send drops the timer that sends it, and the new load sends it instead.
  let owed: string | null = null
  // The version the owed continuation stands at in `$.state`: the load that clears it on that version sends it.
  let owedVersion: number | null = null
  // When the last main-loop model call ended (a turn's end, or a compaction's summary); null: none seen yet.
  let lastCallMs: number | null = null
  let trimming = false

  async function called(live: Io): Promise<void> {
    lastCallMs = await live.now()
    await live.setLastCall(lastCallMs)
  }

  // `via`: the calls to record through; a compaction hook passes its own, which reaches the engine after a reload.
  async function setPolicy(value: Policy, via: Io | null = io): Promise<void> {
    if (value === policy) return
    policy = value
    await via?.save(value).catch(() => undefined)
  }

  // Whether this load still owns the session: its claim, written again on the version it stands at, lands. A
  // write, as a read through session.start's `$` reads one moment. Unknown counts as owned: a wrong "replaced"
  // would leave the checkpoint stuck for good, a wrong "owned" repeats one follow-up at worst.
  async function owned(live: Io): Promise<boolean> {
    if (claimed === null) return true
    const kept = await live.claim(claimed).catch(() => null)
    if (kept === null) return true
    if (!kept.isSet) return false
    claimed = kept.version
    return true
  }

  async function setOwed(text: string | null, via: Io | null = io): Promise<void> {
    if (text === owed) return
    owed = text
    const kept = await via?.keepOwed(text).catch(() => null)
    owedVersion = kept?.version ?? null
  }

  // A load that a reload replaced mid-compaction may have recorded the checkpoint as served, and its continuation as
  // owed, after this load read them. What could not be read is left as this load holds it.
  function adopt(last: Awaited<ReturnType<typeof recorded>>): void {
    if (last.policy !== null) policy = last.policy
    if (last.owed !== null) {
      owed = last.owed.text
      owedVersion = last.owed.version
    }
  }

  // A checkpoint's continuation, owed once its compaction stood (recorded through `live`, the caller's calls) and sent
  // after the compaction is installed, through the calls session.start made.
  async function carryOn(live: Io, path: string, pending: Pending | null, stood: boolean): Promise<void> {
    if (stood) await called(live)
    if (pending === null || !pending.continues) return
    if (!stood && pending.prompt !== undefined) {
      await live.submit(pending.prompt).catch(() => live.log('checkpoint: could not send your held message: send it again.'))
      return
    }
    if (!stood) {
      live.log('checkpoint: the compaction did not run or did not shrink the context, so the work does not continue on its own.')
      return
    }
    await setOwed(pending.prompt === undefined ? texts.continuation(path, pending.next) : texts.resumed(path, pending.prompt), live)
    const sender = io ?? live
    sender.after(0, () => void sendOwed(sender))
  }

  // Sends the owed continuation once: a load a reload replaced leaves it to the new load, and a load whose clear
  // misses leaves it to the load that cleared it first, as two loads can both hold it across a reload.
  async function sendOwed(live: Io): Promise<void> {
    // Both read now: a second send that started before the first cleared it must clear on the version it read.
    const text = owed
    const version = owedVersion
    if (text === null || !(await owned(live))) return
    const cleared = version === null ? null : await live.keepOwed(null, version).catch(() => null)
    owed = null
    owedVersion = cleared?.version ?? null
    if (cleared?.isSet === false) return
    await live
      .submit(text)
      .catch(() => live.log('checkpoint: could not send the continuation; your next prompt resumes the work.'))
  }

  async function askForCompaction(live: Io, instructions: string): Promise<boolean> {
    return live.command('compact', instructions).then(
      () => true,
      (error: unknown) => {
        live.log(`checkpoint: could not ask for a compaction: ${error instanceof Error ? error.message : String(error)}`)
        return false
      },
    )
  }

  function schedule(live: Io, path: string): void {
    if (asked) return
    asked = true
    live.after(COMPACT_AFTER_TURN_MS, () => void compactNow(live, path))
  }

  async function compactNow(live: Io, path: string): Promise<void> {
    const pending = policy.pending
    if (pending === null) {
      asked = false
      return
    }
    const instructions = texts.instructions(path, pending.next)
    const tokens = await live.tokens()
    const seen = compactions
    const result = headless ? null : await live.compact(instructions).catch(() => null)
    // Refused, or headless: a /compact turn, which the session.compact hook finishes. The command settles only
    // once it has run: when the hook never saw it, the checkpoint is let go below as a compaction that did not run.
    if (result === null) {
      waitingForHook = true
      if ((await askForCompaction(live, instructions)) && !waitingForHook) return
      waitingForHook = false
    }
    // Reloaded while this waited: the load since owns the session, the follow-up of this compaction included.
    if (!(await owned(live))) return
    asked = false
    if (compactions !== seen) return
    const compacted = result !== null && result.skip === undefined ? result : null
    // Not compacted, and its checkpoint dropped meanwhile (/clear, a resume): there is nothing to let go.
    if (compacted === null && policy.pending === null) return
    const afterTokens = compacted?.tokensAfter ?? null
    const outcome = afterCompaction(policy, { ran: compacted !== null, before: tokens, after: afterTokens })
    await setPolicy(outcome.policy)
    let tracker: TrackerRead | null = null
    let board: BoardRead | null = null
    if (compacted !== null) {
      const line = texts.compactedLine(percentOf(tokens, engineWindow), percentOf(afterTokens, engineWindow), pending.cause)
      const back = await restored(live.read, { tracker: path, ledger: ledgerPath ?? '', board: boardPath ?? '' }, line, await live.now())
      tracker = back.tracker
      board = back.board
      for (const text of back.messages) await live.append(text).catch(() => null)
    }
    void journal(live, {
      trigger: 'plugin',
      cause: pending.cause,
      beforeTokens: tokens,
      afterTokens,
      stood: outcome.stood,
      injected: tracker !== null,
      midTurn: false,
      trackerChars: tracker?.chars ?? null,
      trackerCut: tracker?.cut ?? false,
      boardChars: board?.chars ?? null,
      boardCut: board?.cut ?? false,
    })
    await carryOn(live, path, pending, outcome.stood)
  }

  function scheduleTrim(live: Io): void {
    if (trimming) return
    trimming = true
    live.after(COMPACT_AFTER_TURN_MS, () => {
      const done = () => {
        trimming = false
      }
      if (asked || policy.pending !== null || turnRunning) return done()
      // Not $.session.compact: a mod's own call from a timer skips its own session.compact hook, which answers the trim.
      const asking = askForCompaction(live, texts.TRIM_INSTRUCTIONS)
      void asking.then(done, done)
    })
  }

  on('session.start', async ($, e, next) => {
    io = connect($, e.cwd, generation)
    headless = !e.isInteractive
    const live = io
    const place = await locate((argv, init) => $.process.run(argv, init), e.cwd)
    trackerPath = place.path
    ledgerPath = place.ledger
    boardPath = place.board
    if (place.exclude !== null) await ensureExcluded(live, place.exclude)
    const startedAt = await $.session.usage().then((usage) => usage.startedAt, () => null)
    earlierSection = await pointer(live, await $.fs.stat(place.path).catch(() => null), place.path, startedAt)
    await ledgerSince($, live, place.ledger, startedAt)
    adopt(await recorded($))
    claimed = await live.claim().then(
      (claim) => claim.version,
      () => null,
    )
    if (owed !== null) live.after(0, () => void sendOwed(live))
    engineWindow = await live.window()
    lastCallMs = await live.lastCall()
    // A reload starts with nothing asked, as it cannot tell whether the /compact of a waiting checkpoint is still
    // queued or was dropped: it asks again. When both come, the first serves the checkpoint, the second is skipped.
    if (policy.pending !== null) schedule(live, place.path)
    return next(e)
  })

  // A plain tool, not $.tool.register: a registered tool is served over a local port, which hosts list as a server.
  on('tool.list', async (_$, e, next) => {
    const listed = await next(e)
    // A deny below leaves no list: an answer of only this tool would take every other tool out of the pool.
    if (listed.value === undefined) return listed
    return {
      value: [
        ...listed.value,
        {
          name: texts.TOOL_NAME,
          description: texts.toolDescription(lines.floor),
          mcp: false,
          inputSchema: {
            type: 'object',
            properties: { next: { type: 'string', description: texts.NEXT_DESCRIPTION } },
            required: ['next'],
          },
        },
      ],
    }
  })

  on('session.end', async ($, e, next) => {
    turnRunning = false
    compactedInTurn = false
    asked = false
    if (e.reason === 'clear' || e.reason === 'resume') {
      await setPolicy(INITIAL)
      await setOwed(null)
    }
    // No session.start follows a /clear: the fresh session's pointer is made here.
    const path = trackerPath
    const live = io
    if (e.reason === 'clear' && path !== null && live !== null) {
      earlierSection = await pointer(live, await $.fs.stat(path).catch(() => null), path, await $.clock.now())
    } else if (e.reason === 'resume') {
      earlierSection = null
    }
    return next(e)
  })

  on('prompt.compose', async (_$, e, next) => {
    const composed = await next(e)
    if (trackerPath === null) return composed
    const section = { id: 'checkpoint:tracker', text: texts.passage(trackerPath, ledgerPath ?? '', boardPath ?? '', lines.floor), scope: 'session' as const }
    const earlier =
      earlierSection === null ? [] : [{ id: 'checkpoint:earlier', text: earlierSection, scope: 'session' as const }]
    return { ...composed, sections: [...composed.sections, section, ...earlier] }
  })

  on('turn.start', async ($, e, next) => {
    const live = io
    if (e.agentId === undefined) {
      turnRunning = true
      compactedInTurn = false
      // Else this turn's end would write the stale policy back, and the /compact asked again would serve it twice.
      adopt(await recorded($))
      // The work goes on in this turn: a continuation still owed (a prompt came first, or a reload left it) is stale.
      // A held prompt is the person's own message, so it stays owed.
      if (owed === null || !texts.isResumed(owed)) await setOwed(null)
      // The model can change between turns (/model): the compaction window with it.
      if (live !== null) engineWindow = await live.window()
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const ended = await next(e)
    const live = io
    const path = trackerPath
    if (e.agentId !== undefined || live === null || path === null) return ended
    turnRunning = false
    await called(live)
    // A compaction inside this turn: usage reads no size, or the one from before it, until the next response.
    if (compactedInTurn && policy.pending === null) return ended
    const tokens = await live.tokens()
    const decided = atTurnEnd(policy, { tokens, reason: e.reason, safetyNet, lines })
    await setPolicy(decided.policy)
    if (decided.compact !== null) schedule(live, path)
    else if (trimLine > 0 && !asked && !trimming && policy.pending === null && (tokens ?? 0) >= trimLine) {
      const messages = await $.session.messages().catch(() => null)
      const worth = messages !== null && !('deny' in messages) && planTrim(messages, trimOptions).trimmedChars / CHARS_PER_TOKEN >= trimAtLeast
      if (worth) scheduleTrim(live)
    }
    return ended
  })

  // A prompt cannot wait at turn.start: the engine compacts only between turns. So the person's prompt is held here,
  // the session compacted, and the prompt sent after it.
  on('prompt.submit', async ($, e, next) => {
    const live = io
    const path = trackerPath
    const person = e.origin.kind === 'composer' || e.origin.kind === 'sdk' || e.origin.kind === 'bridge'
    const plain = e.turnId === undefined && e.command === undefined && e.isMeta === undefined && e.attachments === undefined
    if (live === null || path === null || !person || !plain || asked) return next(e)
    const cold = coldResume(policy, {
      tokens: await live.tokens(),
      lastCallMs,
      nowMs: await $.clock.now(),
      handoff: texts.isHandoff(e.text),
      lines,
    })
    if (!cold) return next(e)
    await setPolicy({ ...policy, pending: { cause: 'cold-resume', next: null, continues: true, prompt: e.text } })
    schedule(live, path)
    return { drop: texts.COLD_DROP }
  })

  on('tool.call', async ($, e, next) => {
    const path = trackerPath
    const live = io
    if (String(e.tool) === texts.TOOL_NAME) {
      if (e.agentId !== undefined) return { deny: texts.SUBAGENT_REFUSAL }
      if (path === null || live === null) return { deny: 'checkpoint: no tracker place in this session.' }
      const raw = (e as { next?: unknown }).next
      const nextStep = typeof raw === 'string' ? raw.trim() : ''
      if (nextStep === '') return { deny: texts.MISSING_NEXT }
      const stat = await $.fs.stat(path).catch(() => null)
      const content = stat?.kind === 'file' ? await $.fs.read(path).catch(() => null) : null
      const tracker: TrackerStat =
        stat === null || content === null || content.trim() === ''
          ? { exists: false }
          : {
              exists: true,
              mtimeMs: stat.mtimeMs,
              chars: content.trim().length,
              longestLine: Math.max(0, ...content.split('\n').map((line) => line.length)),
            }
      const verdict = checkpoint(policy, { tokens: await live.tokens(), tracker, next: nextStep, trackerPath: path, lines })
      if ('refused' in verdict) return { deny: verdict.refused }
      await setPolicy(verdict.taken)
      return { result: texts.taken(nextStep) }
    }
    const result = await next(e)
    if (e.agentId !== undefined || path === null || live === null || result.deny !== undefined) return result
    if (ledgerPath !== null) await ledgerWritten($, ledgerPath)
    const board = boardPath
    const tool = String(e.tool)
    const onBoard = board !== null && (tool === 'Write' || tool === 'Edit' || tool === 'MultiEdit') && (e as { file_path?: unknown }).file_path === board
    const found = onBoard ? problems((await $.fs.read(board).catch(() => '')).trim()) : []
    const tokens = await live.tokens()
    const seen = afterToolResult(policy, tokens, await $.clock.now(), lines)
    await setPolicy(seen.policy)
    const added = [
      ...(found.length === 0 || board === null ? [] : [texts.boardProblems(board, found)]),
      ...(seen.remind && tokens !== null ? [texts.reminder(tokens, path)] : []),
    ]
    if (added.length === 0) return result
    return { ...result, context: [...(result.context ?? []), ...added] }
  }).catch((_$, e, next) => next(e))

  on('session.compact', async ($, e, next) => {
    const path = trackerPath
    if (e.agentId !== undefined || path === null || io === null) return next(e)
    // Claude Code's idle summary is used on the next message once the prompt cache has expired (its changelog): a
    // compaction this mod did not decide. The cost: a later compaction cannot reuse a summary prepared ahead.
    if (e.trigger === 'precompute') return { skip: texts.PRECOMPUTE_SKIP }
    // A reload during this compaction cuts off the `$` session.start kept: this hook records through its own.
    const live = connect($, io.cwd, generation)
    if (texts.isTrim(e.instructions)) {
      const plan = planTrim(e.messages, trimOptions)
      if (plan.results === 0) return { skip: texts.TRIM_SKIP }
      const before = await live.tokens()
      await journal(live, {
        trigger: e.trigger,
        cause: 'trim',
        beforeTokens: before,
        afterTokens: null,
        stood: true,
        injected: false,
        midTurn: turnRunning,
        trackerChars: null,
        trackerCut: false,
        boardChars: null,
        boardCut: false,
        trimmedChars: plan.trimmedChars,
      })
      return before === null ? { messages: plan.messages } : { messages: plan.messages, tokensBefore: before }
    }
    adopt(await recorded($))
    const ours = texts.isModCompaction(e.instructions)
    if (ours) waitingForHook = false
    asked = false
    // A /compact of this mod left over (its checkpoint served, or dropped by /clear or a resume), or a second
    // one asked after a reload: skipped. Else it serves the checkpoint waiting now, which may be a newer one.
    if (ours && policy.pending === null) {
      // A continuation a load that a reload replaced owed and could not send: the /compact the load since asked sends it.
      if (owed !== null) live.after(0, () => void sendOwed(live))
      return { skip: texts.QUEUED_SKIP }
    }
    const line = texts.instructions(path, null)
    const given = ours ? texts.instructions(path, policy.pending?.next ?? null) : (e.instructions ?? '')
    const instructions = given.includes(path) ? given : given === '' ? line : `${given}\n${line}`
    const result = await next({ ...e, instructions })
    compactions += 1
    const pending = policy.pending
    // Only a compaction between turns continues on its own: one inside a turn leaves that turn running.
    const continuing = turnRunning ? null : pending
    if (result.skip !== undefined) {
      if (pending !== null) {
        const before = await live.tokens()
        await setPolicy(afterCompaction(policy, { ran: false, before, after: null }).policy, live)
      }
      await carryOn(live, path, continuing, false)
      return result
    }
    const before = result.tokensBefore ?? null
    const after = result.tokensAfter ?? null
    // A native auto-compact serves no checkpoint: it fires inside a turn, past the engine's own line.
    const cause = e.trigger === 'auto' ? e.trigger : (pending?.cause ?? e.trigger)
    const headline = texts.compactedLine(percentOf(before, engineWindow), percentOf(after, engineWindow), cause)
    const back = await restored(
      (p) => $.fs.read(p),
      { tracker: path, ledger: ledgerPath ?? '', board: boardPath ?? '' },
      headline,
      await live.now(),
    )
    const { tracker, board } = back
    const restoredRows: SessionMessage[] = back.messages.map((text) => ({ role: 'user', text, toolUses: [] }))
    const [summary, ...kept] = result.messages
    const messages = summary === undefined ? restoredRows : [summary, ...restoredRows, ...kept]
    const outcome = afterCompaction(policy, { ran: true, before, after })
    await setPolicy(outcome.policy, live)
    if (outcome.stood) compactedInTurn = turnRunning
    // Awaited: after a reload, a load's calls stop reaching the engine once its hook returns.
    await journal(live, {
      trigger: e.trigger,
      cause: pending?.cause ?? null,
      beforeTokens: result.tokensBefore ?? null,
      afterTokens: result.tokensAfter ?? null,
      stood: outcome.stood,
      injected: tracker !== null,
      midTurn: turnRunning,
      trackerChars: tracker?.chars ?? null,
      trackerCut: tracker?.cut ?? false,
      boardChars: board?.chars ?? null,
      boardCut: board?.cut ?? false,
    })
    await carryOn(live, path, continuing, outcome.stood)
    return { ...result, messages }
  }).catch((_$, e, next) => next(e))
}
