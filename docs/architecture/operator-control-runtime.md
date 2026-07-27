# Operator control runtime

## Implemented vertical boundary

`apps/control` is now a runnable `overseerd` process rather than only a ledger package. It provides:

- `GET /health` for local process supervision;
- an authenticated WebSocket at `/v1/control`;
- desktop/Android session start and ordered resume replay;
- source/owner, session, and connection-epoch fencing;
- commit-before-publication command handling and session-scoped event fanout;
- durable client acknowledgement cursors and explicit history deletion;
- one integrated OpenCode operator task at a time.

The production entrypoint requires `OVERSEER_CONTROL_TOKEN`, reads the existing operator session ID from `.overseer/operator.json`, verifies that the session is rooted in this project and configured for the active `overseer` profile, and never creates a replacement thread. Development currently uses `openai/gpt-5.6-terra` with the `low` variant on the normal tier. `OVERSEER_OPERATOR_PROFILE=release` explicitly selects `openai/gpt-5.6-terra-fast`, `medium`, on priority and requires a matching pinned thread identity.

## Dispatch and recovery contract

A `TaskSteer` is accepted in one SQLite transaction:

1. validate the command and current connection epoch;
2. append `TaskAccepted`;
3. persist the idempotent command receipt;
4. create a `pending` task-dispatch row while claiming the database-enforced global task slot;
5. commit and publish;
6. only then begin the external OpenCode call.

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

Cancellation, approval replies, and question answers use a second durable action outbox. They are committed as `pending`, claimed as `dispatching` before the SDK call, resumed only while provably pending, and quarantined as `indeterminate` after an interrupted attempt. A terminal task event atomically closes any remaining control actions for that task.

OpenCode questions retain the SDK's ordered multi-question structure. `TaskQuestion` carries the request ID and each question's header, prompt, options, multiple-selection flag, and custom-answer flag. The desktop renders an explicit form and submits `QuestionRespond { questionId, answers: string[][] }`; each outer answer entry corresponds to the question at the same index. The voice model can surface that work is waiting, but has no question-response or approval tool and cannot submit on the user's behalf.

### Question-ID authority decision

OpenCode remains authoritative for whether a question ID is outstanding, stale, or already answered. Overseer deliberately does not maintain a second outstanding-question registry: the current authenticated, single-operator topology already fences session and active-task identity, the desktop prevents ordinary duplicate submission, the durable action lane prevents unsafe retry after an indeterminate dispatch, and OpenCode rejects invalid or consumed request IDs. An in-memory allowlist would become incorrect across restart or event-order gaps, while durable local consumption would not close the crash window where OpenCode accepts a reply before Overseer records completion.

Reconsider a durable answered-question projection only when a concrete requirement needs it: multiple answering clients or daemon workers, per-client answering authority, authoritative outstanding/answered state after reconnect, measured stale-reply failures, provider question-status reconciliation, or a locally queryable interaction history. If that happens, prefer an authoritative normalized answered event after observed provider acceptance and derive outstanding/answered/indeterminate state from events plus the existing action ledger; add a separate interaction table only when atomic claims across independent actors are required.

Every OpenCode prompt carries the stable Overseer command ID as a correlation marker. This is forward compatibility for later reconciliation, not evidence that provider-history lookup is currently authoritative.

## Normalization and trust boundary

The adapter subscribes only to the configured operator session and persists:

- bounded tool-state progress;
- allowlisted permission name and patterns;
- allowlisted structured user questions and answer choices;
- finalized assistant text;
- completion, failure, and cancellation.

Interim assistant text, arbitrary permission metadata, SDK envelopes, hidden reasoning, credentials, and raw tool payloads do not enter the ledger. A control client may submit commands only with the source established during its authenticated desktop/Android bootstrap. Steering, cancellation, approval, and question-response commands require a task ID and must match both the session and task identity of the active task.

## Running and validating

```bash
OVERSEER_CONTROL_TOKEN=... bun run --cwd apps/control start
OVERSEER_CONTROL_TOKEN=... bun run spike:control-opencode
bun run spike:opencode-question
```

The retained live validation bound the persisted operator thread and observed, in order:

```text
SessionReady → TaskAccepted → AssistantTurnFinal → TaskCompleted
```

The operator returned exactly `OVERSEER_RUNTIME_READY`. Local coverage also exercises authentication, bad-message rejection, duplicate commands, replay ordering, database-enforced single-task ownership, cross-session cancellation rejection, pending recovery, dispatch quarantine, active-task restoration, and atomic terminal release.

## Desktop integration status

The KDE OpenAI shell now uses this authenticated WebSocket contract from Electron's main process while keeping the control token out of the sandboxed renderer. The shell has also completed the first `codex-voice` synthetic caller/listener smoke scenario: generated speech traverses the real fake-microphone/WebRTC path, Electron output is isolated through a temporary PipeWire sink, and captured agent speech is transcribed back into a semantic assertion.

The first automatic read-only operator delegation now passes through this contract with one correlated accepted task, finalized answer, terminal completion, and transcribed spoken delivery. The harness is the basis for the next bounded scenarios: tool behavior, consult-assisted responses, VAD boundaries, interruption, and barge-in timing without relying on a person speaking each test phrase. Daemon-owned OpenAI signaling and production sideband attachment remain separate integration work.
