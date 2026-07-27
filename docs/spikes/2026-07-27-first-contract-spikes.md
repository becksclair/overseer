# First contract spikes — 2026-07-27

## Outcome

The first spike batch is a **go**. The shared backend, both realtime provider transports, and foreground Android audio are viable. After one restart loaded the repository-local `overseer` agent, the stable-thread and approval/cancellation contracts passed on the real tailnet service at port `9595`.

No credentials, ephemeral tokens, or pairing material are recorded in this document.

## Environment

| Component                   | Observed                                                       |
| --------------------------- | -------------------------------------------------------------- |
| Bun                         | `1.3.14`                                                       |
| OpenCode CLI / SDK / server | `1.18.7`                                                       |
| OpenCode endpoint           | development machine tailnet, port `9595`                       |
| Java                        | `21.0.2` pinned for Android; Java 26 rejected by Gradle 8.14.3 |
| Android                     | Samsung SM-S948B, Android 16 / API 36                          |
| Android WebView             | Chromium 151                                                   |
| Capacitor                   | `8.4.2`                                                        |

## OpenCode operator

### Passed

- Exact project identity resolves to `/home/bex/projects/overseer`.
- A stable operator session ID is persisted with owner-only permissions outside Git.
- `openai/gpt-5.6-terra-fast`, variant `medium`, returned the exact readiness response.
- Event subscription observed message, part, session status, diff, idle, and connection events.
- Reattachment selected the same session by ID.
- The repository-local `overseer` agent resolves with `options.serviceTier = priority` and explicit permission rules.
- With legacy `tools` overrides removed, `bash` produced `permission.asked`; the request exposed permission `bash`, pattern `pwd`, and command metadata unchanged.
- Reject and one-time approval replies produced `permission.replied`.
- A running approved `sleep 30` operation was cancelled and the server acknowledged the abort.

### Contract discoveries

- The SDK's request-scoped `tools: { bash: true }` is a legacy allow override and bypasses an agent-level `bash: ask` rule. The production adapter must not send legacy booleans for governed tools.
- The long-running server does not hot-load a repository `opencode.json` after its project instance is bootstrapped. A restart loaded the new agent, after which the shared port-`9595` service passed the same contract as the isolated server.
- Priority tier is proven by OpenCode successfully accepting and using `openai/gpt-5.6-terra-fast`; no separate upstream telemetry is required.

## OpenAI Realtime

### Passed

- The backend minted a short-lived Realtime client secret without exposing the durable API key.
- System Chromium negotiated a real WebRTC offer/answer against `/v1/realtime/calls`.
- The peer reached `connected`, the data channel opened, and `session.created` arrived.
- A daemon-created call accepted `wss://api.openai.com/v1/realtime?call_id=…` using the same durable credential; a sideband `session.update` received `session.updated` while WebRTC remained active.
- Sustained audio was interrupted with `response.cancel` plus `output_audio_buffer.clear`; the latest validation received `output_audio_buffer.cleared` in 257 ms and `response.done` reported `cancelled`. The gate now requires audio start, clear acknowledgement, cancelled terminal status, connected WebRTC/data channel, and a passing sideband probe.

### Still to prove during integration

- A real function-call/output round trip over the proven daemon sideband.
- Sideband and WebRTC reconnect behavior.

## Gemini Live

### Passed

- The backend minted a one-use ephemeral token.
- A constrained client WebSocket completed setup with `gemini-3.1-flash-live-preview`.
- The model issued the declared `overseer_probe` function call.
- The client forwarded a correlated tool response.
- The provider returned four audio chunks, output transcript `ready.`, turn completion, and a resumable session update.
- The local turn assembler test proves input transcription, output transcription, and server content can be applied out of arrival order.

### Still to prove during integration

- Continuous 16 kHz microphone chunking from desktop and Android.
- GoAway handling, reconnection with the latest resumable handle, and a deliberately non-resumable boundary.

## Physical Android

### Passed

- Capacitor generated, synced, built, installed, and launched on the physical device.
- Java 21 builds successfully with Gradle 8.14.3; Java 26 fails with unsupported class-file major version 70.
- The manifest requests `RECORD_AUDIO` and `MODIFY_AUDIO_SETTINGS`.
- The runtime permission dialog was exercised through UI-tree-derived coordinates.
- Android WebView acquired a live mono microphone track at 48 kHz.
- The phone reached the development machine over the tailnet and connected to port `9595`.
- No application crash appeared in the tested flow.

### Contract discovery

`RECORD_AUDIO` alone is insufficient for Android WebView media capture. Chromium logged that both `RECORD_AUDIO` and `MODIFY_AUDIO_SETTINGS` are required; adding the normal permission changed the device result from `Permission denied` to a live audio track.

### Still to prove during integration

- Audio resampling and sustained capture under both providers.
- Speaker, Bluetooth, wired-headset, interruption, foreground/resume, and WebView recreation behavior.
- QR enrollment and Android Keystore credential storage.

## Next gate

Begin the protocol, reducer, and SQLite ledger phase before building the desktop shell.
