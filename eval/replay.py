"""Replay: what the saved Claude Code transcripts say about compaction, in counts only.

For each main-loop compaction, count in the WINDOW tool calls after it:
  - re-reads: a Read of a file that was read, edited or written earlier in the same stretch;
  - repeats: a Bash command run word for word earlier in the same stretch.
A stretch starts at the file start or at the previous compaction. The same counts at control points, with no
compaction near them, give the rate that ordinary work has. Compactions are split by whether this mod put a
tracker back. Also prints how much of the transcripts is tool output, and how large single outputs get.

Cost, per week (Monday, UTC), from the usage of each main-loop API call (one per message id):
  - context per call: input + cache write + cache read tokens, p50 and p90, and the share of calls over 200K;
  - input-equivalent tokens per active hour: input x1, cache write x1.25 (5 min) or x2 (1 hour), cache read x0.1,
    the prompt-cache multipliers on the input price, so the number follows the bill on any one model;
  - the same per API call, and the share of it that cache writes are (a compaction or a trim writes the cache again);
  - output tokens per active hour, and the model most calls used, as the weights compare one model's prices.
An active hour sums the gaps between a session's calls, each gap capped at IDLE_CAP_S, so idle time adds nothing.

It prints numbers only: transcripts hold work logs. Usage: python3 eval/replay.py [projects-dir]
"""

import datetime
import json
import pathlib
import statistics
import sys

WINDOW = 30
CONTROL_EVERY = 60
IDLE_CAP_S = 300
BIG_CONTEXT = 200_000
# The tracker message after a compaction; the continuation that follows a checkpoint also opens with the mark.
TRACKER_MARK = "[checkpoint] You were compacted"
TRACKER_BLOCK = "<tracker>"
# Sessions the eval and the mod's own tests ran in: not real work.
SKIP_CWD = ("/private/tmp/", "/scratchpad/")


def text_size(content):
    if isinstance(content, str):
        return len(content)
    if isinstance(content, list):
        return sum(len(part.get("text", "")) for part in content if isinstance(part, dict))
    return 0


def load(path):
    """The main loop's tool calls, its compactions (index into the calls), tool-output sizes and API-call usage."""
    calls, boundaries, outputs, usage = [], [], [], {}
    total_chars = 0
    pending = None
    with open(path, errors="replace") as handle:
        for raw in handle:
            try:
                entry = json.loads(raw)
            except ValueError:
                continue
            if entry.get("isSidechain"):
                continue
            if any(mark in (entry.get("cwd") or "") for mark in SKIP_CWD):
                return None
            if entry.get("subtype") == "compact_boundary":
                meta = entry.get("compactMetadata") or {}
                pending = {"at": len(calls), "trigger": meta.get("trigger"), "tracker": False, "seen": 0}
                boundaries.append(pending)
                continue
            message = entry.get("message") or {}
            content = message.get("content")
            if entry.get("type") == "assistant" and message.get("usage") and message.get("id"):
                usage.setdefault(message["id"], (entry.get("timestamp"), message.get("model"), message["usage"]))
            if pending is not None and entry.get("type") == "user":
                pending["seen"] += 1
                text = json.dumps(content)
                if TRACKER_MARK in text and TRACKER_BLOCK in text:
                    pending["tracker"] = True
                if pending["seen"] >= 4:
                    pending = None
            if not isinstance(content, list):
                total_chars += text_size(content)
                continue
            for part in content:
                if not isinstance(part, dict):
                    continue
                kind = part.get("type")
                if kind == "tool_use":
                    calls.append((part.get("name"), part.get("input") or {}))
                    total_chars += len(json.dumps(part.get("input") or {}))
                elif kind == "tool_result":
                    size = text_size(part.get("content"))
                    outputs.append(size)
                    total_chars += size
                elif kind == "text":
                    total_chars += len(part.get("text", ""))
    return {"calls": calls, "boundaries": boundaries, "outputs": outputs, "chars": total_chars, "usage": usage}


def key(call):
    name, given = call
    if name == "Read":
        return ("file", given.get("file_path"))
    if name in ("Edit", "Write", "MultiEdit", "NotebookEdit"):
        return ("file", given.get("file_path") or given.get("notebook_path"))
    if name == "Bash":
        return ("cmd", " ".join(str(given.get("command", "")).split()))
    return None


def counts(calls, start, at):
    """Re-reads and repeats in the WINDOW calls after `at`, against the stretch [start, at)."""
    seen = {key(call) for call in calls[start:at]} - {None}
    after = calls[at : at + WINDOW]
    rereads = sum(1 for call in after if call[0] == "Read" and key(call) in seen)
    repeats = sum(1 for call in after if call[0] == "Bash" and key(call) in seen)
    return rereads, repeats, len(after)


def points(session):
    calls, bounds = session["calls"], session["boundaries"]
    starts = [0] + [b["at"] for b in bounds]
    for index, bound in enumerate(bounds):
        if bound["at"] - starts[index] >= WINDOW and len(calls) - bound["at"] >= WINDOW:
            group = "compaction, tracker put back" if bound["tracker"] else "compaction, native only"
            yield group, counts(calls, starts[index], bound["at"])
    edges = [b["at"] for b in bounds]
    for at in range(CONTROL_EVERY, len(calls) - WINDOW, CONTROL_EVERY):
        if any(abs(at - edge) < WINDOW for edge in edges):
            continue
        start = max([s for s in starts if s <= at] or [0])
        if at - start >= WINDOW:
            yield "control, no compaction", counts(calls, start, at)


def summary(rows):
    rereads = [r for r, _, _ in rows]
    repeats = [p for _, p, _ in rows]
    return (
        f"{len(rows):>5}  {statistics.mean(rereads):>6.2f}  {sum(r > 0 for r in rereads) / len(rows):>6.0%}"
        f"  {statistics.mean(repeats):>6.2f}  {sum(p > 0 for p in repeats) / len(rows):>6.0%}"
    )


def weigh(usage):
    """(context, input-equivalent, of it cache writes, output) tokens of one API call."""
    plain = usage.get("input_tokens") or 0
    read = usage.get("cache_read_input_tokens") or 0
    written = usage.get("cache_creation_input_tokens") or 0
    split = usage.get("cache_creation") or {}
    hour = split.get("ephemeral_1h_input_tokens") or 0
    writes = 1.25 * (written - hour) + 2 * hour
    return plain + written + read, plain + writes + 0.1 * read, writes, usage.get("output_tokens") or 0


def tally(weeks, usage):
    """Add one session's API calls to `weeks`, keyed by the Monday (UTC) of each call's week."""
    stamped = []
    for stamp, model, given in usage.values():
        try:
            stamped.append((datetime.datetime.fromisoformat(stamp.replace("Z", "+00:00")), model, given))
        except (AttributeError, ValueError):
            continue
    stamped.sort(key=lambda row: row[0])
    previous = None
    for at, model, given in stamped:
        week = weeks.setdefault(
            (at.date() - datetime.timedelta(days=at.weekday())).isoformat(),
            {"contexts": [], "weighted": 0.0, "writes": 0.0, "output": 0, "seconds": 0.0, "sessions": 0, "models": {}},
        )
        if previous is None or previous[1] is not week:
            week["sessions"] += 1
        else:
            week["seconds"] += min((at - previous[0]).total_seconds(), IDLE_CAP_S)
        context, weighted, writes, output = weigh(given)
        week["contexts"].append(context)
        week["weighted"] += weighted
        week["writes"] += writes
        week["output"] += output
        week["models"][model] = week["models"].get(model, 0) + 1
        previous = (at, week)


def cost(weeks):
    print(f"\nCost per week (main loop; active hours cap each gap between calls at {IDLE_CAP_S}s):")
    print(
        f"{'week':<12}{'sessions':>9}{'calls':>8}{'hours':>7}{'ctx p50':>9}{'ctx p90':>9}{'>200K':>7}"
        f"{'in-eq/h':>9}{'in-eq/call':>11}{'writes':>8}{'out/h':>8}  top model"
    )
    for name in sorted(weeks):
        week = weeks[name]
        ordered = sorted(week["contexts"])
        cut = lambda q: ordered[min(len(ordered) - 1, int(q * len(ordered)))]
        hours = week["seconds"] / 3600
        per_hour = lambda total, unit: f"{total / hours / unit:.1f}" if hours else "-"
        big = sum(1 for size in ordered if size > BIG_CONTEXT) / len(ordered)
        writes = week["writes"] / week["weighted"] if week["weighted"] else 0
        model, used = max(week["models"].items(), key=lambda row: row[1])
        print(
            f"{name:<12}{week['sessions']:>9}{len(ordered):>8}{hours:>7.1f}{cut(0.5) / 1e3:>8.0f}K{cut(0.9) / 1e3:>8.0f}K"
            f"{big:>7.0%}{per_hour(week['weighted'], 1e6):>8}M{week['weighted'] / len(ordered) / 1e3:>10.1f}K{writes:>8.0%}{per_hour(week['output'], 1e3):>7}K"
            f"  {model} {used / len(ordered):.0%}"
        )


def main():
    root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else pathlib.Path.home() / ".claude/projects")
    groups, outputs, sessions, chars = {}, [], 0, 0
    triggers, weeks = {}, {}
    for path in root.rglob("*.jsonl"):
        if "subagents" in path.parts:
            continue
        session = load(path)
        if session is None:
            continue
        tally(weeks, session["usage"])
        if not session["calls"]:
            continue
        sessions += 1
        outputs += session["outputs"]
        chars += session["chars"]
        for bound in session["boundaries"]:
            name = f"{bound['trigger']}, {'tracker' if bound['tracker'] else 'native'}"
            triggers[name] = triggers.get(name, 0) + 1
        for group, row in points(session):
            groups.setdefault(group, []).append(row)
    print(f"sessions with tool calls: {sessions}; compactions by trigger: {triggers}")
    print(f"\nPer point, in the {WINDOW} tool calls after it:")
    print(f"{'group':<32}{'n':>5}  {'reread':>6}  {'any':>6}  {'repeat':>6}  {'any':>6}")
    for group in sorted(groups):
        print(f"{group:<32}{summary(groups[group])}")
    if outputs:
        ordered = sorted(outputs)
        cut = lambda q: ordered[min(len(ordered) - 1, int(q * len(ordered)))]
        share = sum(outputs) / chars if chars else 0
        big = sum(1 for size in outputs if size > 80_000)
        print(f"\nTool output: {share:.0%} of all transcript characters; {len(outputs)} results")
        print(f"result size in chars: p50 {cut(0.5)}, p90 {cut(0.9)}, p99 {cut(0.99)}, max {ordered[-1]}")
        print(f"results over 80k chars (about 20k tokens): {big} ({big / len(outputs):.2%})")
    if weeks:
        cost(weeks)


if __name__ == "__main__":
    main()
