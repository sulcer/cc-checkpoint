# checkpoint

A Claude Code mod for long sessions. The agent picks a good point to compact, and its working state comes back word for word after every compaction instead of living only in a summary.

```mermaid
flowchart LR
  W["Agent works<br/>context grows"] -->|"past 100K"| T["Trim old<br/>tool results"]
  T --> W
  W -->|"at 200K"| R["One reminder"]
  R --> U["Agent updates<br/>the tracker"]
  U --> C["Agent calls<br/>Checkpoint"]
  C -->|"turn ends"| K["Mod compacts"]
  K --> P["Ledger, tracker<br/>and board put back"]
  P --> W

  subgraph Files["Files beside the work"]
    L[(".checkpoint-ledger.md")]
    TR[(".checkpoint-tracker.md")]
    B[(".checkpoint-board.json")]
  end
  U -.-> TR
  Files -.-> P
```

## How it works

The agent keeps three files beside the work (at the git worktree root, kept out of git through `.git/info/exclude`):

| File | Holds | After a compaction |
|---|---|---|
| `.checkpoint-ledger.md` | The person's preferences, decisions and corrections, in their own words, one line each. | Put back first, never cut. |
| `.checkpoint-tracker.md` | Goal, Decisions, Where I am, Next, Dead ends. | Put back; above 12,000 characters the oldest "Where I am" lines are dropped. |
| `.checkpoint-board.json` | PR, CI and subagent state, one row each. | Put back; rows older than 24 hours are flagged to check live. |

The checkpoint loop:

1. At 200K tokens the agent gets one reminder.
2. It brings the tracker up to date and calls the `Checkpoint` tool with what comes next, then ends its turn.
3. The mod compacts at turn end, puts the three files back, and the agent carries on.

The `Checkpoint` tool is refused under 150K tokens, without a tracker, or when the tracker is older than the reminder.

Other triggers:

- **Trim.** Past 100K tokens, large tool results in older turns are cut to a short stub, with no summary. It runs only when it frees at least 15K tokens, as each trim rewrites the prompt cache.
- **Cold resume.** A prompt that arrives more than an hour after the last model call (the prompt cache has expired) on a large context is held, the session is compacted, and the prompt is sent after it. A host's context handoff to a new session is held the same way.
- **Safety net** (off by default). Compact any turn that ends past the reminder line.
- **`/checkpoint:wrap`.** Stop for now: commit, push, and leave the tracker as handoff notes.

The lines are absolute token counts, not a percent of the window: cost and context rot grow with the tokens each call reads.

Keep Claude Code's own auto-compact on as the backstop for one long turn, as a mod cannot compact while a turn runs. Setting `"autoCompactWindow": 400000` compacts such a turn near 400K. Also set `"idleCompaction": false`: the mod refuses Claude Code's idle summary, but the terminal's idle compaction may not ask it.

A checkpoint is also refused while the tracker is over 6,000 characters or has a line over 300, or before the context grew 60K tokens past the last compaction.

Every compaction writes one JSON line to `~/.claude/checkpoint-log.jsonl`.

## Install

```bash
claude --plugin-dir /path/to/cc-checkpoint
```

Or add the folder to `CLAUDE_CODE_PLUGIN_DIRS` in settings `env` to load it in every session.

## Configure

Options go in settings `pluginConfigs`:

```json
"pluginConfigs": { "checkpoint@inline": { "options": { "turnEndSafetyNet": true } } }
```

| Option | Default | Meaning |
|---|---|---|
| `floorTokens` | 150000 | No checkpoint under this. |
| `remindTokens` | 200000 | Remind the agent here. |
| `regrowthTokens` | 60000 | Growth needed after a compaction before the next checkpoint. |
| `turnEndSafetyNet` | false | Compact any turn that ends past `remindTokens`. |
| `trimTokens` | 100000 | Trim old tool results past this; 0 turns trimming off. |
| `trimAtLeastTokens` | 15000 | Trim only when it frees this much. |
| `trimKeepTurns` | 2 | Newest turns never trimmed. |

## Develop

```bash
tsc -p .                      # needs .claude-plugin/types, laid by the engine
claude plugin test .
claude plugin validate .
python3 -I eval/loop.py       # the checkpoint loop against the real engine
```

[docs/DESIGN.md](docs/DESIGN.md) explains the design, the decisions behind it and what it measured.

## License

MIT
