# checkpoint: design

## Problem

A long Claude Code session fills its context window. The engine then compacts it: a model writes a summary of the conversation, and the summary replaces it. Two things go wrong.

1. **The timing is wrong.** The engine compacts when a size limit is hit, often in the middle of a step. On a 1M-token window the limit is near 967K tokens. Long before that, each call is slow and expensive, because every call reads the whole context again.
2. **The summary is lossy.** A summary keeps the gist of the work. It often drops the exact things the agent needs to continue: a rule the person stated once, a decision and its reason, an approach that already failed, the state of a pull request.

## Goals

- The agent chooses when to compact, at a point between steps.
- The agent's working state survives every compaction word for word, independent of the summarizer.
- The context stays in a band where calls are cheap and fast.
- Nothing is lost when the mod or the engine does something unexpected: a reload, a refused compaction, a cold cache.

## Non-goals

- A better summary. The mod keeps the engine's summary and adds its own state beside it.
- Memory across tasks. Lessons that outlive a task belong in the engine's memory or the repository.
- Replacing the engine's auto-compact. It stays on as the backstop for one long turn.

## Overview

```mermaid
flowchart LR
  subgraph Engine["Claude Code engine"]
    H1[session.start]
    H2[prompt.compose]
    H3[tool.call]
    H4[turn.complete]
    H5[prompt.submit]
    H6[session.compact]
  end
  subgraph Mod["checkpoint mod"]
    P[policy.ts<br/>pure rules]
    R[register.ts<br/>hook wiring]
    T[trim.ts<br/>trim plan]
    B[board.ts<br/>board checks]
  end
  subgraph Disk["Files beside the work"]
    L[(ledger.md)]
    K[(tracker.md)]
    J[(board.json)]
    G[(checkpoint-log.jsonl)]
  end
  Engine <--> R
  R --> P
  R --> T
  R --> B
  R <--> Disk
```

The mod is a set of hooks on the engine. All decisions are in `policy.ts`, a set of pure functions that take the current policy and a measurement and return the next policy. `register.ts` wires the hooks to the policy and does the input and output. This split lets the tests check every rule without a session.

## State

### Files the agent writes

The agent keeps three files at the git worktree root. The mod adds them to `.git/info/exclude`, so they never enter the repository.

| File | Holds | Size rule | After a compaction |
|---|---|---|---|
| `.checkpoint-ledger.md` | The person's preferences, decisions and corrections, in their own words. Append-only: a newer line retires an older one by naming it. | None | Put back first, never cut. |
| `.checkpoint-tracker.md` | Goal, Decisions, Where I am, Next, Dead ends. | 6,000 characters, lines under 300, checked at checkpoint time | Put back. Above 12,000 characters, the oldest "Where I am" lines are dropped and counted. |
| `.checkpoint-board.json` | Live state: pull requests, CI runs, subagents. One row each, with an `updated` time. | 6,000 characters and a fixed schema, checked after each write | Put back. Rows older than 24 hours are flagged to check live. |

Each file has one kind of content, because each kind ages differently:

- **The ledger is permanent.** The person's words are the facts a summary loses most often, and paraphrasing them changes them. So they are never cut and never rewritten.
- **The tracker is the task.** It changes at each step, and the agent rewrites it.
- **The board goes stale on its own.** A pull request can merge while the agent sleeps. So the board is JSON with a time on each row, and the agent is told to check a row before it acts on it. JSON also gets overwritten less by accident than Markdown.

### Session state

The mod keeps its own state in the engine's per-session store, so a reload of the mod's code does not lose it:

| Key | Holds |
|---|---|
| `policy` | `reminded`, `remindedAtMs`, `pending` (a compaction waiting to run), `leftAt` (size after the last compaction), `failedAt` |
| `continuation` | The message owed to the agent after a compaction, with a version |
| `generation` | Which load of the mod owns the session |
| `ledgerSeen` | The ledger's change time that this session already has in context |

## Token lines

```mermaid
flowchart LR
  A["0"] --- B["100K<br/>trim may run"] --- C["150K<br/>Checkpoint allowed"] --- D["200K<br/>reminder"] --- E["400K<br/>engine auto-compact<br/>(recommended setting)"]
```

The lines are absolute token counts, not a percent of the window. Cost and quality depend on how many tokens each call reads, not on the share of the window that they fill. A 300K context costs the same on a 400K window as on a 1M window.

| Option | Default | Rule |
|---|---|---|
| `trimTokens` | 100,000 | Trim old tool results at turn end. |
| `floorTokens` | 150,000 | Refuse a checkpoint below this. The tracker alone is enough. |
| `remindTokens` | 200,000 | Remind the agent once per crossing. |
| `regrowthTokens` | 60,000 | Refuse a checkpoint until the context grows this much past the last compaction. |

## The checkpoint loop

```mermaid
sequenceDiagram
  participant A as Agent
  participant M as Mod
  participant E as Engine
  A->>E: tool call
  E->>M: tool.call (context at 205K)
  M-->>A: tool result + reminder
  A->>A: update tracker
  A->>M: Checkpoint(next)
  M->>M: check floor, regrowth, tracker
  M-->>A: taken: end your turn
  A->>E: final answer
  E->>M: turn.complete
  M->>E: compact (500 ms later)
  E->>M: session.compact
  M->>E: summary + ledger + tracker + board
  M->>E: submit continuation
  E->>A: "carry on: <next>"
  A->>A: opens with "Compacted 21% → 3% (checkpoint)"
```

The mod compacts after the turn, not during it. The engine refuses a compaction while a turn runs, and a step cut in half is the worst place to lose detail.

### Policy states

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Reminded: tool result at or above 200K
  Reminded --> Idle: context drops below 200K
  Reminded --> Pending: Checkpoint taken
  Idle --> Pending: Checkpoint taken (past 150K)
  Idle --> Pending: safety net at turn end (option)
  Idle --> Pending: cold resume (prompt held)
  Pending --> Compacted: compaction stands
  Pending --> Failed: refused, skipped or did not shrink
  Compacted --> Idle: leftAt = size after
  Failed --> Idle: failedAt = size before
```

A checkpoint is refused when:

- the context is under the floor, or has not grown `regrowthTokens` since the last compaction;
- there is no tracker, or it is empty or cannot be read;
- the tracker is over its size rules;
- the tracker has not changed since the reminder;
- a compaction is already waiting.

Each refusal tells the agent what to do, so it can fix the cause and call again.

## Trimming old tool results

Most of a long context is old tool output that the agent will not read again. Several harnesses mask it instead of summarizing it. One study found masking about as effective as summaries, at lower cost ("The Complexity Trap", arXiv 2508.21433).

A mod cannot edit a past message directly. It can only answer a compaction itself. So a trim is a compaction that the mod answers without a summary:

```mermaid
flowchart TD
  A[turn ends] --> B{context ≥ 100K<br/>and no checkpoint waiting?}
  B -- no --> Z[nothing]
  B -- yes --> C[plan: tool results over 2,000 chars<br/>older than the newest 2 turns]
  C --> D{frees ≥ 15K tokens?}
  D -- no --> Z
  D -- yes --> E[compact with the trim mark]
  E --> F[session.compact hook sees the mark]
  F --> G[each planned result becomes<br/>its first 300 chars + a stub]
  G --> H[every other message is kept<br/>by its engine handle]
```

Messages kept by their engine handle stay byte for byte the same. So the prompt cache before the first trimmed result still holds, and only the rest is written again. A cache write costs more than a cache read, so a trim must free at least 15K tokens to pay for itself.

## Cold resume

The prompt cache lives about an hour. After that, the next call writes the whole context to the cache again at full price, and every call after it reads it all. On a large context it is cheaper to compact once and continue from the small context.

```mermaid
sequenceDiagram
  participant P as Person
  participant M as Mod
  participant E as Engine
  P->>E: prompt (2 hours after the last call, context 180K)
  E->>M: prompt.submit
  M-->>E: drop, and hold the prompt
  M->>E: compact
  E->>M: session.compact
  M->>E: summary + ledger + tracker + board
  M->>E: submit "you were compacted" + the person's prompt
  Note over M,E: If the compaction does not stand,<br/>the mod sends the prompt unchanged.
```

The engine does not let a hook wait at `prompt.submit` or `turn.start` for a compaction. So the mod drops the prompt, compacts, and sends the prompt again. A prompt with attachments or a slash command goes through unchanged, because it cannot be sent again in the same form.

A host's context handoff (T3 Code opens a thread handed to a new session with one) is held the same way, whatever the cache age: the new session starts cold.

## Robustness

| Event | Handling |
|---|---|
| Headless session (`-p`, SDK) | The engine refuses a mod's direct compaction, so the mod queues a `/compact` command. It knows its own `/compact` by a fixed text mark, and skips one that no checkpoint waits for. |
| The mod's code reloads mid-compaction | Each load claims the session in the store. A load that lost its claim leaves the follow-up to the new load. The owed continuation has a version, so it is sent once. |
| A turn starts before the continuation is sent | A continuation is dropped as stale, because the work goes on in the new turn. A held prompt from a cold resume is kept: it is the person's own message. |
| The engine's idle summary (`precompute`) | Refused, so a session is not compacted only because it sat idle. |
| Two sessions write the journal at once | The journal write is conditional on the file's version, and tries again on a miss. |

## Decisions

| Decision | Why | Alternative not taken |
|---|---|---|
| Put state back word for word, beside the summary | The summary is written by a model and can drop or reword anything. Files written by the agent and put back unchanged cannot. | Tune the summary prompt. It still paraphrases. |
| The agent chooses the time | The agent knows where its steps end. The engine only sees a size. | Compact at a fixed percent. It still lands mid-step. |
| Keep the engine's auto-compact on | A mod cannot compact while a turn runs, so one very long turn needs a backstop. | Turn it off. A runaway turn would hit the window. |
| Absolute token lines | Cost and context quality grow with the tokens read. | Percent of the window. On 1M models it allows very large contexts. |
| Board as JSON with times | Live state goes stale. A time on each row shows what to check again. | Keep it in the tracker. It made the tracker long and stale. |
| Trim through a compaction the mod answers | It is the only way a mod can change a past tool result, and it keeps the cache before the first change. | Trim at creation. That cuts output the agent needs now. |
| Pure policy module | Every rule is tested in isolation, without a session. | Rules inside the hooks. Hard to test the edge cases. |

## Results

Measured before and after the token lines and trimming shipped, on one person's real sessions over five weeks (not an A/B test, and the work changed from week to week):

| | Before (4 weeks) | After (1 week) |
|---|---|---|
| Calls with a context over 200K | 52–70% | 15% |
| p90 context | 503K–683K | 209K |
| Cost per call (index, first week = 100) | 75–100 | 54 |
| Cost per hour of work (index, first week = 100) | 84–112 | 90 |
| Share of cost from cache writes | 21–24% | 34% |

- Each call got about a third cheaper, because each call reads less.
- The cost per hour barely moved: smaller contexts answer faster, so there are more calls per hour, and each compaction or trim writes the cache again. The gain is more work for the same spend.

A probe eval (`eval/probe.py`) states a rule once per work cycle, then compacts three times, and checks the rules afterwards. At that scale, no setup lost a rule, including the engine alone. The probes do catch a loss: a fresh session with no memory broke all three rules. Losses in published studies grow over tens of compactions, which these short runs do not reach.

## Limits

- **Quality is not measured yet.** The results show cost and context size. An A/B test of task outcomes with the mod on and off is still missing.
- **The agent does not always obey the reminder.** Some checkpoints happen well past 200K. The optional safety net and the engine's auto-compact cover this.
- **It depends on engine behavior.** The queued `/compact`, the dropped and resent prompt, and the trim through a mod-answered compaction all depend on how the engine works today. Run `eval/loop.py` after each Claude Code upgrade.
- **Every session pays for the instructions.** The mod adds a fixed passage to the system prompt, also in short sessions.

## Testing

| Layer | Command | Covers |
|---|---|---|
| Unit | `claude plugin test .` | Each policy rule; each hook against a fake engine with files, versions, reloads and refused compactions |
| Types | `tsc -p .` | The hooks against the engine's types |
| Real engine | `python3 -I eval/loop.py` | Four scenarios in a headless session: plain, queued turn, reload mid-compaction, context handoff |
| Recall | `python3 -I eval/probe.py` | Whether rules and facts survive several compactions |
| Cost | `python3 -I eval/replay.py` | Context size and cost per week, from the local transcripts. It prints numbers only. |
