# Foreground Android Gemini Live acceptance

## Security and ownership boundary

An enrolled Android device starts Gemini only for a new voice session selected as `Gemini Live`; exact resume preserves that session's recorded provider and never changes providers mid-session. The device authenticates its current session and connection epoch to `overseerd`, which mints one one-use, short-lived Gemini Live token. The token locks the model, audio response modality, transcription flags, and exact operator tool declarations while leaving only the provider resumption handle mutable for same-call checkpoint reconnect.

The durable `GEMINI_API_KEY` remains daemon-only. The ephemeral token exists only in WebView memory for the foreground call and is never returned by a credential getter, persisted in Android Keystore, written to SQLite/history, or logged. Android sends raw microphone PCM directly to Gemini and schedules provider PCM directly to the device audio graph; `overseerd` receives only the existing normalized Gemini lifecycle and tool envelopes. Raw provider frames, audio, transcripts, credentials, and token material never enter the daemon ledger or retained acceptance output.

Each fresh Gemini control epoch also receives one frozen `ContextSnapshot` through the authenticated owning-client delivery contract. Android accepts only the enrolled device's exact session, connection, thread-generation, and context-epoch fences, acknowledges only `local_client` receipt, and withholds provider startup until the snapshot is staged. Only its bounded finalized dialogue is reversed into chronological native `user`/`model` history; task projections, other sessions, stale epochs, pre-Reset generations, audio, and tokens are excluded. The one-use token permits `historyConfig.initialHistoryInClientContent`, but a local receipt or successful socket send never claims provider admission or exact resume.

## Unattended three-turn physical-device gate

The feature-local acceptance build is explicit and opt-in:

```bash
VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO=1 bun run android:install
OVERSEER_ANDROID_GEMINI_ACCEPTANCE=1 \
  OVERSEER_ANDROID_DEVICE=<adb-serial> \
  bun run spike:android-gemini
```

The script asks the local `codex-voice` OpenAI-compatible speech endpoint for three known non-sensitive utterances, converts each temporary WAV to 48 kHz mono PCM, and injects Float32 samples through the same encoder/resampler and `AndroidGeminiHost` admission seam used by the live `onaudioprocess` callback. The physical microphone track, running audio context, capture processor, provider socket, playback graph, and authenticated control connection remain active on the phone. The opt-in hook replaces only the sample source and emits deterministic silence through that capture seam between utterances, reproducing the normal continuous-callback behavior without storing microphone input.

Turn one is conversational. Turn two must invoke `delegate_to_operator` and cannot pass without both a provider tool call and durable `TaskAccepted → TaskCompleted` events. Turn three crosses the previously failing post-second-reply boundary. Every turn requires a complete `speaking → listening` playback cycle and a measured `turn-released` boundary within a bounded timeout. A transient drop occurs only after a safe provider checkpoint; the resumed socket must emit a fresh `setup-complete` before turn two is admitted.

The acceptance hook exists only in a build with `VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO=1`; all media, provider, control, playback, and lifecycle code is the normal Android runtime. A normal build has no fixture global or injection entrypoint. The harness retains only state names, closed-vocabulary provider/durable event kinds, capture/forwarding counts, chunk counts, and pass/fail booleans. It refuses success unless native microphone callbacks occur, continuous fixture attempts advance through the shared provider seam before and after every turn and reconnect, and the tool-pending interval measurably blocks capture before result-driven recovery. It explicitly ends voice and verifies provider close, normalized control-queue drain, control disconnect, stopped tracks/timer, closed audio context, removed hook, and idle/offline UI. Temporary synthesized WAV/PCM files and ADB forwarding are removed in `finally`, with force-stop as a fail-closed fallback. It never retains or prints generated speech, microphone audio, transcripts, provider payloads, tokens, credentials, headers, or raw provider errors.

The controlled physical-device gate passed unattended with three injected turns, three complete speaking cycles, three settled releases, one durable operator task completion, 501 observed native capture callbacks, 207 continuous attempts (169 forwarded, 31 blocked during the tool interval, and seven safely absorbed during reconnect), a safe-checkpoint transport drop, fresh resumed setup, and complete cleanup. It is the required regression gate for both the second-turn and post-second-assistant-reply stalls; repeated manual speech is no longer required for closeout. This is physical-device production-path proof with an opt-in deterministic sample source, not a claim that the final three-turn run used live spoken microphone content.

## Physical microphone diagnostic gate

The physical-input diagnostic invokes two fixed native Android `TextToSpeech` cues through the phone speaker while the unchanged production `getUserMedia` microphone path is active:

```bash
VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO=1 bun run android:install
OVERSEER_ANDROID_GEMINI_PHYSICAL_ACCEPTANCE=1 \
  OVERSEER_ANDROID_DEVICE=<adb-serial> \
  bun run spike:android-gemini-physical
```

The runner starts a disposable loopback daemon and ledger with an in-memory admin token, exposes it on a uniquely allocated temporary Tailnet HTTPS port, and mints the same short-lived JSON artifact encoded into the ordinary QR through `/v1/android/enrollment-tickets`. It serves that artifact once from an in-memory loopback endpoint over a disposable ADB reverse and passes only the non-secret endpoint to opt-in instrumentation. Android validates it with the production `EnrollmentPayload` parser, generates the device ID and random bearer credential on-device, performs the normal one-use `/v1/android/enroll` exchange, and stores the result with the existing AES-GCM AndroidKeyStore envelope. The endpoint returns `410` after one read. Cleanup clears app data, removes both temporary routes, stops the daemon, deletes its ledger and exact disposable OpenCode threads, and drops all in-memory references; the ticket and credential never appear in command arguments, retained output, or files. QR scanning remains the only ordinary enrollment UI.

The native voice fixture accepts only `turn-one` and `turn-two`, requires a foreground debug build, uses direct playback rather than `synthesizeToFile`, and never reads or retains captured audio. A normal web build has no acceptance hook. The harness requires nonzero media volume, native microphone callbacks and production-seam forwarding for both turns, complete provider playback/release cycles, full background teardown, exact resume of the same durable session, and a clean fresh host with no old release or durable events before turn two. It retains only closed-vocabulary state/event kinds, counters, and booleans; it removes its ephemeral ADB forwards and never prints audio, transcripts, tokens, credentials, session identifiers, or provider payloads. Phone-speaker TTS is subject to the device's echo cancellation and Gemini VAD, so it is a playback cue rather than an autonomous loopback source. The 2026-07-31 physical pass required human speech and proves the real microphone/provider path; it does not prove that TTS caused either turn. The gate therefore reports the invoked fixture separately from `fixtureCausallyVerified: false`. Autonomous loopback causality is covered by the private emulator microphone gate below and is not a physical-phone acceptance target.

### Default: private emulator microphone gate

The same production `getUserMedia` capture and Gemini playback graph can run inaudibly through the emulator's WAV audio backend:

```bash
OVERSEER_ANDROID_GEMINI_EMULATOR_ACCEPTANCE=1 \
  bun run spike:android-gemini-emulator
```

Use this as the default live-audio acceptance path. It is autonomous, repeatable, private, and exercises the complete QR-free disposable-enrollment, Android capture, Gemini Live, Android playback, lifecycle-fence, stale-event-rejection, retention, and cleanup contracts without putting sound into the room. Reserve a physical phone run for hardware-specific questions such as OEM audio routing, acoustic speaker-to-microphone pickup, permissions, or lifecycle behavior.

Run it from the repository root with:

- Android SDK/ADB and the `Medium_Phone_API_36.1` AVD installed, or set `OVERSEER_ANDROID_ACCEPTANCE_AVD` to another already-installed phone AVD with microphone support.
- `VOICE_HELIASAR_API_KEY` available in the environment; never place it on the command line.
- The ordinary daemon-side Gemini credential available through the existing Overseer environment.
- No manually supplied enrollment token. The runner starts the disposable daemon, mints the standard one-use enrollment artifact, and seeds it through the loopback-only single-read endpoint itself.

This command boots `Medium_Phone_API_36.1` read-only, installs the opt-in acceptance build, and runs the ordinary disposable enrollment and two-turn lifecycle harness. Each fixed utterance is generated through `https://voice.heliasar.com/v1/audio/speech`, held only long enough to overwrite the emulator's temporary `qemu_in.wav`, and started with `adb emu avd rewindaudio`. Android still captures it through the production microphone track and forwards measured native callbacks to Gemini. Emulator playback is written only to the temporary WAV backend, so neither fixture nor provider response is audible.

The wrapper clears app data, kills the emulator, and deletes both temporary input and output WAV files after success or failure. It never persists or prints generated speech, Gemini output, transcripts, credentials, or enrollment artifacts. `VOICE_HELIASAR_API_KEY` and the ordinary Gemini daemon key remain environment-only. Set `OVERSEER_ANDROID_ACCEPTANCE_AVD` only to select another already-installed phone AVD with microphone support.

A passing run must report two turns and speaking cycles, `productionMicrophone: true`, `fixtureSource: "voice.heliasar.com-emulator-wav"`, `fixtureCausallyVerified: true`, `privatePlayback: true`, lifecycle and same-session fences, stale-event exclusion, nonzero native microphone forwarding, `retainedContent: false`, and `cleanupConfirmed: true`. The verified private run observed 164 native microphone callbacks forwarded through the production path, two complete turns in one session, the background/resume fence, no stale events, no retained content, and complete cleanup.

Do not interpret a physical-phone pass as autonomous fixture proof if a person spoke during the observation window. Physical acoustic checks may use controlled `voice.heliasar.com` playback from the host, but the emulator gate remains the preferred regression lane because its input and output routes are isolated and deterministic.

## Lifecycle and tool authority

Provider tool calls are normalized through the authenticated Android control socket and existing durable OpenCode delegation/task contract. A matching late durable result after Gemini cancels its provider tool call is retained by the ledger but not sent back to a no-longer-pending provider call; that cancellation receipt survives same-call reconnect and remains bounded. Questions and approvals stay structured and UI-authoritative, cancellation remains explicit, and a provider checkpoint never creates a second voice session, OpenCode thread, delegation, or task slot.

The deterministic Android host fixture also covers a simultaneous two-call provider batch. Partial cancellation keeps audio input paused, checkpoint reconnect re-announces only the surviving call under the new generation, the cancelled call's matching late result produces no provider response, and final cancellation resumes capture. This closes the batch-lifecycle test debt without claiming a new live-provider or physical-device run.

Gemini 3.1 Live function calls are synchronous. Once a provider tool call arrives, Android ends and pauses realtime audio input until every pending result or cancellation is resolved, preventing continuous microphone activity from interrupting and discarding the call. Normal conversational barge-in remains enabled outside that bounded tool interval, and explicit backend `TaskCancel` remains a separate control action.

Explicit `End voice` closes Gemini media, provider/control transports, microphone tracks, playback sources, the audio graph, and the acceptance hook. It waits for the normalized `gemini.transport.ended` message to reach the native control send queue before disconnecting that control socket. An unrecoverable provider close uses the same complete teardown instead of leaving capture active. Moving the app out of the foreground also invokes this cleanup. A revoked enrolled credential cannot mint another ephemeral token. Exact session resume restores only the selected session and its unique recorded OpenCode thread.

## Silent reconstruction evidence and deferred scope

Deterministic Android host and control/runtime fixtures prove empty and non-empty fresh calls, chronological role preservation, one-shot reconstruction before live media, same-call checkpoint reconnect without `historyConfig` or replay, owning-device delivery acknowledgement, and stale/Reset/cross-session exclusion. A history send or close that leaves admission ambiguous fails the provider call closed; it is not retried into that session. The earlier physical three-turn acceptance run predates this consumer and therefore does not claim live fresh-call reconstruction proof. Retained evidence contains no history text, audio, provider payload, or token.

Generic model/settings discovery, provider switching or failover during a session, audio replay, daemon media proxying, background initiation/push/wake/offline behavior, worker transport, late-outcome/voice-update consumption, packaging, and release acceptance remain out of scope. The provider-independent Android session lifecycle is covered separately in `docs/testing/android-session-lifecycle.md`.
