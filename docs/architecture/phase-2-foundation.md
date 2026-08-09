# Phase 2 control foundation

## Implemented boundary

The durable control layer began as three units and retains those ownership boundaries as they have grown:

- `packages/protocol` owns protocol version 1, runtime validation, and the complete first-slice command/event vocabulary.
- `packages/session-core` owns the pure ordered-event reducer. Replaying the same committed events produces the same state; duplicates are harmless and gaps are rejected.
- `apps/control` owns the SQLite authority, connection epochs, sequence allocation, command receipts, replay, client acknowledgement cursors, and history deletion.

Provider and OpenCode identifiers remain correlation data. They are not sequence numbers, replay cursors, idempotency keys, or database identities.

Task identity is similarly stable. `TaskAccepted` creates a task exactly once; a later acceptance for the same task ID is rejected whether the task is active or terminal. Progress, questions, approvals, artifacts, completion, failure, and cancellation may only reference an existing task, and terminal tasks cannot be mutated.

## Durable transaction contract

For a normal command, `overseerd` validates the envelope, checks the stable `commandId`, verifies the current connection epoch, allocates each per-session sequence, persists the events and content-free outcome, commits, and only then publishes. A retry with the same command body returns the stored outcome without invoking the decision again. Reusing the ID with a different validated body is rejected.

The event ledger is also the finalized dialogue/task timeline. It accepts only the explicit protocol event allowlist; raw provider frames, audio, interim transcript deltas, and hidden reasoning never cross the persistence boundary. The reserved `consult` source remains rejected by the ledger as defense for a possible future protocol extension, but no consult runtime or second session exists in the first vertical. Narrow relational projections now support demonstrated control-path queries. Session-owner lookup and pending-request lookup use bounded SQL in `apps/control/src/ledger-projections.ts`, backed by type/sequence and task-ID expression indexes; neither path reconstructs the full event history in application memory.

Client acknowledgements are durable per `(clientId, sessionId)`, monotonic, and bounded by the session's highest committed sequence. Reconnect replay is an ordered query after the client's highest contiguous sequence.

## Deletion contract

History deletion is a coupled OpenCode/Overseer lifecycle operation, not local concealment:

- The UI requires explicit confirmation and identifies that both Overseer history and every OpenCode thread generation owned by the session will be deleted.
- Deletion is refused while the session owns any active/indeterminate task, child work/report, question, approval, cancellation, or other control action.
- A durable deletion intent freezes resume/new work before the external call. `overseerd` freezes the session's complete current/prior Reset thread-generation target set, deletes every target and verifies each is absent, then atomically writes the local tombstone/content-free outcome, erases content-bearing command envelopes, deletes the session, and cascades events/cursors.
- Backend failure produces visible `failed` state; an interrupted/ambiguous request produces `indeterminate`. The local session/ledger and deletion intent remain recoverable for inspection/retry, and no `HistoryDeleted` success is emitted.
- Confirmation is server-enforced: a short-lived single-use preview token binds the authenticated actor, target session/thread set, and expected session/history generation. Changed targets, stale generations, reused tokens, or client-only confirmation are rejected.
- Each operation has a durable `deletionOperationId`. Pending, confirmed failure, indeterminate external outcome, backend-verified, and finalized states remain distinct across reconnect/restart; delete-all reports deduplicated target, verified, and failed counts without exposing content.
- If backend deletion succeeded but local finalization was interrupted, restart verifies absence and completes the local transaction idempotently. Duplicate commands return the stored pending/failed/terminal outcome rather than repeating an unsafe delete blindly.
- Delete-all deduplicates bound thread IDs, persists the full deletion set, verifies every backend thread deletion, and only then advances the history generation and finalizes local erasure. Partial external success remains visible as an incomplete operation rather than a false all-deleted result.
- Single-session deletion targets every OpenCode thread generation exclusively owned by that session, including historical generations retained after Reset. Backend absence for the complete frozen target set is verified before local finalization.
- Deleted session IDs can never be reopened. A continuing UI creates a fresh session with a fresh backend connection, epoch, sequence space, and cursors.
- A successfully deleted session's recorded bindings and complete backend thread lineage are gone and cannot be rebound.
- Minimal command receipts survive deletion. They contain a request hash and content-free outcome, so an exact duplicate remains idempotent without retaining dialogue or task text.
- Tombstone identity is derived from the deletion scope, stable command ID, and target session where applicable. Event IDs remain correlation data and may be reused by distinct commands without colliding in the deletion ledger.

SQLite uses rollback journaling, `synchronous=EXTRA`, foreign keys, secure deletion, a bounded busy timeout, strict tables, and owner-only database permissions. Startup applies forward-only schema migrations through `PRAGMA user_version`.

## Known boundary

SQLite can make local state changes and event publication deterministic, but it cannot provide exactly-once semantics across an external provider side effect and a local commit. The OpenCode adapter must therefore use provider idempotency when available, reconcile by correlation ID, or durably mark an interrupted dispatch as indeterminate. It must never blindly retry a possibly completed external action after restart.

Network authentication, pairing, OpenCode dispatch, provider sidebands, and the desktop and Android shells now build on this contract without changing its authority model.

## Provider completion boundaries

Provider event ordering is not normalized by pretending every stream has one completion signal:

- OpenAI barge-in succeeds only after audio has started, `output_audio_buffer.clear` is acknowledged, and the terminal `response.done` status is `cancelled`. An open peer, data channel, or sideband alone is insufficient evidence.
- Gemini server-content completion applies only to the server-content stream. Input and output transcripts may arrive later and carry no provider turn identity or transcript-complete marker. The provider transport therefore assigns one caller-supplied local turn at a time and retains it across late transcript delivery. Release is host-driven only after the measured boundary: `turnComplete` plus `generationComplete` or `interrupted`, followed by a 500 ms quiet interval that restarts on later transcript or server-content activity. It never releases from `turnComplete` or a bare timer alone.
- Gemini Live transport sends setup as the first WebSocket message and withholds all application traffic until `setupComplete`. Reconnect is explicit and may use only the newest provider-advertised resumable handle. A socket-accepted application send remains ambiguous until a newer resumable checkpoint arrives; connection loss before that checkpoint fails closed, with no automatic content, tool-response, or audio replay.
- The client-owned Gemini runtime announces a logical call to `overseerd` only after `setupComplete`, forwards only strict normalized operator calls over the existing authenticated control socket, and converts correlated normalized results back into provider tool responses. Safe resumption keeps the logical call ID and advances a monotonic transport generation; connection epoch, selected provider, call ID, generation, and duplicate-call fences are enforced before durable operator work or output. Raw provider frames and media never enter the daemon.
- The KDE host splits the client internally: typed Electron main owns Gemini credentials, provider transport, resumption, checked IPC validation, and normalized control; the sandboxed renderer owns 16 kHz PCM capture, 24 kHz playback, and media lifecycle. Capture IPC, provider/control buffers, and scheduled playback have deterministic bounds and fail closed without audio replay. Generated CommonJS is packaging-only and comes from one shared desktop build graph. The process advertises the custom `Assistant` audio role before Electron loads, but ducking remains a target-system policy contract requiring later live PipeWire/WirePlumber evidence rather than a stock-desktop claim.
