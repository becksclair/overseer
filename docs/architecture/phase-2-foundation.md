# Phase 2 control foundation

## Implemented boundary

The first durable control layer consists of three deliberately small units:

- `packages/protocol` owns protocol version 1, runtime validation, and the complete first-slice command/event vocabulary.
- `packages/session-core` owns the pure ordered-event reducer. Replaying the same committed events produces the same state; duplicates are harmless and gaps are rejected.
- `apps/control` owns the SQLite authority, connection epochs, sequence allocation, command receipts, replay, client acknowledgement cursors, and history deletion.

Provider and OpenCode identifiers remain correlation data. They are not sequence numbers, replay cursors, idempotency keys, or database identities.

Task identity is similarly stable. `TaskAccepted` creates a task exactly once; a later acceptance for the same task ID is rejected whether the task is active or terminal. Progress, questions, approvals, artifacts, completion, failure, and cancellation may only reference an existing task, and terminal tasks cannot be mutated.

## Durable transaction contract

For a normal command, `overseerd` validates the envelope, checks the stable `commandId`, verifies the current connection epoch, allocates each per-session sequence, persists the events and content-free outcome, commits, and only then publishes. A retry with the same command body returns the stored outcome without invoking the decision again. Reusing the ID with a different validated body is rejected.

The event ledger is also the finalized dialogue/task timeline for this slice. It accepts only the explicit protocol event allowlist; raw provider frames, audio, interim transcript deltas, hidden reasoning, and consult events never cross the persistence boundary. A rebuildable relational projection can be added later if real query requirements justify it.

Client acknowledgements are durable per `(clientId, sessionId)`, monotonic, and bounded by the session's highest committed sequence. Reconnect replay is an ordered query after the client's highest contiguous sequence.

## Deletion contract

History deletion destroys identity rather than resetting an existing event stream:

- Per-session deletion writes a durable tombstone and content-free deletion outcome, erases content-bearing command envelopes, deletes the session, and cascades its events and client cursors in one transaction.
- Delete-all advances the global history generation, tombstones every existing session, erases command-envelope content, and deletes all sessions in one transaction.
- Deleted session IDs can never be reopened. A continuing UI creates a fresh session with a fresh backend connection, epoch, sequence space, and cursors.
- Minimal command receipts survive deletion. They contain a request hash and content-free outcome, so an exact duplicate remains idempotent without retaining dialogue or task text.
- Tombstone identity is derived from the deletion scope, stable command ID, and target session where applicable. Event IDs remain correlation data and may be reused by distinct commands without colliding in the deletion ledger.

SQLite uses rollback journaling, `synchronous=EXTRA`, foreign keys, secure deletion, a bounded busy timeout, strict tables, and owner-only database permissions. Startup applies forward-only schema migrations through `PRAGMA user_version`.

## Known boundary

SQLite can make local state changes and event publication deterministic, but it cannot provide exactly-once semantics across an external provider side effect and a local commit. The OpenCode adapter must therefore use provider idempotency when available, reconcile by correlation ID, or durably mark an interrupted dispatch as indeterminate. It must never blindly retry a possibly completed external action after restart.

This phase does not yet implement network authentication, pairing, OpenCode dispatch, provider sidebands, or the desktop shell. Those build on this contract rather than changing its authority model.

## Provider completion boundaries

Provider event ordering is not normalized by pretending every stream has one completion signal:

- OpenAI barge-in succeeds only after audio has started, `output_audio_buffer.clear` is acknowledged, and the terminal `response.done` status is `cancelled`. An open peer, data channel, or sideband alone is insufficient evidence.
- Gemini server-content completion applies only to the server-content stream. Input and output transcripts may arrive later. The assembler therefore exposes `serverComplete`, retains the turn across late transcript delivery, and requires the integration to release it only after every expected stream has drained.
