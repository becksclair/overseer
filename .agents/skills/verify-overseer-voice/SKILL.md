---
name: verify-overseer-voice
description: Run a real Overseer voice call with no human and no microphone - speak scripted lines with macOS `say` into the desktop app and read back what the assistant said, what it delegated, and what the ledger and T3 thread recorded. Use to verify or debug voice behavior (greeting, acknowledgements, delegation to the operator, spoken results, prompts, transcription) after changing the desktop app, the control daemon, the OpenAI provider package, or the personas.
---

# Verify Overseer voice

`bun run voice:selftest` places a real call: real OpenAI voice session, real T3 Code operator
thread, real desktop app. Only the microphone is replaced. It is isolated from the user's own
Overseer: its own daemon port, ledger and control token, and its own Electron profile.

## Launch and drive

One command launches everything, drives the call and tears it down:

```sh
bun run voice:selftest --say "Which git branch is the overseer project on right now?" \
                       --say "Thanks. What's two plus two?"
```

- Each `--say` is one spoken turn, in order. The run waits for the assistant's greeting first,
  then speaks a line and waits until the call has been idle (listening, no work in progress)
  for `--quiet-ms` (default 4000) before the next one.
- `--voice <name>` picks the `say` voice. `--turn-timeout-s <n>` (default 120) bounds a turn.
- `--no-build` reuses `apps/desktop/dist`. Leave it off after changing desktop code.
- The daemon is run from source, so daemon, provider and persona changes need no build.
- The operator has full access to this machine. Keep prompts read-only unless the task is to
  test a change the user asked for.
- A run costs real OpenAI voice minutes and creates one thread in the T3 "Overseer" project,
  settled on hang-up.

How it works: `--synthetic-mic` makes the desktop app use
`apps/desktop/src/synthetic-microphone.ts` instead of a device. The driver
(`scripts/voice-selftest.ts`) connects over the Chrome DevTools port, clicks `#start-session`,
and calls `window.overseerSyntheticMic.speak(<base64 WAV>)` for each line.

## Doctor

Run these before blaming the app:

```sh
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3773/   # T3 Code up: 200
ls ~/.overseer/t3-mcp-client.json                                  # signed in (bun run t3:sign-in)
grep -c '^OPENAI_API_KEY=' .env                                    # key present: 1
```

If the run fails before the call connects, read `daemon.log` in the evidence folder: overseerd
prints the reason and the fix on one line.

## Evidence

Every run writes `.overseer/voice-selftest/<timestamp>/` (gitignored, kept after teardown):

- `report.json`
  - `source`: git revision and whether the tree was dirty.
  - `opening`: what was on the timeline before the first line (the greeting).
  - `turns[]`: `said`, `tookMs`, and `heard` - the timeline entries that turn produced.
    `Voice` is what the assistant spoke; `You` is the request as the app recorded it;
    `Operator` is the operator's reply; `Task accepted`, `Progress`, `Completed` are task state.
  - `voiceEvents[]`: every voice-provider event (type, ms since the first, any transcript).
    Use it for timing and to see whether speech was heard, a response started, or a tool ran.
  - `events[]`: the session ledger (`TaskAccepted`, `TaskProgress`, `TaskCompleted`, ...).
  - `operatorThreads[]`: T3 thread ids. Read one with the T3 `t3_thread_read` tool
    (`view: "activity"`) to see the operator's commands and replies.
  - `pageErrors[]`, and on failure `error` and `lastSnapshot`.
- `daemon.log`, `desktop.log`.

A claim about voice behavior needs the matching lines from `turns[].heard` or `voiceEvents`,
not just a zero exit code. The exit code only says every turn settled.

## Cleanup

The driver hangs up (also after a failed turn), waits for the daemon to settle the operator
thread, stops the two processes it started and deletes its scratch folder (ledger, Electron
profile, WAV clips). A run that fails before the call connects leaves no thread. It never touches the user's daemon on
port 8787, `~/.overseer/control-token`, or their ledger. If a run is killed hard, look for
leftovers with `pgrep -fl overseer-voice-selftest` and kill only those pids.

## Gotchas

- "Settled" is a heuristic (idle for `--quiet-ms`). If a turn's `heard` is cut short, raise
  `--quiet-ms`; if a run hangs, `lastSnapshot` shows the activity and status it was stuck on.
- The scripted microphone carries a faint noise floor between clips on purpose. Digital
  silence stops audio packets, and the provider then never detects the end of an utterance.
- Audio output is muted (`--mute-audio`). Judge speech by its transcript in `Voice` entries.
- A window and the voice bubble appear on screen during the run.
- macOS only (`say`).

See `features/README.md` for the behaviors worth checking and what proves each one.
