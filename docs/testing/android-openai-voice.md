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

## Closed emulator coding experiment

The historical 2026-07-31 QEMU-WAV run completed the older coding sequence, but it does not establish the current production microphone path. The final 2026-08-10 `Pixel_9a` API 36 experiment restored boot-time QEMU WAV injection and reached authenticated control readiness, an OpenAI `sendrecv` peer, a live unmuted Android `AudioRecord`, and outbound RTP. The production WebView track still received no material source energy, provider VAD heard no speech, and no task was created.

That emulator lane is closed and unaccepted. It is not an active acceptance command, default regression path, or remaining project gate. Android OpenAI confidence comes from the physical-device evidence above and deterministic/provider-free coverage of the remaining contracts. No further emulator microphone work is planned.

## Deferred scope

Gemini is covered separately in `docs/testing/android-gemini-voice.md`, and the provider-independent Android session lifecycle is covered in `docs/testing/android-session-lifecycle.md`. Background voice, wake/push behavior, offline queues, desktop refactoring, worker transport, and automatic late-result relevance selection remain out of scope.
