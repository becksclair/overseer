# Delegated task

A request that needs tools or the user's files is acknowledged aloud, handed to the operator
(a T3 Code thread), and its result is spoken back.

## Sub-features

- One short spoken acknowledgement before the work starts.
- The operator runs in the T3 "Overseer" project and resolves repositories under `~/projects`.
- A spoken check-in only if the task runs longer than about ten seconds.
- The result should be spoken naturally, leading with the answer, with no status labels.
  Known failing on the Realtime path as of 2026-11-25: runs produced "It's done: ..." and
  "I completed ...". Check the final `Voice` entry's wording, not only that it exists.
- The operator thread is settled in T3 on hang-up.

## How to get to it (user POV)

During a call, ask for something that needs the machine: "which branch is the overseer project
on?", "what changed on this branch since main?".

## Driving it with voice-selftest

`bun run voice:selftest --say "Which git branch is the overseer project on right now?"`

Proof for the turn:

- `turns[0].heard` has a `Voice` acknowledgement, `Task accepted`, an `Operator` reply and a
  final `Voice` entry that states the operator's answer in plain conversational words (no
  "it's done", "I completed", "task completed" or "verification passed").
- `events` has `TaskAccepted` then `TaskCompleted` (not `TaskFailed`).
- `t3_thread_read` on `operatorThreads[0]` shows the commands the operator ran, one run,
  status `completed`, and `settled: true` after the call. Read it; the report does not
  record settlement.

## Gotchas

- The `You` entry on a delegated turn is the instruction the voice model wrote for the
  operator, not a transcript of what was said.
- The operator has full access. Use read-only requests.
