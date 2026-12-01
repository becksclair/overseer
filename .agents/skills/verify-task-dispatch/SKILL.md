---
name: verify-task-dispatch
description: "Prove a task is handed to the operator at most once, including across a crash after the claim is saved. Use when changing task dispatch, claimTaskDispatch, recoverTaskDispatches, transitionTaskDispatch, appendTaskEvent, dispatchPending, dispatchControl, canStillSend, bindOperatorThread, createThread, or the startup gate in apps/control."
---

# Verify task dispatch

A task is handed to the operator at most once. A crash after that handoff has been claimed, and before the outcome is recorded, leaves the task indeterminate and does not hand it off again. The one exception is a claim on a session whose operator thread was never created: the thread is recorded before anything is sent to it, so that claim was never sent, and recovery fails it as not sent. A claim is also never sent after a Cancel reached it, so Reset cannot leave it a superseded thread to reach. A Cancel that reaches a claim before its send ends the task without T3, and only work whose send has begun is interrupted, so no unanswered interrupt is left to stop the next task.

If the check is wrong, the operator runs the same request twice, or runs work that was cancelled: files, messages, or shell commands happen that should not.

The question is whether a crash can fall between the durable claim and the external send. That is an ordering question, so the exhaustive check is a TLA+ model run by TLC 1.7.4 (the jar pinned in `scripts/verify-task-dispatch.ts`). Nothing in this repo verifies TypeScript itself. The same crash states are then replayed on the real ledger and the real runtime, so a change to those functions fails the command even when the model file was not edited.

## Run

From the repo root:

```sh
bun run verify:task-dispatch
```

Java 21 or newer must be on `PATH`. The first run downloads TLC 1.7.4 into `~/.cache/overseer` and checks its sha256. The command checks five things:

1. `specs/task-dispatch/TaskDispatch.cfg` passes. TLC explores every order of commit, bind, claim, send, not-sent, cancel before the send, abort after it and its answer, record, crash, and recover, for a session that starts with or without its thread.
2. `specs/task-dispatch/TaskDispatchBroken.cfg` fails `AtMostOneSend`. That config is the quarantine removed: recovery writes `pending` again, and startup sends the task a second time. A pass here means the check can no longer see the bug.
3. `specs/task-dispatch/TaskDispatchSendBeforeBind.cfg` fails `FailedMeansNotTaken`. That config sends before the thread is recorded, so a crash between the two leaves a claim that recovery fails although the operator took it. A pass here means the check can no longer see why recovery may fail an unbound claim.
4. `specs/task-dispatch/TaskDispatchNoRecheck.cfg` fails `NoSendAfterCancel`. That config sends without looking again after the thread is resolved, so a Cancel that ended the claim first is overtaken by the work it cancelled. A pass here means the check can no longer see why the send rechecks.
5. The real traces in `scripts/verify-task-dispatch.ts` pass. They use `Ledger` and `createOperatorRuntime`, repeat a pending and an active task with T3 unavailable at startup, and run a pending task, a claimed task, and a pending task with T3 down on a session whose thread was never created. Their operator fails the trace when it is sent a task whose thread the ledger has not recorded.

Read every TLC result with `/statechart`. It states a violation as the shortest path in plain words, and when the check passes it draws how the dispatch moves. Do not copy `/statechart` commands into this skill or into the script; they change between releases.

## What a failure means

Report a product bug when the real traces fail, or when TLC fails on `TaskDispatch.cfg` and the counterexample is a sequence the code can take. Say what happened in the code's words: which row state, whether the operator had already been called, and what the next start did. Do not weaken the property or the model to make it pass, and do not change product code unless the user asks.

A TLC failure on `TaskDispatch.cfg` whose path the code cannot take is a modeling error. Fix the model so each action stays one indivisible step of the functions below, then re-run.

A real-trace failure while TLC still passes means the code no longer matches the model. Treat that as a finding until the user says the new behavior is intended. Only then change the model, and re-run both the sound config and the broken one.

`TaskDispatchBroken.cfg`, `TaskDispatchSendBeforeBind.cfg`, and `TaskDispatchNoRecheck.cfg` must keep failing. If one passes, the guard it removes is no longer what the model checks. Fix the check.

## Coverage

Confirmed at commit `0c0008b9d6ba8020659cb248a0658a56aeeae4dc`. Move that commit forward only after you have confirmed that this model and these traces still describe the code at the new commit.

| Code                                                                 | What the check treats as one step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/control/src/ledger.ts` `commitCommand`                         | The TaskSteer branch inserts one `task_dispatches` row as `pending` in the same transaction as the receipt.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `apps/control/src/ledger.ts` `claimTaskDispatch`                     | Updates that row from `pending` to `dispatching` and returns it. No other state can be claimed.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `apps/control/src/runtime.ts` `dispatchPending`                      | Claims first, then resolves the session's thread, then calls `operator.dispatch` once. Accepted records `active`. An ambiguous result records `indeterminate`. A refusal records `failed` through `appendTaskEvent`. A thread it cannot resolve or create records `failed` with no send. A claim that returns null does not send. Right before the send, `canStillSend` checks the claim is still the active task on the session's bound thread, and a task a Cancel ended sends nothing. The same synchronous step marks the claim `sendStarted`. |
| `apps/control/src/runtime.ts` `dispatchControl`                      | A TaskCancel for a `pending` row, or for a `dispatching` claim not yet marked `sendStarted`, records `cancelled` without T3. Only for a claim whose send has begun does it resolve the thread, which binds it, and send the abort. An accepted abort records `cancelled` through `appendTaskEvent`; a refused or ambiguous one leaves the task live. The model is that send plus its answer as two steps.                                                                                                                                          |
| `apps/control/src/runtime.ts` `createThread`                         | The only creator of a session's thread. It records the thread with `ledger.bindOperatorThread` before returning it, so nothing is sent to a generation whose thread is not recorded. A lost bind discards the thread, and so does a bind that throws, as on a ledger shutdown closed. A creation that finishes after shutdown began discards the thread without binding it, since an injected ledger stays open.                                                                                                                                   |
| `apps/control/src/ledger.ts` `bindOperatorThread`                    | Sets the current generation's thread once, and only while the session is not frozen for deletion. Reset is refused while a row is nonterminal, so a row's generation keeps its thread until the row ends.                                                                                                                                                                                                                                                                                                                                          |
| `apps/control/src/ledger.ts` `recoverTaskDispatches`                 | On startup, a `dispatching` row whose generation has no thread becomes `failed` through `appendTaskEvent`, not sent. Every other `dispatching` row becomes `indeterminate`.                                                                                                                                                                                                                                                                                                                                                                        |
| `apps/control/src/runtime.ts` `createOperatorRuntime`                | After recovery, calls `dispatchPending` only when the recovered row is `pending`. When the recovered session has a thread, that call first waits for the thread's subscription, and for T3 if it is unavailable at startup. A session with no thread has no run to replay, so its pending row is dispatched at once.                                                                                                                                                                                                                               |
| `apps/control/src/ledger.ts` index `task_dispatches_one_nonterminal` | A second TaskSteer cannot be stored while one row is `pending`, `dispatching`, `active`, or `indeterminate`. The model is one command because that index permits only one. The real traces try a second insert and require it to fail.                                                                                                                                                                                                                                                                                                             |

## Scope

The model is one command and one operator handoff. `sent` stops at 2 so a second handoff is visible and TLC ends. A pass covers those steps and those bounds, not the whole daemon.

Left out:

- Permission and question actions, and every operator action's own `dispatching` to `indeterminate` quarantine. Cancel appears only as the local cancel of an unsent row and as the abort and its answer.
- Delegation steers and coordinator-report delivery, and the recheck before every send other than `dispatchPending`'s: operator actions (the abort included), steers, coordinator reports, and the send-back. They call the same `canStillSend`, but neither the model nor a test exercises those calls. The send-back also marks `sendStarted`, so a Cancel after it interrupts the thread; nothing exercises that either.
- A thread created and then discarded because the session was deleted or Reset meanwhile. The bind fails, so nothing is recorded and nothing is sent to it.
- The later send-back on an already `active` task (`SEND_BACK` in `runtime.ts`). That is a second prompt on purpose, after the operator has reported a failed or partial turn, and it is a different promise.
- Voice-callback delivery, Reset, and deletion. Reset appears only as the reason `bound` never returns to false while the row is nonterminal. A Reset after a Cancel ended the row is excluded by `NoSendAfterCancel`, since the send needs a live row.
- Two voice sessions. The unique index is what keeps a second nonterminal row from existing; the traces check that refusal, and the model does not contain a second row.
- Killing the process between the awaits inside one live `dispatchPending` call. A crash there and a crash after `claimTaskDispatch` but before `operator.dispatch` leave the same durable row, `dispatching`. The traces open that row and start the real runtime. The model distinguishes whether the operator had already taken the work.
- A live Cancel in the real traces. They replay crash states without a control socket; the Cancel races are `runtime.test.ts` "a task cancelled while its thread is resolved is not sent to it, even after Reset", "a task cancelled while its thread is created is never sent", "a task cancelled while its thread resolves is never sent and leaves no interrupt for the next task, when T3 would answer one %s %s the claim's recheck" (refused or ambiguous before the recheck, ambiguous after it), "a task cancelled while its prompt is being sent is interrupted, and holds the thread", and "a task whose thread is created after shutdown is not sent, even on a ledger left open".
- The settling fence that keeps the next task off the thread until a cancelled turn arrives, and the idle-thread turn of an abort whose task ended first, which must not end the next task. The model has one command, so only "fences a new task until the cancelled OpenCode turn becomes idle", "a task cancelled while its prompt is being sent is interrupted, and holds the thread", and "an idle-thread answer to a Cancel whose task already finished does not end the next task" cover them.

`/maintain-formal-verification-skill` is how to bring this check back in line after a change that did not re-run it.
