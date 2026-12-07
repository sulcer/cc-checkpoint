---
name: wrap
description: Stop for now - commit and push the work, stop running children, and leave the tracker as handoff notes for the next session.
disable-model-invocation: true
---

# Wrap

The person stops work for now. Leave the task so that a fresh session can carry on from the tracker alone. The next session in this worktree, or this one after `/clear`, is pointed at the tracker.

## Steps

1. **Close the step in hand.** Finish the edit in progress, so that every file is whole. Start no new step. Merge, deploy and post nothing.
2. **Bring the children in.** Ask each running child to finish its current step, commit, push and report: `SendMessage` for an `Agent` child, or your host's own tool for a child it started. Wait for the reports. Then stop each child that still runs: `TaskStop`, or your host's own tool.
3. **Commit and push.** Follow the repository's commit conventions. Commit the work that compiles and passes its checks, then push the branch when it has a remote. Work that does not compile stays uncommitted. If the person asked you to hold commits, commit and push nothing.
4. **Write the handoff notes.** Bring the tracker up to date, with these sections:
   - **Goal**, **Decisions** and **Dead ends**: as they stand, with any change from this session.
   - **Where I am**: worktree path, branch, head SHA, pushed or not, PR link with its check state (look it up now), and each uncommitted file (the tracker aside) with what it lacks.
   - **Next**: the first step for the next session, as one instruction it can act on without questions.
   - **Running children**: only the children you stopped, each with its id, its branch and the work it left undone. With none, remove the section.
5. **End the turn** with one line: `Wrapped: <head SHA> on <branch> (<pushed | not pushed>); tracker at <path>.` Take no checkpoint: the work stops here.

Done when a fresh session can start from **Next** alone, every commit is pushed or the tracker says why not, and no child runs.
