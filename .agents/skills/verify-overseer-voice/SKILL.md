---
name: verify-overseer-voice
description: Run a real Overseer voice call with no human and no microphone - speak scripted lines with macOS `say` into the desktop app, or hold a live turn-by-turn conversation with her, then read back the transcript of both sides, what was delegated, steered or cancelled, response timings, and a recording of the call. Use to verify or debug voice behavior (greeting, tone, delegation to the operator, adding to or cancelling work mid-task, spoken results, prompts) after changing the desktop app, the control daemon, the OpenAI provider package, or the personas, and to produce a demo recording.
---

# Verify Overseer voice

`bun run voice:selftest` places a real call: real OpenAI GPT-Live session (`gpt-live-1.1`), real
T3 Code operator thread, real desktop app. Only the microphone is replaced. It is isolated from the user's own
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
- A line written `--say "+4:Never mind, cancel that."` is spoken 4 seconds after the previous
  line ended, without waiting for that turn to settle. Use it to add to or cancel work that is
  still running. Pick a task that really takes long (for example "run the shell command sleep
  45"); the operator finishes most lookups in under ten seconds.
- `--voice <name|id>` picks the user's voice. Leave it off for the system voice from Spoken
  Content (a natural Siri voice when one is set); named `say` voices such as Samantha are the
  old robotic ones. A Siri voice can be picked by identifier, e.g.
  `--voice com.apple.siri.natural.Aaron` (Siri Voice 1, masculine); list the installed ones with
  `swift -e 'import AVFoundation; AVSpeechSynthesisVoice.speechVoices().forEach { print($0.identifier, $0.name) }'`.
  A Siri voice must be downloaded first (System Settings > Accessibility > Read & Speak >
  System voice (i) > Voice).
  The most natural voices are pocket-tts: `--voice female` and `--voice male` use the voices in
  `TTS_VOICE_FEMALE` / `TTS_VOICE_MALE` with `POCKET_TTS_API_KEY` from `.env`;
  `--voice pocket:<name>` picks any other. In a scene, introduce yourself by that voice's name. `--turn-timeout-s <n>` (default 120) bounds a turn.
- `--no-build` reuses `apps/desktop/dist`. Leave it off after changing desktop code.
- The daemon is run from source, so daemon, provider and persona changes need no build.
- The operator has full access to this machine. Keep prompts read-only unless the task is to
  test a change the user asked for.
- A run costs real OpenAI voice minutes and creates one thread in the T3 "Overseer" project,
  settled on hang-up.
- The call is recorded unless `--no-record` is given. OpenAI keeps a stored call for 30 days.

### A live conversation

Scripted lines cannot answer her. To talk with her (persona work, a demo, an operator question
that needs an answer), keep the call up and give each line as it is needed:

```sh
bun run voice:selftest --converse 8799   # run in the background
curl -s -d "Hi, it's me." http://127.0.0.1:8799/say        # speaks; returns what she said back
curl -s -X POST http://127.0.0.1:8799/listen               # returns what she says next
curl -s -d /abs/path/bang.wav http://127.0.0.1:8799/play   # plays a sound into the call
curl -s -X POST http://127.0.0.1:8799/hangup               # ends the call; the run finishes
```

- The endpoint refuses anything a browser could send (an `Origin` header, or a `Host` other
  than `127.0.0.1:<port>`), since what it is given is spoken into a call with full access.
- The log line `Conversation is live on ...` means the greeting is over and `/say` will work.
- `/say` waits for her to finish before it speaks, and returns once she has been silent for
  `--reply-quiet-ms` (default 1400). After a request for work that is her acknowledgement; use
  `/listen` for the result. `/listen` waits for her next words, so call it only when some are
  coming: it gives up after `--turn-timeout-s`.
- She is told only what the persona says about who is calling. Say who you are in the first
  line if you are not the user.
- Deciding each line takes a driver several seconds, and she may fill a long silence with a
  "hmm?". The run also saves `recording-tight.m4a`, with every silence cut to 0.7 s; use it
  for listening, and `recordingAnalysis` (from the untouched recording) for her timings.

### A scene with a live partner

For persona work at natural speed, a second GPT-Live session can play the other side:

```sh
bun run voice:selftest --partner .agents/skills/verify-overseer-voice/scenes/flirt.md \
                       --partner-voice vesper --partner-s 180
```

- The scene file briefs the partner: who they are (named after the voice), the relationship,
  and the beats to hit in order. `scenes/` has `thanksgiving.md` (willow) and `flirt.md`
  (vesper); any gpt-live voice works for `--partner-voice`, and `--partner-name` names the tester.
- The partner hears only her and speaks into her microphone; the run hangs up after
  `--partner-s` seconds. Its own events are in `voiceEvents` as `partner.*`.
- The partner improvises, so two runs of a scene are comparable by beat, not word for word.
  For identical lines, use `--converse`. A partner session costs voice minutes too.
- For an A/B of a daemon setting, start two runs at once with different env (for example
  `OVERSEER_REGISTER_ROUTING=0` on one).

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
    `You` and `Voice` are the transcript of each side; `Operator` is the operator's reply;
    `Task accepted`, `Progress`, `Completed`, `Cancelled` are task state.
  - `voiceEvents[]`: every event on the call's data channel (type, ms since the first, and the
    words of transcript events). `session.delegation.created` is the voice model asking for
    work; `session.commentary.appended` is a result or update being handed to it.
  - `events[]`: the session ledger: `UserTurnFinal` and `AssistantTurnFinal` (the stored
    transcript; `voice:` turn ids are spoken turns), `TaskAccepted`, `TaskCompleted`,
    `TaskCancelled`, ...
  - `recordingTight`: only after `--converse`; see above.
  - `recording`: `recording.m4a`, both voices mixed, for listening and sharing. The stereo
    original (`*.wav`, user left, assistant right) sits beside it.
  - `recordingAnalysis`: when each side spoke, and `responseDelaysMs` - how long the assistant
    took to start speaking after each time the user stopped.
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
- Audio output is muted (`--mute-audio`). Judge what was said by the transcript, and how it
  sounded by the recording. A transcript shows sounds as tags such as `[laugh]`; it cannot tell
  you whether the laugh or the humming sounds natural. To check that a tag was performed and
  not read aloud, transcribe the assistant's channel with `/v1/audio/transcriptions` and
  confirm the word is absent; a person still has to judge the sound.
- The scripted microphone cannot show echo (her own voice coming back as a user turn), a
  resumed session, the Interrupt button, or a recovered late result.
- A window and the voice bubble appear on screen during the run.
- macOS only (`say`).

See `features/README.md` for the behaviors worth checking and what proves each one.
