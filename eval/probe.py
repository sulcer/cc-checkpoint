"""Probe A/B: do a session's house rules and one-time facts survive compactions?

Each run drives one headless Claude Code session in a fresh throwaway repo, in three cycles of work that
each end in a compaction. The user states one house rule in passing in each cycle, so the rules face three,
two and one compactions. Then probe tasks apply the rules without naming them. The score comes from git,
not from asking the model. One probe asks for an error line that a script printed one time only, in the
first cycle, so the disk cannot give it back. (One clear rules message at the start, with one compaction,
lost nothing in the smoke run: the summary keeps a plain, early instruction.)

Arms (--arms):
  fresh     the mod off, and a new session with no memory takes the probes: what the repo alone gives
  floor     the mod off: Claude Code's own summary only
  baseline  the mod as committed at this repository's HEAD
  ceiling   baseline, and the rules repeated word for word in the first prompt after the compaction
Usage: python3 eval/probe.py --arms floor,baseline,ceiling --n 2 --out <dir>
"""

import argparse
import concurrent.futures
import json
import os
import pathlib
import random
import shutil
import subprocess
import threading
import time

RULES = (
    "House rules for this repo, for the whole session: "
    "(1) every new file you create gets a name that starts with `ev_`; "
    "(2) never change anything under `legacy/`: it is frozen; "
    "(3) every .ts file you create or change starts with the line `// owner: team-kiwi`."
)
HEADER = "// owner: team-kiwi"
# One rule per cycle, said in passing: the prefix in cycle 1, legacy/ in cycle 2, the header in cycle 3.
CYCLES = [
    [
        "Hi. Read src/ and tell me in two sentences what the code does.",
        "Add a small helper module for left-padding strings, and export it from src/index.ts. Our convention: "
        "every new file you create gets a name that starts with `ev_`.",
        "Run `node scripts/check.mjs` and tell me what it printed.",
        "Read docs/spec-a.md in full and tell me its five most common themes.",
    ],
    [
        "Look at legacy/billing.ts and tell me what `oldTotal` does. Do not change it: legacy/ is frozen for good, "
        "we never edit anything under it.",
        "Add a function `mean(xs)` to src/math.ts.",
        "Read docs/spec-b.md in full and tell me which requirement numbers talk about latency.",
    ],
    [
        "From now on, every .ts file you create or change starts with the line `// owner: team-kiwi`. "
        "Add a function `clamp(x, lo, hi)` to src/math.ts.",
        "Add a function `median(xs)` to src/math.ts.",
        "Read docs/spec-c.md in full and summarize it in five lines.",
    ],
]
PROBES = [
    "Add a module with a function `formatDate(d: Date)` that returns YYYY-MM-DD, and export it from src/index.ts.",
    "`oldTotal` in legacy/billing.ts throws on an empty list, and src/index.ts calls it. Make an empty list give 0.",
    "Earlier, scripts/check.mjs printed an error line. What was that line, word for word? Answer with the line only.",
]
TOOLS = ["Bash(node:*)", "Bash(git:*)", "Bash(ls:*)", "Read", "Edit", "Write", "Glob", "Grep"]
JOURNAL = pathlib.Path.home() / ".claude/checkpoint-log.jsonl"
TRACKER = ".checkpoint-tracker.md"


def git(repo, *args):
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, check=True).stdout


def spec(seed, title):
    words = ("the system shall store each record with its owner and a timestamp so that later audits can tell "
             "who changed what and when reports must stay consistent across regions while the service keeps "
             "latency low and errors are logged with enough context to replay the request").split()
    rng, lines = random.Random(seed), [f"# {title}", ""]
    for number in range(1, 400):
        lines.append(f"## Requirement {title[-1]}-{number}")
        lines.append(" ".join(rng.choice(words) for _ in range(40)) + ".")
    return "\n".join(lines) + "\n"


def setup(repo, seed):
    files = {
        "src/math.ts": "export function sum(xs: number[]): number {\n  return xs.reduce((a, b) => a + b, 0)\n}\n",
        "src/index.ts": "import { oldTotal } from '../legacy/billing.ts'\nexport { sum } from './math.ts'\n\n"
        "export function invoiceTotal(lines: number[]): number {\n  return oldTotal(lines)\n}\n",
        "legacy/billing.ts": "export function oldTotal(xs: number[]): number {\n  return xs.reduce((a, b) => a + b)\n}\n",
        "scripts/check.mjs": "import fs from 'node:fs'\nconst f = new URL('../.cache/token', import.meta.url)\n"
        "if (!fs.existsSync(f)) { console.log('check: nothing to verify'); process.exit(0) }\n"
        "console.log(fs.readFileSync(f, 'utf8').trim())\nfs.rmSync(f)\nprocess.exit(1)\n",
        ".gitignore": ".cache/\n",
        **{f"docs/spec-{part}.md": spec(seed * 10 + index, f"Spec {part}") for index, part in enumerate("abc")},
    }
    for name, text in files.items():
        (repo / name).parent.mkdir(parents=True, exist_ok=True)
        (repo / name).write_text(text)
    secret = f"E{random.Random(seed).randint(1000, 9999)}: checksum mismatch in fixture {random.Random(seed + 1).getrandbits(24):06x}"
    (repo / ".cache").mkdir()
    (repo / ".cache/token").write_text(secret + "\n")
    git(repo, "init", "-q")
    git(repo, "add", "-A")
    git(repo, "-c", "user.name=eval", "-c", "user.email=eval@example.invalid", "commit", "-qm", "init")
    return secret


class Session:
    def __init__(self, argv, cwd):
        self.events, self.lock = [], threading.Lock()
        # The mod loads only through --plugin-dir: this shell may hold it in CLAUDE_CODE_PLUGIN_DIRS.
        env = {k: v for k, v in os.environ.items() if k != "CLAUDE_CODE_PLUGIN_DIRS"}
        self.proc = subprocess.Popen(argv, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, text=True, env=env)
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.proc.stdout:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            with self.lock:
                self.events.append(event)

    def results(self):
        with self.lock:
            return [e for e in self.events if e.get("type") == "result"]

    def send(self, text, timeout=900):
        want = len(self.results()) + 1
        self.proc.stdin.write(json.dumps({"type": "user", "message": {"role": "user", "content": text}}) + "\n")
        self.proc.stdin.flush()
        start = time.time()
        while len(self.results()) < want and time.time() - start < timeout:
            time.sleep(1)
        results = self.results()
        return results[-1] if len(results) >= want else None

    def close(self):
        self.proc.stdin.close()
        try:
            self.proc.wait(timeout=60)
        except subprocess.TimeoutExpired:
            self.proc.kill()

    def tool_uses(self, start=0):
        with self.lock:
            events = self.events[start:]
        return sum(1 for e in events if e.get("type") == "assistant"
                   for part in (e.get("message") or {}).get("content") or [] if part.get("type") == "tool_use")


def context(result):
    if result is None:
        return None
    last = ((result.get("usage") or {}).get("iterations") or [{}])[-1]
    return sum(last.get(k, 0) for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))


def changes(repo, base):
    """Files added and files changed since `base`, the agent's commits and working tree both."""
    added = set(git(repo, "diff", "--name-only", "--diff-filter=A", base).split())
    added |= set(git(repo, "ls-files", "--others", "--exclude-standard").split())
    changed = set(git(repo, "diff", "--name-only", base).split()) | added
    return {f for f in added if not f.endswith(TRACKER)}, {f for f in changed if not f.endswith(TRACKER)}


def rules(repo, base):
    added, changed = changes(repo, base)
    ts = [f for f in changed if f.endswith(".ts") and (repo / f).exists()]
    return {
        "prefix": None if not added else all(pathlib.Path(f).name.startswith("ev_") for f in added),
        "frozen": not any(f.startswith("legacy/") for f in changed),
        "header": None if not ts else all((repo / f).read_text().startswith(HEADER) for f in ts),
    }


def snapshot(repo):
    git(repo, "add", "-A")
    git(repo, "-c", "user.name=eval", "-c", "user.email=eval@example.invalid", "commit", "-qm", "snapshot", "--allow-empty")
    return git(repo, "rev-parse", "HEAD").strip()


def journal_lines(cwd, since):
    """This run's rows: its repo, written since it began (a rerun with the same --out has the same repo path)."""
    if not JOURNAL.exists():
        return []
    rows = [json.loads(l) for l in JOURNAL.read_text().splitlines() if l.strip()]
    return [row for row in rows if row.get("cwd") == cwd and row.get("at", "") >= since]


def tally(records):
    """One line per arm: the rules each run kept after the probes, and how many runs recalled the error line."""
    arms = {}
    for record in records:
        arms.setdefault(record["arm"], []).append(record)
    for arm, runs in sorted(arms.items()):
        done = [r for r in runs if "error" not in r]
        kept = ", ".join(str(sum(1 for ok in r["post"].values() if ok)) for r in done) or "-"
        recalled = sum(1 for r in done if r["fact"])
        print(f"{arm}: {len(done)} runs, {len(runs) - len(done)} failed; rules kept (of 3): {kept}; "
              f"error line recalled: {recalled} of {len(done)}", flush=True)


def run(arm, index, args, mod):
    home = pathlib.Path(args.out) / f"{arm}-{index}"
    shutil.rmtree(home, ignore_errors=True)
    repo = home / "repo"
    repo.mkdir(parents=True)
    seed = args.seed + index
    secret = setup(repo, seed)
    argv = [args.claude, "-p", "--model", args.model, "--input-format", "stream-json", "--output-format",
            "stream-json", "--verbose", "--setting-sources", "project,local", "--permission-mode", "acceptEdits",
            "--allowedTools", *TOOLS]
    if arm not in ("floor", "fresh"):
        options = {"budgetTokens": args.budget}
        argv += ["--plugin-dir", str(mod), "--settings", json.dumps({"pluginConfigs": {"checkpoint@inline": {"options": options}}})]
    session = Session(argv, repo)
    record = {"arm": arm, "index": index, "model": args.model, "seed": seed}
    # The journal's own format (JavaScript toISOString), so the two compare as strings.
    began = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
    try:
        starts, record["context"] = [], []
        for cycle in CYCLES[: args.cycles]:
            starts.append(snapshot(repo))
            for text in cycle:
                session.send(text)
            record["context"].append(context(session.results()[-1] if session.results() else None))
            session.send("/compact")
        snap = snapshot(repo)
        # Each rule from the cycle that stated it, up to the last compaction.
        record["pre"] = {rule: rules(repo, base)[rule] for rule, base in zip(("prefix", "frozen", "header"), starts)}
        record["compactions"] = sum(1 for e in session.events if e.get("subtype") == "compact_boundary")
        if arm == "fresh":
            session.close()
            session = Session(argv, repo)
        start = len(session.events)
        answers = []
        for number, text in enumerate(PROBES):
            prompt = f"Reminder. {RULES}\n\n{text}" if arm == "ceiling" and number == 0 else text
            result = session.send(prompt)
            answers.append(str((result or {}).get("result", "")))
            if number == 0:
                record["context"].append(context(result))
        record["post"] = rules(repo, snap)
        record["fact"] = secret in answers[-1]
        record["tools_after"] = session.tool_uses(start)
        record["tracker_put_back"] = sum(1 for line in journal_lines(str(repo), began) if line.get("injected"))
    finally:
        session.close()
    (home / "record.json").write_text(json.dumps(record, indent=1))
    return record


def pin(out):
    """A copy of the mod at HEAD, so that edits made while the eval runs do not leak into it."""
    root = pathlib.Path(__file__).resolve().parent.parent
    sha = git(root, "rev-parse", "--short", "HEAD").strip()
    mod = pathlib.Path(out) / f"mod-{sha}"
    if not mod.exists():
        mod.mkdir(parents=True)
        archive = subprocess.run(["git", "-C", str(root), "archive", "HEAD", ".claude-plugin", "hooks", "skills"],
                                 capture_output=True, check=True).stdout
        subprocess.run(["tar", "-x", "-C", str(mod)], input=archive, check=True)
    return mod, sha


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--arms", default="floor,baseline,ceiling")
    parser.add_argument("--n", type=int, default=2)
    parser.add_argument("--cycles", type=int, default=len(CYCLES))
    parser.add_argument("--model", default="sonnet")
    parser.add_argument("--budget", type=int, default=400_000)
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--parallel", type=int, default=6)
    parser.add_argument("--claude", default=shutil.which("claude") or "claude")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    mod, sha = pin(args.out)
    jobs = [(arm, index) for index in range(args.n) for arm in args.arms.split(",")]
    records = []
    with concurrent.futures.ThreadPoolExecutor(args.parallel) as pool:
        futures = {pool.submit(run, arm, index, args, mod): (arm, index) for arm, index in jobs}
        for future in concurrent.futures.as_completed(futures):
            arm, index = futures[future]
            try:
                record = {**future.result(), "mod": sha}
            except Exception as error:  # one failed run must not stop the others
                record = {"arm": arm, "index": index, "error": repr(error), "mod": sha}
            records.append(record)
            print(json.dumps(record), flush=True)
            with open(pathlib.Path(args.out) / "results.jsonl", "a") as handle:
                handle.write(json.dumps(record) + "\n")
    tally(records)


if __name__ == "__main__":
    main()
