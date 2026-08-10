# Foreground Android OpenAI voice acceptance

## Boundary

The Android OpenAI vertical keeps durable credentials and authenticated networking in native code. One-time QR enrollment exchanges a short-lived single-use ticket for a random per-device credential, stores the resulting configuration under Android Keystore AES-GCM, and exposes no credential getter to WebView JavaScript. The daemon stores only a credential hash and derives the Android control principal from the authenticated device.

Native Android owns authenticated Tailnet HTTPS/WSS, control replay cursors, OpenAI signaling, revocation, and foreground lifecycle cleanup. The WebView owns foreground microphone capture, provider WebRTC playback, orb metering, and normalized task/question/approval/cancel/end presentation. Raw provider frames, audio, credentials, and provider secrets do not cross into the daemon ledger or acceptance output.

Explicit session selection replays from sequence zero and resumes only a session created by that enrolled device and its recorded OpenCode thread. The daemon does not list or accept resume/signaling for another device's or desktop-only session. A transient control reconnect resumes from the last applied cursor and is fenced by session and connection epoch. Starting a new session creates a distinct OpenCode thread; there is no silent fresh-session fallback.

## Reproducible local flow

Prerequisites are Java 21, Android SDK/ADB, an unlocked physical Android device, a reachable OpenCode server, an explicitly authorized OpenAI credential, and a Tailnet HTTPS/WSS endpoint mapped to a disposable loopback daemon. The QR producer is:

```bash
OVERSEER_CONTROL_TOKEN=... bun run android:enroll:qr https://host.tailnet.ts:port "Device label"
bun run android:build
bun run android:install
```

The live operator performs these bounded checks:

1. scan the one-time QR and verify the catalog/settings load through authenticated Tailnet HTTPS;
2. create one voice session and complete two non-sensitive spoken turns on the same foreground call;
3. end voice explicitly, select the recorded session, and verify exact history replay without creating another session or OpenCode binding;
4. revoke the phone, confirm the daemon marks the credential revoked and the app returns to enrollment;
5. enroll with a fresh one-time QR and confirm the old credential remains revoked;
6. revoke the disposable credential, remove the disposable session/thread/state and Tailnet mapping, and stop all temporary processes.

The retained evidence is limited to device/session booleans, event kinds, counts, lifecycle state, and cleanup state. It must not contain transcript text, audio, QR payloads, bearer credentials, provider payloads, headers, or API keys.

`mise run android:test` exercises the pure native callback-fencing seam used by the Capacitor plugin. Its regression cases cover reconnect epoch advancement followed by teardown and a new call, stale callback rejection, exactly-once pre-open failure/cancellation settlement, and foreground cleanup using the latest epoch even when transport teardown is ambiguous. `mise run android:test:device` remains the connected-device build/installability check; it does not replace the controlled voice acceptance above.

## Physical acceptance

The controlled 2026-07-29 run used the selected unlocked physical Android device and a disposable Tailnet endpoint, daemon, SQLite ledger, and OpenCode session. It observed one session and one operator-thread binding across exact resume, plus exactly two `TaskAccepted`, two `TaskCompleted`, and two `AssistantTurnFinal` events during a user-confirmed end-to-end foreground voice exchange. Explicit end returned the UI to offline/ready; exact resume replayed the same durable history.

Revocation returned the app to its enrollment screen and changed the original device record to `revoked`. A fresh one-time QR created a separate active device credential while preserving the old revoked record; the replacement was then revoked as well. The Tailnet mapping, daemon/listener, temporary media and database state, Android process, and exact disposable OpenCode session were all removed, with no ADB reverse left behind.

## OpenAI coding acceptance

The preferred autonomous coding gate runs privately on a read-only Android emulator:

```sh
OVERSEER_ANDROID_OPENAI_CODING_EMULATOR_ACCEPTANCE=1 \
  bun run spike:android-openai-coding-emulator
```

It reuses the desktop disposable coding fixture, the standard one-use Android enrollment exchange, and the ordinary authenticated OpenAI/OpenCode authority path. The read-only `Pixel_9a` API 36 emulator starts with QEMU's WAV audio backend and a fixed 44.1 kHz PCM16 mono input prepared before boot. The acceptance core resamples the generated PCM16 mono instruction to 44.1 kHz, rewrites that harness-owned file in place, calls `adb -s <emulator> emu avd rewindaudio`, then restores silence through the same path. Injection occurs below Android's audio HAL; production capture remains `getUserMedia()` into the direct `RTCPeerConnection`, with no synthetic WebAudio track or JavaScript device selection.

`voice.heliasar.com` supplies the temporary fixed spoken instruction; provider playback remains in the temporary emulator audio backend. The read-only emulator has no ambient input. The gate requires analyser peak above `0.01`, WebRTC `totalAudioEnergy` above `0.0001`, outbound RTP, a new GPT Realtime speech-stopped event, and exactly one authoritative task. It also requires one safe approval, one tool action, the targeted test, background teardown, same-session resume under a new connection epoch, explicit exactly-once terminal recovery, spoken semantic confirmation naming both fixture artifacts and the passing test, and Reset to a verified empty next generation. The input, output, enrollment state, and emulator data remain inside the temporary cleanup fence.

The accepted 2026-07-31 run completed that full sequence with OpenAI GPT Realtime. It changed only `acceptance-target.ts`, ran only `acceptance-target.test.ts`, and spoke that the targeted test passed after explicit recovery on the resumed call. That historical run used the earlier pre-handoff oracle. The current gate uses purpose-tagged response events rather than phrase matching: it requires exactly one non-empty acknowledgement audio item, confirmed local playback completion, and only then an execution response. It fails if any transcript exposes backend, operator, or handoff terminology. It also requires one correlated approval, background provider/control teardown, a new connection epoch for the same voice session with no acknowledgement replay, no terminal speech before explicit recovery, no second recovery delivery, and a verified-empty generation 2 after Reset. The deterministic stale/cross-owner/device fences remain part of the full workspace suite.

Two earlier reruns failed safely because the first reviewed oracle expected an input-transcription event that the configured Realtime call does not request. Closed-vocabulary stage diagnostics showed that the controlled audio still produced a Realtime speech turn and exactly one authoritative task. The final gate therefore proves spoken-input causality at the emulator media boundary without enabling or retaining a second transcription stream.

### Emulator microphone behavior and proof boundary

The accepted 2026-07-31 run used QEMU's rewindable WAV input and completed the older full coding sequence. The current harness restores that proven boot-time input shape while retaining the newer acknowledgement and media-energy gates.

The proven capture boundary is QEMU's boot-time WAV backend. The fixed-length 44.1 kHz PCM16 mono file is opened by QEMU before Android/WebView capture begins, and each controlled turn is replayed with the emulator's `rewindaudio` command. This keeps the source below Android's audio HAL while production `getUserMedia()` and the direct `RTCPeerConnection` remain the exercised path.

The capture-order contract is explicit: QEMU owns the WAV source at boot, before WebView opens capture, and the harness never swaps the WebRTC track or selects a JavaScript `deviceId`. There is no separate synthetic media path to select.

The current Android OpenAI gate is the read-only QEMU WAV path described above. It retains the four media/causality checks—outbound packets, material `totalAudioEnergy`, analyser peak above `0.01`, and a new provider speech-stopped event—plus exactly one correlated accepted, approval-required, and completed task with no failed or cancelled task. The gate remains fail-closed if any source-energy, production-capture, or task condition is absent.

The current gate is **blocked and not accepted**. The final 2026-08-10 `Pixel_9a` API 36 run reached authenticated control session readiness, an OpenAI `sendrecv` peer, a live unmuted Android `AudioRecord`, and 3,848 outbound RTP packets. Replaying the resampled QEMU WAV still yielded analyser amplitude `0`, `totalAudioEnergy` approximately `2.15e-9`, no provider speech-stopped event, and no task. Cleanup removed the disposable emulator, Tailnet route, ledger, credential, and OpenCode session. This confirms the remaining blocker is the emulator WAV-to-production-capture boundary, not OpenCode bootstrap, enrollment, routing, or WebRTC signaling.

Do not spend further acceptance effort on this emulator audio boundary without new emulator/QEMU evidence that materially changes the capture mechanism. Desktop loopback, direct protocol injection, and synthetic WebAudio tracks remain invalid substitutes because they would not prove production Android capture causality.

Only closed-vocabulary event kinds, counts, media counters, and pass/fail booleans are retained. A successful gate removes the generated input, provider output, transcripts, enrollment artifact, device credential, daemon token, ledger, OpenCode threads, emulator data, ADB routes, and temporary WAV files in `finally`. If OpenCode thread deletion fails, the disposable ledger is deliberately retained so cleanup can be retried; the gate fails and reports that cleanup blocker. The acceptance hook exists only when `VITE_OVERSEER_ANDROID_ACCEPTANCE_AUDIO=1`; production microphone, enrollment, dispatch, question/approval, and lifecycle behavior are unchanged.

## Deferred scope

Gemini is covered separately in `docs/testing/android-gemini-voice.md`, and the provider-independent Android session lifecycle is covered in `docs/testing/android-session-lifecycle.md`. Background voice, wake/push behavior, offline queues, packaged release acceptance, desktop refactoring, worker transport, and automatic late-result relevance selection remain out of scope.
