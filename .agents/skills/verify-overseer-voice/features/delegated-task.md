# Delegated task

A request that needs tools or the user's files is acknowledged aloud, handed to the operator
(a T3 Code thread), and its result is spoken back.

## Sub-features

- One short spoken acknowledgement, in her own words, within about a second or two.
- While the work runs she may hum or murmur briefly; she must not invent progress.
- The operator runs in the T3 "Overseer" project and resolves repositories under `~/projects`.
- The result is spoken naturally, leading with the answer, with no status labels. Check the
  final `Voice` entry's wording, not only that it exists.
- Asking the same thing again starts a new task; she does not answer from the earlier result.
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

- The operator's instruction is the user's own words; the daemon adds the recent conversation
  as a transcript tail. Read the T3 thread to see exactly what the operator received.
- `say` pauses at commas, which can split one sentence into two turns. The second half then
  reaches the operator as an addition. Keep scripted lines free of mid-sentence commas when
  testing something else.
- The operator has full access. Use read-only requests.

## An operator question, and work that is sent back

Use `--converse` for these; a scripted line cannot answer her.

- **Question.** Ask for something and tell her to ask you first, for example "count the lines
  in one package, but first ask me which with a multiple choice question: apps control or
  packages personas". `events` then has `TaskQuestion`; she asks it aloud; your `/say` answer
  is followed by more `TaskProgress` and the result, with no second `TaskAccepted`.
- **Sent back.** A `TaskProgress` of "The first attempt did not finish; trying again" or "The
  reply covered only part of the request; asking for the rest" marks a quiet second round.
  She must not have announced it, and `TaskCompleted.summary` carries both replies. Neither
  can be forced from a call; the unit tests in `apps/control/src/runtime-tasks.test.ts` ("sending
  work back to the operator") cover the paths.
