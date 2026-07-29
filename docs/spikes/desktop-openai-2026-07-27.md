# Desktop/OpenAI integration spikes — 2026-07-27

## Result

The smallest KDE Electron shell reached a real OpenAI Realtime WebRTC connection and acquired the host microphone and speaker audio path. A sustained generated audio response was interrupted and cleared successfully. The daemon-created call also accepted a sideband WebSocket using the same durable credential: the sideband sent `session.update` and received `session.updated` while WebRTC remained connected. An earlier two-pass run separately proved renderer reload; the latest sideband validation used one bounded call.

Command:

```text
bun run spikes/desktop-openai-electron.ts
```

Observed (credentials and ephemeral values omitted):

```json
{
  "first": {
    "microphone": { "pass": true, "tracks": 1, "sampleRate": 48000, "channelCount": 1 },
    "speaker": { "audioContextState": "running", "sampleRate": 48000 },
    "openai": {
      "available": true,
      "pass": true,
      "connectionState": "connected",
      "dataChannelState": "open",
      "callIdPresent": true,
      "audioStarted": true,
      "audioCleared": true,
      "cancelToClearMs": 257,
      "responseDoneStatus": "cancelled",
      "sideband": { "attempted": true, "pass": true, "events": ["session.updated"] }
    }
  },
  "rendererReloadPass": null
}
```

The run was repeated after removing Chromium fake-media flags. The default PipeWire source/sink are available at 48 kHz through PulseAudio compatibility (`PipeWire 1.6.7`), so this is host-device access rather than a synthetic media stream.

## Bounded implementation

- `apps/desktop/src/main.ts` emits the packaging-only `dist/main.cjs` entry, creates a sandboxed BrowserWindow, grants only local-window `media` permission for the spike, creates the Realtime call with the durable server credential, and returns only SDP plus the call ID to the renderer.
- `apps/desktop/renderer.html` calls `getUserMedia`, routes microphone audio through `AudioContext`, applies the daemon-provided SDP answer, and sends `response.cancel` plus `output_audio_buffer.clear` on the data channel. The spike passes only when audio started, the clear was acknowledged, `response.done` reports `cancelled`, the media/control connection remains open, and the sideband probe passes.
- `apps/desktop/sideband-worker.ts` joins `wss://api.openai.com/v1/realtime?call_id=…` with the same durable identity, sends a harmless `session.update`, and requires the `session.updated` acknowledgement.
- `packages/provider-openai` contains the client-secret, sideband URL, and event/barging-in contracts; its three tests pass.

## Environment and KDE constraints

| Check                   | Result                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ |
| Desktop/session         | KDE Plasma on Wayland (`XDG_SESSION_TYPE=wayland`, `WAYLAND_DISPLAY=wayland-0`, `DISPLAY=:0`)                |
| Chromium                | 150.0.7871.46                                                                                                |
| Electron                | system `/usr/bin/electron` (Electron 39 runtime)                                                             |
| Audio server            | PipeWire 1.6.7 via PulseAudio protocol; default source/sink 48 kHz stereo                                    |
| Global shortcut service | `org.kde.KGlobalAccel` D-Bus service is not present in this session; no registration proof                   |
| Overlay                 | KWin reports Wayland mode; X11-only tools such as `xdotool` cannot provide a Wayland global-overlay contract |

The production shell should use a KDE/Wayland-native portal or compositor-supported shortcut/overlay path, with XWayland behavior treated as a separate compatibility target. This spike intentionally does not claim a global shortcut or always-on-top overlay contract.

## Open items

- OpenAI daemon sideband attachment and bidirectional session control are proven. A real function-call/output round trip remains an integration test rather than a transport blocker.
- Sustained barge-in is proven: `output_audio_buffer.started` arrived, then `response.cancel` plus `output_audio_buffer.clear` produced `output_audio_buffer.cleared` in 257 ms and `response.done` reported `cancelled` in the latest retained run.
- The original `1002` was caused by joining with both `model` and `call_id`. Existing-call attachment uses `call_id` alone, and the credential that creates the call also owns its sideband.
- Device routing, Bluetooth/wired headset transitions, suspend/resume, and permission revocation remain untested.
