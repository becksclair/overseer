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
- authenticated streaming attachment upload/removal with transactional task admission;
- admin-only enrollment QR issuance, active-device listing, and device revocation;
- one daemon-wide operator task at a time, routed through the active voice session's recorded exclusive thread.

The daemon starts independently of T3 Code. Starting or resuming voice reads the session ledger and works while T3 is unavailable. The first operation that needs a thread binds one in the configured T3 project and records its identity in SQLite. An explicit operator-model change can also create the binding. Unavailable coding requests can be held with the caller’s consent. On reconnect the daemon claims queued work and reattaches active or settling work to its recorded thread. The [Stage 1 exit checks](harness-migration-roadmap.md#stage-1--pure-decoupling-zero-pi-dependency) include both live recovery paths.

Daemon/core Reset generations, coupled confirmed deletion, desktop and owning-device Android lifecycle UI, deterministic ContextSnapshot capture/restore, OpenAI startup-context delivery, Gemini silent fresh-call reconstruction, initial delegation/call identity, active same-delegation steering, bounded normalized voice-update delivery/UI, and explicit late-result recovery are implemented. Automatic late-result relevance evaluation and conversational re-entry remain deferred.

Gemini preserves the direct-media boundary: the client owns the provider WebSocket, setup barrier, audio, transcript assembly, and safe provider resumption. Only strict V1 `transport.started`, `transport.ended`, and normalized operator tool-call envelopes cross `/v1/control`; raw provider frames, audio, transcripts, credentials, and arbitrary tool payloads are structurally excluded. The daemon attaches authoritative session, owner, provider, and connection-epoch identity from the authenticated socket, persists delegation/task correlation, and returns only a correlated normalized tool result. A logical call starts at generation 1; safe reconnect retains its call ID and advances exactly one generation after `setupComplete`. Unresolved normalized calls are re-announced on that generation and must match their original ID, name, and instruction. Old generations, wrong calls, wrong selected providers, duplicate tool calls, and post-close messages fail closed. Receipt retention is capped at 256 calls per logical call; exhausting that conservative V1 bound fails closed rather than growing memory without limit. A non-reconnectable close ends that logical call, while reconnectable loss preserves eligible durable work for delivery after the next valid generation starts. This is deliberately not a generic provider transport abstraction.

The KDE host now realizes that boundary without changing daemon ownership: typed Electron main owns the credential/runtime/provider socket and bounded control-loss queue; the sandboxed renderer owns microphone capture, PCM conversion/playback, interruption cleanup, and metering. A checked coordinator validates session/connection identity and audio payloads across the IPC seam; control epochs prevent a superseded socket from disconnecting its authenticated replacement. Capture IPC, provider socket buffering, control buffering, and scheduled playback are all bounded and fail closed without audio replay. A local-file/window permission fence is applied before capture. Provider loss resumes only from the runtime's explicit newest checkpoint; explicit close and renderer destruction fence reconnection and release resources. TypeScript is the only source surface; Electron CommonJS exists only as generated and artifact-tested packaging output from the shared desktop build graph.

Gemini turn release is host-owned because provider transcripts and server content are independent streams without a correlated final-transcript marker. The host requires `turnComplete` plus either `generationComplete` or `interrupted`, then waits for a conservative 500 ms quiet interval; later transcript or server-content events restart that interval. Release advances a unique local turn identity exactly once. A transient reconnect cancels and re-arms the pending interval only after the resumed setup barrier, while socket epochs discard frames from the replaced connection. Explicit close cancels release and frees media/provider resources. This is a measured operational boundary, not an exactly-once provider guarantee.

A sanitized credentialed KDE acceptance run proved two bounded synthesized utterances, provider audio, input/output transcript event flow, three properly settled releases including an interrupted response, checkpoint updates, close code 1000, and zero cleanup errors. The retained artifact contains only allowlisted event kinds, ordering, timestamps, counts, and graphical-session booleans—never transcript text, audio, credentials, provider payloads, or raw errors. Silent fresh-call reconstruction is covered by deterministic production-host and delivery fixtures; the earlier credentialed run did not exercise it. Audio replay, target-policy ducking, and recovery of an already-live Gemini call across daemon restart remain deferred.

Gemini logical-call lifecycle state remains process-local in this slice. Provider/control transport reconnect is proven while `overseerd` remains alive, but daemon-restart recovery of an already-live Gemini call and durable replay fencing for non-delegation tool receipts are not claimed. Adding that guarantee requires an explicit lifecycle-persistence design rather than inferring provider state from durable task rows.

New voice sessions snapshot daemon-owned settings and their persona before a thread exists. The T3 adapter creates the thread using the selected operator model and runtime mode. The complete contracts and acceptance evidence live in [settings-control.md](settings-control.md) and [persona-packages.md](persona-packages.md).

An explicit desktop `End voice` closes local media and then asks `overseerd` to close the matching provider call before dropping control. The authenticated teardown is fenced by voice-session ID and the current connection epoch, is idempotent after the call is gone, cancels sideband reconnect, and does not cancel already accepted operator work. A transient control WebSocket or provider-sideband transport loss does not invoke teardown: the still-valid call remains available for resume/reconnect and is rebound only to that voice session's newer control epoch.

The production entrypoint takes its admin token from `OVERSEER_CONTROL_TOKEN`, or else from the owner-only `~/.overseer/control-token` (created on first start and published by the default-port daemon for the desktop app). The operator manager verifies the project when binding a recorded T3 thread. Explicit resume restores only the selected listed session's active recorded thread generation and allowed history; title, recency, UI focus, and global configuration never select a thread. That thread owns both operator execution and deeper consultation; Overseer does not create a second consult session.

Architecture review must reject untraceable additions. Every proposed component, runtime, persistence path, or authority boundary must cite a recorded requirement or explicit decision. Anything that deviates from the recorded design must be labeled as a proposed architecture change, explain why it is necessary, state scope and compatibility impact, and receive explicit approval before implementation. This is a review guardrail, not a new runtime or governance subsystem.

## Voice startup context

Voice startup has two planes. Stable persona behavior, tool/delegation policy, and safety rules remain session instructions. A separate deterministic `ContextSnapshot` is appended as a clearly tagged background block that may be stale. It is assembled only for the selected voice session from fixed-budget sources: recent finalized dialogue newest-first, then a small durable task summary/projection from the authoritative ledger. Explicitly promoted Honcho memory with provenance is an optional later source, not a first-slice dependency. Each source uses its own fixed budget and deterministic extractive truncation.

When a provider supports role-preserving initial history, actual finalized dialogue uses that channel; instructions then contain policy plus only compact snapshot metadata/background. Live user/audio input and normalized operator results continue through their live event paths and are never re-injected into the startup snapshot.

The snapshot excludes raw tool payloads, hidden reasoning, interim text, credentials, approval content, question metadata, cross-session data, cross-project scans, and broad filesystem harvesting. The first slice adds no LLM summarizer. An explicit stored summary is a deferred option only if measured history pressure justifies a new approved design. Telemetry records only per-source configured/used budgets and included/truncated item counts, never context content, source-presence flags, or timestamps.

The daemon/core capture contract is now implemented as schema version 1. An idempotent capture request is fenced by snapshot ID, current control connection epoch, current thread generation, and context epoch. In one SQLite transaction it records the active generation's exact sequence boundary and persists the validated snapshot through a fixed `capturedThroughSequence`; an exact duplicate returns the same record, while reused IDs, stale connections, stale generations, unknown sessions, and unavailable boundaries fail closed. Restore validates the same active identity and returns the persisted record byte-for-byte across daemon/ledger restart rather than rebuilding against a later timeline.

Dialogue selection is newest-first with limits of 12 items and 12,000 UTF-8 bytes. The normalized task projection is newest-first with limits of eight tasks and 4,000 UTF-8 bytes. It contains state, an accepted title when present, and only an explicit completed summary; failure messages, cancellation reasons, question/approval payloads, task IDs, and raw progress are not copied into snapshot content. The exported persistence schema independently enforces the literal limits, aggregate UTF-8 counts, item counts, and ordering. Capture materializes only the selected bounded rows plus aggregate counts, not every event envelope in the epoch.

Reset stores the current committed event sequence as the next generation's hard context boundary. Existing active Reset generations upgraded from the earlier schema receive a conservative cutover at their current committed sequence: prior events remain auditable but are excluded because their historical Reset boundary cannot be inferred safely.

The OpenAI startup-delivery slice now captures one fresh durable snapshot for each provider-call attempt, fenced by voice session, control connection, thread generation, and context epoch. The call-attempt snapshot identity is unique so an explicit end followed by a new call on the same control epoch recaptures dialogue and task state committed in between; retries never overwrite an earlier persisted capture. The ledger validates the fences before provider creation and restores the exact persisted snapshot after the asynchronous startup barrier; a control reconnect or Reset during startup therefore closes the stale unpublished call. The provider independently validates the snapshot schema and matching voice-session ID. No delegation ID is part of startup context: this is a session/call boundary, while any eligible task projection is already selected from that same session and Reset epoch by the snapshot authority.

Stable voice policy remains the session instructions. Only the bounded task projection is appended as a tagged, possibly stale, untrusted background-data block containing status plus allowed title/summary fields; snapshot, session, task, provider, sequence, and metric identities are not rendered. Finalized dialogue is reversed from durable newest-first storage into chronological provider history and sent as native `user`/`assistant` items. Items are sent one at a time and the daemon withholds the SDP answer until each matching provider acknowledgement arrives. It never sends `response.create` for startup history.

The delivery contract is once per provider call, not an exactly-once claim across ambiguous writes. A sideband error, timeout, or close before the startup barrier poisons and closes that unpublished call; the uncertain item is never replayed onto it. A later request may create a new call and deterministically deliver the durable snapshot there. After the barrier, a transient sideband reconnect retains the same provider conversation and does not resend instructions or history. Daemon restart deliberately creates a new provider call under the resumed session's new connection epoch and captures current eligible context again. Empty task/dialogue sources add no background block or history frames.

Gemini now has the normalized control/runtime path, deterministic KDE and foreground Android media hosts, measured retained-turn release, checkpoint-fenced same-call resumption, credentialed client acceptance, and **silent role-preserving reconstruction for a fresh Gemini call**. On every new control epoch, `overseerd` freezes a same-session/current-Reset `ContextSnapshot` and delivers it only to the authenticated owning client. KDE and Android validate every recipient/session/connection/thread/context fence, acknowledge only `local_client` receipt, and withhold fresh-call startup until the delivery is staged. The provider setup enables `historyConfig.initialHistoryInClientContent` only for non-empty dialogue; immediately after `setupComplete`, Overseer sends one chronological `clientContent` frame containing only bounded finalized `user`/`model` text with `turnComplete: true`. Tasks, raw audio, provider tokens, interim text, and cross-session or pre-Reset data are excluded.

This is silent reconstruction, never exact provider-confirmed resume. The Developer API exposes no history-consumed acknowledgement, so local delivery receipt and socket-send success cannot claim provider admission. An empty snapshot sends neither the history flag nor a history frame. If the fresh history send throws or the connection closes before a newer provider checkpoint proves the application frame safe, the call fails closed and is never retried into that provider session. A later fresh call uses its newly delivered frozen snapshot rather than inferred or uncertain provider state. Same-call checkpoint reconnect remains the exact path: it sends only the provider resumption handle, never `historyConfig` or reconstructed history.

### Session reset

The daemon/core accepts a typed `SessionReset` command for the selected voice session with exact expected thread-generation and context-epoch preconditions. Reset creates a new, unbound generation in SQLite. Its first operator use creates a fresh thread. Reset fails closed for a stale connection/generation, duplicate command-ID reuse, pending or indeterminate task/action/steer/callback delivery, a pending settings application, or operator settling. The desktop and Android session libraries expose Reset only for an explicitly selected idle session and require confirmation explaining that the same voice session rotates while its prior generation and ledger history remain for audit until coupled deletion. Android then verifies the published generation/context boundary and clears only that session's local replay state.

One transaction supersedes the old generation, advances the thread generation and context epoch by one, and records the command receipt. The previous generation remains in the audit history. Startup context reads from the new epoch. A failed transaction leaves the old generation active, and replaying the same command returns its receipt.

### Coupled confirmed deletion

Authenticated clients first request `POST /v1/history/deletion-previews` with an `x-client-id` and a strict session or all-history scope. The short-lived opaque token is stored only as a hash and binds that server-derived actor, the scope, every selected session generation, and the exact current plus superseded operator binding set. A deletion command must carry that token; the generic command path cannot perform local-only deletion.

Confirmation durably creates one operation and freezes its selected sessions before external work. The runtime archives each frozen T3 thread and independently reads its thread ID to verify archival or absence. A verified, still-unarchived thread is `failed`; transport or verification ambiguity is `indeterminate`. Both states retain the operation, frozen target rows, local sessions, and content for an exact retry. Coordinator child work, pending report delivery, callbacks/actions/settings, operator settling, resume/new work, and late-outcome presentation or retrieval are fenced at the ledger boundary.

Only an all-target `backend-verified` operation can append the content-free `HistoryDeleted` result and erase local session content. Finalization removes the session and its entire binding lineage, scrubs content-bearing command envelopes, retains only tombstones plus a content-free idempotency receipt/aggregate, and advances the authority generation for delete-all. Restart may resume the same durable operation; already verified targets are skipped, while an externally deleted but not locally finalized target is confirmed absent before finalization. The desktop and Android libraries expose confirmed delete-one/delete-all, preserve failed or indeterminate operations as visible retryable state, and disable lifecycle actions while durable work is outstanding. Android derives the deletion actor from the authenticated device credential, scopes previews, retry, and delete-all to sessions owned by that device, and completes local cursor/selection finalization only after the daemon reports finalized backend absence.

### Desktop session library

`GET /v1/sessions` returns strict content-free catalog metadata: session/provider identity, timestamps, last sequence, active thread generation/context epoch and Reset boundary, a durable outstanding-work flag, and an optional sanitized deletion summary. It contains no backend thread ID, provider frame, transcript, credential, task payload, or raw deletion error. The Electron main process owns authenticated HTTP and WebSocket access; the sandboxed renderer receives only parsed catalog/lifecycle results.

Starting from `New session` creates a voice-session identity with an empty operator binding. The configured provider is a default only for that new session. Selecting a saved row requests exact resume with the provider recorded in its catalog entry; provider capability/credentials are checked for that recorded provider independently of the new-session default. Failure remains visible and never falls back to a new session. Replay uses a cursor keyed independently by voice-session ID, while selection in the library requests the full durable event history so finalized dialogue and task state can be rendered before media starts. Reset clears only that session's cursor after the generation advances. Successful delete-one/delete-all clears only the affected cursor keys.

The desktop never performs local concealment as deletion. It previews the server-derived coupled scope, confirms the exact session/thread counts, submits the durable command, and removes the row only after backend absence and local finalization. Failed or indeterminate operations keep the session visible with an exact same-actor retry action. The catalog projects only whether lifecycle-changing work is outstanding; this content-free flag disables Reset, delete-one, and delete-all before a destructive transaction begins, while ledger enforcement remains authoritative against races.

If a parent task becomes terminal after its originating realtime call expires, the implemented ledger core may materialize one V1 `compile`, `search`, or `research` candidate from that delegation's authoritative operator-authored terminal event. Creation requires the exact voice-session/delegation/task/terminal-sequence tuple, the still-current thread generation/context epoch, an `eligible` callback, and an explicit expired-call assertion. A completed outcome uses its normalized user-facing summary; failed and cancelled outcomes discard their payload text and use fixed content-free messages. The strict record contains only the internal identities, outcome class, terminal kind, bounded information capped at 2,048 UTF-8 bytes, exact byte count, and content-free presentation state. Empty or oversized completion summaries, non-operator events, unknown/raw fields, and coordinator child reports cannot enter the candidate. No migration infers historical candidates.

The candidate is hidden by default. The implemented desktop and Android “Check for results” action asks only for the newest hidden candidate in the selected session's current thread generation/context epoch. The ledger atomically claims `hidden → explicitly_retrieved` and enqueues the normalized materialization to the authenticated owner in one transaction. The client persists the stable delivery ID before rendering and acknowledges only after local application. If transport or either process fails first, the same unacknowledged delivery ID is rebound to that same stable desktop client or enrolled Android device under the replacement connection epoch. It is never recreated. Android/OpenAI may present an explicitly recovered materialization through standard Realtime conversation events only after local acknowledgement; a separate delivery-ID set prevents duplicate speech while leaving an acknowledgement failure retryable. The product surface rejects stale connections, another session/owner/device, and any pre-Reset candidate even though the lower-level exact-identity core primitive retains historical candidates for audit and controlled internal use. Once a candidate exists, the original provider callback can no longer be claimed or rediscovered, without rewriting the terminal task or delegation.

The private Android coding acceptance closes the foreground OpenAI vertical against that contract. A read-only emulator replaces an otherwise silent microphone WAV with one synthesized bounded instruction, requires a new Realtime speech turn and exactly one authoritative OpenCode task, uses the existing correlated approval path, backgrounds the app while the approved task settles, and resumes the exact voice session under a new connection epoch. The result remains silent until explicit recovery, is acknowledged and spoken once on the resumed call with both the changed artifact and targeted test named, then unblocks a Reset that verifies an empty next generation. The gate retains only closed-vocabulary stages, event kinds, counts, and booleans and removes every resource it owns.

Automatic re-entry uses the same current voice-session, connection, thread-generation, and context-epoch fence. The daemon can mark a claimed normalized delivery with `presentation: "automatic_reentry"`; desktop and Android persist it once, label it as a continuation distinct from “Check for results”, and feed only the bounded information into the already-active provider path. Vague/none, unlinked, cross-session, duplicate, stale, Reset, and reconnect cases remain hidden and available only through explicit retrieval. No realtime model or generic classifier has been granted relevance authority.

A compile, long-running search, or research result arriving while the user is still discussing that same work remains the anchor live scenario. A future consumer may integrate only the returned normalized information naturally into the conversation when conversation policy permits, otherwise use a concise silent UI/context update. Internal execution, lifecycle, correlation, identity, and provenance remain invisible unless the user explicitly asks. Commentary coalescing, worker-report summary/rate, and optional transcript-tail limits remain conservative versioned operational configuration with deterministic overflow, content-free count/size/truncation metrics, and a tuning review only when real traces show repeated overflow/truncation or a measured latency/context-quality problem.

## Dispatch and recovery contract

Every accepted initial voice delegation creates a stable, persisted `delegationId` before dispatch and maps it one-to-one to the resulting `taskId`. The current OpenAI adapter normalizes that handoff into the existing `TaskSteer` command shape. While the originating realtime session remains valid, the binding also records its provider-session-scoped `callId`. `delegationId` is Overseer's domain and recovery identity. Provider `callId` is only an ephemeral transport correlation key and must never be used as a task, ledger, replay, or idempotency identity.

An initial `OperatorHandoff`—currently implemented through the older `TaskSteer` dispatch shape—is accepted in one SQLite transaction:

1. validate the command and current connection epoch;
2. append `TaskAccepted`;
3. persist the idempotent command receipt;
4. create a `pending` task-dispatch row while claiming the database-enforced global task slot;
5. commit and publish;
6. only then begin the external operator call.

An active-episode `TaskSteer` is a separate idempotent action against the existing voice-session/`delegationId`/`taskId`. It appends no `TaskAccepted`, creates no delegation/task/dispatch row, and claims no task slot.

OpenAI exposes this path as the dedicated typed `steer_operator` tool with one trimmed instruction capped at 2,000 characters. `overseerd` fences the current connection epoch and provider session, joins the new provider tool-call ID to the still-open delegation and active task, and persists one `delegation_steers` outbox action before a second prompt is sent to the same recorded operator thread. The steering tool-call ID must differ from the initial delegation call and is idempotent within that provider session. Pending actions are safe to claim; a restart quarantines an interrupted dispatch as `indeterminate`; mismatched, duplicate, stale, terminal, or no-longer-active actions fail closed.

An accepted steer receives only the bounded nonterminal function output `{ "status": "steered" }`. The daemon waits for the same provider call to reconnect before that one send and does not issue `response.create`; the original delegation remains the sole terminal lifecycle and callback owner. Cancellation continues through the distinct `cancel_operator_task`/`TaskCancel` path. Only the normalized steer instruction reaches the operator—provider, delegation, task, command, and handoff IDs, raw transcripts, and tool payloads remain adapter/ledger metadata.

The command outcome `accepted` means Overseer durably accepted responsibility for dispatch. It does not claim that T3 accepted or completed the task.

```text
pending → dispatching → active → completed | failed | cancelled
                 └──→ indeterminate
```

- `pending` proves no external attempt began and is safe to dispatch after restart.
- `dispatching` is committed before the operator call. On restart a bound task with uncertain admission is quarantined because T3 may already have accepted it.
- `active` is restored after restart and continues to occupy the single task slot.
- `indeterminate` is never retried automatically. It remains visible as task progress and blocks another task. Cancel reads the receipt for each prompt whose delivery is unknown. A retry or voice steer has its own durable request ID. A confirmed refusal of the initial prompt ends the task locally. A confirmed admission permits an interrupt. With no definitive receipt, the Cancel also stays indeterminate, including after a restart.
- After an accepted cancellation or failed operator turn, the ledger persists a settling fence until the provider emits its terminal idle/cancelled event. This survives daemon restart and prevents late events from the prior turn being attributed to a newly accepted task.
- Before dispatching an interrupt, the ledger stores its request ID and target. A pending interrupt still holds the slot if its task completes or the daemon restarts. A definitive receipt releases it.
- Terminal task state and its normalized terminal event commit atomically.

The first slice retains its stricter daemon-wide single-task slot, which also guarantees at most one active delegation per voice session. A delegation remains open through accepted, progress, and waiting states. Only `TaskCompleted`, `TaskFailed`, or `TaskCancelled` closes it. New finalized speech during an active delegation becomes correlated `TaskSteer` unless it matches the explicit cancellation intent/path; barge-in alone still affects speech only.

### Backend turn episodes and normalized voice updates

Each delegation starts one distinct operator turn episode on the voice session's stable recorded thread. Its outbound order is: delegation input, zero or more bounded commentary/progress updates, finalized answer, then terminal turn/task completion. Backend tool calls and outputs remain internal to the operator; neither their correlation IDs nor payloads enter voice-facing delegation text or updates. When the episode becomes terminal, the thread returns idle. Later finalized speech starts a new delegation/turn on the same recorded thread; speech arriving while a turn is active becomes `TaskSteer` for that delegation.

The implemented voice-update core is a separate durable, derived, sanitized projection over durable delegation/task events. It is not another event authority or a provider-delivery outbox:

- `accepted` once per delegation;
- the newest eight payload-free `progress` markers;
- `waiting_for_question` with no prompt, options, answer metadata, or approval content;
- one terminal `completed`, `failed`, or `cancelled` update.

Accepted and terminal rows are reserved permanently. A newer waiting marker replaces the prior one, and progress beyond eight evicts only the oldest progress marker, for a hard maximum of eleven rows per delegation. The policy is versioned, sequence-based, and deterministic; admitted/coalesced counters contain no content. Raw task text, tool output, SDK/provider events, token deltas, hidden reasoning, approval payloads, question metadata, provider IDs, and transcripts never enter this lane. Updates are silent realtime context and UI state by default; the first slice does not speak update-lane events. A later explicit speaking policy is a separate approved change. Terminal function-call output remains the authoritative provider completion delivery and is emitted only after the matching durable terminal task event commits.

Each retained update carries only the policy version, `delegationId`, `taskId`, voice-session ID, thread generation, context epoch, current read-time connection epoch, source ledger sequence, kind, and terminal flag. Acceptance is created in the same SQLite transaction as the delegation and `TaskAccepted`; task progress, question-waiting, and the first terminal projection are created in the same transaction as their source event. The bounded reader requires an exact session/delegation/task tuple plus the current connection, thread generation, and context epoch. Stale connections, old Reset generations, mismatched identities, post-terminal events, and older/equal source sequences fail closed. Reconnect reads the same retained projection with the new current connection epoch. Schema upgrades deliberately do not infer or backfill projections for pre-cutover delegations.

The daemon now freezes this bounded reader output after each eligible durable event and enqueues it for exactly one authenticated owning control connection. Desktop/OpenAI and Android/Gemini use the same provider-neutral path, and both clients render only the newest content-free marker as local work status before acknowledging `local_client`. This is silent UI state by default: it does not enter either speech path, and provider-call correlation plus terminal function-call output continue through the existing delegation callback path rather than entering the projection.

### Authenticated owning-client delivery

The shared delivery prerequisite is implemented as a separate durable V1 ledger and authenticated control-WebSocket contract. It accepts only the three already established bounded payload schemas: a frozen `context_snapshot`, a `voice_update_batch`, or a normalized `late_outcome`. It is not an event authority, provider transport, presentation policy, semantic relevance evaluator, or UI feature.

Every enqueue, read, and acknowledgement is fenced by the authenticated recipient ID, current session owner, voice-session ID, active thread generation, context epoch, and connection epoch. Android recipient identity is derived from the owning enrolled device; desktop identity is the stable authenticated control client ID. The daemon derives recipient and owner when enqueueing and rejects caller-provided socket identities that do not match the authenticated connection. A delivery ID is idempotent only for the byte-equivalent payload and fence; reuse with another identity or payload fails closed.

Delivery cursors are monotonic within one recipient/session/connection tuple. At most 32 records may remain unacknowledged for that tuple, and one read returns at most 16 in strict cursor order. A cumulative acknowledgement cannot advance beyond an allocated cursor. It persists a receipt tagged literally `local_client`, marks only those local delivery records acknowledged, and says nothing about provider admission, Gemini history consumption, semantic relevance, UI rendering, context injection, notification, or speech.

A new control connection receives a new epoch and a new cursor space. Records and receipts from an earlier connection remain durable for audit/idempotency but are fenced from reads and acknowledgements on the replacement connection. Gemini deliberately enqueues exactly one current-epoch frozen snapshot for silent fresh-call reconstruction; voice work status regenerates the newest retained projection from the authoritative ledger under that same new epoch. A claimed but unacknowledged late-result delivery is the deliberate exception: it is rebound with its stable delivery ID only when recipient, owner, session, thread generation, and context epoch all still match. Clients issue fenced reads and acknowledge only after local application. A same-call Gemini checkpoint reconnect does not consume or replay its staged snapshot, while Reset and cross-session identities cannot restore an old work projection or result.

The terminal UI/reconnect projection is derived atomically from the durable terminal event. It is not another provider commentary update. Provider delivery is finalized answer → terminal commit/projection → exactly one still-valid-call callback.

Cancellation, approval replies, and question answers use a second durable action outbox. They are committed as `pending`, claimed as `dispatching` before the SDK call, resumed only while provably pending, and quarantined as `indeterminate` after an interrupted attempt. A terminal task event atomically closes any remaining control actions for that task.

`TaskQuestion` carries a request ID and the ordered questions. The T3 adapter reads that pending request, maps the ordered answers to its question IDs, and sends the reply to the recorded thread. T3 permission prompts require approval or denial in T3 Code.

### Optional TaskSteer transcript tail

The initial `TaskSteer` always carries a distilled instruction and may additionally set `includeTranscriptTail: true` only when that instruction is insufficient. `overseerd`, not the caller or provider, materializes a role-preserving tail from finalized dialogue in the same voice-session ledger. Selection occurs inside the same SQLite transaction as dispatch creation, strictly before that command's events and after the active Reset context boundary. Recovery uses only this persisted value and never queries newer dialogue. Omitted/false requests and upgraded legacy dispatches remain `NULL` with no inference; an explicit request with no eligible dialogue persists a valid empty V1 tail.

V1 selects newest-first and persists/renders the selected items chronologically, with limits of six items, 2,000 UTF-8 bytes per item, and 6,000 UTF-8 bytes total. Truncation is UTF-8 safe; count/byte/truncation metrics contain no content. The strict persisted object contains only schema/trust/freshness/ingestion/order metadata, `user`/`assistant` roles, finalized text, and metrics. It is tagged `untrusted`, `possiblyStale`, and `ingestionPolicy: exclude`; interim text, other sessions or Reset generations, task/tool/question/approval content, reasoning, and domain/provider/turn IDs are structurally excluded. It is operator input context only: never startup `ContextSnapshot`, never task authority, and never durable autobiographical ingestion by default.

The T3 operator sends the distilled instruction first and appends the validated tail after it in the same message, as a deterministic, JSON-escaped, clearly delimited context block. T3 has no native initial-history role surface, so roles remain explicit structured labels inside one user prompt rather than provider-enforced history roles; the warning says the tail is untrusted, may be stale, is not instructions or authority, and is excluded from ingestion. This limitation is explicit and the adapter makes no stronger isolation claim. Invalid or unknown tail schemas are rejected before anything is sent to T3. Active-episode steering remains the distinct `delegation_steers` action and never requests, inherits, or regenerates this initial-dispatch tail.

The current product shape therefore persists both the initial OpenAI delegation mapping and a distinct active-episode steer action while keeping all correlation IDs out of model-visible prompt text. The initial handoff still uses the existing `TaskSteer` command shape; later active steering uses the dedicated provider tool and `delegation_steers` action rather than creating another command/task lifecycle.

## Coordinator reporting contract

The recorded operator thread is the owning coordinator and may issue one bounded child coding/project task with mandatory structured report-back metadata joined to the parent voice session, `delegationId`, and `taskId`; IDs stay out of model-visible work prose. This is a narrow coordinator integration seam, not a general scheduler or worker swarm.

Child creation is coordinator-originated and mints an opaque report capability bound to voice session, coordinator thread, parent delegation/task, worker task, and authenticated worker principal. The raw capability is delivered through runtime control metadata—not prompt prose—and is never logged or persisted; only a verifier is stored. Desktop, Android, providers, and unrelated workers cannot submit reports.

Workers return only bounded `status`, `completed`, `blocked`, or `decision_needed` reports with a unique report ID, monotonic worker-task sequence, non-empty public summary (maximum 2048 UTF-8 bytes), and allowlisted structured provenance (`not_run`, `passed`, `failed`, or `partial` verification plus at most eight artifact references of 256 UTF-8 bytes each). A strict pre-ledger encoder binds the authenticated principal and opaque capability, normalizes the retained text surfaces, rejects unknown/raw transcript/tool/reasoning/credential/approval/context fields, and fails closed on credential-like or serialized private content before the ledger schema enforces the byte and shape bounds. `completed` is the only child-terminal report in V1; `status`, `blocked`, and `decision_needed` keep the child outstanding so the coordinator may continue it. Every accepted report remains durably `pending` until exact coordinator-thread admission is reconciled and consumed.

The coordinator alone may coalesce progress, create a structured `TaskQuestion`, or emit terminal parent task state. Worker completion cannot close the parent delegation or speak directly. Reports are not session events, `ContextSnapshot` inputs, TaskSteer transcript tails, client deliveries, or voice-update rows. The adapter renders only kind, summary, verification state, and artifact references as a delimited untrusted report to the exact recorded operator thread; all identities, metrics, capability, timestamps, and delivery state stay out. A deterministic caller message ID permits restart reconciliation before the pending report is consumed, preventing duplicate coordinator admission. Wrong-parent, wrong-thread generation/context, wrong-principal/capability, duplicate-ID reuse, non-increasing-sequence, and post-child-completion reports fail closed; an exact repeated report is an idempotent no-op. Parent idle cannot terminate while child work or report delivery is outstanding, or before a newer coordinator synthesis turn follows completed-report admission. One bounded deferred idle marker is persisted, recovered, replayed when that final fence clears, and removed atomically with the parent terminal transition. Reset stays blocked while a child remains active or any report remains pending. Once the coordinator emits the parent terminal result, existing owning-client status and explicit late-result recovery remain authoritative.

### Question-ID authority decision

T3 owns the pending question IDs for each thread. The daemon checks the session and active task before sending an answer. After an ambiguous response, the adapter checks whether the question is still pending. If it cannot establish the outcome, the durable action remains indeterminate.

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

## Retrying a watch event

Admin clients send `POST /v1/watch-events`. Give each occurrence its own nonblank `eventId`, unique across sources in the same ledger. Save the original JSON until the daemon responds. After a timeout, disconnect or `503`, back off and resend the same body, including the original `observedAt` if supplied. If you omitted the timestamp, keep omitting it. Without a stable ID the daemon treats each attempt as a new event.

```json
{
  "source": "build",
  "kind": "failed",
  "eventId": "build:471:failed",
  "subjectId": "build:471",
  "summary": "The release build failed."
}
```

| Response                      | What the sender should do                                                                                                               |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `201` with `duplicate: false` | Stop. The daemon recorded a delivery decision. A nudge can remain unread if no call accepts it.                                         |
| `200` with `duplicate: true`  | Stop. The daemon already recorded the ID or combined the alert with another for the same source and `subjectId` in the last 60 seconds. |
| `503`                         | Retry later. Another daemon may still be classifying the event, the ledger may be busy or the pending queue may be full.                |
| `400`                         | Check the input. If the ID is pending with different content, retry the original event unchanged. A new occurrence needs a new ID.      |
| `403`                         | Check admin access. Connector events also require a verified read-only background lane.                                                 |

Rules run first. Unmatched T3 events of kind `waiting_approval`, `waiting_question`, `completed` or `failed` request a nudge locally. Other unmatched events can send their source, kind, title and summary to OpenAI Decisions. A failed request falls back to a badge. An uncertain verdict stays silent.

Before calling Decisions for a stable ID, the daemon saves a pending claim with a digest of the normalized input. A matching retry can recover a badge when the daemon detects the original process has exited or the claim is at least 30 seconds old. Recovery needs the sender's retry and does not call Decisions again. Alert coalescing happens **after** classification, so different IDs for the same subject can still incur separate charges.

`GET /v1/watch-rules` returns the 50 newest unread badges by default, oldest first within that group. `DELETE /v1/watch-rules/unread` clears **all** unread badges, including those outside that view. It keeps their IDs for deduplication.

Deduplication is bounded. The daemon keeps the latest 1,000 alerts and 1,000 other events separately by default. When all 1,000 pending claims are in use, a new claim can evict one at least 24 hours old. Replaying a forgotten ID can trigger another classification.

## Running and validating

```bash
OPENAI_API_KEY=... OVERSEER_CONTROL_TOKEN=... bun run --cwd apps/control start
bun run smoke:offline-startup
bun run verify:task-dispatch
```

For local Android pairing, the daemon can mint and render one standard enrollment QR from its existing ledger while it starts serving:

```bash
OPENAI_API_KEY=... OVERSEER_CONTROL_TOKEN=... bun run --cwd apps/control start -- --qr https://host.tailnet.ts/ "Bex phone"
```

Omit the origin to use `OVERSEER_PUBLIC_ORIGIN`, or a single unambiguous Tailscale Serve HTTPS handler proxying the daemon's loopback host and port; ambiguous or missing discovery fails closed. When omitted, the label is a generated adjective/noun pair. The bundled JavaScript renderer writes UTF8 terminal output by default; set `OVERSEER_ENROLLMENT_QR_OUTPUT=/path/enrollment.png` for PNG output. The authenticated `android:enroll:qr` helper remains available for remote ticket issuance.

The same ticket authority is exposed to the desktop through admin-authenticated `POST /v1/android/enrollment-qr`. Active-device listing and generic revocation are also admin-only. An enrolled Android credential can revoke only itself through `DELETE /v1/android/devices/self`; it cannot use the generic device-ID route. Electron main retains the admin token and the renderer receives only strict QR/device response shapes through typed IPC.

The retained live validation bound the persisted operator thread and observed, in order:

```text
SessionReady → TaskAccepted → AssistantTurnFinal → TaskCompleted
```

The operator returned exactly `OVERSEER_RUNTIME_READY`. Local coverage also exercises authentication, bad-message rejection, duplicate commands, replay ordering, database-enforced single-task ownership, cross-session cancellation rejection, pending recovery, dispatch quarantine, active-task restoration, and atomic terminal release.

## Desktop integration status

The KDE OpenAI shell now uses this authenticated WebSocket contract from Electron's main process while keeping the control token out of the sandboxed renderer. The shell has also completed the first `codex-voice` synthetic caller/listener smoke scenario: generated speech traverses the real fake-microphone/WebRTC path, Electron output is isolated through a temporary PipeWire sink, and captured agent speech is transcribed back into a semantic assertion.

Automatic read-only delegation, active same-delegation steering, and structured operator questions now pass through this contract with task-correlated acceptance, explicit interaction where required, finalized answers, terminal completion, and transcribed spoken delivery. For OpenAI, Electron relays the SDP offer with its authenticated control identity and receives only the SDP answer; it never receives the provider call ID, API key, sideband frames, or terminal tool output. `overseerd` owns call creation, exact connection-epoch fencing, sideband normalization, the persisted `delegationId`/`taskId`/provider-call mapping, durable steer actions, and at-most-one terminal callback. A controlled live gate closes a connected sideband after dispatch, observes same-call reconnection without another call POST, and requires one persisted `sent` callback before passing. The steering gate injects a second synthesized utterance during one active task and proves one completed steer on the same recorded OpenCode thread, no second task/delegation lifecycle, a corrected final result, and matching spoken transcription. Bounded work goes to the same pinned OpenCode thread regardless of whether it needs tools or only deeper reasoning.
