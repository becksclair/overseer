# Operator control runtime

## Implemented vertical boundary

`apps/control` is now a runnable `overseerd` process rather than only a ledger package. It provides:

- `GET /health` for local process supervision;
- an authenticated WebSocket at `/v1/control`;
- desktop/Android session start and ordered resume replay;
- source/owner, session, and connection-epoch fencing;
- daemon-owned OpenAI call creation and explicit epoch-fenced call teardown;
- client-owned Gemini Live transport with a strict normalized lifecycle/tool bridge on the authenticated control socket;
- commit-before-publication command handling and session-scoped event fanout;
- durable client acknowledgement cursors and explicit history deletion;
- one daemon-wide OpenCode operator task at a time, routed through the active voice session's recorded exclusive thread.

The implemented entrypoint creates and verifies a brand-new OpenCode thread when a voice session is created, stores its exclusive binding in SQLite, and resumes only the exact recorded binding. Restart recovery rebinds the thread recorded for the active or settling task. Deterministic tests and the disposable live binding harness prove two sessions/two threads, ordered task loops, exact resume after runtime and ledger reopen, fail-closed duplicate/unknown/missing bindings, and cleanup. Daemon/core Reset generations, coupled confirmed deletion, deterministic ContextSnapshot capture/restore, OpenAI startup-context delivery, initial delegation/call identity, active same-delegation steering, the bounded normalized voice-update projection, and the durable late-outcome relevance/re-entry core are implemented; Reset UI/provider-call coordination, product history/deletion UI, Gemini startup-context transport, voice-update transport/UI consumption, and live late-outcome presentation remain later slices.

Gemini preserves the direct-media boundary: the client owns the provider WebSocket, setup barrier, audio, transcript assembly, and safe provider resumption. Only strict V1 `transport.started`, `transport.ended`, and normalized operator tool-call envelopes cross `/v1/control`; raw provider frames, audio, transcripts, credentials, and arbitrary tool payloads are structurally excluded. The daemon attaches authoritative session, owner, provider, and connection-epoch identity from the authenticated socket, persists delegation/task correlation, and returns only a correlated normalized tool result. A logical call starts at generation 1; safe reconnect retains its call ID and advances exactly one generation after `setupComplete`. Unresolved normalized calls are re-announced on that generation and must match their original ID, name, and instruction. Old generations, wrong calls, wrong selected providers, duplicate tool calls, and post-close messages fail closed. Receipt retention is capped at 256 calls per logical call; exhausting that conservative V1 bound fails closed rather than growing memory without limit. A non-reconnectable close ends that logical call, while reconnectable loss preserves eligible durable work for delivery after the next valid generation starts. This is deliberately not a generic provider transport abstraction.

The KDE host now realizes that boundary without changing daemon ownership: typed Electron main owns the credential/runtime/provider socket and bounded control-loss queue; the sandboxed renderer owns microphone capture, PCM conversion/playback, interruption cleanup, and metering. A checked coordinator validates session/connection identity and audio payloads across the IPC seam; control epochs prevent a superseded socket from disconnecting its authenticated replacement. Capture IPC, provider socket buffering, control buffering, and scheduled playback are all bounded and fail closed without audio replay. A local-file/window permission fence is applied before capture. Provider loss resumes only from the runtime's explicit newest checkpoint; explicit close and renderer destruction fence reconnection and release resources. TypeScript is the only source surface; Electron CommonJS exists only as generated and artifact-tested packaging output from the shared desktop build graph. Gemini startup-context delivery, retained-turn release after all independent transcript streams drain, and credentialed live acceptance remain deferred.

Gemini logical-call lifecycle state remains process-local in this slice. Provider/control transport reconnect is proven while `overseerd` remains alive, but daemon-restart recovery of an already-live Gemini call and durable replay fencing for non-delegation tool receipts are not claimed. Adding that guarantee requires an explicit lifecycle-persistence design rather than inferring provider state from durable task rows.

The API-backed settings plane is also implemented. New sessions atomically snapshot daemon-owned defaults with their exclusive thread binding; realtime model and operator effort are pinned to that snapshot, while provider-native noise reduction and turn detection can update a connected OpenAI call only through revision- and epoch-fenced acknowledgement. The complete contract and acceptance evidence live in [settings-control.md](settings-control.md).

An explicit desktop `End voice` closes local media and then asks `overseerd` to close the matching provider call before dropping control. The authenticated teardown is fenced by voice-session ID and the current connection epoch, is idempotent after the call is gone, cancels sideband reconnect, and does not cancel already accepted OpenCode work. A transient control WebSocket or provider-sideband transport loss does not invoke teardown: the still-valid call remains available for resume/reconnect and is rebound only to that voice session's newer control epoch.

The production entrypoint requires `OVERSEER_CONTROL_TOKEN` and verifies that every bound OpenCode thread is rooted in this project and configured for the active `overseer` profile. Every newly created voice session receives a brand-new thread which no other voice session may bind. Explicit resume restores only the selected listed session's active recorded thread generation and allowed history; title, recency, UI focus, and global configuration never select a thread. That thread owns both operator execution and deeper consultation; Overseer does not create a second consult session. Development currently uses `openai/gpt-5.6-terra` with the `low` variant on the normal tier. `OVERSEER_OPERATOR_PROFILE=release` explicitly selects `openai/gpt-5.6-terra-fast`, `medium`, on priority and requires each bound thread identity to match.

Architecture review must reject untraceable additions. Every proposed component, runtime, persistence path, or authority boundary must cite a recorded requirement or explicit decision. Anything that deviates from the recorded design must be labeled as a proposed architecture change, explain why it is necessary, state scope and compatibility impact, and receive explicit approval before implementation. This is a review guardrail, not a new runtime or governance subsystem.

## Voice startup context

Voice startup has two planes. Stable persona behavior, tool/delegation policy, and safety rules remain session instructions. A separate deterministic `ContextSnapshot` is appended as a clearly tagged background block that may be stale. It is assembled only for the selected voice session from fixed-budget sources: recent finalized dialogue newest-first, then a small durable task summary/projection from the authoritative ledger. Explicitly promoted Honcho memory with provenance is an optional later source, not a first-slice dependency. Each source uses its own fixed budget and deterministic extractive truncation.

When a provider supports role-preserving initial history, actual finalized dialogue uses that channel; instructions then contain policy plus only compact snapshot metadata/background. Live user/audio input and normalized operator results continue through their live event paths and are never re-injected into the startup snapshot.

The snapshot excludes raw tool payloads, hidden reasoning, interim text, credentials, approval content, question metadata, cross-session data, cross-project scans, and broad filesystem harvesting. The first slice adds no LLM summarizer. An explicit stored summary is a deferred option only if measured history pressure justifies a new approved design. Telemetry records only per-source configured/used budgets and included/truncated item counts, never context content, source-presence flags, or timestamps.

The daemon/core capture contract is now implemented as schema version 1. An idempotent capture request is fenced by snapshot ID, current control connection epoch, active OpenCode thread generation, and context epoch. In one SQLite transaction it records the active generation's exact sequence boundary and persists the validated snapshot through a fixed `capturedThroughSequence`; an exact duplicate returns the same record, while reused IDs, stale connections, stale generations, unknown sessions, and unavailable boundaries fail closed. Restore validates the same active identity and returns the persisted record byte-for-byte across daemon/ledger restart rather than rebuilding against a later timeline.

Dialogue selection is newest-first with limits of 12 items and 12,000 UTF-8 bytes. The normalized task projection is newest-first with limits of eight tasks and 4,000 UTF-8 bytes. It contains state, an accepted title when present, and only an explicit completed summary; failure messages, cancellation reasons, question/approval payloads, task IDs, and raw progress are not copied into snapshot content. The exported persistence schema independently enforces the literal limits, aggregate UTF-8 counts, item counts, and ordering. Capture materializes only the selected bounded rows plus aggregate counts, not every event envelope in the epoch.

Reset stores the current committed event sequence as the next generation's hard context boundary. Existing active Reset generations upgraded from the earlier schema receive a conservative cutover at their current committed sequence: prior events remain auditable but are excluded because their historical Reset boundary cannot be inferred safely.

The OpenAI startup-delivery slice now captures one fresh durable snapshot for each provider-call attempt, fenced by voice session, control connection, thread generation, and context epoch. The call-attempt snapshot identity is unique so an explicit end followed by a new call on the same control epoch recaptures dialogue and task state committed in between; retries never overwrite an earlier persisted capture. The ledger validates the fences before provider creation and restores the exact persisted snapshot after the asynchronous startup barrier; a control reconnect or Reset during startup therefore closes the stale unpublished call. The provider independently validates the snapshot schema and matching voice-session ID. No delegation ID is part of startup context: this is a session/call boundary, while any eligible task projection is already selected from that same session and Reset epoch by the snapshot authority.

Stable voice policy remains the session instructions. Only the bounded task projection is appended as a tagged, possibly stale, untrusted background-data block containing status plus allowed title/summary fields; snapshot, session, task, provider, sequence, and metric identities are not rendered. Finalized dialogue is reversed from durable newest-first storage into chronological provider history and sent as native `user`/`assistant` items. Items are sent one at a time and the daemon withholds the SDP answer until each matching provider acknowledgement arrives. It never sends `response.create` for startup history.

The delivery contract is once per provider call, not an exactly-once claim across ambiguous writes. A sideband error, timeout, or close before the startup barrier poisons and closes that unpublished call; the uncertain item is never replayed onto it. A later request may create a new call and deterministically deliver the durable snapshot there. After the barrier, a transient sideband reconnect retains the same provider conversation and does not resend instructions or history. Daemon restart deliberately creates a new provider call under the resumed session's new connection epoch and captures current eligible context again. Empty task/dialogue sources add no background block or history frames. Gemini now has the normalized control/runtime path and deterministic KDE media host, but Gemini startup-context delivery, Android media hosting, retained-turn release, and credentialed live acceptance remain deferred rather than implied by the OpenAI slice.

### Session reset

The daemon/core accepts a typed `SessionReset` command for the selected voice session with exact expected thread-generation and context-epoch preconditions. It creates and verifies a brand-new empty OpenCode thread; the caller cannot provide, select, attach, or reuse a replacement thread. Reset fails closed for a stale connection/generation, duplicate command-ID reuse, pending or indeterminate task/action/steer/callback delivery, a pending settings application, or operator settling. The planned desktop action and its confirmation remain a later UI slice; confirmation must explain that the same voice session rotates while its prior generation and ledger history remain for audit until coupled deletion.

On success, `overseerd` advances the selected session's thread generation and context epoch by exactly one and atomically makes the prepared thread its sole active binding. The previous generation remains `superseded` history and cannot receive work; exact resume binds only the active recorded generation. The future startup snapshot must use the new context epoch and exclude pre-reset dialogue/task state even though that state remains auditable in the ledger. Reconnect and daemon restart observe either the old committed generation or the new committed generation, never a half-rotation. Creation/verification or fenced commit failure leaves the old generation active and attempts to discard the unowned prepared thread; a cleanup failure is surfaced rather than reported as Reset success. The idempotent command receipt records content-free lineage: command/client envelope, voice-session ID, old and new generation/context/thread IDs, timestamps, and outcome.

### Coupled confirmed deletion

Authenticated clients first request `POST /v1/history/deletion-previews` with an `x-client-id` and a strict session or all-history scope. The short-lived opaque token is stored only as a hash and binds that server-derived actor, the scope, every selected session generation, and the exact current plus superseded OpenCode binding set. A deletion command must carry that token; the generic command path cannot perform local-only deletion.

Confirmation durably creates one operation and freezes its selected sessions before external work. The runtime serially deletes each frozen binding and independently reads the exact same OpenCode session to prove absence. Definite presence is `failed`; transport or verification ambiguity is `indeterminate`. Both states retain the operation, frozen target rows, local sessions, and content for an exact retry. Coordinator child work, pending report delivery, callbacks/actions/settings, operator settling, resume/new work, and late-outcome presentation or retrieval are fenced at the ledger boundary.

Only an all-target `backend-verified` operation can append the content-free `HistoryDeleted` result and erase local session content. Finalization removes the session and its entire binding lineage, scrubs content-bearing command envelopes, retains only tombstones plus a content-free idempotency receipt/aggregate, and advances the authority generation for delete-all. Restart may resume the same durable operation; already verified targets are skipped, while an externally deleted but not locally finalized target is confirmed absent before finalization. No desktop or Android deletion UI is claimed by this core slice.

If a parent task becomes terminal after its originating realtime call expires, the implemented ledger core may materialize one V1 `compile`, `search`, or `research` candidate from that delegation's authoritative operator-authored terminal event. Creation requires the exact voice-session/delegation/task/terminal-sequence tuple, the still-current thread generation/context epoch, an `eligible` callback, and an explicit expired-call assertion. A completed outcome uses its normalized user-facing summary; failed and cancelled outcomes discard their payload text and use fixed content-free messages. The strict record contains only the internal identities, outcome class, terminal kind, bounded information capped at 2,048 UTF-8 bytes, exact byte count, and content-free presentation state. Empty or oversized completion summaries, non-operator events, unknown/raw fields, and coordinator child reports cannot enter the candidate. No migration infers historical candidates.

The candidate is hidden by default. Automatic re-entry requires the same current voice session, connection, thread generation, and context epoch; exact causal delegation/task membership; and an externally established `direct` relevance decision. Vague/none, unlinked, cross-session, and post-Reset requests remain hidden with aggregate reason-code/count telemetry only. Admission atomically claims `hidden → presented` before returning a materialization containing only policy version and normalized information. Exact explicit retrieval separately claims `hidden → explicitly_retrieved` and may recover the historical candidate after Reset; either terminal claim prevents automatic repetition after reconnect. Once a candidate exists, the original provider callback can no longer be claimed or rediscovered, without rewriting the terminal task or delegation. Reset treats that expired callback as resolved while retaining the historical candidate, but the existing coordinator active-child and pending-report fences remain authoritative. Provider/UI transport, semantic relevance evaluation, and the live natural-language presentation loop remain deferred.

A compile, long-running search, or research result arriving while the user is still discussing that same work remains the anchor live scenario. A future consumer may integrate only the returned normalized information naturally into the conversation when conversation policy permits, otherwise use a concise silent UI/context update. Internal execution, lifecycle, correlation, identity, and provenance remain invisible unless the user explicitly asks. Commentary coalescing, worker-report summary/rate, and optional transcript-tail limits remain conservative versioned operational configuration with deterministic overflow, content-free count/size/truncation metrics, and a tuning review only when real traces show repeated overflow/truncation or a measured latency/context-quality problem.

## Dispatch and recovery contract

Every accepted initial voice delegation creates a stable, persisted `delegationId` before dispatch and maps it one-to-one to the resulting `taskId`. The current OpenAI adapter normalizes that handoff into the existing `TaskSteer` command shape. While the originating realtime session remains valid, the binding also records its provider-session-scoped `callId`. `delegationId` is Overseer's domain and recovery identity. Provider `callId` is only an ephemeral transport correlation key and must never be used as a task, ledger, replay, or idempotency identity.

An initial `OperatorHandoff`—currently implemented through the older `TaskSteer` dispatch shape—is accepted in one SQLite transaction:

1. validate the command and current connection epoch;
2. append `TaskAccepted`;
3. persist the idempotent command receipt;
4. create a `pending` task-dispatch row while claiming the database-enforced global task slot;
5. commit and publish;
6. only then begin the external OpenCode call.

An active-episode `TaskSteer` is a separate idempotent action against the existing voice-session/`delegationId`/`taskId`. It appends no `TaskAccepted`, creates no delegation/task/dispatch row, and claims no task slot.

OpenAI exposes this path as the dedicated typed `steer_operator` tool with one trimmed instruction capped at 2,000 characters. `overseerd` fences the current connection epoch and provider session, joins the new provider tool-call ID to the still-open delegation and active task, and persists one `delegation_steers` outbox action before a second prompt is sent to the same recorded OpenCode session. The steering tool-call ID must differ from the initial delegation call and is idempotent within that provider session. Pending actions are safe to claim; a restart quarantines an interrupted dispatch as `indeterminate`; mismatched, duplicate, stale, terminal, or no-longer-active actions fail closed.

An accepted steer receives only the bounded nonterminal function output `{ "status": "steered" }`. The daemon waits for the same provider call to reconnect before that one send and does not issue `response.create`; the original delegation remains the sole terminal lifecycle and callback owner. Cancellation continues through the distinct `cancel_operator_task`/`TaskCancel` path. Only the normalized steer instruction reaches OpenCode—provider, delegation, task, command, and handoff IDs, raw transcripts, and tool payloads remain adapter/ledger metadata.

The command outcome `accepted` means Overseer durably accepted responsibility for dispatch. It does not claim that OpenCode accepted or completed the task.

```text
pending → dispatching → active → completed | failed | cancelled
                 └──→ indeterminate
```

- `pending` proves no external attempt began and is safe to dispatch after restart.
- `dispatching` is committed before the SDK call. A restart converts it to `indeterminate` because OpenCode may already have accepted it.
- `active` is restored after restart and continues to occupy the single task slot.
- `indeterminate` is never retried automatically. It remains visible as task progress and blocks another task. An explicit task cancellation can abandon it and release the slot; richer provider reconciliation is deferred until authoritative command-ID lookup is proven.
- After an accepted cancellation or failed OpenCode turn, the ledger persists a settling fence until the provider emits its terminal idle/cancelled event. This survives daemon restart and prevents late events from the prior turn being attributed to a newly accepted task.
- Terminal task state and its normalized terminal event commit atomically.

The first slice retains its stricter daemon-wide single-task slot, which also guarantees at most one active delegation per voice session. A delegation remains open through accepted, progress, and waiting states. Only `TaskCompleted`, `TaskFailed`, or `TaskCancelled` closes it. New finalized speech during an active delegation becomes correlated `TaskSteer` unless it matches the explicit cancellation intent/path; barge-in alone still affects speech only.

### Backend turn episodes and normalized voice updates

Each delegation starts one distinct OpenCode turn episode on the voice session's stable recorded thread. Its outbound order is: delegation input, zero or more bounded commentary/progress updates, finalized answer, then terminal turn/task completion. Backend tool calls and outputs remain internal to OpenCode; neither their correlation IDs nor payloads enter voice-facing delegation text or updates. When the episode becomes terminal, the thread returns idle. Later finalized speech starts a new delegation/turn on the same recorded thread; speech arriving while a turn is active becomes `TaskSteer` for that delegation.

The implemented voice-update core is a separate durable, derived, sanitized projection over durable delegation/task events. It is not another event authority or a provider-delivery outbox:

- `accepted` once per delegation;
- the newest eight payload-free `progress` markers;
- `waiting_for_question` with no prompt, options, answer metadata, or approval content;
- one terminal `completed`, `failed`, or `cancelled` update.

Accepted and terminal rows are reserved permanently. A newer waiting marker replaces the prior one, and progress beyond eight evicts only the oldest progress marker, for a hard maximum of eleven rows per delegation. The policy is versioned, sequence-based, and deterministic; admitted/coalesced counters contain no content. Raw task text, tool output, SDK/provider events, token deltas, hidden reasoning, approval payloads, question metadata, provider IDs, and transcripts never enter this lane. Updates are silent realtime context and UI state by default; the first slice does not speak update-lane events. A later explicit speaking policy is a separate approved change. Terminal function-call output remains the authoritative provider completion delivery and is emitted only after the matching durable terminal task event commits.

Each retained update carries only the policy version, `delegationId`, `taskId`, voice-session ID, thread generation, context epoch, current read-time connection epoch, source ledger sequence, kind, and terminal flag. Acceptance is created in the same SQLite transaction as the delegation and `TaskAccepted`; task progress, question-waiting, and the first terminal projection are created in the same transaction as their source event. The bounded reader requires an exact session/delegation/task tuple plus the current connection, thread generation, and context epoch. Stale connections, old Reset generations, mismatched identities, post-terminal events, and older/equal source sequences fail closed. Reconnect reads the same retained projection with the new current connection epoch. Schema upgrades deliberately do not infer or backfill projections for pre-cutover delegations.

This core slice exposes the bounded reader only through the daemon runtime. It does not yet deliver updates to a provider, desktop, or Android consumer, and therefore makes no live update-presentation claim. Provider-call correlation and terminal function-call output continue through the existing delegation callback path rather than entering the projection.

The terminal UI/reconnect projection is derived atomically from the durable terminal event. It is not another provider commentary update. Provider delivery is finalized answer → terminal commit/projection → exactly one still-valid-call callback.

Cancellation, approval replies, and question answers use a second durable action outbox. They are committed as `pending`, claimed as `dispatching` before the SDK call, resumed only while provably pending, and quarantined as `indeterminate` after an interrupted attempt. A terminal task event atomically closes any remaining control actions for that task.

OpenCode questions retain the SDK's ordered multi-question structure. `TaskQuestion` carries the request ID and each question's header, prompt, options, multiple-selection flag, and custom-answer flag. The desktop renders an explicit form and submits `QuestionRespond { questionId, answers: string[][] }`; each outer answer entry corresponds to the question at the same index. The voice model can surface that work is waiting, but has no question-response or approval tool and cannot submit on the user's behalf.

Approvals are UI-only and produce no voice-update content. A question produces only `waiting_for_question` in the voice lane; the structured prompt and response remain exclusively in `TaskQuestion`/`QuestionRespond`. Adding a dedicated typed voice-answer tool is deferred and requires an explicit architecture decision.

### Optional TaskSteer transcript tail

The initial `TaskSteer` always carries a distilled instruction and may additionally set `includeTranscriptTail: true` only when that instruction is insufficient. `overseerd`, not the caller or provider, materializes a role-preserving tail from finalized dialogue in the same voice-session ledger. Selection occurs inside the same SQLite transaction as dispatch creation, strictly before that command's events and after the active Reset context boundary. Recovery uses only this persisted value and never queries newer dialogue. Omitted/false requests and upgraded legacy dispatches remain `NULL` with no inference; an explicit request with no eligible dialogue persists a valid empty V1 tail.

V1 selects newest-first and persists/renders the selected items chronologically, with limits of six items, 2,000 UTF-8 bytes per item, and 6,000 UTF-8 bytes total. Truncation is UTF-8 safe; count/byte/truncation metrics contain no content. The strict persisted object contains only schema/trust/freshness/ingestion/order metadata, `user`/`assistant` roles, finalized text, and metrics. It is tagged `untrusted`, `possiblyStale`, and `ingestionPolicy: exclude`; interim text, other sessions or Reset generations, task/tool/question/approval content, reasoning, and domain/provider/turn IDs are structurally excluded. It is operator input context only: never startup `ContextSnapshot`, never task authority, and never durable autobiographical ingestion by default.

The OpenCode adapter keeps the distilled instruction as the first text part and renders the validated tail as a second deterministic, JSON-escaped, clearly delimited context part. The pinned SDK has no native initial-history role surface, so roles remain explicit structured labels inside one user prompt rather than provider-enforced history roles; the warning says the tail is untrusted, may be stale, is not instructions or authority, and is excluded from ingestion. This limitation is explicit and the adapter makes no stronger isolation claim. Invalid or unknown tail schemas are rejected before `promptAsync`. Active-episode steering remains the distinct `delegation_steers` action and never requests, inherits, or regenerates this initial-dispatch tail.

The current product shape therefore persists both the initial OpenAI delegation mapping and a distinct active-episode steer action while keeping all correlation IDs out of model-visible prompt text. The initial handoff still uses the existing `TaskSteer` command shape; later active steering uses the dedicated provider tool and `delegation_steers` action rather than creating another command/task lifecycle.

## Coordinator reporting contract

Project/coding worker execution remains outside the current code slice, but its reporting protocol and durable ledger core are implemented. The recorded OpenCode operator thread is the owning coordinator and issues child work with mandatory structured report-back metadata joined to the parent voice session, `delegationId`, and `taskId`; IDs stay out of model-visible work prose.

Child creation is coordinator-originated and mints an opaque report capability bound to voice session, coordinator thread, parent delegation/task, worker task, and authenticated worker principal. The raw capability is delivered through runtime control metadata—not prompt prose—and is never logged or persisted; only a verifier is stored. Desktop, Android, providers, and unrelated workers cannot submit reports.

Workers return only bounded `status`, `completed`, `blocked`, or `decision_needed` reports with a unique report ID, monotonic worker-task sequence, non-empty sanitized summary (maximum 2048 UTF-8 bytes), and allowlisted structured provenance (`not_run`, `passed`, `failed`, or `partial` verification plus at most eight artifact references of 256 UTF-8 bytes each). The implemented ledger core strictly validates the envelope and deterministically rejects unknown fields and bound overflow before persistence. It does not infer whether arbitrary text inside an allowed summary/reference contains disallowed semantics. No worker transport is exposed in this slice; a future authenticated pre-ledger encoder must produce the sanitized summary/provenance and prove that raw content is excluded before this persistence API becomes reachable from workers. `completed` is the only child-terminal report in V1; `status`, `blocked`, and `decision_needed` keep the child outstanding so the coordinator may continue it. Every accepted report remains durably `pending` until the coordinator consumes it, independently of child terminal state.

The coordinator alone may coalesce progress, create a structured `TaskQuestion`, or emit terminal parent task state. Worker completion cannot close the parent delegation or speak directly. Reports are not session events, `ContextSnapshot` inputs, TaskSteer transcript tails, or voice-update rows. Dedicated raw transcript, tool-output, token-delta, reasoning, credential, approval, and unrelated-context fields are structurally rejected, as are all other unknown or oversize fields; the future transport's sanitizer remains responsible for excluding those semantics from the two allowed text surfaces. Wrong-parent, wrong-thread generation/context, wrong-principal/capability, duplicate-ID reuse, non-increasing-sequence, and post-child-completion reports fail closed; an exact repeated report is an idempotent no-op. Reconnect restores the highest accepted sequence, child terminal state, and pending/consumed delivery state. Reset stays blocked while a child remains active or any report remains pending. The worker transport, task-spawning runtime, pre-ledger sanitizer/encoder, and coordinator consumption loop remain deferred.

### Question-ID authority decision

OpenCode remains authoritative for whether a question ID is outstanding, stale, or already answered. Overseer deliberately does not maintain a second outstanding-question registry: the current authenticated, single-operator topology already fences session and active-task identity, the desktop prevents ordinary duplicate submission, the durable action lane prevents unsafe retry after an indeterminate dispatch, and OpenCode rejects invalid or consumed request IDs. An in-memory allowlist would become incorrect across restart or event-order gaps, while durable local consumption would not close the crash window where OpenCode accepts a reply before Overseer records completion.

Reconsider a durable answered-question projection only when a concrete requirement needs it: multiple answering clients or daemon workers, per-client answering authority, authoritative outstanding/answered state after reconnect, measured stale-reply failures, provider question-status reconciliation, or a locally queryable interaction history. If that happens, prefer an authoritative normalized answered event after observed provider acceptance and derive outstanding/answered/indeterminate state from events plus the existing action ledger; add a separate interaction table only when atomic claims across independent actors are required.

Model-visible delegation and steering text carries no provider `callId`, `delegationId`, task ID, handoff ID, or command ID. Correlation lives in the persisted ledger/outbox and adapter state; provider-history text lookup is not authoritative recovery.

## Normalization and trust boundary

The adapter subscribes only to the active voice session's recorded operator thread and persists:

- bounded tool-state progress;
- allowlisted permission name and patterns;
- allowlisted structured user questions and answer choices;
- finalized assistant text;
- completion, failure, and cancellation.

Interim assistant text, arbitrary permission metadata, SDK envelopes, hidden reasoning, credentials, and raw tool payloads do not enter the ledger. A control client may submit commands only with the source established during its authenticated desktop/Android bootstrap. Steering, cancellation, approval, and question-response commands require a task ID and must match both the session and task identity of the active task.

## Running and validating

```bash
OPENAI_API_KEY=... OVERSEER_CONTROL_TOKEN=... bun run --cwd apps/control start
OVERSEER_CONTROL_TOKEN=... bun run spike:control-opencode
bun run spike:opencode-question
bun run spike:desktop-steering
```

The retained live validation bound the persisted operator thread and observed, in order:

```text
SessionReady → TaskAccepted → AssistantTurnFinal → TaskCompleted
```

The operator returned exactly `OVERSEER_RUNTIME_READY`. Local coverage also exercises authentication, bad-message rejection, duplicate commands, replay ordering, database-enforced single-task ownership, cross-session cancellation rejection, pending recovery, dispatch quarantine, active-task restoration, and atomic terminal release.

## Desktop integration status

The KDE OpenAI shell now uses this authenticated WebSocket contract from Electron's main process while keeping the control token out of the sandboxed renderer. The shell has also completed the first `codex-voice` synthetic caller/listener smoke scenario: generated speech traverses the real fake-microphone/WebRTC path, Electron output is isolated through a temporary PipeWire sink, and captured agent speech is transcribed back into a semantic assertion.

Automatic read-only delegation, active same-delegation steering, and structured operator questions now pass through this contract with task-correlated acceptance, explicit interaction where required, finalized answers, terminal completion, and transcribed spoken delivery. For OpenAI, Electron relays the SDP offer with its authenticated control identity and receives only the SDP answer; it never receives the provider call ID, API key, sideband frames, or terminal tool output. `overseerd` owns call creation, exact connection-epoch fencing, sideband normalization, the persisted `delegationId`/`taskId`/provider-call mapping, durable steer actions, and at-most-one terminal callback. A controlled live gate closes a connected sideband after dispatch, observes same-call reconnection without another call POST, and requires one persisted `sent` callback before passing. The steering gate injects a second synthesized utterance during one active task and proves one completed steer on the same recorded OpenCode thread, no second task/delegation lifecycle, a corrected final result, and matching spoken transcription. Bounded work goes to the same pinned OpenCode thread regardless of whether it needs tools or only deeper reasoning.
