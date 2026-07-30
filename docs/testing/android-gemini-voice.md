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

## Lifecycle and tool authority

Provider tool calls are normalized through the authenticated Android control socket and existing durable OpenCode delegation/task contract. A matching late durable result after Gemini cancels its provider tool call is retained by the ledger but not sent back to a no-longer-pending provider call; that cancellation receipt survives same-call reconnect and remains bounded. Questions and approvals stay structured and UI-authoritative, cancellation remains explicit, and a provider checkpoint never creates a second voice session, OpenCode thread, delegation, or task slot.

Gemini 3.1 Live function calls are synchronous. Once a provider tool call arrives, Android ends and pauses realtime audio input until every pending result or cancellation is resolved, preventing continuous microphone activity from interrupting and discarding the call. Normal conversational barge-in remains enabled outside that bounded tool interval, and explicit backend `TaskCancel` remains a separate control action.

Explicit `End voice` closes Gemini media, provider/control transports, microphone tracks, playback sources, the audio graph, and the acceptance hook. It waits for the normalized `gemini.transport.ended` message to reach the native control send queue before disconnecting that control socket. An unrecoverable provider close uses the same complete teardown instead of leaving capture active. Moving the app out of the foreground also invokes this cleanup. A revoked enrolled credential cannot mint another ephemeral token. Exact session resume restores only the selected session and its unique recorded OpenCode thread.

## Silent reconstruction evidence and deferred scope

Deterministic Android host and control/runtime fixtures prove empty and non-empty fresh calls, chronological role preservation, one-shot reconstruction before live media, same-call checkpoint reconnect without `historyConfig` or replay, owning-device delivery acknowledgement, and stale/Reset/cross-session exclusion. A history send or close that leaves admission ambiguous fails the provider call closed; it is not retried into that session. The earlier physical three-turn acceptance run predates this consumer and therefore does not claim live fresh-call reconstruction proof. Retained evidence contains no history text, audio, provider payload, or token.

Generic model/settings discovery, provider switching or failover during a session, audio replay, daemon media proxying, background/push/wake/offline behavior, worker transport, late-outcome/voice-update consumption, packaging, and release acceptance remain out of scope. The provider-independent Android session lifecycle is covered separately in `docs/testing/android-session-lifecycle.md`.
