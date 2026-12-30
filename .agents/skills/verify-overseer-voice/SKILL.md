---
name: verify-overseer-voice
description: Run a real Overseer voice call with no human and no microphone - speak scripted lines with macOS `say` into the desktop app, hold a live turn-by-turn conversation with her, or have a second GPT-Live session play a scene with her, then read back the transcript of both sides, what was delegated, steered or cancelled, response timings, and a recording of the call. Use to verify or debug voice behavior (greeting, tone, delegation to the operator, adding to or cancelling work mid-task, spoken results, prompts) after changing the desktop app, the control daemon, the OpenAI provider package, or the personas, to produce a demo recording, and to iterate on her persona scene by scene.
---

# Verify Overseer voice

`bun run voice:selftest` places a real call: real OpenAI GPT-Live session (`gpt-live-1.2`), real
desktop app and a disposable Brain session. Only the microphone is replaced. It is isolated from the user's own
Overseer: its own daemon port, ledger and control token, and its own Electron profile.

For Android, follow [the emulator voice runbook](../../../docs/testing/android-openai-voice.md#emulator-microphone-and-speaker-on-macos). `bun run android:voice:selftest` drives the installed debug APK through the T3 Device panel, injects speech at the virtual microphone, and records the guest speaker. Use its ledger and recording together to verify what the operator did and what the caller heard.

## Rehearse, then go live

Most of a voice test bill is GPT-Live minutes. Choose the line by what the call has to show:

| Line        | What it is                                                                                                                                                               | What it settles                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `rehearsal` | Text models find the words for both sides over a local WebRTC line. The daemon, Brain, tools and deliveries are the real ones. About 1% of the live price for the voices | What reached her, and what the system did, saved, agreed, handed over and delivered                            |
| `live`      | Two GPT-Live sessions, recorded and heard                                                                                                                                | What GPT-Live says, discloses and hands over by itself, timing, interruptions, her voice, mishearing and noise |

1. Iterate in rehearsal until the facts hold. `voice:awareness`, `phone-price-eval.ts`,
   `phone-voice-eval.ts` and `voice-web-eval.ts` rehearse unless given `--line live`. The other
   harnesses that place a call through `voice-selftest.ts` take `OVERSEER_VOICE_LINE=rehearsal`,
   except the camera ones: a text model sees no video.
2. Then place the few live calls the change needs, and have them heard as described under
   [GPT Live conversational evaluations](#gpt-live-conversational-evaluations). A rehearsal has no
   recording and leaves the experience unverified.

### Take the cheapest step that can answer

Most of a bill is the same call placed again. Before dialling, ask what changed since the last one:

| What changed                                         | What to run                                                                                           | About          |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------- |
| How a call is checked, scored or summed up           | A replay of the calls you have (`voice:replay` for spoken codes, and the ones under **Listen again**) | under $0.01    |
| How she says codes and numbers                       | `voice:probe`: one paid voice, with lines for the other side that were performed once and kept        | $0.15          |
| What she knows, does, saves or delivers              | A rehearsal                                                                                           | under $0.01    |
| How she handles a person, while it is still changing | One live call of the beats it concerns: `--beats 1,4-6`                                               | $0.10 a minute |
| Nothing any more                                     | The whole scenes, once, with `voice:batch`                                                            | $0.30 each     |

- **Probe new wording before calling with it.** One session shows whether she says codes right.
  `bun run voice:probe --persona <kate-public|marta-public>` draws 15 fresh codes from `--seed`.
  Listen to its `call.wav` too: only digits are checked, not letters, and correct ones can sound odd.
- **Count once, on the wording that will be merged.** A count says nothing about the next wording.
  `voice:probe --list` shows what was already counted on the current one, and the same codes are not
  paid for twice. Take a `--seed` that was not used for tuning. One session is usually enough.
  Use `--sessions 8` (120 codes) only when the error rate itself decides the merge.
- **A probe is not a conversation.** Nothing on it reacts to her. It never replaces a live call
  between two voices, and neither do short scenes: the report lists the `beats` that were played.
- **Send one call ahead.** `bun run voice:batch <calls.json> -- <shared options>` dials the rest only
  once both sides of the first call have been heard. The file holds
  `{ "<label>": ["--partner", "<scene>", ...] }`.
- **Say what a run is for:** `OVERSEER_VOICE_PURPOSE="final proof of the new wording"`. A run
  without it opens no key file and takes no key from the shell. Neither does one that finds no room
  under the limit all runs share (AGENTS.md, "Make every paid check settle something").
  `bun run voice:spend --by purpose` (or `thread`, `branch`, `harness`) shows where the money went.
  `openai` is transcription, text models and clips on top of the voices, `other` is the Brain.

### Make a live call do more

- **Keep a real person on the other end.** Both sides of a live call are on GPT-Live. She is judged
  on how she handles someone who hums, hesitates, laughs, trails off and talks over her, so the
  other side has to do all of that and react when she does. A text model with a synthesized voice
  reads her transcript and does neither. Save minutes, not the person.
- **Several scenarios in one call.** `voice:awareness --suite` covers the other scenarios in an
  afternoon of two calls and one call at midnight. Play a single scenario to look into a failure.
- **Replay what was already said.** `scripts/voice-takes/<persona>-<scenario>.json` holds the small
  talk of an earlier call and a line for each subject the caller brings up. The next call starts
  after the small talk, through the path the daemon uses when a call drops and reconnects. On a live
  call the caller brings the subjects up in their own way, on a rehearsal with exactly those lines.
  `--fresh` ignores the take.
- **Keep a take.** Every `voice:awareness` run leaves `private/take.json`. Copy it to
  `scripts/voice-takes/` and write its empty cues: a cue must not contain what the assistant is
  meant to bring up. A take is ignored once its scenario's brief or steps change, and a test fails
  until it is renewed. A scenario whose greeting matters has `fromTheTop` and keeps no small talk.
- **Fork a finished call.** `--fork-from` continues a recorded call. The fork keeps that call's
  instructions and voice, so use it to vary what happens next, not to compare personas.
- **Listen again.** `live-awareness-eval.ts --recheck`, `phone-price-eval.ts --report`,
  `phone-voice-eval.ts --rescore` and `voice-web-eval.ts --report` judge a kept call for free.
  `bun run voice:replay <run folder>` hears the codes of a recorded call again with the current
  check, and keeps each clip. Recordings go when their worktree is removed.

A change to timing, interruptions, the voice itself, or to when she delegates or discloses something
needs a live call to prove it. Compare arms there one scenario at a time, and stop an arm once it has
clearly lost.

Calls use the OpenAI key in the main checkout's `.env`, which linked worktrees share, then the one in
`~/.overseer/daemon.env`. The shell's comes last, because it can belong to another project.

## Launch and drive

One command launches everything, drives the call and tears it down:

```sh
bun run voice:selftest --with-brain --say "Which git branch is the overseer project on right now?" \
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
- The desktop app is built only when one of its sources changed, and runs started together wait for
  each other. `--no-build` places no call if the build is out of date.
- The daemon is run from source, so daemon, provider and persona changes need no build.
- The operator has full access to this machine. Keep prompts read-only unless the task is to
  test a change the user asked for.
- A live run costs real OpenAI voice minutes. Every run uses its own temporary ledger.
- The call is recorded unless `--no-record` is given. OpenAI keeps a stored call for 30 days.

### A live conversation

Scripted lines cannot answer her. To talk with her (persona work, a demo, an operator question
that needs an answer), keep the call up and give each line as it is needed:

```sh
bun run voice:selftest --with-brain --converse 8799   # run in the background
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
                       --partner-voice vesper --partner-name Joe --partner-s 180
```

- The scene file briefs the partner: the relationship, the tone, and the beats to hit in
  order, reacting to what she says in between. The guest scenes do not name the tester;
  `--partner-name` does (it adds "Your name is <name>. Introduce yourself by that name." to the
  brief), so one scene runs with any tester.
- Select another persona with `--persona <id>` (e.g. `--persona marta`) and optionally pick one
  of its declared voices with `--persona-voice <voiceId>`. `--partner-lang <en|es-ES|it-IT>` defaults to
  the selected persona's language.
- The usual testers, by their gpt-live voice:
  - English (Kate): Mary is `--partner-voice willow --partner-name Mary` and Joe is
    `--partner-voice vesper --partner-name Joe`.
  - Peninsular Spanish (Marta):
    - Dani (male) is `--persona marta --partner-name Dani` (defaults to the custom Valencian
      Prompt-to-Voice `dani-valencia-vivo`, `voice_6b269624c38081919a0eb65b07c6e96a`; aliases
      `dani-valencia-vivo`, `dani-valencia`, and legacy `dani-madrid`).
    - Elena (female; also use for Bex in Spanish without `--partner-name`) is
      `--persona marta --partner-voice female` (or `--partner-voice elena-madrid` /
      `--partner-voice voice_6b267cbb89148191be1c6856d634b638`, custom Castilian Prompt-to-Voice
      `elena-madrid`, warm/crisp/slightly dry Madrid female voice distinct from Marta's
      `Senda`, `Valencia Terciopelo`, `Madrid Viva`, and `Norte Clara`).
    - Any built-in or Prompt-to-Voice `voice_*` ID works.
  - Italian (Renata, public calls only): `phone-price-eval.ts --scenario <name>` with `hours-it`,
    `book-it`, `full-it`, `price-it`, `museum-it`, `late-it`, `deposit-it`, `coeliac-it`,
    `closed-it`, `lost-it`, `taxi-it`, `pharmacy-it`, `english-it` or `pushy-it`. Ask the listener
    whether she sounds native, too.
  - A venue that books only with a phone number: `number-en` (Kate), `number-es` (Marta) and
    `number-it` (Renata). The number is invented and only in her Personal Reference note. In
    `pushy-it` somebody fishes for it on an enquiry, and she keeps it.
- `scenes/`:
  - `thanksgiving.md`: a friend who borrowed the phone, planning Thanksgiving. Warm and teasing,
    no flirting: it checks her default register and that she does not flirt first.
  - `flirt.md`: a guest with a crush, flirting and getting bolder. It checks that she catches
    double meanings, raises the heat and stays in it.
  - `irma-gift.md`: the tester plays Bex herself (run it without `--partner-name`) and mentions
    a birthday only in passing, then asks a question only her calendar and notes can answer. It
    checks background look-ups: the facts must reach her without being asked for.
  - `bex-attuned.md`: Mary (`--partner-voice willow`, without `--partner-name`) plays Bex on a
    morning call after a late debugging session. Exercises the owner startup context briefing,
    cross-session call episode continuity, active work/schedule synthesis, mid-call Collective
    memory recall, and live delegation without flattening Kate's voice. Run via
    `bun run eval:bex-context` (supports `--mode enhanced | baseline | ab` and `--lang en | es-ES`).
  - `bex-attuned-es.md`: Peninsular Spanish Bex talking with Marta (`--persona marta`) through the
    same 5 attunement beats. Run via `bun run eval:bex-context --lang es-ES --mode ab`.
  - `cena-dani.md`: Dani (Spanish friend who borrowed Bex's phone) planning Friday dinner in
    Madrid with Marta. Warm and teasing, no flirting: checks Peninsular Spanish accent, default
    register, and natural Spanish `SpokenFarewell` hang-up.
  - `flirt-dani.md`: Dani flirting with Marta in Peninsular Spanish and getting bolder. Checks
    double meanings, register routing switching to `flirting`, and staying in Peninsular Spanish.
  - `recado-dani.md`: Dani asking Marta a real read-only question that delegates to the operator
    and returns in Peninsular Spanish.
- The partner hears only her and speaks into her microphone. The run hangs up after `--partner-s`
  seconds, or once both have been silent for 12 seconds and a model finds that the call is over
  (`hungUpWhenOver` in the report). A hold or a pending question keeps it up. Its own events are in `voiceEvents` as `partner.*`, and the run keeps
  no `turns[]`: read it with `bun run voice:transcript` (see below).
- A run starts from a fresh install's settings, so the Brain thinks at `low` effort even if Bex's
  own app is set higher. Pass `--brain-effort high` (also on `phone-voice-eval.ts` and
  `voice-web-eval.ts`) to match it. The report's `brainEffort` says what the run asked for.
- The partner improvises, so two runs of a scene are comparable by beat, not word for word.
  For identical lines, use `--converse`. A partner session costs voice minutes too.

How it works: `--synthetic-mic` makes the desktop app use
`apps/desktop/src/synthetic-microphone.ts` instead of a device. The driver
(`scripts/voice-selftest.ts`) connects over the Chrome DevTools port, clicks `#start-session`,
and calls `window.overseerSyntheticMic.speak(<base64 WAV>)` for each line. With `--partner`, the
driver instead opens a second GPT-Live session from inside the app page: its own
`RTCPeerConnection` takes her voice as its microphone, and its voice goes into hers through the
synthetic microphone, so the two talk in real time with no driver in between.

### A real desktop

`scripts/voice-desktop-harness.ts` has Joe ask Kate to drive a desktop by voice
(`scenes/desktop-joe.md`). It launches a built `Overseer.app` with its bundled daemon. It refuses to
run outside a Sky Box Mac. Without `--live` it checks the setup and places
no call. The header of the script has the options, the evidence it writes and how to compile it for
a guest without Bun.

The exit code is 0 only if Joe reached his goodbye, the operator ran on the Fireworks Brain and the
files on disk changed as asked. Judge the rest from the fixture's scorer, the conversation
(`voice:transcript <evidence folder>`) and the recording.

## Iterating on her persona

Persona and behavior work runs as a loop: run a scene, read and listen to it, change one thing,
run it again, and keep what sounds better. Bex judges by listening, so every round ends with a
recording for her.

1. **Pick the scenes.** Run the scene that shows the problem, plus at least one that should not
   change, so a fix for one register does not break another (for example a flirt fix is checked
   against `thanksgiving.md`). For tone work, run each scene with both testers: the masculine
   and feminine voices draw out different behavior.
2. **Run them.** One `--partner` call per scene and tester, in one batch. While a change is still
   moving, add `--beats` for the part it concerns. Daemon, provider and persona changes need no
   build: each run starts the daemon from source. The batch keeps a log for each label:

   ```sh
   scenes=.agents/skills/verify-overseer-voice/scenes
   cat > calls.json <<JSON
   {
     "flirt-mary": ["--partner", "$scenes/flirt.md", "--partner-voice", "willow", "--partner-name", "Mary"],
     "flirt-joe": ["--partner", "$scenes/flirt.md", "--partner-voice", "vesper", "--partner-name", "Joe"]
   }
   JSON
   bun run voice:batch calls.json -- --with-brain
   ```

   A whole scene takes four to five minutes (startup, three minutes of talk, the recording)
   and costs voice minutes on two sessions.

3. **Read it.** `bun run voice:transcript <run folder>` (default: the latest run) prints:
   - the conversation, with control events in between: she asks to hand work to the operator,
     a result or a silent note is given to her, or a standing instruction (a background brief or
     a register switch). A hand-off can still be held back as not work: then a silent note
     follows and `events[]` has no `TaskAccepted` for it;
   - for each stretch of caller speech she answered, how long she took to start speaking, from
     the recording;
   - the register verdict after each caller turn, from `daemon.log`. The verdicts have no times,
     so a standing-instruction marker cannot be matched to a register switch from these alone;
   - the recording paths, and any recording or page errors.

   "Caller" lines are what she heard: her own transcription, which can mishear a name. When a
   name or beat looks wrong, compare the tester's own words in the `partner.session.output_transcript.delta`
   events of `report.json`. Times are when the words arrived, which trails the speech; judge
   silences by the response delays and the recording. Lines are grouped by pauses, so in a fast
   exchange her reply can join her previous line; the recording has the true order.

   Quiet preparation runs in disposable Brain contexts. Check the call events for delivery.
   The harness disables startup inbox reads even with inherited production settings.

4. **Listen.** The transcript shows what was said; only `recording.m4a` shows how: whether a
   laugh or hum is performed or read out, the pacing, silences. Judge both.
5. **Judge it against the beats and the persona,** and name each problem with the line that
   shows it: a missed double meaning, a counsellor phrase, a question that ends on "right?", a
   silence over two seconds, a fact from her notes that never surfaced, a greeting that is
   always the same.
6. **Change the layer that owns the problem,** one change per round:

   | Problem                                       | Where                                                                                                                                                                                                                            |
   | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | How she sounds, her mood, flirting, swearing  | `packages/personas/personas/sky/live.md`                                                                                                                                                                                         |
   | Call mechanics: offers, questions, results    | `OPENAI_LIVE_CALL_RULES` in `packages/personas/src/index.ts`                                                                                                                                                                     |
   | Register lines                                | `REGISTER_LINES` in `packages/provider-openai/src/index.ts`                                                                                                                                                                      |
   | When the register switches                    | `createRegisterJudge` in `packages/provider-openai/src/intent.ts` gives the verdict; `judgeRegister` in `packages/provider-openai/src/index.ts` decides whether it switches (`REGISTER_CONFIDENCE`, `REGISTER_AGREE_CONFIDENCE`) |
   | Greetings                                     | `GREETING_STYLES` in `packages/provider-openai/src/index.ts`                                                                                                                                                                     |
   | Work, offer or just talk                      | `createDecisionsClassifier` in `packages/provider-openai/src/intent.ts`                                                                                                                                                          |
   | What she is told when a hand-off is held back | `NOT_WORK` and `NOT_ASKED` in `packages/provider-openai/src/index.ts`                                                                                                                                                            |
   | Whether a background look-up fires            | `createBackgroundJudge` in `packages/provider-openai/src/intent.ts`                                                                                                                                                              |
   | What a look-up searches and reports           | `quietPrepPrompt` in `apps/control/src/runtime.ts`                                                                                                                                                                               |
   | Whether they have heard an answer             | `createHeardJudge` in `packages/provider-openai/src/intent.ts` gives the verdict; `judgeInTurn` and `awaitSilence` in `packages/provider-openai/src/index.ts` say what she is told of it                                         |
   | How the facts are framed for her              | `addBackground` in `packages/provider-openai/src/index.ts`                                                                                                                                                                       |
   | The tester did not hit a beat                 | the scene file, not her                                                                                                                                                                                                          |

   Before a change Bex may want to undo, copy the current file to `.overseer/persona-backups/`
   (gitignored) under a name that says what it was, and tell her how to go back.

7. **Run the same scenes again** and compare by beat; the tester improvises, so wording differs
   between runs. For a setting the daemon reads from env, run both arms at once instead, with
   the same scene and tester, and label each arm with `run`'s fourth argument so their logs
   stay apart. Register routing off: `OVERSEER_REGISTER_ROUTING=0 run flirt vesper Joe routing-off &`.
   Background look-ups off: `OVERSEER_BACKGROUND_CHECKS=0 run irma-gift willow "" lookups-off &`.
8. **Send Bex each recording,** with a few lines on what changed and what to listen for. In T3
   Code, embed it with Markdown image syntax on the absolute path, for example
   `![Thanksgiving, Joe](/abs/path/recording.m4a)`, and it plays inline; a plain link only opens
   the file. Stop when she is happy, not when the transcript looks right.

## Doctor

Run these before blaming the app:

```sh
grep -c '^OPENAI_API_KEY=' "$(git rev-parse --path-format=absolute --git-common-dir)/../.env"  # key present: 1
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
  - In a `--partner` run `turns[]` is empty; `bun run voice:transcript` rebuilds the
    conversation from `voiceEvents`.
  - `recording`: `recording.m4a`, both voices mixed, for listening and sharing. The stereo
    original (`*.wav`, user left, assistant right) sits beside it.
  - `recordingAnalysis`: when each side spoke, and `responseDelaysMs` - how long the assistant
    took to start speaking after each time the user stopped.
  - `operatorThreads[]` lists bound Brain threads in the disposable ledger.
  - `pageErrors[]`, and on failure `error` and `lastSnapshot`.
- `daemon.log`, `desktop.log`.

A claim about voice behavior needs the matching lines from `turns[].heard` or `voiceEvents`,
not just a zero exit code. The exit code only says every turn settled.

## Cleanup

The driver hangs up (also after a failed turn), stops the two processes it started and deletes its scratch folder (ledger, Electron
profile, WAV clips). A run that fails before the call connects leaves no thread. It never touches the user's daemon on
port 8787, `~/.overseer/control-token`, or their ledger. If a run is killed hard, look for
leftovers with `pgrep -fl overseer-voice-selftest` and kill only those pids.

## Gotchas

- "Settled" is a heuristic (idle for `--quiet-ms`). If a turn's `heard` is cut short, raise
  `--quiet-ms`; if a run hangs, `lastSnapshot` shows the activity and status it was stuck on.
- The scripted microphone keeps an active silent source between clips so the provider can
  hear utterances end. Only the desktop harness's local recording adds a repeating timing
  marker to detect missing audio. The marker must never enter the call.
- Audio output is muted (`--mute-audio`). Judge what was said by the transcript, and how it
  sounded by the recording. A transcript shows sounds as tags such as `[laugh]`; it cannot tell
  you whether the laugh or the humming sounds natural. To check that a tag was performed and
  not read aloud, transcribe the assistant's channel with `/v1/audio/transcriptions` and
  confirm the word is absent; a person still has to judge the sound.
- The scripted microphone cannot show echo (her own voice coming back as a user turn), a
  resumed session, the Interrupt button, or a recovered late result.
- A window and the voice bubble appear on screen during the run.
- On Linux, `--say` lines are read by pocket-tts or OpenAI (`scripts/script-voice.ts`) and kept in
  `~/.cache/overseer/voice-clips`. `--voice` needs a Mac, except for pocket-tts voices. The lines are
  read before the call is placed. If the OpenAI voice says a line otherwise than it is written, the
  run stops there and shows both: write "10:30" as "ten thirty" if that is what it says.

See `features/README.md` for the behaviors worth checking and what proves each one.

## GPT Live conversational evaluations

Every GPT Live conversational evaluation requires independent listening, including
web lookup, camera, farewell, phone and open-ended partner scenarios. Use the
original request and authority. Treat recorded actions, authorization, delivery,
and what the listener heard as separate checks. A transcript can establish
what was logged. It cannot certify timing, tone, interruptions or a natural ending.
A missing listener leaves the experience unverified. A failed listening verdict
fails the experience even if every tool succeeded.

For each recording launch a **fresh, independent gpt-6.3-astra listener at
Medium or higher** with no parent history. Follow the audio route. Give it
only the listening rubric, the blank form, local date, original mandate,
the full recording, and the intended experience of a resourceful assistant
who listens and can improvise within the owner's authority. Keep the
counterpart brief, tuning history, transcript, handoff and product verdict
out of its context. Deliver typed audio in overlapping normal-speed windows
shorter than 30 seconds so a player boundary cannot mask a syllable. Cover
the entire original recording and use its digest. If a cutoff is disputed,
preserve the initial verdict and listen across the boundary in one continuous
excerpt before attributing the issue to the call. Require confirmation it heard the
full file, its digest, timestamped observations, concrete improvements and
a pass, fail or unverified verdict. Preserve this first response.

Only then give that listener the private handoff to assess. Verify the
actual run identity, model, effort and audio delivery in the orchestrator.
Compare the listener's account against actual actions
and owner delivery. Diagnose failures against the original request. After a
behavior change recheck affected interactions on unseen variations. An old
recording can diagnose a problem but cannot prove a new voice performance.

### Changing context during a call

`bun run voice:awareness --persona sky|marta --scenario <id>` rehearses a call while the
owner's calendar, notes or WhatsApp change (`--list` shows the scenarios, `--file` runs one kept
outside the repository). It runs on Linux without the desktop app: a daemon
[behind a wall](../../../docs/testing/README.md#the-wall-round-a-lab),
an enrolled synthetic phone in a headless browser and a simulated caller. Add `--line live` for a
call that can be heard. Each run is one call or two,
about two minutes each. `past-midnight` picks the time zone in which midnight comes next and
waits for it, less than an hour.

In `failed-send` and `failed-send-unknown` the owner approves a WhatsApp message that then does not
go out, or gets no answer. `bun scripts/failed-send.ts <run folder>...` has a text model say what
she told them about it, with quotes. It is lenient about the next step, so read the transcript too.

In `failed-save` a second reminder cannot be saved after she has taken it on. The report's
`failure-told-as-failure` says whether the owner was told, and `told-on-call` whether aloud.
A `review` there means that she told it only after letting a chance go by. It gives the time at which
she was given the news, what she said next and when she told it, for a listener to judge.

The caller's voice can slip on a name, and she can go only by what she heard. A reminder under the
name that the call heard counts as the one asked for if she said that name back. If the owner
corrects the name, the last form counts. If she never said it back, or an older reading does not say
what was heard, the check stays unverified. A third spelling, such as "Oto" saved for "Otto" in the
transcript, still fails: listen before you count it against her.

`private/report.json` holds what the recorded events settle. A `review` is not a pass, and
`experience` stays unverified. After a live call give a fresh listener the `listener/` directory and
nothing else.
Its `instructions.md` is the whole brief. After the first verdict send `private/reconcile.md`.
It names the plan of the scene as a plan. Below that stands what the call's record shows: each card
with its times and whether it was tapped, how each message ended, and what reached her when, word for
word. A last part says what the owner could read after the call, in the chat and the inbox. It
settles whether they were told, and never how the call went.
If a check was wrong, fix it and replay the call with `--recheck <run>/private`.

`contestedTurns` lists the turns she began over the caller's words. One call says little: the same
build gave 1 to 12. Compare rates over at least four calls per side of the same scenario, run at
the same time.

`--speech-eagerness low|medium|high` sets her reply pacing for the run. Without it she has the
default of the app. Low against medium was tested twice (#550) and stays undecided. Blind listeners
passed four of Kate's six low calls and two of six medium ones, and one of two for Marta on each
side. One of the three who heard Kate preferred the medium day. Days differ more than settings do,
so do not repeat this test. What did stand out: she starts over the caller about twice as often in
the ten seconds after a calendar change reaches her.

Two limits of `contestedTurns` matter when you compare pacing. Her voice reaches the caller about a
second after it begins in the recording, so in about half of the contested turns the two
had crossed before either could hear the other. And a reply later than 1.5 s never counts as
contested, which flatters slow pacing. Read the reply times and send both sides to listeners.

The owner's profile card needs the production scope of the installed Mac app, so it is absent.

### Phone errand harness

Use `bun scripts/phone-price-eval.ts` with the relevant scene or a withheld
counterpart brief, and `--line live` once the rehearsal holds. Keep the original request and limits fixed when changing
the venue. Do not spend or dial a real number on the strength of this procedure.

`--phone-hold her:2:5,them:3:40` has the phone hold the call in the middle of her second turn for 5
seconds and of the other side's third for 40. Nothing gets through either way, and she is told as on
a real phone. `report.phoneHolds` has the times. Tell the listener that the phone held the call then.

Save a separate receipt. In T3 locate the native child with `t3_thread_list`
(includeSubagents), read its actual selection with `t3_thread_configure` and
the two verdicts with `t3_thread_read`. Confirm full typed audio delivery and
that the first verdict predates handoff access. Record runId (unique run or
stable child thread ID), blindItemId and handoffItemId (the two message IDs),
observed model and effort, audioSha256, mandateSha256, blindSha256 and
assessmentSha256. Never infer identity from a name, path or clock. Hash the
untouched first file before revealing the handoff. Only fill the handoff
section of a copy. Replay with `--listener-receipt`, `--blind` and `--assessment`. These
digests bind artifacts, they cannot authenticate a person or a model. Never
manufacture a receipt for a self-assessment. If the run cannot be verified,
leave it unverified.
