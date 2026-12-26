# Operator control runtime

## Implemented vertical boundary

`apps/control` is now a runnable `overseerd` process rather than only a ledger package. It provides:

- `GET /health` for local process supervision;
- an authenticated WebSocket at `/v1/control`;
- desktop/Android session start and ordered resume replay;
- source/owner, session, and connection-epoch fencing;
- daemon-owned OpenAI call creation and explicit epoch-fenced call teardown;
- commit-before-publication command handling and session-scoped event fanout;
- durable client acknowledgement cursors and explicit history deletion;
- authenticated streaming attachment upload/removal with transactional task admission;
- admin-only enrollment QR issuance, active-device listing, and device revocation;
- one daemon-wide operator task at a time, routed through the active voice session's recorded exclusive thread.

The daemon starts independently of T3 Code. Starting or resuming voice reads the session ledger and works while T3 is unavailable. The first operation that needs a thread binds one in the configured T3 project and records its identity in SQLite. An explicit operator-model change can also create the binding. Unavailable coding requests can be held with the caller’s consent. On reconnect the daemon claims queued work and reattaches active or settling work to its recorded thread. The [Stage 1 exit checks](harness-migration-roadmap.md#stage-1--pure-decoupling-zero-pi-dependency) include both live recovery paths.

Daemon/core Reset generations, coupled confirmed deletion, desktop and owning-device Android lifecycle UI, deterministic ContextSnapshot capture/restore, OpenAI startup-context delivery, initial delegation/call identity, active same-delegation steering, bounded normalized voice-update delivery/UI, and explicit late-result recovery are implemented. Automatic late-result relevance evaluation and conversational re-entry remain deferred.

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

### Session reset

The daemon/core accepts a typed `SessionReset` command for the selected voice session with exact expected thread-generation and context-epoch preconditions. Reset creates a new, unbound generation in SQLite. Its first operator use creates a fresh thread. Reset fails closed for a stale connection/generation, duplicate command-ID reuse, pending or indeterminate task/action/steer/callback delivery, a pending settings application, or operator settling. The desktop and Android session libraries expose Reset only for an explicitly selected idle session and require confirmation explaining that the same voice session rotates while its prior generation and ledger history remain for audit until coupled deletion. Android then verifies the published generation/context boundary and clears only that session's local replay state.

One transaction supersedes the old generation, advances the thread generation and context epoch by one, and records the command receipt. The previous generation remains in the audit history. Startup context reads from the new epoch. A failed transaction leaves the old generation active, and replaying the same command returns its receipt.

### Coupled confirmed deletion

Authenticated clients first request `POST /v1/history/deletion-previews` with an `x-client-id` and a strict session or all-history scope. The short-lived opaque token is stored only as a hash and binds that server-derived actor, the scope, every selected session generation, and the exact current plus superseded operator binding set. A deletion command must carry that token; the generic command path cannot perform local-only deletion.

Confirmation durably creates one operation and freezes its selected sessions before external work. The runtime archives each frozen T3 thread and independently reads its thread ID to verify archival or absence. A verified, still-unarchived thread is `failed`; transport or verification ambiguity is `indeterminate`. Both states retain the operation, frozen target rows, local sessions, and content for an exact retry. Coordinator child work, pending report delivery, callbacks/actions/settings, operator settling, resume/new work, and late-outcome presentation or retrieval are fenced at the ledger boundary.

Only an all-target `backend-verified` operation can append the content-free `HistoryDeleted` result and erase local session content. Finalization removes the session and its entire binding lineage, scrubs content-bearing command envelopes, retains only tombstones plus a content-free idempotency receipt/aggregate, and advances the authority generation for delete-all. Restart may resume the same durable operation; already verified targets are skipped, while an externally deleted but not locally finalized target is confirmed absent before finalization. The desktop and Android libraries expose confirmed delete-one/delete-all, preserve failed or indeterminate operations as visible retryable state, and disable lifecycle actions while durable work is outstanding. Android derives the deletion actor from the authenticated device credential, scopes previews, retry, and delete-all to sessions owned by that device, and completes local cursor/selection finalization only after the daemon reports finalized backend absence.

### The conversation on every device

`GET /v1/conversation` serves the owner's main conversation ([ADR 0005](../adr/0005-one-continuous-conversation.md)) across all of its legs, to the desktop and to every enrolled phone. Without `before` it returns the newest page, and `leg` names the session that the device goes on with. `limit` counts requests, calls and single messages, none of which is split between two pages. `before` of each page leads to the older one. `GET /v1/conversation/updates?after=<through>` returns what came after a read, in parts while `hasMore` is true. It answers `reload` when something that was read may have been taken out since. Both positions hold the last sequence of each leg, so they survive a restart of the daemon and events that arrive in the meantime. A `before` that the conversation no longer fits is refused with 409 and the code `reload`, and the client reads the newest page again. A malformed one gets 400, as does one that is not written exactly as the daemon writes it. Clients treat both positions as opaque.

`leg.sessionId` is derived from the conversation, the device and the number of its legs. Two requests at once, or one after a restart, therefore name the same session before it exists. All desktop apps count as one device. When one of them takes the leg over, the daemon closes the earlier control connection with code 4009. Pages and updates still work for that app, since they need no control connection. While one of them has a call in the leg, the daemon refuses the others with the error `call_elsewhere` and changes nothing for the call. That includes a call that starts to connect or can still recover. The app in the call is known by its `X-Client-Id`, so it gets back in after a lost connection or a reload. None of this applies to enrolled devices. A new leg starts when the last one began with another persona, voice, provider or model than the owner has chosen now, or when a secret was opened in it, but not while a call or a request in it runs or waits. Of several such legs, the one with a call comes first, also while the call is still being connected, then one in which something runs, then one in which a request waits its turn. Otherwise the leg that connected last goes on. The recorded times of the connections of one device only ever grow, so a clock that was set back does not change which one that is.

An app that connects to an older leg only to reset or delete it, or to ask what became of a message, sends `visit: true` with its resume. The daemon records that in the `SessionReady` of the connection and passes over it when it looks for the leg that connected last, so the conversation stays where it was, also after a restart. Once the owner says or writes something in the leg after the visit began, the visit counts like any other connection, from its beginning. What the connection may do, and when it takes the leg over, is the same with and without the field.

A connected device also hears of the other legs on its control connection: `conversation.event`, `conversation.call`, and `conversation.reload` when it must read again. The daemon only notes which events, calls and legs changed. It reads them from the ledger and checks the rules below once the change is committed, so what was rolled back is told to nobody and a device never gets more than it could read itself. If the ledger cannot be read, the change waits and is tried again. After several failures the devices are asked to read again as soon as they can. The same happens when something that they may have been served is no longer shown to them, or something that was kept back now is. A read replaces everything a client heard before it. The client may mark another leg as read with `conversation.seen`, and `session.call.brief` works for each call of the conversation. Reading and marking acknowledge nothing for the device that holds the leg, and never advance its connection epoch.

The owner sees more of the conversation than later models are told. A Reset, visual context and what was kept out of memory hide nothing here. After a secret was opened in a leg, the device that holds it still sees all of it, and the others see only what is known to be free of the secret. That stays so after a Reset for everything up to it, and for a request or call that goes on. What comes later is shown as a whole again. The daemon finds the generations with a secret by the requests for it in the Brain's threads, so a refused request counts too. A call loses its brief on the other devices only if something of that call is kept back. Legs that are being deleted, objectives, the phone line and public personas are not part of it. `GET /v1/sessions/:id/assets/:id` follows the same rules: a device may open a file of another device's leg if its chat shows that file. That is checked again right before the file goes out.

#### Cards on every device

Since 25 December 2026 the owner approves on the device they are at (ADR 0005, section 6). A client that sends `conversationCards: 1` hears of the cards of the other legs on its control connection. Its own cards keep their messages, so an app without the capability works as before and is never sent a card or an alert that it cannot open.

- `conversation.cards` is a complete snapshot, in parts while `more` is true: `open` cards with the session, connection epoch and task they belong to, `withheld` ones with only the place where they wait, and `decided` ones with the outcome and the device. It follows `SessionReady` and is sent again after each change.
- `conversation.answer` carries the usual `ApprovalRespond`, `DraftRespond`, `DraftEdit` or `QuestionRespond` command, addressed to the session of the card. With `lookup: true` it only asks what became of an earlier answer. The daemon checks right before the effect that the sender is an active device of the owner which may see this card now, and that the card still is what was shown. The command then takes the same path as one from the device that holds the session, with the same receipt.
- `conversation.decided` answers a command that came too late, with what was decided before and where.
- `conversation.attention` says whether the owner is at this device and which cards are in view. The Mac counts as in use with its window in front, its screen not locked, and input within the last minute. During a call, input or a word from the owner within the last five minutes is enough. A card behind Settings or a dialog is not in view.

The alert of a card goes to the device in use first. If the card is not seen there within 20 seconds, or no device is in use, it goes to the enrolled phones, once each. If no device has reported by then that it showed the alert, as with a phone that is off, the device that is in use next gets it as well. The phone that carries the assistant's line gets none. The answer, the expiry and the end of the request take the alerts away. The Mac app says with each request for alerts how long the computer had no input, or that it is locked, and a locked Mac is not in use unless a call is up there. The result of a job takes the same way, except that a phone which is not the companion gets none, and reading it takes the alerts away. After a restart of the daemon a result goes on from the devices that had confirmed it, so none of them alerts again, and the phone is woken once for all results that it has not shown.

Cards of a leg are withdrawn by a Reset, a deletion, a phone call in it and the removal of its device. After a restart of the daemon a request that waited on a card has ended, and its card is not open any more. A question stays open. The devices that had reported its alert keep it without a second one, and so do the other phones if one is among them. Otherwise the phones get it 20 seconds after the start unless it was answered or seen.

The scope of a request names the owner's side of it apart from the connection. Two rules read it. The cards, the approved call, helpers that already run and the final answer need the request to be still the owner's in the same generation, on any connection. Tools that read, start or change something without a card also need the app that asked to be the last one that had the conversation, known by its `X-Client-Id`. An app that sends none cannot be told from another one, so its reconnect counts as a takeover. The second rule is read at each call, so it holds again once that app is back as the last one, and a queued request is held to the app that has the conversation when it starts. A coding call follows it unless its card was approved, also when the owner's own words would let it through without one. A job handed over in a voice call needs neither rule after the call. Camera, screen, snapshots, desktop control, phone actions and the tools of a call compare the connection itself and end with it. So do lookups for a contact, a Drive file or a window that the owner has just picked.

A caller's request never goes to a thread that was made for the owner. If somebody calls in a conversation that has one, the request ends as passed on, and the owner gets it as a message: in the part of the conversation that was used last, or in that session if there is no other. It gives the number that the line showed and says that nobody checked who it was. The words of the call are quoted there line by line, with what was said while the work ran, and without what an earlier message of that call has. If that leaves nothing, there is no further message. It names the sources that earlier work for the call can have read, since the caller may have been told of them. The next request or call of the owner brings it up once: the newest messages, 6,000 bytes in all, and how many more the chat has. One that takes more than 1,500 bytes keeps its start and its end. The table `caller_requests` keeps the number and the direction of the call that asked, and which prompt or call told the owner, so this holds after a restart too. A call counts once the assistant spoke on it. Deleting the part that was called erases the number too. Calls that the owner had made report on themselves. The diagnostics log has the reason as `caller.passed_on`, and the caller never hears it.

The owner gets the same message if no provider can be reached, if the work fails or if a restart ends it. It says when the call was, whether anybody had begun on the request, and what was said on the call, without the instructions around it. A later request of the same call adds only what is new. The ID of the event comes from the request, so a second try or a restart does not repeat it. The message draws on nothing of the owner, so every device shows it, also in a part of the conversation where a secret was opened.

There is one operator for everybody, and it runs one request at a time. A caller does not wait for other work, which may need an approval of the owner first. If the operator is busy when somebody who called asks for something, the request goes to the owner as a message at once. The caller hears the same as when no provider can be reached, so nothing tells them of the owner's work or of another caller. The assistant on the call also hears that the call has not ended, if that is what it asked for. Before that, a model reads the dialogue. If the assistant wants nothing but to end the call, the daemon waits for the goodbye to play out and hangs up, unless the caller still wants something or is still speaking. The model knows that the request reaches the owner in any case, so a promise to pass it on does not keep the line open. What they ask at a goodbye keeps the line open for three minutes from the first time, and the assistant hears how long is left, so that she can tell them. After that her goodbye ends the call, unless the operator is free to help by then. Once it has taken a request of the call, the time starts anew. The message to the owner has everything that was said until the line was gone, also during the goodbye and if the caller hung up. Then it goes to the owner even if the operator has become free, which could no longer answer them. A daemon that stops waits for this message. One that is killed during a goodbye loses it. The model can be wrong, so the owner gets a message with what the caller said since the last one, if anything. The diagnostics log has `caller.call_ended`. If the model is not sure or cannot be asked, the call goes on. A call that the owner had made gets an error as before.

What the owner writes in a conversation while somebody else is on the phone in it waits until that call ends. If the provider ended the call and nobody hung up, it is over once the owner writes or connects again.

### Desktop conversation

The Electron main process owns authenticated HTTP and WebSocket access. The sandboxed renderer receives only parsed pages, updates and results, and never a credential. It opens at the newest page and connects to the session in `leg`. The renderer keeps the last event of each session that the app has acted on and asks the control connection for what follows, so reading the chat never hides an event from the rest of the app.

The desktop asks for `leg` before each call and whenever settings, finished work or files let the daemon name another one. Messages wait for the answer. To reset an earlier session, or to ask there about a message without a receipt, it resumes that session with `visit: true`, so it does not become the one to go on with. While a call is up, the desktop connects only to the session of the call. The hang-up names the connection epoch and attempt with which the call began.

After close code 4009 the desktop does not connect again until the owner uses the window, or two computers would displace each other. After `call_elsewhere` it tries again, at most 30 seconds apart. In both cases it reads the updates every ten seconds. Messages written meanwhile wait on the computer with a stable task ID, so a second try cannot run one twice.

`GET /v1/sessions` serves the History section in Settings. It returns strict content-free catalog metadata: session/provider identity, timestamps, last sequence, active thread generation/context epoch and Reset boundary, a durable outstanding-work flag, and an optional sanitized deletion summary. It contains no backend thread ID, provider frame, transcript, credential, task payload, or raw deletion error. The desktop lists the sessions of the owner's computers. A deletion of everything from there covers the sessions of every device, and the question says so.

The desktop never performs local concealment as deletion. It previews the server-derived coupled scope, confirms the exact session/thread counts, submits the durable command, and removes the row only after backend absence and local finalization. Failed or indeterminate operations keep the session visible with an exact same-actor retry action. The catalog projects only whether lifecycle-changing work is outstanding; this content-free flag disables Reset, delete-one, and delete-all before a destructive transaction begins, while ledger enforcement remains authoritative against races.

If a parent task becomes terminal after its originating realtime call expires, the implemented ledger core may materialize one V1 `compile`, `search`, or `research` candidate from that delegation's authoritative operator-authored terminal event. Creation requires the exact voice-session/delegation/task/terminal-sequence tuple, the still-current thread generation/context epoch, an `eligible` callback, and an explicit expired-call assertion. A completed outcome uses its normalized user-facing summary; failed and cancelled outcomes discard their payload text and use fixed content-free messages. The strict record contains only the internal identities, outcome class, terminal kind, bounded information capped at 2,048 UTF-8 bytes, exact byte count, and content-free presentation state. Empty or oversized completion summaries, non-operator events, unknown/raw fields, and coordinator child reports cannot enter the candidate. No migration infers historical candidates.

The candidate is hidden by default. The daemon and the Android bridge can ask only for the newest hidden candidate in the selected session's current thread generation/context epoch. The ledger atomically claims `hidden → explicitly_retrieved` and enqueues the normalized materialization to the authenticated owner in one transaction. The client persists the stable delivery ID before rendering and acknowledges only after local application. If transport or either process fails first, the same unacknowledged delivery ID is rebound to that same stable desktop client or enrolled Android device under the replacement connection epoch. It is never recreated. Android/OpenAI may present an explicitly recovered materialization through standard Realtime conversation events only after local acknowledgement; a separate delivery-ID set prevents duplicate speech while leaving an acknowledgement failure retryable. The product surface rejects stale connections, another session/owner/device, and any pre-Reset candidate even though the lower-level exact-identity core primitive retains historical candidates for audit and controlled internal use. Once a candidate exists, the original provider callback can no longer be claimed or rediscovered, without rewriting the terminal task or delegation.

The private Android coding acceptance closes the foreground OpenAI vertical against that contract. A read-only emulator replaces an otherwise silent microphone WAV with one synthesized bounded instruction, requires a new Realtime speech turn and exactly one authoritative OpenCode task, uses the existing correlated approval path, backgrounds the app while the approved task settles, and resumes the exact voice session under a new connection epoch. The result remains silent until explicit recovery, is acknowledged and spoken once on the resumed call with both the changed artifact and targeted test named, then unblocks a Reset that verifies an empty next generation. The gate retains only closed-vocabulary stages, event kinds, counts, and booleans and removes every resource it owns.

Automatic re-entry uses the same current voice-session, connection, thread-generation, and context-epoch fence. The daemon can mark a claimed normalized delivery with `presentation: "automatic_reentry"`; desktop and Android persist it once, label it as a continuation, and feed only the bounded information into the already-active provider path. Vague/none, unlinked, cross-session, duplicate, stale, Reset, and reconnect cases remain hidden and available only through explicit retrieval. No realtime model or generic classifier has been granted relevance authority.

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

The daemon now freezes this bounded reader output after each eligible durable event and enqueues it for exactly one authenticated owning control connection. Desktop and Android use the same provider-neutral path, and both clients render only the newest content-free marker as local work status before acknowledging `local_client`. This is silent UI state by default: it does not enter either speech path, and provider-call correlation plus terminal function-call output continue through the existing delegation callback path rather than entering the projection.

### Authenticated owning-client delivery

The shared delivery prerequisite is implemented as a separate durable V1 ledger and authenticated control-WebSocket contract. It accepts only two established bounded payload schemas: a `voice_update_batch` or a normalized `late_outcome`. It is not an event authority, provider transport, presentation policy, semantic relevance evaluator, or UI feature.

Every enqueue, read, and acknowledgement is fenced by the authenticated recipient ID, current session owner, voice-session ID, active thread generation, context epoch, and connection epoch. Android recipient identity is derived from the owning enrolled device; desktop identity is the stable authenticated control client ID. The daemon derives recipient and owner when enqueueing and rejects caller-provided socket identities that do not match the authenticated connection. A delivery ID is idempotent only for the byte-equivalent payload and fence; reuse with another identity or payload fails closed.

Delivery cursors are monotonic within one recipient/session/connection tuple. At most 32 records may remain unacknowledged for that tuple, and one read returns at most 16 in strict cursor order. A cumulative acknowledgement cannot advance beyond an allocated cursor. It persists a receipt tagged literally `local_client`, marks only those local delivery records acknowledged, and says nothing about provider admission, semantic relevance, UI rendering, context injection, notification, or speech.

A new control connection receives a new epoch and a new cursor space. Records and receipts from an earlier connection remain durable for audit/idempotency but are fenced from reads and acknowledgements on the replacement connection. Voice work status regenerates the newest retained projection from the authoritative ledger under that same new epoch. A claimed but unacknowledged late-result delivery is the deliberate exception: it is rebound with its stable delivery ID only when recipient, owner, session, thread generation, and context epoch all still match. Clients issue fenced reads and acknowledge only after local application. Reset and cross-session identities cannot restore an old work projection or result.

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

## Watched T3 threads

`T3ThreadWatcher` looks at each watched thread every five seconds and only ever reads. The table `t3_watches` keeps the watches over a restart, each with what its last look saw. That state is written only once everything that the look had to tell is recorded, so what happens while the daemon is down is told once, afterwards. The table came without a new ledger version, and an older daemon leaves it alone.

A watch ends when its thread has moved to another machine, was archived or is gone, and the owner is told so. One that was made for the next result also ends with the next run. While T3 or the machine of a thread cannot be reached, the watch stays: the failure is reported once, and the list says since when. A run that ends and is followed by another one between two looks is not told.

The owner starts and stops a watch by asking for it, typed on any device or on a call. `list_t3_threads`, `watch_t3_thread` and `stop_watching_t3_thread` are offered as the reminder changes are: not to callers, on the phone line, to a public persona or in work that no word of the owner started. They only read in T3 Code. The list has the 50 newest threads of T3 Code on the daemon's computer and says if there are more, and T3 itself searches the titles.

`watch_t3_thread` looks at the thread first. It starts no watch if nothing runs there, or if the thread moved, was archived, is gone or cannot be reached, and its result says which. What the thread waits for at that moment is in the result and is not told again. A new watch ends with the next run, unless the owner wants it to go on. The end of a job from `delegate_coding` is told nowhere else, so a watch on its thread tells nothing twice.

Each event of a watched thread keeps the full IDs of its thread and run in `watch_events.event_json`, as `$.thread.threadId` and `$.thread.runId`, whether it was said on a call or went to the inbox. `coding_worker_jobs.thread_id` has the same thread ID, so whatever else tells of the end of such a job can see that a watch has told it. `$.thread.runId` is `none` if T3 named no run.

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
| `201` with `duplicate: false` | Stop. The daemon recorded a delivery decision. A nudge remains unread until a call has said it.                                         |
| `200` with `duplicate: true`  | Stop. The daemon already recorded the ID or combined the alert with another for the same source and `subjectId` in the last 60 seconds. |
| `503`                         | Retry later. Another daemon may still be classifying the event, the ledger may be busy or the pending queue may be full.                |
| `400`                         | Check the input. If the ID is pending with different content, retry the original event unchanged. A new occurrence needs a new ID.      |
| `403`                         | Check admin access. Connector events also require a verified read-only background lane.                                                 |

Rules run first. Unmatched T3 events of kind `waiting_approval`, `waiting_question`, `completed`, `failed`, `stopped`, `moved`, `archived` or `deleted` request a nudge locally. T3 events of these kinds are never combined with another alert. On a call, an update that waits for a pause is replaced by a newer one about the same thread. Open requests each keep their place, and one that was answered meanwhile is not told. A T3 nudge that no call has said goes to the phone inbox as a job result once no call of the owner is up, and alerts their devices from there. An item for a request in a watched thread is marked as acted on once the request is answered. Other unmatched events can send their source, kind, title and summary to OpenAI Decisions. A failed request falls back to a badge. An uncertain verdict stays silent.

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
