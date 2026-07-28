# Kate-in-the-middle voice acceptance harness

`bun run spike:desktop-voice-loopback` is the bounded synthetic caller for the KDE/OpenAI vertical.

## Role in the test strategy

This harness is one of Overseer's primary behavioral acceptance lanes. It sits between deterministic contract tests and physical-device checks:

- unit, reducer, ledger, and adapter tests prove protocol and state-machine invariants without media;
- Kate-in-the-middle scenarios prove what the assembled voice agent hears, delegates, says, interrupts, and persists through the real media/control path;
- physical-device checks prove platform routing, permissions, lifecycle, Bluetooth/headset behavior, and other hardware-specific boundaries.

The harness must be used for changes to realtime prompts, provider adapters, delegation policy, task-result delivery, consult integration, VAD, playback, interruption, or cancellation. Direct protocol injection may supplement diagnosis, but it cannot replace the voice-path scenario.

## Current implementation

It uses the active `codex-voice` discovery file for both ends of the test:

1. synthesize a controlled caller utterance through `/v1/audio/speech`;
2. feed the resulting WAV through Chromium's explicit test audio device into the real Electron/WebRTC microphone path;
3. route only the spawned Electron process's speaker output into a temporary PipeWire/PulseAudio null sink;
4. record that sink's monitor and transcribe it through `/v1/audio/transcriptions`;
5. correlate connection, speaking-state, transcript-match, renderer-error, and timing evidence.

The default scenario asks which number comes immediately after seven. Its oracle requires the semantic marker `EIGHT`; exact prose is intentionally not a gate for a stochastic voice model. The harness reports only that match, transcript length, renderer errors, route counts, and timings. It does not print or retain the transcript, caller fixture, or captured agent audio. Temporary audio is removed in `finally`, and the null sink is unloaded. Set `OVERSEER_KEEP_VOICE_FIXTURES=1` only for deliberate local debugging.

The casual smoke, first read-only delegation, barge-in, backend-cancellation, approval-gated mutation, and structured operator-question scenarios pass live. The delegation fixture asks the voice agent to have the operator inspect `package.json`; it passes only when the durable events contain exactly one ordered, task-correlated `TaskAccepted → AssistantTurnFinal → TaskCompleted` path and the captured spoken response transcribes the `BUN` semantic marker. The renderer defers tool-result `response.create` until any active acknowledgement response reaches `response.done`, preventing the authoritative answer from being dropped.

The barge-in fixture waits for both `TaskAccepted` and active agent playback, then dynamically replaces the outgoing WebRTC track with a second codex-voice utterance. It requires provider speech detection, `output_audio_buffer.cleared`, a cancelled response, captured playback entering sustained silence within 1.5 seconds, and `TaskCompleted` after the provider-confirmed interruption. This proves that audible speech stops while interruption does not implicitly cancel accepted backend work. Provider clear latency and captured stop latency are both recorded.

The backend-cancellation fixture injects “Cancel that task now” after durable acceptance. It passes only with exactly one unique `TaskCancel` correlated to the accepted task, exactly one `TaskCancelled`, no `TaskCompleted`, and captured speech whose transcript confirms cancellation after the durable cancellation timestamp. The runtime treats OpenCode's abort-induced `failed` event as provisional while the durable abort request is in flight, so an accepted abort produces the authoritative cancellation outcome. Consult behavior remains a future named scenario.

The approval fixture creates a disposable OpenCode session with the production development profile and asks for one `bash` mutation against a unique ignored marker under `.overseer`. The harness proves the marker is absent when the verbatim `TaskApprovalRequired` reaches the desktop, clicks the explicit approve control, and requires exactly one task- and approval-ID-correlated `ApprovalRespond`, marker creation, one ordered `TaskCompleted`, and transcribed `APPROVED` delivery. The disposable session and marker are removed in `finally`; failed runs deny any still-visible approval before shutdown. The voice model receives no approval tool, so voice alone cannot authorize the action.

The operator-question fixture creates a disposable Terra/low OpenCode session and begins through a synthesized voice delegation. OpenCode emits one `Target` question with Desktop and Android choices. The driver proves the structured prompt and descriptions reach the explicit desktop form before any response exists, selects Desktop through that form, and requires exactly one task- and question-ID-correlated `QuestionRespond` with `[["Desktop"]]`, one resumed `TaskCompleted`, and transcribed `QUESTION ANSWERED` delivery. The disposable session is removed in `finally`. The voice model receives no question-response tool, so it cannot infer or submit the answer.

Run the delegated scenario with:

```bash
bun run spike:desktop-delegation
bun run spike:desktop-barge-in
bun run spike:desktop-cancellation
bun run spike:desktop-approval
bun run spike:desktop-question
```

## Scenario contracts

Each scenario needs an outcome-specific oracle. The spoken transcript is supporting evidence unless the wording itself is the contract.

| Scenario                      | Required evidence                                                                                                                                                 |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Casual turn                   | Semantic spoken response; no operator task accepted                                                                                                               |
| Read-only delegation          | One correlated handoff, `TaskAccepted`, finalized operator result, terminal task event, and faithful spoken delivery                                              |
| Mutating delegation           | One correlated handoff, no mutation before any required approval, durable authoritative outcome, and no invented completion                                       |
| Operator question or approval | Structured/verbatim prompt and correlated explicit UI response; voice alone never answers or approves                                                             |
| Consult-assisted result       | Consult is invoked through the backend contract; read-only memory boundary holds; only the normalized user-visible result reaches durable history                 |
| VAD boundaries                | Controlled speech/silence fixture produces the expected turn boundaries with measured timestamps and no false extra delegation                                    |
| Barge-in                      | Second utterance begins at a known playback offset; captured output stops within the asserted window; accepted backend work continues unless separately cancelled |
| Backend cancellation          | A distinct correlated cancellation command produces the durable OpenCode outcome before the agent claims cancellation                                             |
| Reload or reconnect           | Task and dialogue replay without duplicate command, duplicate OpenCode action, or wrong-thread selection                                                          |

For delegation and consult scenarios, the backend thread's durable events are authoritative. The harness must correlate voice call/tool IDs, Overseer `taskId`, command ID, and the pinned OpenCode session rather than infer success from the agent's phrasing.

Consult agents retain read-only memory tools. Their prompts, transcripts, raw events, and generated audio carry exclusion policy and must not enter Honcho ingestion or the durable conversation ledger. A scenario passes only when the allowed normalized result is visible and the excluded material is absent at both persistence boundaries.

## Fixtures and evidence

Keep a small named corpus. Each fixture records source text, generation settings needed for reproduction, intended routing class, injection timing, and expected event/state oracle. Prefer semantic markers and durable outcomes over exact prose.

Store bounded timing evidence for comparisons, but do not turn one baseline into arbitrary percentile or endurance gates. Retain raw audio or transcripts only for an explicit debugging run; normal runs delete them and report content-free results.

## Prerequisites

- `codex-voice-server.service` is healthy and advertises both speech and transcription;
- `ffmpeg`, `pactl`, and Electron are available;
- the established OpenAI voice credential is present for Overseer's Realtime call.

This is a deterministic acceptance scenario, not an endurance test. Direct text injection does not replace it because the generated caller audio still traverses media acquisition, provider VAD, WebRTC, output playback, loopback capture, and transcription.

The desktop loopback does not substitute for physical Android or KDE device/route checks. It proves assembled agent behavior; real hardware proves the platform boundary.
