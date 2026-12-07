"""The checkpoint loop against the real engine: one headless stream-json session per scenario, as an SDK host
(T3 Code, the desktop app) runs one, with a copy of this folder's mod in a fresh throwaway repo.

Scenarios:
  plain   a checkpoint, then nothing: one compaction, the tracker back, one continuation the agent acts on
  queued  as plain, with turn 2 queued the moment turn 1 ends: turn 2 runs first, then the same
  reload  as queued, with the mod's code saved as its compaction starts (CLAUDE_CODE_PLUGIN_DIR_WATCH=1): the
          engine reloads the mod, the spare /compact is skipped, still one compaction and one continuation
  handoff a tracker, then a T3 context handoff prompt: the prompt is held, one cold-resume compaction, then the
          prompt is sent again and answered
Each scenario prints PASS or FAIL with what it saw; the exit code is the number that failed.
Usage: python3 -I eval/loop.py [plain queued reload handoff] (a Sonnet session of about a minute each)
"""
import json, os, pathlib, shutil, subprocess, sys, tempfile, threading, time

HERE = pathlib.Path(__file__).resolve().parent.parent
JOURNAL = pathlib.Path.home() / ".claude" / "checkpoint-log.jsonl"


def run(scenario):
    work = pathlib.Path(tempfile.mkdtemp(prefix=f"checkpoint-loop-{scenario}-"))
    mod, repo = work / "mod", work / "repo"
    shutil.copytree(HERE, mod, ignore=shutil.ignore_patterns(".git", "types", "eval", "tests", "docs"))
    shutil.copytree(HERE / "types", mod / "types")
    repo.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    env = {k: v for k, v in os.environ.items() if k != "CLAUDE_CODE_PLUGIN_DIRS"}
    if scenario == "reload":
        env["CLAUDE_CODE_PLUGIN_DIR_WATCH"] = "1"
    argv = ["claude", "-p", "--model", "sonnet", "--input-format", "stream-json", "--output-format", "stream-json",
            "--verbose", "--setting-sources", "project,local", "--permission-mode", "acceptEdits",
            "--allowedTools", "Write", "Read", "Checkpoint", "--plugin-dir", str(mod),
            "--settings", json.dumps({"pluginConfigs": {"checkpoint@inline": {"options": {"floorTokens": 32000, "remindTokens": 56000, "regrowthTokens": 8000}}}})]
    p = subprocess.Popen(argv, cwd=repo, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.DEVNULL, text=True)
    events = []
    threading.Thread(target=lambda: [events.append(json.loads(l)) for l in p.stdout if l.startswith("{")],
                     daemon=True).start()

    def send(text):
        p.stdin.write(json.dumps({"type": "user", "message": {"role": "user", "content": text}}) + "\n")
        p.stdin.flush()

    tracker = (f"Write the file {repo / '.checkpoint-tracker.md'} with the Write tool, content: '# Goal\\nProve the "
               "checkpoint loop.\\n\\n# Next\\nReply with the single word: carried.\\n'.")
    if scenario == "handoff":
        send(f"{tracker} Then end your turn with the single word: done.")
    else:
        send(f"{tracker} Then call the checkpoint tool with next: 'reply with the single word: carried'. Then end your "
             "turn with the single word: done.")
    start = time.time()
    while time.time() - start < 240 and not any(e.get("type") == "result" for e in list(events)):
        time.sleep(0.01)
    if scenario == "handoff":
        send("Context handoff (delta_since_target_last_seen): nothing changed. Reply with the single word: handed.")
    if scenario in ("queued", "reload"):
        send("Write three short sentences about the sea, then reply with the single word: two.")
    if scenario == "reload":
        # Saved as the checkpoint's compaction starts, so the reload lands while it runs.
        while time.time() - start < 240 and not any(e.get("status") == "compacting" for e in list(events)):
            time.sleep(0.01)
        with open(mod / "hooks" / "texts.ts", "a") as f:
            f.write("\n// a save, so the engine reloads the mod\n")
    n, quiet = len(events), time.time()
    while time.time() - start < 300 and time.time() - quiet < 45:
        time.sleep(1)
        if len(events) != n:
            n, quiet = len(events), time.time()
    p.stdin.close()
    try:
        p.wait(timeout=20)
    except subprocess.TimeoutExpired:
        p.kill()

    session = next((e.get("session_id") for e in events if e.get("session_id")), None)
    results = [str(e.get("result")) for e in events if e.get("type") == "result"]
    marks = [("start" if e.get("status") == "compacting" else "end" if "compact_result" in e else "reload")
             for e in events if e.get("status") == "compacting" or "compact_result" in e
             or (e.get("subtype") == "ui_log" and e.get("text", "").startswith("reloaded"))]
    mid = any(marks[i:i + 3] == ["start", "reload", "end"] for i in range(len(marks)))
    rows = [json.loads(l) for l in JOURNAL.read_text().splitlines() if f'"session":"{session}"' in l] \
        if JOURNAL.exists() else []
    seen = {
        "compactions": sum(1 for e in events if e.get("subtype") == "compact_boundary"),
        "carried_on": sum(1 for r in results if r.startswith("Compacted") and r.rstrip().endswith("carried")),
        "journal": [(r["cause"], r["stood"], r["injected"]) for r in rows],
        "turn_2": any(r.rstrip().endswith("two") for r in results),
        "handed": sum(1 for r in results if r.rstrip().endswith("handed")),
        "reloaded_mid_compaction": mid,
        "spare_skipped": any("no longer needed" in r for r in results),
    }
    want = {"compactions": 1, "carried_on": 1, "journal": [("checkpoint", True, True)]}
    if scenario == "handoff":
        want = {"compactions": 1, "handed": 1, "journal": [("cold-resume", True, True)]}
    if scenario in ("queued", "reload"):
        want["turn_2"] = True
    if scenario == "reload":
        want.update(reloaded_mid_compaction=True, spare_skipped=True)
    passed = all(seen[k] == v for k, v in want.items())
    print(f"{'PASS' if passed else 'FAIL'} {scenario}: {json.dumps(seen)} (session {session}, {work})")
    return passed


if __name__ == "__main__":
    scenarios = sys.argv[1:] or ["plain", "queued", "reload", "handoff"]
    sys.exit(sum(0 if run(s) else 1 for s in scenarios))
