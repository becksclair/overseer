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
\*                   the thread is bound, and only while no abort is unanswered
\*                   and no Cancel has ended the task (runtime.ts dispatchPending,
\*                   canStillSend and abortsInFlight, checked right before it)
\*   NotSent         dispatchPending could not resolve or create the thread, so
\*                   it records failed without sending
\*   CancelPending   a TaskCancel for a row no one has claimed records cancelled
\*                   without T3 (runtime.ts dispatchControl)
\*   Abort           dispatchControl sends the Cancel's abort to the session's
\*                   thread, which it resolves first, so the thread is bound
\*   AbortAnswered   the abort's answer: accepted records cancelled through
\*                   appendTaskEvent, a refusal changes nothing
\*   AwaitAbort      dispatchPending finds an abort already on its way, so it
\*                   waits for the abort's answer instead of sending
\*   CancelUnsent    once that answer is handled, a row the abort did not end is
\*                   recorded cancelled, still unsent
\*   Skip            dispatchPending finds the task already ended and sends nothing
\*   RecordLate      an answer that arrives after the task ended records nothing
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
\* NoRecheck models a send that does not look again after resolving the thread:
\* a Cancel that lands meanwhile is overtaken by the work it cancelled.
\* Reset needs the row ended first, so a send that waits for a live row cannot
\* reach a superseded thread either.

EXTENDS Integers

CONSTANTS Broken, SendBeforeBind, NoRecheck

VARIABLES
  row,            \* absent | pending | dispatching | active | indeterminate | failed | cancelled
  pc,             \* idle | claimed | awaiting | sent   (process-local; a crash clears it)
  outcome,        \* none | accepted | ambiguous | rejected
  sent,           \* how many times operator.dispatch was called for this command
  admitted,       \* the operator has taken the work
  bound,          \* the session's current generation has its thread recorded
  needsRecovery,  \* the process is down and the next start must recover first
  aborting,       \* a Cancel's abort was sent to the thread and is unanswered
  lateSend        \* a send started while an abort was unanswered or after a Cancel ended the task

vars == <<row, pc, outcome, sent, admitted, bound, needsRecovery, aborting, lateSend>>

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
  /\ aborting = FALSE
  /\ lateSend = FALSE

Commit ==
  /\ ~needsRecovery
  /\ pc = "idle"
  /\ row = "absent"
  /\ row' = "pending"
  /\ UNCHANGED <<pc, outcome, sent, admitted, bound, needsRecovery, aborting, lateSend>>

\* The first use of the generation, by this dispatch or anything else, creates the thread.
Bind ==
  /\ ~needsRecovery
  /\ ~bound
  /\ pc \in {"idle", "claimed"}
  /\ bound' = TRUE
  /\ UNCHANGED <<row, pc, outcome, sent, admitted, needsRecovery, aborting, lateSend>>

Claim ==
  /\ ~needsRecovery
  /\ pc = "idle"
  /\ row = "pending"
  /\ row' = "dispatching"
  /\ pc' = "claimed"
  /\ UNCHANGED <<outcome, sent, admitted, bound, needsRecovery, aborting, lateSend>>

\* The claim is checked again right before the send, since resolving the thread
\* waits on T3. sent stays bounded so a second handoff is visible and the check
\* still ends.
Send ==
  /\ pc = "claimed"
  /\ bound \/ SendBeforeBind
  /\ NoRecheck \/ (row = "dispatching" /\ ~aborting)
  /\ sent < 2
  /\ sent' = sent + 1
  /\ lateSend' = (lateSend \/ row # "dispatching" \/ aborting)
  /\ pc' = "sent"
  /\ \/ /\ outcome' = "accepted"
        /\ admitted' = TRUE
     \/ /\ outcome' = "rejected"
        /\ UNCHANGED admitted
     \/ /\ outcome' = "ambiguous"
        /\ admitted' \in {admitted, TRUE}
  /\ UNCHANGED <<row, bound, needsRecovery, aborting>>

NotSent ==
  /\ pc = "claimed"
  /\ row = "dispatching"
  /\ row' = "failed"
  /\ pc' = "idle"
  /\ UNCHANGED <<outcome, sent, admitted, bound, needsRecovery, aborting, lateSend>>

CancelPending ==
  /\ ~needsRecovery
  /\ row = "pending"
  /\ row' = "cancelled"
  /\ UNCHANGED <<pc, outcome, sent, admitted, bound, needsRecovery, aborting, lateSend>>

\* A Cancel for a claimed row can reach the thread before, during, or after the send.
Abort ==
  /\ ~needsRecovery
  /\ bound
  /\ row = "dispatching"
  /\ ~aborting
  /\ aborting' = TRUE
  /\ UNCHANGED <<row, pc, outcome, sent, admitted, bound, needsRecovery, lateSend>>

AbortAnswered ==
  /\ aborting
  /\ aborting' = FALSE
  /\ row' \in IF row \in {"dispatching", "active"} THEN {"cancelled", row} ELSE {row}
  /\ UNCHANGED <<pc, outcome, sent, admitted, bound, needsRecovery, lateSend>>

AwaitAbort ==
  /\ ~NoRecheck
  /\ pc = "claimed"
  /\ row = "dispatching"
  /\ aborting
  /\ pc' = "awaiting"
  /\ UNCHANGED <<row, outcome, sent, admitted, bound, needsRecovery, aborting, lateSend>>

\* An accepted abort has already recorded cancelled; a refused one leaves the row to this step.
CancelUnsent ==
  /\ pc = "awaiting"
  /\ ~aborting
  /\ row' = IF row = "dispatching" THEN "cancelled" ELSE row
  /\ pc' = "idle"
  /\ UNCHANGED <<outcome, sent, admitted, bound, needsRecovery, aborting, lateSend>>

Skip ==
  /\ ~NoRecheck
  /\ pc = "claimed"
  /\ row # "dispatching"
  /\ pc' = "idle"
  /\ UNCHANGED <<row, outcome, sent, admitted, bound, needsRecovery, aborting, lateSend>>

RecordLate ==
  /\ pc = "sent"
  /\ row # "dispatching"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<row, sent, admitted, bound, needsRecovery, aborting, lateSend>>

RecordAccepted ==
  /\ pc = "sent"
  /\ outcome = "accepted"
  /\ row = "dispatching"
  /\ row' = "active"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<sent, admitted, bound, needsRecovery, aborting, lateSend>>

RecordAmbiguous ==
  /\ pc = "sent"
  /\ outcome = "ambiguous"
  /\ row = "dispatching"
  /\ row' = "indeterminate"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<sent, admitted, bound, needsRecovery, aborting, lateSend>>

RecordRejected ==
  /\ pc = "sent"
  /\ outcome = "rejected"
  /\ row = "dispatching"
  /\ row' = "failed"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<sent, admitted, bound, needsRecovery, aborting, lateSend>>

Crash ==
  /\ ~needsRecovery
  /\ needsRecovery' = TRUE
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ aborting' = FALSE
  /\ UNCHANGED <<row, sent, admitted, bound, lateSend>>

Recover ==
  /\ needsRecovery
  /\ needsRecovery' = FALSE
  /\ row' = IF row = "dispatching" THEN
              IF Broken THEN "pending"
              ELSE IF bound THEN "indeterminate" ELSE "failed"
            ELSE row
  /\ UNCHANGED <<pc, outcome, sent, admitted, bound, aborting, lateSend>>

Next ==
  \/ Commit
  \/ Bind
  \/ Claim
  \/ Send
  \/ NotSent
  \/ RecordAccepted
  \/ RecordAmbiguous
  \/ RecordRejected
  \/ CancelPending
  \/ Abort
  \/ AbortAnswered
  \/ AwaitAbort
  \/ CancelUnsent
  \/ Skip
  \/ RecordLate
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

\* Work is never sent while a Cancel's abort is unanswered or after a Cancel
\* ended the task, so the operator never starts what was cancelled. The one
\* exception is an abort answered with a refusal or an ambiguous result before
\* the claim's recheck: the task is still live, so the claim sends it. A claim that finds its abort still
\* unanswered waits, and then ends the task unsent whatever the answer.
NoSendAfterCancel == ~lateSend

TypeOk ==
  /\ row \in {"absent", "pending", "dispatching", "active", "indeterminate", "failed", "cancelled"}
  /\ pc \in {"idle", "claimed", "awaiting", "sent"}
  /\ outcome \in {"none", "accepted", "ambiguous", "rejected"}
  /\ sent \in 0..2
  /\ admitted \in BOOLEAN
  /\ bound \in BOOLEAN
  /\ needsRecovery \in BOOLEAN
  /\ aborting \in BOOLEAN
  /\ lateSend \in BOOLEAN
=============================================================================
