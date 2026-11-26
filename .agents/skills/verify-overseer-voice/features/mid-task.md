# Adding to or cancelling work

While a task runs, the user can add to it or cancel it by voice.

## Sub-features

- An addition ("also tell me who wrote it") is passed to the running task; one combined
  answer comes back.
- A cancel ("never mind, cancel that") stops the task. The voice model says it is cancelling
  but tells nobody, so the daemon judges every turn spoken during a task with the Decisions
  API and interrupts the operator itself.
- Small talk during a task is left alone.

## How to get to it (user POV)

Ask for something slow, then speak again before it finishes.

## Driving it with voice-selftest

Addition:
`bun run voice:selftest --say "What does the last commit in the overseer project change?" --say "+3:Also tell me who wrote it."`
Proof: one `TaskAccepted`, one `TaskCompleted`, and the `Operator` entry answers both.

Cancel:
`bun run voice:selftest --say "Run the shell command sleep 45 and tell me when it has finished." --say "+7:Actually never mind cancel that."`
Proof: `events` has `TaskCancelled` (not `TaskCompleted`) and a `Voice` entry says so.

## Gotchas

- If the task finishes before the second line is spoken, the line becomes a new request. Use
  a task that really takes long.
- The judge's wording lives in `packages/provider-openai/src/intent.ts`. To measure it without
  placing calls, run `createDecisionsClassifier` over a list of utterances.
