---------------------------- MODULE TaskDispatch ----------------------------
\* One task dispatch, from the moment Overseer accepts it until the outcome is
\* durable. The question is whether a crash can make the operator run it twice.
\*
\* Each action is one indivisible step of the running code:
\*   Commit          ledger.commitCommand inserts task_dispatches as pending
\*                   (apps/control/src/ledger.ts, TaskSteer branch)
\*   CommitQueued    her yes to holding a request T3 could not take: the same
\*                   insert stores it as queued, outside the one-task slot
\*                   (runtime.ts commitQueued, ledger.ts commitCommand queued)
\*   GoDown, ComeBack T3 Code stops or starts answering, whether or not
\*                   overseerd is running
\*   Bind            ledger.bindOperatorThread records the session's thread for
\*                   its current generation. runtime.ts createThread does this on
\*                   the generation's first use, before anything is sent to it.
\*   Claim           ledger.claimTaskDispatch: pending → dispatching, before
\*                   any external call (ledger.ts claimTaskDispatch,
\*                   runtime.ts dispatchPending)
\*   ClaimQueued     the same claim of a queued row, made only after T3
\*                   answered the probe (runtime.ts drainQueue)
\*   Requeue         dispatchPending could not resolve or create the thread
\*                   because T3 did not answer, so it sent nothing and the
\*                   held row waits again (ledger.ts requeueTaskDispatch)
\*   RecordUnreached the send's connection was refused, so T3 never received
\*                   it (a rejected result with unavailable): a held row waits
\*                   again, or is cancelled if a Cancel reached it meanwhile,
\*                   and any other row fails
\*   Send            operator.dispatch, only after that claim has committed and
\*                   the thread is bound, and only while no Cancel has ended the
\*                   task (runtime.ts dispatchPending, canStillSend checked right
\*                   before it). The same step marks the claim sendStarted.
\*   NotSent         dispatchPending could not resolve or create the thread, so
\*                   it records failed without sending
\*   CancelCommit    ledger.commitCommand stores a TaskCancel's receipt as
\*                   succeeded, for a row no one has claimed, pending or queued,
\*                   or for a claim that has not started its send (sendStarted
\*                   unset). She is told it is cancelled from here on.
\*   CancelApply     dispatchControl then records cancelled without T3, so
\*                   nothing is left to interrupt the next task. It runs in the
\*                   same JavaScript turn as the receipt (service.ts calls
\*                   afterCommit, and the voice path dispatchControl, with no
\*                   await between), so only a crash can fall between the two:
\*                   they are separate SQLite transactions.
\*   Abort           dispatchControl sends the Cancel's abort to the session's
\*                   thread, only once the claim's send has begun or the task
\*                   is active; it resolves the thread first, so the thread is
\*                   bound
\*   AbortAnswered   the abort's answer: accepted records cancelled through
\*                   appendTaskEvent; a refusal or an ambiguous answer leaves the
\*                   task live, as for any task the operator may be running
\*   Skip            dispatchPending finds the task already ended and sends nothing
\*   RecordLate      an answer that arrives after the task ended records nothing
\*   RecordAccepted  transitionTaskDispatch dispatching → active
\*   RecordAmbiguous transitionTaskDispatch dispatching → indeterminate
\*   RecordRejected  appendTaskEvent records failed for a refused dispatch
\*   Crash           the process dies; the row, the binding, the send count,
\*                   and whether the operator already took the work all survive
\*   Recover         ledger.recoverTaskDispatches fails a dispatching row whose
\*                   generation has no thread (nothing was sent), or queues it
\*                   again when it was held, then cancels a pending or queued
\*                   row whose acknowledged Cancel was not applied, and turns
\*                   any other dispatching row into indeterminate. createOperatorRuntime then calls
\*                   dispatchPending only when the row is still pending, and
\*                   a queued row waits for ClaimQueued (runtime.ts, the
\*                   startup gate)
\*
\* Broken models a quarantine that was removed: recovery writes pending again,
\* so the startup gate sends the task a second time.
\* SendBeforeBind models a send that no longer waits for the binding: a crash
\* between the send and the binding leaves a row recovery wrongly fails.
\* NoRecheck models a send that does not look again after resolving the thread:
\* a Cancel that lands meanwhile is overtaken by the work it cancelled.
\* RequeueAfterSend models a held row queued again after its send was answered,
\* refused or ambiguously, so the next claim sends it a second time.
\* CancelLost models a recovery that ignores a Cancel acknowledged before a
\* crash: startup sends the work she was told was cancelled.
\* Reset needs the row ended first, so a send that waits for a live row cannot
\* reach a superseded thread either.

EXTENDS Integers

CONSTANTS Broken, SendBeforeBind, NoRecheck, RequeueAfterSend, CancelLost

VARIABLES
  row,            \* absent | queued | pending | dispatching | active | indeterminate | failed | cancelled
  pc,             \* idle | claimed | sent   (process-local; a crash clears it)
  outcome,        \* none | accepted | ambiguous | rejected | unreached
  sent,           \* how many times operator.dispatch handed this command to T3
  admitted,       \* the operator has taken the work
  bound,          \* the session's current generation has its thread recorded
  needsRecovery,  \* the process is down and the next start must recover first
  aborting,       \* a Cancel's abort was sent to the thread and is unanswered
  asked,          \* a Cancel reached the task
  lateSend,       \* a send started after a Cancel reached the task
  held,           \* she chose to hold the request until T3 answers (queued_at)
  available,      \* T3 Code answers right now
  tried,          \* a send to the thread began (sendStarted), whether or not T3 received it
  cancelReq,      \* a Cancel's succeeded receipt is stored and the row is not yet cancelled
  cancelling      \* the process is between that receipt and applying it (a crash clears it)

vars == <<row, pc, outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend,
          held, available, tried, cancelReq, cancelling>>
others == <<held, available, tried, cancelReq, cancelling>>
cancels == <<cancelReq, cancelling>>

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
  /\ asked = FALSE
  /\ lateSend = FALSE
  /\ held = FALSE
  /\ available \in BOOLEAN
  /\ tried = FALSE
  /\ cancelReq = FALSE
  /\ cancelling = FALSE

Commit ==
  /\ ~needsRecovery
  /\ pc = "idle"
  /\ row = "absent"
  /\ row' = "pending"
  /\ UNCHANGED <<pc, outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others

\* Nothing is stored for the offer itself: only her yes stores the request.
CommitQueued ==
  /\ ~needsRecovery
  /\ pc = "idle"
  /\ row = "absent"
  /\ row' = "queued"
  /\ held' = TRUE
  /\ UNCHANGED <<pc, outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED <<available, tried>>
  /\ UNCHANGED cancels

GoDown ==
  /\ available
  /\ available' = FALSE
  /\ UNCHANGED <<row, pc, outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED <<held, tried>>
  /\ UNCHANGED cancels

ComeBack ==
  /\ ~available
  /\ available' = TRUE
  /\ UNCHANGED <<row, pc, outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED <<held, tried>>
  /\ UNCHANGED cancels

\* The first use of the generation, by this dispatch or anything else, creates the
\* thread, which needs T3 to answer.
Bind ==
  /\ ~needsRecovery
  /\ ~bound
  /\ available
  /\ pc \in {"idle", "claimed"}
  /\ bound' = TRUE
  /\ UNCHANGED <<row, pc, outcome, sent, admitted, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others

Claim ==
  /\ ~needsRecovery
  /\ pc = "idle"
  /\ row = "pending"
  /\ row' = "dispatching"
  /\ pc' = "claimed"
  /\ UNCHANGED <<outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others

\* A held row is claimed only once T3 answered the probe; it may stop answering
\* right after.
ClaimQueued ==
  /\ ~needsRecovery
  /\ pc = "idle"
  /\ row = "queued"
  /\ available
  /\ row' = "dispatching"
  /\ pc' = "claimed"
  /\ UNCHANGED <<outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others

\* The thread could not be resolved because T3 did not answer, so nothing was sent
\* and the held row waits again. RequeueAfterSend also queues it again once its
\* send was refused or left ambiguous.
Requeue ==
  /\ held
  /\ row = "dispatching"
  /\ \/ pc = "claimed" /\ ~available
     \/ RequeueAfterSend /\ pc = "sent" /\ outcome \in {"rejected", "ambiguous"}
  /\ row' = "queued"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others

\* The claim is checked again right before the send, since resolving the thread
\* waits on T3. sent stays bounded so a second handoff is visible and the check
\* still ends. A refused connection proves T3 never received the send, so it
\* does not count as a handoff.
Send ==
  /\ pc = "claimed"
  /\ bound \/ SendBeforeBind
  /\ NoRecheck \/ row = "dispatching"
  /\ sent < 2
  /\ lateSend' = (lateSend \/ asked)
  /\ pc' = "sent"
  /\ \/ /\ outcome' = "accepted"
        /\ sent' = sent + 1
        /\ admitted' = TRUE
     \/ /\ outcome' = "rejected"
        /\ sent' = sent + 1
        /\ UNCHANGED admitted
     \/ /\ outcome' = "ambiguous"
        /\ sent' = sent + 1
        /\ admitted' \in {admitted, TRUE}
     \/ /\ outcome' = "unreached"
        /\ UNCHANGED <<sent, admitted>>
  /\ tried' = TRUE
  /\ UNCHANGED <<row, bound, needsRecovery, aborting, asked>>
  /\ UNCHANGED <<held, available>>
  /\ UNCHANGED cancels

NotSent ==
  /\ pc = "claimed"
  /\ row = "dispatching"
  /\ row' = "failed"
  /\ pc' = "idle"
  /\ UNCHANGED <<outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others

\* The claim may still be resolving or creating the thread; its recheck then sends nothing.
CancelCommit ==
  /\ ~needsRecovery
  /\ ~cancelReq
  /\ \/ row \in {"pending", "queued"}
     \/ pc = "claimed" /\ row = "dispatching"
  /\ cancelReq' = TRUE
  /\ cancelling' = TRUE
  /\ asked' = TRUE
  /\ UNCHANGED <<row, pc, outcome, sent, admitted, bound, needsRecovery, aborting, lateSend>>
  /\ UNCHANGED <<held, available, tried>>

CancelApply ==
  /\ cancelling
  /\ row' = "cancelled"
  /\ cancelReq' = FALSE
  /\ cancelling' = FALSE
  /\ UNCHANGED <<pc, outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED <<held, available, tried>>

\* A Cancel for a claim whose send has begun can reach the thread before or after the send's
\* answer, and a Cancel for an accepted task reaches it while the task is active.
Abort ==
  /\ ~needsRecovery
  /\ bound
  /\ \/ pc = "sent" /\ row = "dispatching"
     \/ row = "active"
  /\ ~aborting
  /\ aborting' = TRUE
  /\ asked' = TRUE
  /\ UNCHANGED <<row, pc, outcome, sent, admitted, bound, needsRecovery, lateSend>>
  /\ UNCHANGED others

AbortAnswered ==
  /\ aborting
  /\ aborting' = FALSE
  /\ row' \in IF row \in {"dispatching", "active"} THEN {"cancelled", row} ELSE {row}
  /\ UNCHANGED <<pc, outcome, sent, admitted, bound, needsRecovery, asked, lateSend>>
  /\ UNCHANGED others

Skip ==
  /\ ~NoRecheck
  /\ pc = "claimed"
  /\ row # "dispatching"
  /\ pc' = "idle"
  /\ UNCHANGED <<row, outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others

RecordLate ==
  /\ pc = "sent"
  /\ row # "dispatching"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<row, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others

RecordAccepted ==
  /\ pc = "sent"
  /\ outcome = "accepted"
  /\ row = "dispatching"
  /\ row' = "active"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others

RecordAmbiguous ==
  /\ pc = "sent"
  /\ outcome = "ambiguous"
  /\ row = "dispatching"
  /\ row' = "indeterminate"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others

\* She was never told the held request started, so a Cancel that reached it
\* while its send was under way ends it instead of letting it wait again.
RecordUnreached ==
  /\ pc = "sent"
  /\ outcome = "unreached"
  /\ row = "dispatching"
  /\ row' = IF ~held THEN "failed" ELSE IF asked THEN "cancelled" ELSE "queued"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others

RecordRejected ==
  /\ pc = "sent"
  /\ outcome = "rejected"
  /\ row = "dispatching"
  /\ row' = "failed"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others

Crash ==
  /\ ~needsRecovery
  /\ needsRecovery' = TRUE
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ aborting' = FALSE
  /\ cancelling' = FALSE
  /\ UNCHANGED <<row, sent, admitted, bound, asked, lateSend>>
  /\ UNCHANGED <<held, available, tried, cancelReq>>

\* A Cancel acknowledged before the crash ends an unsent row before startup can
\* claim it. A quarantined row keeps the Cancel for the abort path.
Recover ==
  /\ needsRecovery
  /\ needsRecovery' = FALSE
  /\ LET recovered == IF row = "dispatching" THEN
                         IF Broken THEN "pending"
                         ELSE IF bound THEN "indeterminate"
                         ELSE IF held THEN "queued" ELSE "failed"
                       ELSE row
     IN row' = IF cancelReq /\ ~CancelLost /\ recovered \in {"pending", "queued"}
                 THEN "cancelled" ELSE recovered
  /\ cancelReq' = FALSE
  /\ UNCHANGED <<pc, outcome, sent, admitted, bound, aborting, asked, lateSend>>
  /\ UNCHANGED <<held, available, tried, cancelling>>

\* Nothing else runs between a Cancel's receipt and its application, but a crash can.
Next ==
  \/ CancelApply
  \/ Crash
  \/ /\ ~cancelling
     /\ \/ Commit
        \/ CommitQueued
        \/ GoDown
        \/ ComeBack
        \/ Bind
        \/ Claim
        \/ ClaimQueued
        \/ Requeue
        \/ Send
        \/ NotSent
        \/ RecordAccepted
        \/ RecordAmbiguous
        \/ RecordRejected
        \/ RecordUnreached
        \/ CancelCommit
        \/ Abort
        \/ AbortAnswered
        \/ Skip
        \/ RecordLate
        \/ Recover

Spec == Init /\ [][Next]_vars

\* The task is handed to the operator at most once.
AtMostOneSend == sent <= 1

\* Work the operator already took was handed off exactly once.
AdmittedOnce == admitted => sent = 1

\* A row that is still only pending has never left the machine.
PendingUnsent == row = "pending" => sent = 0 /\ ~admitted

\* A held row, waiting again or for the first time, has never left the machine.
QueuedUnsent == row = "queued" => sent = 0 /\ ~admitted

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

\* Work is never sent after a Cancel reached the task, so the operator never
\* starts what was cancelled, whatever T3 would answer an interrupt.
NoSendAfterCancel == ~lateSend

\* An interrupt goes only to a thread whose send began, so none is left
\* unanswered for the next task's turn to take. A send T3 never received leaves
\* the thread idle, and T3 answers an interrupt of an idle thread at once.
AbortMeansSent == aborting => tried

TypeOk ==
  /\ row \in {"absent", "queued", "pending", "dispatching", "active", "indeterminate", "failed",
             "cancelled"}
  /\ pc \in {"idle", "claimed", "sent"}
  /\ outcome \in {"none", "accepted", "ambiguous", "rejected", "unreached"}
  /\ sent \in 0..2
  /\ admitted \in BOOLEAN
  /\ bound \in BOOLEAN
  /\ needsRecovery \in BOOLEAN
  /\ aborting \in BOOLEAN
  /\ asked \in BOOLEAN
  /\ lateSend \in BOOLEAN
  /\ held \in BOOLEAN
  /\ available \in BOOLEAN
  /\ tried \in BOOLEAN
  /\ cancelReq \in BOOLEAN
  /\ cancelling \in BOOLEAN
=============================================================================
