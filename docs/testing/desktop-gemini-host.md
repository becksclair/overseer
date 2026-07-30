# Desktop Gemini host acceptance

The KDE/Linux client keeps the Gemini trust and media boundaries inside Electron:

- TypeScript `main` owns the Gemini credential, `GeminiLiveRuntime`, provider WebSocket, checkpoint-fenced resumption, and the authenticated normalized control bridge.
- the sandboxed TypeScript renderer owns `getUserMedia`, the 48 kHz Chromium graph, deterministic 16 kHz little-endian PCM capture chunks, 24 kHz PCM playback, interruption cleanup, and orb metering;
- preload exposes only bounded start/audio/close IPC plus normalized client events; it never exposes the provider URL, credential, or raw provider JSON;
- `overseerd` receives only the existing strict `gemini.transport.*` and `gemini.tool.*` envelopes. Raw audio, transcripts, provider frames, and credentials never cross `/v1/control`.

`OVERSEER_VOICE_PROVIDER` defaults to `openai`. Selecting `gemini` requires a main-process `GEMINI_API_KEY` (or `GOOGLE_GENERATIVE_AI_API_KEY`); missing credentials fail before a provider socket is created and never silently fall back. The first host slice pins `models/gemini-3.1-flash-live-preview`; broader provider/model settings remain a separate capability-backed settings change.

All Electron implementation sources are TypeScript. Bun emits `dist/main.cjs` and `dist/preload.cjs` only because Electron's packaged entry boundary is CommonJS. Development, spike, and release staging invoke the same checked `scripts/build-desktop.ts` build graph. The artifact test builds from a clean temporary directory and proves the audio role is present before the generated entry first loads Electron.

## Linux audio-focus contract

The TypeScript bootstrap sets `PULSE_PROP_media.role=Assistant` before importing Electron. This advertises Overseer's declared custom Assistant role to Chromium's PulseAudio/PipeWire client; it does not modify WirePlumber, enumerate other applications, or control their volumes. [PulseAudio's client-property contract](https://wiki.freedesktop.org/www/Software/PulseAudio/Documentation/Developer/Clients/ApplicationProperties/) documents the early `PULSE_PROP_media.role` mechanism. [PipeWire defines `media.role` as a stream property](https://pipewire.pages.freedesktop.org/pipewire/group__pw__keys.html), and [WirePlumber documents](https://pipewire.pages.freedesktop.org/wireplumber/daemon/configuration/features.html) that role-based policy can cork or duck lower-priority roles while warning that the policy is not a stock-desktop guarantee. Therefore this repository claims only the client property until a target system policy explicitly defines `Assistant`.

The intended policy is utterance-level ducking when Chromium's playback stream becomes inactive or corked between assistant utterances. If live evidence shows the stream remains active for the whole provider call, whole-call ducking is the accepted fallback. Later live acceptance must record, without changing system policy during the test:

1. the Electron playback node exposes `media.role = Assistant`;
2. playback activity/cork state across at least two assistant utterances and the silence between them;
3. the already-enabled target policy's observed duck/restore behavior.

## Deterministic and credentialed evidence

The local tests prove PCM encoding/resampling, non-overlapping playback scheduling and interruption fencing, local-window-only media permission, OpenAI default/no-Gemini-credential behavior, setup-gated audio, normalized-control buffering across control reconnect, safe provider resumption from the newest checkpoint, explicit-close fencing, and the generated Electron artifact boundary. Main-process lifecycle wiring closes the host when its renderer is destroyed.

The same production host fixtures now prove silent reconstruction on a fresh call. Electron main consumes one authenticated owning-client `context_snapshot`, validates the exact desktop recipient/session/connection/thread/context fences, sends a `local_client` acknowledgement, and keeps the renderer session notification behind that stage. Only bounded finalized dialogue is reversed into chronological native Gemini `user`/`model` history. Empty sessions add no history setup flag or frame; same-call checkpoint reconnect sends only the resumption handle; stale, duplicate-mismatched, cross-session, and pre-Reset deliveries fail closed. A provider close or send failure that leaves history admission ambiguous never retries into that provider session. These fixtures retain no snapshot text, provider frame, audio, credential, token, or transcript as acceptance output, and the earlier credentialed KDE run did not exercise this new reconstruction path.

Hot-path state is deliberately bounded: capture emits fixed 100 ms chunks with at most four renderer-to-main sends in flight, provider socket buffering fails closed above 512 KiB, normalized control buffering is capped at 256 messages, and output playback is limited to 32 sources and two seconds scheduled ahead. Overflow closes or stops the affected Gemini session and never replays ambiguous audio. The checked `DesktopGeminiCoordinator` validates session/connection identity and audio payloads; a superseded control socket cannot disconnect its authenticated replacement.

The provider-free desktop spike builds fresh generated artifacts before launch and additionally proves a real local 48 kHz microphone track and running speaker `AudioContext` without contacting a provider.

`bun run spike:desktop-gemini` is the explicit credentialed acceptance command. It resolves only the invoking user's active KDE/Wayland session, builds fresh Electron artifacts, creates disposable control/database/audio/profile resources, generates two bounded non-sensitive caller utterances, and runs the real renderer capture and provider playback paths. Its retained JSON is closed-vocabulary evidence: event kinds, ordering, timestamps, counts, and resolved-session booleans only. Transcript text, audio, keys, headers, provider payloads, raw errors, session IDs, and paths are excluded. Operator-session discovery and deletion, process groups, the temporary sink, and the temporary directory must all cleanly complete before `pass` can be true.

The completed run observed provider JSON arriving as bounded UTF-8 binary WebSocket frames in Electron, so the transport accepts both text and strict UTF-8 binary JSON while retaining its size limit. It also confirmed that transcript events can follow server completion. The host therefore releases a retained turn only after `turnComplete` plus `generationComplete` or `interrupted`, followed by 500 ms without later transcript or server-content activity. The harness requires at least two releases where each individual turn contains its own input transcript, output transcript, provider audio, and completion evidence; evidence cannot be borrowed across turns.

The latest sanitized run passed with two synthesized utterances, one setup, three independently qualified releases, provider audio and transcript-event flow, checkpoint updates, explicit close code 1000, and no cleanup errors. Audio is never replayed after an ambiguous provider send. Target-system Assistant-role ducking and playback activity/cork state across the silence between utterances remain separate live evidence because this slice does not install or alter WirePlumber policy.
