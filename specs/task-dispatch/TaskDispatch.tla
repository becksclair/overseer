---------------------------- MODULE TaskDispatch ----------------------------
\* One task dispatch, from the moment Overseer accepts it until the outcome is
\* durable. The question is whether a crash can make the operator run it twice.
\*
\* Each action is one indivisible step of the running code:
\*   Commit          ledger.commitCommand inserts task_dispatches as pending
\*                   (apps/control/src/ledger.ts, TaskSteer branch)
\*   Claim           ledger.claimTaskDispatch: pending → dispatching, before
\*                   any external call (ledger.ts claimTaskDispatch,
\*                   runtime.ts dispatchPending)
\*   Send            operator.dispatch, only after that claim has committed
\*                   (runtime.ts dispatchPending)
\*   RecordAccepted  transitionTaskDispatch dispatching → active
\*   RecordAmbiguous transitionTaskDispatch dispatching → indeterminate
\*   RecordRejected  appendTaskEvent records failed for a refused dispatch
\*   Crash           the process dies; the row, the send count, and whether the
\*                   operator already took the work all survive
\*   Recover         ledger.recoverTaskDispatches turns dispatching into
\*                   indeterminate, and createOperatorRuntime then calls
\*                   dispatchPending only when the row is still pending
\*                   (runtime.ts, the startup gate)
\*
\* Broken models a quarantine that was removed: recovery writes pending again,
\* so the startup gate sends the task a second time.

EXTENDS Integers

CONSTANT Broken

VARIABLES
  row,            \* absent | pending | dispatching | active | indeterminate | failed
  pc,             \* idle | claimed | sent   (process-local; a crash clears it)
  outcome,        \* none | accepted | ambiguous | rejected
  sent,           \* how many times operator.dispatch was called for this command
  admitted,       \* the operator has taken the work
  needsRecovery   \* the process is down and the next start must recover first

vars == <<row, pc, outcome, sent, admitted, needsRecovery>>

Init ==
  /\ row = "absent"
  /\ pc = "idle"
  /\ outcome = "none"
  /\ sent = 0
  /\ admitted = FALSE
  /\ needsRecovery = FALSE

Commit ==
  /\ ~needsRecovery
  /\ pc = "idle"
  /\ row = "absent"
  /\ row' = "pending"
  /\ UNCHANGED <<pc, outcome, sent, admitted, needsRecovery>>

Claim ==
  /\ ~needsRecovery
  /\ pc = "idle"
  /\ row = "pending"
  /\ row' = "dispatching"
  /\ pc' = "claimed"
  /\ UNCHANGED <<outcome, sent, admitted, needsRecovery>>

\* sent stays bounded so a second handoff is visible and the check still ends.
Send ==
  /\ pc = "claimed"
  /\ sent < 2
  /\ sent' = sent + 1
  /\ pc' = "sent"
  /\ \/ /\ outcome' = "accepted"
        /\ admitted' = TRUE
     \/ /\ outcome' = "rejected"
        /\ UNCHANGED admitted
     \/ /\ outcome' = "ambiguous"
        /\ admitted' \in {admitted, TRUE}
  /\ UNCHANGED <<row, needsRecovery>>

RecordAccepted ==
  /\ pc = "sent"
  /\ outcome = "accepted"
  /\ row = "dispatching"
  /\ row' = "active"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<sent, admitted, needsRecovery>>

RecordAmbiguous ==
  /\ pc = "sent"
  /\ outcome = "ambiguous"
  /\ row = "dispatching"
  /\ row' = "indeterminate"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<sent, admitted, needsRecovery>>

RecordRejected ==
  /\ pc = "sent"
  /\ outcome = "rejected"
  /\ row = "dispatching"
  /\ row' = "failed"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<sent, admitted, needsRecovery>>

Crash ==
  /\ ~needsRecovery
  /\ needsRecovery' = TRUE
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<row, sent, admitted>>

Recover ==
  /\ needsRecovery
  /\ needsRecovery' = FALSE
  /\ row' = IF row = "dispatching" THEN
              IF Broken THEN "pending" ELSE "indeterminate"
            ELSE row
  /\ UNCHANGED <<pc, outcome, sent, admitted>>

Next ==
  \/ Commit
  \/ Claim
  \/ Send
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

\* failed is recorded only when this handoff was refused and not taken.
FailedMeansRefused == row = "failed" => ~admitted /\ sent = 1

TypeOk ==
  /\ row \in {"absent", "pending", "dispatching", "active", "indeterminate", "failed"}
  /\ pc \in {"idle", "claimed", "sent"}
  /\ outcome \in {"none", "accepted", "ambiguous", "rejected"}
  /\ sent \in 0..2
  /\ admitted \in BOOLEAN
  /\ needsRecovery \in BOOLEAN
=============================================================================
