# Kate-in-the-middle voice acceptance harness

`bun run spike:desktop-voice-loopback` is the bounded synthetic caller for the KDE/OpenAI vertical. Every desktop live scenario first runs the canonical desktop build, so Electron cannot exercise stale ignored bundle output.

## Role in the test strategy

This harness is one of Overseer's primary behavioral acceptance lanes. It sits between deterministic contract tests and physical-device checks:

- unit, reducer, ledger, and adapter tests prove protocol and state-machine invariants without media;
- Kate-in-the-middle scenarios prove what the assembled voice agent hears, delegates, says, interrupts, and persists through the real media/control path;
- physical-device checks prove platform routing, permissions, lifecycle, Bluetooth/headset behavior, and other hardware-specific boundaries.

Create a new voice session for every ordinary automated and exploratory scenario so each test receives a brand-new, uncontaminated OpenCode thread. Continuity coverage must explicitly resume the same listed session. Reset coverage rotates that session to a verified empty thread generation and proves that pre-reset context is not injected. Tests never reuse a thread across sessions or depend on ambient history or suite order.

The harness must be used for changes to realtime prompts, provider adapters, delegation policy, task-result delivery, VAD, playback, interruption, or cancellation. Direct protocol injection may supplement diagnosis, but it cannot replace the voice-path scenario.

## Current implementation

It resolves one bounded speech/transcription fixture service for both ends of the test. The preferred
local source is `${XDG_STATE_HOME:-$HOME/.local/state}/codex-voice/transcriber.json`. If that file is
absent, the harness uses `VOICE_HELIASAR_API_KEY` with `https://voice.heliasar.com/v1` and health-checks
both speech and transcription before starting:

1. synthesize a controlled caller utterance through `/v1/audio/speech`;
2. feed the resulting WAV through Chromium's explicit test audio device into the real Electron/WebRTC microphone path;
3. route only the spawned Electron process's speaker output into a temporary PipeWire/PulseAudio null sink;
4. record that sink's monitor and transcribe it through `/v1/audio/transcriptions`;
5. explicitly end the voice call and wait for daemon-confirmed provider teardown before the driver may report success;
6. correlate connection, a bounded pre-subscribed voice-state transition ledger, transcript-match, renderer-error, durable delegation/callback state, and timing evidence.

The default scenario asks which number comes immediately after seven. Before starting the session, the harness subscribes to the orb's established `data-activity` state and records at most 64 deduplicated, timestamped transitions through response completion. The oracle fails on overflow, invalid ordering, a missing `speaking` transition, or a window whose final state is still `speaking`; this preserves short-lived speech evidence that a polling sample can miss. It also requires the semantic marker `EIGHT`; exact prose is intentionally not a gate for a stochastic voice model. The harness reports only state names/counts, that match, transcript length, renderer errors, route counts, and timings. It does not print or retain the transcript, caller fixture, or captured agent audio. Temporary audio is removed in `finally`, and the null sink is unloaded. Set `OVERSEER_KEEP_VOICE_FIXTURES=1` only for deliberate local debugging.

The casual smoke, first read-only delegation, barge-in, backend-cancellation, active-steering, approval-gated mutation, and structured operator-question scenarios pass live. The delegation fixture asks the voice agent to have the operator inspect `package.json`; it passes only when the durable events contain exactly one ordered, task-correlated `TaskAccepted → AssistantTurnFinal → TaskCompleted` path, the ledger contains exactly one delegation in `sent` callback state with both provider identities present, and the captured spoken response transcribes the `BUN` semantic marker. `overseerd` sends the terminal `function_call_output` and subsequent `response.create`; the renderer neither parses tool calls nor owns provider correlation.

The active-steering fixture begins one tool-free long operator turn, waits until the realtime agent is listening again, then injects a second synthesized utterance that explicitly calls `steer_operator` with the `OVERSEER_STEERED` correction. It passes only with one task/delegation lifecycle, one unique task ID, one completed durable steer action correlated to the still-active delegation, a last finalized OpenCode result matching the correction, one original terminal callback, matching transcribed speech, and no renderer or cleanup error. The nonterminal steer acknowledgement sends no `response.create`; cancellation remains a separate tool and outcome.

The production reconnect variant runs `OVERSEER_ACCEPTANCE_DROP_SIDEBAND_AFTER_DISPATCH=1 bun run spike:desktop-delegation`. It passes only when `overseerd` confirms that it actually closed a connected sideband after dispatch, reconnects that same still-valid provider call without another call POST, and the durable delegation still reaches exactly one `sent` callback. The harness removes the bound disposable OpenCode session on both success and failure.

The barge-in fixture waits for both `TaskAccepted` and active agent playback, then dynamically replaces the outgoing WebRTC track with a second codex-voice utterance. It requires provider speech detection, `output_audio_buffer.cleared`, a cancelled response, captured playback entering sustained silence within 1.5 seconds, and `TaskCompleted` after the provider-confirmed interruption. This proves that audible speech stops while interruption does not implicitly cancel accepted backend work. Provider clear latency and captured stop latency are both recorded.

The backend-cancellation fixture injects “Cancel that task now” after durable acceptance. It passes only with exactly one unique `TaskCancel` correlated to the accepted task, exactly one `TaskCancelled`, no `TaskCompleted`, and captured speech whose transcript confirms cancellation after the durable cancellation timestamp. The runtime treats OpenCode's abort-induced `failed` event as provisional while the durable abort request is in flight, so an accepted abort produces the authoritative cancellation outcome.

The approval fixture creates a disposable OpenCode session with the production development profile and asks for one `bash` mutation against a unique ignored marker under `.overseer`. The harness proves the marker is absent when the verbatim `TaskApprovalRequired` reaches the desktop, clicks the explicit approve control, and requires exactly one task- and approval-ID-correlated `ApprovalRespond`, marker creation, one ordered `TaskCompleted`, and transcribed `APPROVED` delivery. The disposable session and marker are removed in `finally`; failed runs deny any still-visible approval before shutdown. The voice model receives no approval tool, so voice alone cannot authorize the action.

The operator-question fixture creates a disposable Terra/low OpenCode session and begins through a synthesized voice delegation. OpenCode emits one `Target` question with Desktop and Android choices. The driver proves the structured prompt and descriptions reach the explicit desktop form before any response exists, selects Desktop through that form, and requires exactly one task- and question-ID-correlated `QuestionRespond` with `[["Desktop"]]`, one resumed `TaskCompleted`, and transcribed `QUESTION ANSWERED` delivery. The disposable session is removed in `finally`. The voice model receives no question-response tool, so it cannot infer or submit the answer.

Settings acceptance deliberately does not synthesize or transcribe speech: it exercises configuration rather than voice behavior. `bun run spike:desktop-settings` builds the current desktop bundle, then runs the existing Electron `settings-control` and `settings-observe` drivers against one temporary daemon and ledger. The control driver starts a real call, changes defaults through the rendered controls, applies both provider-native VAD/noise-reduction shapes through the current-session form, and waits for the daemon's exact acknowledged revisions. The observation driver starts a fresh call from the changed defaults. The top-level oracle requires the expected rendered values, two distinct voice sessions with two distinct disposable OpenCode threads, the selected realtime model snapshot and matching OpenCode effort, zero driver/end errors, and cleanup of both threads. The physical Android debug check remains separate: it uses `adb reverse tcp:8787 tcp:8787`, provisions a temporary Keystore credential, submits the same default controls, then revokes the credential and removes forwards and disposable state. Unit coverage remains authoritative for rejected values, conflict state, failure state, and reconnect resend.

Run the delegated scenario with:

```bash
bun run spike:desktop-delegation
bun run spike:desktop-barge-in
bun run spike:desktop-cancellation
bun run spike:desktop-approval
bun run spike:desktop-question
bun run spike:desktop-steering
bun run spike:desktop-settings
```

## Scenario contracts

Each scenario needs an outcome-specific oracle. The spoken transcript is supporting evidence unless the wording itself is the contract.

| Scenario                      | Required evidence                                                                                                                                                                                   |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Casual turn                   | Semantic spoken response; no operator task accepted                                                                                                                                                 |
| Read-only delegation          | One correlated handoff, `TaskAccepted`, finalized operator result, terminal task event, and faithful spoken delivery                                                                                |
| Mutating delegation           | One correlated handoff, no mutation before any required approval, durable authoritative outcome, and no invented completion                                                                         |
| Operator question or approval | Structured/verbatim prompt and correlated explicit UI response; voice alone never answers or approves                                                                                               |
| VAD boundaries                | Controlled speech/silence fixture produces the expected turn boundaries with measured timestamps and no false extra delegation                                                                      |
| Barge-in                      | Second utterance begins at a known playback offset; captured output stops within the asserted window; accepted backend work continues unless separately cancelled                                   |
| Backend cancellation          | A distinct correlated cancellation command produces the durable OpenCode outcome before the agent claims cancellation                                                                               |
| Active steering               | A second synthesized utterance creates one durable same-task steer, changes the last finalized result, and creates no second task/delegation lifecycle                                              |
| Voice-guided coding           | One bounded instruction changes only a disposable target, crosses the existing explicit approval UI, runs one targeted test, and speaks a terminal result naming both the artifact and verification |
| Reload or reconnect           | Task and dialogue replay without duplicate command, duplicate OpenCode action, or wrong-thread selection                                                                                            |
| Settings defaults             | Both clients render only daemon-advertised values; a revision-fenced write changes future-session defaults without mutating an existing session                                                     |
| Live audio settings           | The active call acknowledges both VAD/noise-reduction shapes; desired/applied revisions and visible state agree, including reconnect resend and failure cases                                       |

Deletion acceptance is a separate structured protocol/ledger/OpenCode-adapter lane, never transcript semantics. It requires server-minted target-bound confirmation; stale/reused-token rejection; outstanding-work refusal; durable `deletionOperationId` and intent/freeze; distinct failed versus indeterminate states; verified absence of every current/prior Reset thread generation before local success; restart between backend success and local finalization; idempotent retry; delete-all frozen-target partial-progress counts; and proof that no thread ID is owned by two sessions. A local-only deletion cannot pass.

Delegation acceptance must correlate provider `callId`, durable `delegationId`, `taskId`, voice-session ID, and recorded thread. It requires input → zero or more sanitized/coalesced updates → finalized answer → durable terminal event → at most one valid terminal callback. Progress/waiting never closes; stale or post-terminal updates drop; active speech steers; cancellation is explicit. Backend tool IDs/output and token deltas are absent from the voice lane. Approval content is UI-only, question voice state is sanitized waiting only, and any requested steer transcript tail is same-session, bounded, role-preserving, stale/untrusted, and ingestion-excluded.

TaskSteer transcript-tail core acceptance is deterministic and separate from UI/provider request wiring. Fixtures prove absent/false, explicit-empty, bounded-content, and upgraded-legacy-null states; atomic rollback when the active Reset boundary is unavailable; same-session/post-Reset finalized-dialogue selection only; six-item, 2,000-byte-per-item, and 6,000-byte-total UTF-8 budgets; chronological persisted roles; exact content-free metrics; immutable restart recovery despite newer finalized turns; and no tail on active `delegation_steers`. Runtime acceptance requires the persisted structure to reach the initial operator prompt without changing the distilled instruction. Adapter fixtures require one unchanged text part without a tail, a second deterministic JSON-escaped untrusted context part with a valid tail, no internal IDs/metrics in rendered text, and rejection before `promptAsync` for invalid/unknown schemas. Native provider-history role enforcement is not claimed.

Voice-update acceptance combines the deterministic core and the implemented owning-client consumers. A delegation atomically creates one payload-free accepted marker; 10,000 progress events retain only the newest eight; two questions retain one content-free waiting marker; and the first terminal event reserves one terminal marker, for an eleven-row ceiling. Fixtures assert exact admitted/coalesced counters, strict source ordering and cursors, absence of task/question/terminal text, atomic rollback, terminal-callback independence, byte-equivalent restart recovery, current-epoch reconnect reads, post-Reset fencing, no migration backfill for pre-cutover delegations, and silent desktop/Android rendering plus local acknowledgement.

Coordinator-reporting acceptance uses one deterministic bounded child. It proves parent `delegationId`/`taskId`, worker-task, coordinator thread generation/context, authenticated worker-principal, and opaque-capability fencing; exact-repeat idempotency plus duplicate report-ID reuse, non-increasing sequence, and post-completion rejection; semantic pre-ledger normalization and rejection of credential-like or serialized raw transcript/tool/reasoning/approval/context content; bounded status, blocker, decision, and completion reports; `decision_needed` producing no event until the coordinator emits a normal structured `TaskQuestion`; worker completion remaining nonterminal for the parent; no direct worker session event or voice output; owning-client waiting status after control reconnect; exact caller-message reconciliation plus pending-to-consumed recovery after daemon/ledger restart; no second coordinator admission on exact resubmission; coordinator-authored parent completion only; and explicit late-result retrieval after the originating provider call expires. The fixture does not claim a live external worker process, generic spawning, CUA, or distributed orchestration.

For delegation scenarios, the backend thread's durable events are authoritative. The harness must correlate voice call/tool IDs, Overseer `taskId`, command ID, voice-session ID, thread generation, and that session's recorded OpenCode thread rather than infer success from the agent's phrasing. It must prove a brand-new exclusive thread for every newly created session, explicit listed-session resume of only that session's active generation, and no heuristic or cross-session thread selection. Transport reconnect and client transfer retain the recorded binding; non-resumable provider recovery must not create a new OpenCode thread. Reset must be fenced by outstanding/indeterminate work, accept no replacement-thread ID, create and verify a brand-new empty thread, atomically advance the same session's generation, preserve the prior generation for audit, and exclude pre-reset state from the new context epoch. Deletion removes every thread generation exclusively owned by the session before local finalization, and deleted sessions cannot resume. Deeper reasoning does not introduce another thread or a separate consult acceptance path.

ContextSnapshot core acceptance remains the durable source proof. Capture is fenced by snapshot ID, control connection epoch, active thread generation, and context epoch; exact duplicates restore the same persisted record, mismatched reuse and stale identities fail closed, and reopening SQLite returns byte-identical content. Fixtures prove newest-first fixed item/UTF-8 budgets, exact count/size metrics, status-only failed/cancelled tasks, exclusion of question/approval payloads, bounded materialization, a hard post-Reset sequence boundary, and a conservative no-inference cutover for active Reset generations migrated without a historical boundary.

OpenAI startup-delivery acceptance exercises the production runtime and sideband gateway without using external credentials. Runtime fixtures prove an empty normal start, exact current-epoch snapshot capture, stale control-connection rejection, Reset generation/context fencing while provider startup is in flight, current same-session context delivery after runtime restart, and fresh recapture after explicit end/recreate on one control epoch. Provider fixtures inspect the actual call multipart session configuration and sideband frames: task background is bounded/tagged and omits internal identities and metrics; finalized dialogue is chronological and role-preserving; unrelated acknowledgements and errors cannot advance the barrier; no startup frame creates a response; empty context emits nothing; cross-session snapshots fail before the provider POST; concurrent creation is fenced; closing during the provider POST cannot resurrect a call; a ready same-call reconnect sends no history again; and an ambiguous pre-ready drop closes without reconnect before a clean new-call retry. These deterministic fixtures do not claim a paid external OpenAI run. Gemini fixtures separately prove owning-client delivery to KDE/Android, chronological bounded `user`/`model` history through `historyConfig.initialHistoryInClientContent`, empty-session omission, restart recapture, strict session/Reset/epoch fences, same-call checkpoint reconnect without replay, and fail-closed ambiguous history admission. That behavior is silent reconstruction, never provider-confirmed exact resume, and the earlier credentialed/physical runs did not exercise it.

Late-outcome coverage now includes explicit owning-client recovery. Fixtures first prove that a completed coordinator child report cannot create a candidate, then materialize only an exact operator-authored parent terminal event after its callback becomes eligible and its originating realtime call has expired. Completed outcomes retain only their normalized summary; failed/cancelled payload text is discarded in favor of fixed content-free messages. Tests cover strict identity and current-generation creation, exact-repeat idempotency, 2,048-byte UTF-8 enforcement, rejection of empty/oversized/raw or non-parent sources, suppression of any later callback claim, atomic claim-plus-delivery, repeated request idempotency, stable-ID reconnect/restart rebinding, acknowledgement termination, desktop/Android local deduplication, and stale/cross-session/cross-owner/Reset fail-closed behavior. The legacy exact-identity core retrieval primitive can still address a retained historical candidate, but the user-facing action cannot cross a Reset boundary. Automatic relevance evaluation, natural conversational re-entry, provider injection, speech, notification, and background delivery remain unclaimed.

The desktop coding gate is `bun run spike:desktop-coding`. It creates a disposable
`acceptance-target.ts` plus one Bun test under `.overseer/`, speaks one instruction through the
OpenAI Realtime media path, delegates through the recorded OpenCode thread, approves the single
operator tool request through the existing desktop UI, and requires the final spoken result to name
`acceptance-target.ts` and `bun test acceptance-target.test.ts passed`. The harness verifies the
artifact content, one correlated delegation/approval/completion, one-to-eight bounded progress
events, durable-terminal-before-final-speech ordering, sideband correlation, a brief request-specific
acknowledgement, no spoken backend/operator/handoff/delegation terminology, and
disposable thread/fixture cleanup. It uses no Gemini path.

Server VAD commits speech without creating a response. The renderer then creates a speech-only
response tagged `execution_acknowledgement`, requires non-empty audio and
`output_audio_buffer.stopped`, and only then creates the separately tagged execution response. The
daemon admits function calls only from that second response. The gate records purpose, cardinality,
local-playback completion, and dispatch ordering without retaining acknowledgement text. Empty,
failed, cancelled, stale, or unplayed acknowledgement fails closed with no dispatch. A definitively
failed or unsent execution response releases the turn; an ambiguous observed function call remains
fenced until durable `TaskAccepted`, and an unrelated task terminal cannot release it. Progress is
rendered only from contiguous current-epoch content-free voice-update projections; duplicate, replayed,
gapped, stale, or cross-session state remains silent.

Provider-free runtime and ledger fixtures complement that credentialed gate: the same coding-shaped
delegation may finish after the OpenAI call closes, creates no output on the expired call, retains a
sanitized late outcome, rebinds one stable delivery across desktop reconnect, terminates after local
acknowledgement, rejects stale/cross-owner identities, and cannot cross the current Reset boundary.

## Fixtures and evidence

Keep a small named corpus. Each fixture records source text, generation settings needed for reproduction, intended routing class, injection timing, and expected event/state oracle. Prefer semantic markers and durable outcomes over exact prose.

Store bounded timing evidence for comparisons, but do not turn one baseline into arbitrary percentile or endurance gates. Retain raw audio or transcripts only for an explicit debugging run; normal runs delete them and report content-free results.

## Prerequisites

- Bun, `ffmpeg`, and Electron are available; voice-media scenarios additionally require `pactl` and either a healthy local `codex-voice` discovery endpoint or `VOICE_HELIASAR_API_KEY` for the health-checked remote fixture service;
- `OPENAI_API_KEY` is present only in the `overseerd` process environment for the Realtime call; Electron scrubs it if inherited accidentally.

This is a deterministic acceptance scenario, not an endurance test. Direct text injection does not replace it because the generated caller audio still traverses media acquisition, provider VAD, WebRTC, output playback, loopback capture, and transcription.

The desktop loopback does not substitute for physical Android or KDE device/route checks. It proves assembled agent behavior; real hardware proves the platform boundary.
