# Desktop/OpenAI integration spikes — 2026-07-27

## Result

The smallest KDE Electron shell reached a real OpenAI Realtime WebRTC connection and acquired the host microphone and speaker audio path. A renderer reload repeated both checks successfully. A sustained generated audio response was interrupted and cleared successfully. Server-side sideband attachment was attempted against the real `Location` call ID but failed with WebSocket close code `1002`; sideband tool forwarding is therefore not proven.

Command:

```text
bun run spikes/desktop-openai-electron.ts
```

Observed (credentials and ephemeral values omitted):

```json
{
  "microphone": { "pass": true, "tracks": 1, "sampleRate": 48000, "channelCount": 1 },
  "speaker": { "audioContextState": "running", "sampleRate": 48000 },
  "openai": {
    "available": true, "pass": true, "connectionState": "connected", "dataChannelState": "open",
    "callIdPresent": true, "audioStarted": true, "audioCleared": true,
    "cancelToClearMs": 221, "responseDoneStatus": "cancelled",
    "sideband": { "attempted": true, "pass": false, "reason": "sideband closed", "closeCode": 1002 }
  },
  "rendererReloadPass": true
}
```

The run was repeated after removing Chromium fake-media flags. The default PipeWire source/sink are available at 48 kHz through PulseAudio compatibility (`PipeWire 1.6.7`), so this is host-device access rather than a synthetic media stream.

## Bounded implementation

- `apps/desktop/main.cjs` creates a sandboxed BrowserWindow, grants only the `media` permission for the spike, mints a short-lived OpenAI client secret in the main process, and exercises renderer reload.
- `apps/desktop/renderer.html` calls `getUserMedia`, routes microphone audio through `AudioContext`, negotiates `/v1/realtime/calls`, and sends `response.cancel` plus `output_audio_buffer.clear` on the data channel.
- `apps/desktop/sideband-worker.ts` attempts a server-side monitoring WebSocket using the call ID from the SDP response `Location` header; it records only sanitized status/event evidence.
- `packages/provider-openai` contains the durable client-secret and event/barging-in contracts; its two tests pass.

## Environment and KDE constraints

| Check | Result |
|---|---|
| Desktop/session | KDE Plasma on Wayland (`XDG_SESSION_TYPE=wayland`, `WAYLAND_DISPLAY=wayland-0`, `DISPLAY=:0`) |
| Chromium | 150.0.7871.46 |
| Electron | system `/usr/bin/electron` (Electron 39 runtime) |
| Audio server | PipeWire 1.6.7 via PulseAudio protocol; default source/sink 48 kHz stereo |
| Global shortcut service | `org.kde.KGlobalAccel` D-Bus service is not present in this session; no registration proof |
| Overlay | KWin reports Wayland mode; X11-only tools such as `xdotool` cannot provide a Wayland global-overlay contract |

The production shell should use a KDE/Wayland-native portal or compositor-supported shortcut/overlay path, with XWayland behavior treated as a separate compatibility target. This spike intentionally does not claim a global shortcut or always-on-top overlay contract.

## Open items

- OpenAI daemon sideband attachment and tool forwarding were not available from the browser-only Realtime endpoint; require a server-side sideband experiment and explicit authentication boundary.
- Sustained barge-in is now proven for one run: `output_audio_buffer.started` arrived, `response.cancel` plus `output_audio_buffer.clear` produced `output_audio_buffer.cleared` in 221 ms, and `response.done` reported `status=cancelled`.
- The call ID was present in the `Location` header, but the sideband WebSocket closed with code 1002 before `session.created`; daemon attachment and tool forwarding remain blocked on this runtime/API path.
- Device routing, Bluetooth/wired headset transitions, suspend/resume, and permission revocation remain untested.
