---------------------------- MODULE TaskDispatch ----------------------------
\* One task dispatch, from the moment Overseer accepts it until the outcome is
\* durable. The question is whether a crash can make the operator run it twice.
\*
\* Each action is one indivisible step of the running code:
\*   Commit          ledger.commitCommand inserts task_dispatches as pending
\*                   (apps/control/src/ledger.ts, TaskSteer branch)
\*   Bind            ledger.bindOperatorThread records the session's thread for
\*                   its current generation. runtime.ts createThread does this on
\*                   the generation's first use, before anything is sent to it.
\*   Claim           ledger.claimTaskDispatch: pending → dispatching, before
\*                   any external call (ledger.ts claimTaskDispatch,
\*                   runtime.ts dispatchPending)
\*   Send            operator.dispatch, only after that claim has committed and
\*                   the thread is bound (runtime.ts dispatchPending)
\*   NotSent         dispatchPending could not resolve or create the thread, so
\*                   it records failed without sending
\*   RecordAccepted  transitionTaskDispatch dispatching → active
\*   RecordAmbiguous transitionTaskDispatch dispatching → indeterminate
\*   RecordRejected  appendTaskEvent records failed for a refused dispatch
\*   Crash           the process dies; the row, the binding, the send count,
\*                   and whether the operator already took the work all survive
\*   Recover         ledger.recoverTaskDispatches fails a dispatching row whose
\*                   generation has no thread (nothing was sent) and turns any
\*                   other dispatching row into indeterminate. createOperatorRuntime
\*                   then calls dispatchPending only when the row is still
\*                   pending (runtime.ts, the startup gate)
\*
\* Broken models a quarantine that was removed: recovery writes pending again,
\* so the startup gate sends the task a second time.
\* SendBeforeBind models a send that no longer waits for the binding: a crash
\* between the send and the binding leaves a row recovery wrongly fails.

EXTENDS Integers

CONSTANTS Broken, SendBeforeBind

VARIABLES
  row,            \* absent | pending | dispatching | active | indeterminate | failed
  pc,             \* idle | claimed | sent   (process-local; a crash clears it)
  outcome,        \* none | accepted | ambiguous | rejected
  sent,           \* how many times operator.dispatch was called for this command
  admitted,       \* the operator has taken the work
  bound,          \* the session's current generation has its thread recorded
  needsRecovery   \* the process is down and the next start must recover first

vars == <<row, pc, outcome, sent, admitted, bound, needsRecovery>>

\* A session may already have its thread, or get it on this task's dispatch.
\* Reset is refused while the row is nonterminal, so bound never goes back.
Init ==
  /\ row = "absent"
  /\ pc = "idle"
  /\ outcome = "none"
  /\ sent = 0
  /\ admitted = FALSE
  /\ bound \in BOOLEAN
  /\ needsRecovery = FALSE

Commit ==
  /\ ~needsRecovery
  /\ pc = "idle"
  /\ row = "absent"
  /\ row' = "pending"
  /\ UNCHANGED <<pc, outcome, sent, admitted, bound, needsRecovery>>

\* The first use of the generation, by this dispatch or anything else, creates the thread.
Bind ==
  /\ ~needsRecovery
  /\ ~bound
  /\ pc \in {"idle", "claimed"}
  /\ bound' = TRUE
  /\ UNCHANGED <<row, pc, outcome, sent, admitted, needsRecovery>>

Claim ==
  /\ ~needsRecovery
  /\ pc = "idle"
  /\ row = "pending"
  /\ row' = "dispatching"
  /\ pc' = "claimed"
  /\ UNCHANGED <<outcome, sent, admitted, bound, needsRecovery>>

\* sent stays bounded so a second handoff is visible and the check still ends.
Send ==
  /\ pc = "claimed"
  /\ bound \/ SendBeforeBind
  /\ sent < 2
  /\ sent' = sent + 1
  /\ pc' = "sent"
  /\ \/ /\ outcome' = "accepted"
        /\ admitted' = TRUE
     \/ /\ outcome' = "rejected"
        /\ UNCHANGED admitted
     \/ /\ outcome' = "ambiguous"
        /\ admitted' \in {admitted, TRUE}
  /\ UNCHANGED <<row, bound, needsRecovery>>

NotSent ==
  /\ pc = "claimed"
  /\ row = "dispatching"
  /\ row' = "failed"
  /\ pc' = "idle"
  /\ UNCHANGED <<outcome, sent, admitted, bound, needsRecovery>>

RecordAccepted ==
  /\ pc = "sent"
  /\ outcome = "accepted"
  /\ row = "dispatching"
  /\ row' = "active"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<sent, admitted, bound, needsRecovery>>

RecordAmbiguous ==
  /\ pc = "sent"
  /\ outcome = "ambiguous"
  /\ row = "dispatching"
  /\ row' = "indeterminate"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<sent, admitted, bound, needsRecovery>>

RecordRejected ==
  /\ pc = "sent"
  /\ outcome = "rejected"
  /\ row = "dispatching"
  /\ row' = "failed"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<sent, admitted, bound, needsRecovery>>

Crash ==
  /\ ~needsRecovery
  /\ needsRecovery' = TRUE
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<row, sent, admitted, bound>>

Recover ==
  /\ needsRecovery
  /\ needsRecovery' = FALSE
  /\ row' = IF row = "dispatching" THEN
              IF Broken THEN "pending"
              ELSE IF bound THEN "indeterminate" ELSE "failed"
            ELSE row
  /\ UNCHANGED <<pc, outcome, sent, admitted, bound>>

Next ==
  \/ Commit
  \/ Bind
  \/ Claim
  \/ Send
  \/ NotSent
  \/ RecordAccepted
  \/ RecordAmbiguous
  \/ RecordRejected
  \/ Crash
  \/ Recover

Spec == Init /\ [][Next]_vars

\* The task is handed to the operator at most once.
AtMostOneSend == sent <= 1

\* Work the operator already took was handed off exactly once.
AdmittedOnce == admitted => sent = 1

\* A row that is still only pending has never left the machine.
PendingUnsent == row = "pending" => sent = 0 /\ ~admitted

\* The in-flight claim is the only time a send can be outstanding.
DispatchingAtMostOne == row = "dispatching" => sent <= 1

\* active is recorded only after the operator accepted the work.
ActiveMeansAdmitted == row = "active" => admitted /\ sent = 1

\* failed is recorded only for work the operator did not take: it refused it,
\* or it was never sent.
FailedMeansNotTaken == row = "failed" => ~admitted

\* Nothing reaches a generation before its thread is recorded, which is what
\* lets recovery fail an unbound claim as never sent.
SentMeansBound == sent > 0 => bound

TypeOk ==
  /\ row \in {"absent", "pending", "dispatching", "active", "indeterminate", "failed"}
  /\ pc \in {"idle", "claimed", "sent"}
  /\ outcome \in {"none", "accepted", "ambiguous", "rejected"}
  /\ sent \in 0..2
  /\ admitted \in BOOLEAN
  /\ bound \in BOOLEAN
  /\ needsRecovery \in BOOLEAN
=============================================================================
