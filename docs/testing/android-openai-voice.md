# Foreground Android OpenAI voice acceptance

## Boundary

The Android OpenAI vertical keeps durable credentials and authenticated networking in native code. One-time QR enrollment exchanges a short-lived single-use ticket for a random per-device credential, stores the resulting configuration under Android Keystore AES-GCM, and exposes no credential getter to WebView JavaScript. The daemon stores only a credential hash and derives the Android control principal from the authenticated device.

Native Android owns authenticated Tailnet HTTPS/WSS, control replay cursors, OpenAI signaling, revocation, and the ongoing-call service. For GPT-Live, the bundled native WebRTC library owns microphone capture, speaker playback, and the peer connection. The WebView renders the native audio levels and presents tasks, questions, approvals, and call controls. The durable ledger excludes raw provider frames, audio, credentials, and provider secrets. The emulator demo explicitly records test audio on the Mac.

Explicit session selection replays from sequence zero and resumes only a session created by that enrolled device and its recorded operator thread. The daemon does not list or accept resume/signaling for another device's or desktop-only session. A transient control reconnect resumes from the last applied cursor and is fenced by session and connection epoch. Starting a new session gets a fresh Brain context; there is no silent fresh-session fallback.

## Reproducible local flow

Prerequisites are Java 21, Android SDK/ADB, an unlocked physical Android device, a configured Brain, an explicitly authorized OpenAI credential, and a Tailnet HTTPS/WSS endpoint mapped to a disposable loopback daemon. The QR producer is:

```bash
OVERSEER_CONTROL_TOKEN=... bun run android:enroll:qr https://host.tailnet.ts:port "Device label"
bun run android:build
bun run android:install
```

The live operator performs these bounded checks:

1. scan the one-time QR and verify the catalog/settings load through authenticated Tailnet HTTPS;
2. create one voice session and complete two non-sensitive spoken turns on the same foreground call;
3. end voice explicitly, select the recorded session, and verify exact history replay without creating another session or Brain binding;
4. revoke the phone, confirm the daemon marks the credential revoked and the app returns to enrollment;
5. enroll with a fresh one-time QR and confirm the old credential remains revoked;
6. revoke the disposable credential, settle the disposable thread and remove its local session/state and Tailnet mapping, and stop all temporary processes.

The physical acceptance evidence is limited to device/session booleans, event kinds, counts, lifecycle state, and cleanup state. It must not contain transcript text, audio, QR payloads, bearer credentials, provider payloads, headers, or API keys.

`mise run android:test` exercises the pure native callback-fencing seam used by the Capacitor plugin. Its regression cases cover reconnect epoch advancement followed by teardown and a new call, stale callback rejection, exactly-once pre-open failure/cancellation settlement, and foreground cleanup using the latest epoch even when transport teardown is ambiguous. `mise run android:test:device` remains the connected-device build/installability check; it does not replace the controlled voice acceptance above.

## Checking WARP on Android

Use the Android emulator demo below to exercise the full audio and operator round trip.
For a transport check, use a debug acceptance build and inspect
`window.overseerAndroidOpenAiAcceptance.mediaStats()` during a call. Check for an open
negotiated channel with ID 4, DTLS version `FEFC`, and `a=sctp-init` in both descriptions
(the `offerSnap` and `answerSnap` indicators). The first provider event must be
`session.started`. To verify SPED independently, count nonempty DTLS-in-STUN attributes
(`0xc070`) and acknowledgments (`0xc071`) in both directions on a disposable test call.
The regular app has no packet capture. Changing Android's WebView provider is unnecessary.

For an arm64 phone, build with `mise run android:build:arm64`. The debug APK is
`apps/android/android/app/build/outputs/apk/arm64Debug/app-arm64Debug.apk`. The universal
debug target also supports emulators. Set `VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO=1` when
building to collect offer, signaling, and first non-silent playout timings.

For a physical roaming test, enroll against the daemon's private HTTPS hostname and remove
USB networking shortcuts. Confirm an authenticated catalog read on Wi-Fi and cellular.
Wait for the greeting to finish before speaking. In a timed handset run, arm the room
microphone before the tap. Require audible playout, a completed assistant turn in the
same session, and at least 1.3 seconds of continuous silence. Record a missing or
inaudible greeting as a separate outcome and skip the caller fixture for that trial.
Start a voice task, lock the phone, switch networks in both directions, and speak a
different phrase after each completed reply. Verify the replies in the provider transcript and an
independent recording. Check the ledger for one operator task and the original thread.
Record the active radio, control epochs, any media replacement, and observed audio gaps.
A direct Tailscale path can keep the same control socket across the switch. To exercise
control replay independently, close only that socket on the disposable test endpoint.

The handset fixture can use the Mac microphone as its independent playback witness.
Arm the meter first, then have the fixture run `wait` with the current session ID and
the host timestamp of the tap (or the end of the preceding caller line). Set the RMS
threshold above the observed room noise. Play the next line only on exit status zero.

```sh
uv run --no-project scripts/android_handset_turn.py meter --device ":0" --levels "$levels" --duration-seconds 180 &
uv run --no-project scripts/android_handset_turn.py wait --levels "$levels" --ledger "$ledger" \
  --session-id "$session" --since-ms "$turn_start_ms" --threshold-rms "$room_threshold" --challenge
```

For a response-time comparison, speak only the returned `question`. The expected
answer is local to the scorer. If the phone registers user speech before the first
scripted question, the challenge exits with `unscripted-input` and emits no question.
Exclude that recording from scoring. Pass prior fixture answers with `--used-answer` across
trials. Resumed calls include earlier dialogue, so a repeated question can produce its
answer during the greeting. Run `score --help` for the word-alignment input. Score the
entire room recording from the tap and discard a trial if the answer was heard before
the question ended, even if the answer was repeated afterward.

## Physical acceptance

The controlled 2026-07-29 run used the selected unlocked physical Android device and a disposable Tailnet endpoint, daemon, SQLite ledger, and OpenCode session. It observed one session and one operator-thread binding across exact resume, plus exactly two `TaskAccepted`, two `TaskCompleted`, and two `AssistantTurnFinal` events during a user-confirmed end-to-end foreground voice exchange. Explicit end returned the UI to offline/ready; exact resume replayed the same durable history.

Revocation returned the app to its enrollment screen and changed the original device record to `revoked`. A fresh one-time QR created a separate active device credential while preserving the old revoked record; the replacement was then revoked as well. The Tailnet mapping, daemon/listener, temporary media and database state, Android process, and exact disposable OpenCode session were all removed, with no ADB reverse left behind.

## Emulator microphone and speaker on macOS

Use an audio-enabled SDK emulator with the debug APK installed. The emulator controller accepts
PCM over `injectAudio` and returns the guest speaker mix over `streamAudio`. This exercises
Android microphone capture and playback through the emulator's virtual hardware. The Mac's
physical microphone and speakers are unnecessary. The audio driver uses `uv`, the controller
protocol included with the Android SDK, local macOS `say` for spoken lines, and FFmpeg for the level-matched listening copy.

The full demo resets the debug app's data on a dedicated AVD named `Overseer_Voice_QA`.
On an Apple silicon Mac, create it once using the SDK command-line tools:

```sh
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
image='system-images;android-37.0;google_apis_playstore;arm64-v8a'
mise exec -- sdkmanager "$image"
printf 'no\n' | mise exec -- avdmanager create avd --name Overseer_Voice_QA --package "$image" --device medium_phone
```

Boot the AVD with audio enabled and an authenticated gRPC endpoint on a free port. The
Device panel's default headless boot can include `-no-audio`. With ports 5554/5555 and
8554 free, start the following command in its own terminal:

```sh
"$ANDROID_HOME/emulator/emulator" -avd Overseer_Voice_QA -port 5554 -grpc 8554 -grpc-use-token -no-snapshot
```

Select that **running** emulator in T3's Device panel and use the bound executable returned
by `device_open` as `OVERSEER_ANDROID_DRIVER`. Build and install the debug app once, and
again after changing app code. The default demo asks Brain to read a freshly
generated four-word code from a disabled watch rule in the disposable daemon:

```sh
export ANDROID_SERIAL=emulator-5554
bun run android:install
bun run android:voice:selftest --device "$ANDROID_SERIAL" --driver "$OVERSEER_ANDROID_DRIVER"
```

The self-test requires the same live OpenAI credential and Brain configuration as desktop. Export `OVERSEER_BRAIN_MODEL` and `OVERSEER_FIREWORKS_KEY_FILE` for DeepSeek in the test shell. The disposable daemon does not source the desktop daemon environment. It runs a
disposable daemon, exchanges a one-time enrollment ticket through debug instrumentation and
`adb reverse`, arms the audio driver, and accepts the Android microphone prompt on the first call through the Device panel. The
caller asks for the disabled rule’s name without saying the code. The default verdict requires the four words in order in both
the Brain task completion and an independent Whisper transcription of the emulator speaker.
It also checks the caller transcript, the same session's Brain binding, and a finalized assistant turn containing the code. Brain can stream its answer before it records completion. The self-test extracts the right channel from the raw stereo WAV after hanging
up and sends only that channel to the OpenAI transcription API using the configured voice
credential. Each default run uses voice minutes and one short transcription.

Read `spoken-answer.json` for the verdict, `ledger.json` for the task, and
`audio/speaker-transcript.txt` for the independent transcript. Listen to
`audio/recording.m4a` for the full conversation. Repeat `--say "…"` for custom turns,
which check for spoken replies without a challenge or paid transcription. Cleanup
hangs up the call, removes the challenge, clears the QA app data and removes the
temporary reverse routes, stops the disposable daemon, and removes its private Brain ledger. The AVD stays available for the next run.

### Provider-free audio probe

Open Overseer Dev, grant its microphone permission, and leave it idle. From the repository root:

```sh
bun run android:voice:audio --device emulator-5554 --probe
```

The probe attaches to that debug app's WebView. It injects a 683 Hz tone into the emulated mic.
It opens a raw `getUserMedia` track with speech processing disabled to preserve the test frequency.
After recognizing the tone, the WebView plays 1481 Hz through Android's speaker.
A pass requires the host to receive the second frequency. The probe releases the microphone,
closes the audio context, and removes its temporary WebView port forward. It uses no model,
provider credentials, control daemon, or T3 thread.

### Driving an existing call

For an enrolled emulator, arm the audio driver first and start a normal voice call after
`Audio capture ready` appears:

```sh
bun run android:voice:audio --device emulator-5554 \
  --say "Which git branch is the Overseer repository on? Ask the operator to check." \
  --linger-s 20
```

It waits for an audible greeting followed by 1.5 seconds of continuous quiet speaker
audio. The full self-test also waits for the assistant's finalized turn in its disposable
ledger. Each subsequent line waits for the preceding reply to finish. Use
`--active-call` when attaching after the greeting has already played. This still
waits for a quiet speaker before injecting speech. `--quiet` sets the silence between turns. `--linger-s`
continues recording after the last reply so a later operator result can be heard. End the
call in the app.

Voice demos also save a level-matched mono `recording.m4a` for playback. Each run saves `recording.wav` (injected caller left, captured guest speaker right) and
`report.json` under `.overseer/android-voice/`. Pass `--output <new-directory>` to choose
the evidence location. For a voice-task demo, also check the session ledger for the caller's
actual transcript, task completion, operator binding, and spoken result. Audio energy alone
cannot establish which words the provider understood or whether the operator ran.

### Historical QEMU-WAV experiment

The 2026-08-10 `Pixel_9a` API 36 experiment used boot-time WAV replacement. It reached
authenticated control and sent RTP, but the production WebView reported no material source
energy and the provider heard no speech. Those results remain historical. The current
driver uses the emulator's streaming virtual microphone and independently records its speaker.

## Deferred scope

Gemini is covered separately in `docs/testing/android-gemini-voice.md`, and the provider-independent Android session lifecycle is covered in `docs/testing/android-session-lifecycle.md`. An explicitly started call uses a native microphone foreground service. For a call already in progress, use `bun run android:voice:audio --device emulator-5554 --active-call --say "Repeat pocket apricot"` after locking the emulator to check both directions. Background initiation, wake/push behavior, and offline queues remain outside this flow.

### Wear emulator audio

The Wear app uses the watch's native audio devices. For a repeatable microphone on the macOS Android emulator, create a scratch directory and run the SDK's WAV audio backend there. Its input is a 44.1 kHz stereo PCM16 file named `qemu_in.wav`. Keep both channels identical. A mono file is interpreted as interleaved stereo and plays at double speed.

```bash
mkdir -p "$QA_AUDIO_DIR"
cd "$QA_AUDIO_DIR"
ffmpeg -v error -f lavfi -i anullsrc=r=44100:cl=stereo -t 30 -c:a pcm_s16le -fflags +bitexact qemu_in.wav
QEMU_AUDIO_DRV=wav QEMU_WAV_PATH="$PWD/qemu_out.wav" "$ANDROID_HOME/emulator/emulator" \
  -avd "$WEAR_AVD" -port "$WEAR_PORT" -grpc "$WEAR_GRPC_PORT" -grpc-use-token \
  -allow-host-audio -no-window -no-snapshot
```

From the repository root, select the running watch in the Device panel, open Overseer, and choose a phone thread. Arm the speaker recorder, then start the call on the watch:

```bash
bun run android:voice:audio --device "$WATCH_SERIAL" --wav-microphone "$QA_AUDIO_DIR/qemu_in.wav" \
  --say "What is twenty-three plus nineteen? Please give just the number."
```

The driver starts the utterance after the greeting and writes both the caller reference and guest speaker mix to the evidence directory. Verify the **speaker** channel against the expected answer and check the same selected session's `UserTurnFinal` and `AssistantTurnFinal` in the disposable ledger. To exercise background startup, lock the enrolled test phone and terminate only its app process before starting the wrist call. An Android force-stop suppresses normal component delivery. Shut down the scratch audio backend after testing to stop its output WAV from growing.
