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
\*   Send            operator.dispatch begins, only after that claim has committed
\*                   and the thread is bound, and only while no Cancel has ended
\*                   the task (runtime.ts dispatchPending, canStillSend checked
\*                   right before it). The same step moves the operator slot to
\*                   sending (operator-slot.ts beginSend). The prompt is then on
\*                   its way to T3.
\*   PromptLands     T3 takes the prompt and starts its run, refuses it, or it
\*                   is lost before T3 sees it. This is T3's step, not
\*                   overseerd's, so a crash does not stop it.
\*   SendAnswered    operator.dispatch returns. Its answer says what T3 did, or
\*                   is ambiguous, which may come before the prompt landed.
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
\*   CancelWait      a TaskCancel that reaches a claim whose prompt is on its way
\*                   (the slot is sending) is recorded on the task (cancelledBy)
\*                   and waits for the send's answer. Nothing is sent meanwhile.
\*   Abort           dispatchControl (controlTask) sends the Cancel's interrupt
\*                   (runtime.ts interrupt), only once the send's answer is
\*                   recorded and the task is active or indeterminate, and for an
\*                   ambiguous send only once ReconcileSend placed the prompt. It
\*                   resolves the thread first, so the thread is bound. The slot
\*                   moves to aborting.
\*   InterruptLands  T3 receives the interrupt: it stops the run, or finds none
\*                   and answers no_active_run, which the adapter reports as
\*                   accepted. T3's step; a crash does not stop it.
\*   AbortAnswered   the interrupt's answer: accepted records cancelled through
\*                   appendTaskEvent; a refused connection means it never
\*                   arrives; an ambiguous answer leaves the task live and the
\*                   interrupt unresolved, held by the slot
\*   ReconcileSend   a Cancel of a task whose send this process saw answered
\*                   ambiguously first asks T3 again under the prompt's request
\*                   id (runtime.ts reconcileSend). T3 deduplicates, so a prompt
\*                   still on its way or lost lands now, and one T3 refused ends
\*                   the task cancelled with no interrupt.
\*   ReconcileAbort  once its task ended, an unresolved interrupt is asked again
\*                   under its request id (runtime.ts reconcileAborts). T3
\*                   deduplicates, so it lands now if it had not; the slot is
\*                   free only after that.
\*   Complete        the run finishes on its own and the task completes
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
\* InterruptOvertakesSend models a Cancel that interrupts while the prompt is
\* still on its way: T3 finds no run, the task is recorded cancelled, and the
\* prompt starts a run nobody tracks.
\* SkipSendReconcile models a Cancel that interrupts after an ambiguous send
\* without asking T3 where the prompt is: the same untracked run.
\* ForgetUnresolvedAbort models a slot that lets go of an interrupt T3 answered
\* ambiguously: the task ends, the slot is free, and the interrupt is still on
\* its way to the thread the next task will use.
\* A prompt or an interrupt on its way when overseerd dies lands before it
\* starts again (Recover waits for them): restarting takes far longer than T3
\* takes to act on a request it already has. Nothing durable holds the slot
\* for them.
\* Reset needs the row ended first, so a send that waits for a live row cannot
\* reach a superseded thread either.

EXTENDS Integers

CONSTANTS Broken, SendBeforeBind, NoRecheck, RequeueAfterSend, CancelLost,
          InterruptOvertakesSend, SkipSendReconcile, ForgetUnresolvedAbort

VARIABLES
  row,            \* absent | queued | pending | dispatching | active | indeterminate | failed |
                  \* cancelled | completed
  pc,             \* idle | claimed | sending | sent   (process-local; a crash clears it)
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
  cancelling,     \* the process is between that receipt and applying it (a crash clears it)
  prompt,         \* T3's side of the prompt: none | transit | landed | refused | lost
  run,            \* the thread's run for this task: none | running | stopped | done
  interrupt,      \* T3's side of the interrupt: none | transit | landed
  unresolved,     \* the slot holds an interrupt T3 answered ambiguously (a crash clears it)
  waiting,        \* a Cancel waits for the send's answer (cancelledBy; a crash clears it)
  doubt           \* this process saw the send answered ambiguously and has not
                  \* asked T3 where the prompt is (a crash clears it)

vars == <<row, pc, outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend,
          held, available, tried, cancelReq, cancelling, prompt, run, interrupt, unresolved,
          waiting, doubt>>
others == <<held, available, tried, cancelReq, cancelling>>
cancels == <<cancelReq, cancelling>>
slot == <<prompt, run, interrupt, unresolved, waiting, doubt>>

Live == {"dispatching", "active", "indeterminate"}

\* No claim is in progress and no interrupt is held (operator-slot.ts claim).
SlotOpen ==
  /\ ~needsRecovery
  /\ pc = "idle"
  /\ ~aborting
  /\ ~unresolved

\* Nothing holds the operator, so a next task may be claimed and sent to the thread.
SlotFree == SlotOpen /\ row \notin Live \cup {"pending"}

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
  /\ prompt = "none"
  /\ run = "none"
  /\ interrupt = "none"
  /\ unresolved = FALSE
  /\ waiting = FALSE
  /\ doubt = FALSE

Commit ==
  /\ ~needsRecovery
  /\ pc = "idle"
  /\ row = "absent"
  /\ row' = "pending"
  /\ UNCHANGED <<pc, outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED slot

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
  /\ UNCHANGED slot

GoDown ==
  /\ available
  /\ available' = FALSE
  /\ UNCHANGED <<row, pc, outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED <<held, tried>>
  /\ UNCHANGED cancels
  /\ UNCHANGED slot

ComeBack ==
  /\ ~available
  /\ available' = TRUE
  /\ UNCHANGED <<row, pc, outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED <<held, tried>>
  /\ UNCHANGED cancels
  /\ UNCHANGED slot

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
  /\ UNCHANGED slot

\* The slot's claim refuses a task while an interrupt it still holds may reach the
\* thread.
Claim ==
  /\ SlotOpen
  /\ row = "pending"
  /\ row' = "dispatching"
  /\ pc' = "claimed"
  /\ UNCHANGED <<outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED slot

\* A held row is claimed only once T3 answered the probe; it may stop answering
\* right after.
ClaimQueued ==
  /\ SlotOpen
  /\ row = "queued"
  /\ available
  /\ row' = "dispatching"
  /\ pc' = "claimed"
  /\ UNCHANGED <<outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED slot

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
  /\ UNCHANGED slot

\* The claim is checked again right before the send, since resolving the thread
\* waits on T3. sent stays bounded so a second handoff is visible and the check
\* still ends.
Send ==
  /\ pc = "claimed"
  /\ bound \/ SendBeforeBind
  /\ NoRecheck \/ row = "dispatching"
  /\ sent < 2
  /\ prompt # "transit"
  /\ lateSend' = (lateSend \/ asked)
  /\ pc' = "sending"
  /\ prompt' = "transit"
  /\ tried' = TRUE
  /\ UNCHANGED <<row, outcome, sent, admitted, bound, needsRecovery, aborting, asked>>
  /\ UNCHANGED <<held, available>>
  /\ UNCHANGED cancels
  /\ UNCHANGED <<run, interrupt, unresolved, waiting, doubt>>

\* A refused connection proves T3 never received the prompt, so it is lost and
\* does not count as a handoff.
PromptLands ==
  /\ prompt = "transit"
  /\ \/ /\ prompt' = "landed"
        /\ sent' = sent + 1
        /\ admitted' = TRUE
        /\ run' = "running"
     \/ /\ prompt' = "refused"
        /\ sent' = sent + 1
        /\ UNCHANGED <<admitted, run>>
     \/ /\ prompt' = "lost"
        /\ UNCHANGED <<sent, admitted, run>>
  /\ UNCHANGED <<row, pc, outcome, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED <<interrupt, unresolved, waiting, doubt>>

\* An ambiguous answer can come while the prompt is still on its way.
SendAnswered ==
  /\ pc = "sending"
  /\ outcome' \in CASE prompt = "landed" -> {"accepted", "ambiguous"}
                    [] prompt = "refused" -> {"rejected", "ambiguous"}
                    [] prompt = "lost" -> {"unreached", "ambiguous"}
                    [] OTHER -> {"ambiguous"}
  /\ pc' = "sent"
  /\ UNCHANGED <<row, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED slot

NotSent ==
  /\ pc = "claimed"
  /\ row = "dispatching"
  /\ row' = "failed"
  /\ pc' = "idle"
  /\ UNCHANGED <<outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED slot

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
  /\ UNCHANGED slot

CancelApply ==
  /\ cancelling
  /\ row' = "cancelled"
  /\ cancelReq' = FALSE
  /\ cancelling' = FALSE
  /\ UNCHANGED <<pc, outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED <<held, available, tried>>
  /\ UNCHANGED slot

\* A Cancel that reaches the claim while its prompt is on its way waits for the answer.
CancelWait ==
  /\ ~needsRecovery
  /\ pc = "sending"
  /\ row = "dispatching"
  /\ ~waiting
  /\ waiting' = TRUE
  /\ asked' = TRUE
  /\ UNCHANGED <<row, pc, outcome, sent, admitted, bound, needsRecovery, aborting, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED <<prompt, run, interrupt, unresolved, doubt>>

\* A Cancel of an accepted task, or of an indeterminate one whose send began, or the
\* one that waited for its send's answer, interrupts the thread. Only one interrupt
\* is outstanding.
Abort ==
  /\ ~needsRecovery
  /\ bound
  /\ ~aborting
  /\ ~unresolved
  /\ interrupt = "none"
  /\ \/ /\ pc = "idle"
        /\ (row = "active" \/ (row = "indeterminate" /\ tried))
        /\ (~doubt \/ SkipSendReconcile)
     \/ InterruptOvertakesSend /\ pc = "sending" /\ row = "dispatching"
  /\ aborting' = TRUE
  /\ asked' = TRUE
  /\ interrupt' = "transit"
  /\ waiting' = FALSE
  /\ UNCHANGED <<row, pc, outcome, sent, admitted, bound, needsRecovery, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED <<prompt, run, unresolved, doubt>>

\* T3 stops the run, or finds none and answers no_active_run.
InterruptLands ==
  /\ interrupt = "transit"
  /\ interrupt' = "landed"
  /\ run' = IF run = "running" THEN "stopped" ELSE run
  /\ UNCHANGED <<row, pc, outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED <<prompt, unresolved, waiting, doubt>>

\* Accepted (including no_active_run) records the task cancelled. A refused
\* connection means the interrupt never arrives. An ambiguous answer leaves the
\* interrupt unresolved; ForgetUnresolvedAbort lets go of it instead.
AbortAnswered ==
  /\ aborting
  /\ aborting' = FALSE
  /\ \/ /\ interrupt = "landed"
        /\ row' = IF row \in Live THEN "cancelled" ELSE row
        /\ UNCHANGED <<interrupt, unresolved>>
     \/ /\ interrupt = "transit"
        /\ interrupt' = "none"
        /\ UNCHANGED <<row, unresolved>>
     \/ /\ unresolved' = ~ForgetUnresolvedAbort
        /\ UNCHANGED <<row, interrupt>>
  /\ UNCHANGED <<pc, outcome, sent, admitted, bound, needsRecovery, asked, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED <<prompt, run, waiting, doubt>>

\* T3 deduplicates the resend under the prompt's request id: one still on its way
\* or lost lands now, the run that follows is interrupted next, and one T3 refused
\* ends the task. The resend of a lost prompt delivers it after the Cancel; the
\* interrupt that follows stops it (see the skill's Scope).
ReconcileSend ==
  /\ ~needsRecovery
  /\ doubt
  /\ pc = "idle"
  /\ row = "indeterminate"
  /\ ~aborting
  /\ doubt' = FALSE
  /\ asked' = TRUE
  /\ \/ /\ prompt \in {"transit", "lost"}
        /\ prompt' = "landed"
        /\ sent' = sent + 1
        /\ admitted' = TRUE
        /\ run' = "running"
        /\ UNCHANGED row
     \/ /\ prompt = "landed"
        /\ UNCHANGED <<prompt, sent, admitted, run, row>>
     \/ /\ prompt = "refused"
        /\ row' = "cancelled"
        /\ UNCHANGED <<prompt, sent, admitted, run>>
  /\ UNCHANGED <<pc, outcome, bound, needsRecovery, aborting, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED <<interrupt, unresolved, waiting>>

\* Once the task ended, the slot asks T3 again about its unresolved interrupt, which
\* lands now if it had not.
ReconcileAbort ==
  /\ ~needsRecovery
  /\ unresolved
  /\ row \notin Live
  /\ unresolved' = FALSE
  /\ interrupt' = IF interrupt = "transit" THEN "landed" ELSE interrupt
  /\ run' = IF interrupt = "transit" /\ run = "running" THEN "stopped" ELSE run
  /\ UNCHANGED <<row, pc, outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED <<prompt, waiting, doubt>>

\* The run finishes on its own.
Complete ==
  /\ ~needsRecovery
  /\ pc = "idle"
  /\ row = "active"
  /\ run = "running"
  /\ row' = "completed"
  /\ run' = "done"
  /\ UNCHANGED <<pc, outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED <<prompt, interrupt, unresolved, waiting, doubt>>

Skip ==
  /\ ~NoRecheck
  /\ pc = "claimed"
  /\ row # "dispatching"
  /\ pc' = "idle"
  /\ UNCHANGED <<row, outcome, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED slot

RecordLate ==
  /\ pc = "sent"
  /\ row # "dispatching"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<row, sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED slot

RecordAccepted ==
  /\ pc = "sent"
  /\ outcome = "accepted"
  /\ row = "dispatching"
  /\ row' = "active"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ UNCHANGED <<sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED slot

\* This process remembers the ambiguous prompt, so a Cancel asks T3 about it first.
RecordAmbiguous ==
  /\ pc = "sent"
  /\ outcome = "ambiguous"
  /\ row = "dispatching"
  /\ row' = "indeterminate"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ doubt' = TRUE
  /\ UNCHANGED <<sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED <<prompt, run, interrupt, unresolved, waiting>>

\* She was never told the held request started, so a Cancel that waited on its send
\* ends it instead of letting it wait again.
RecordUnreached ==
  /\ pc = "sent"
  /\ outcome = "unreached"
  /\ row = "dispatching"
  /\ row' = IF waiting THEN "cancelled" ELSE IF held THEN "queued" ELSE "failed"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ waiting' = FALSE
  /\ UNCHANGED <<sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED <<prompt, run, interrupt, unresolved, doubt>>

\* T3 did not take it, so a Cancel that waited on the send ends it with no interrupt.
RecordRejected ==
  /\ pc = "sent"
  /\ outcome = "rejected"
  /\ row = "dispatching"
  /\ row' = IF waiting THEN "cancelled" ELSE "failed"
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ waiting' = FALSE
  /\ UNCHANGED <<sent, admitted, bound, needsRecovery, aborting, asked, lateSend>>
  /\ UNCHANGED others
  /\ UNCHANGED <<prompt, run, interrupt, unresolved, doubt>>

\* T3's side (the prompt, its run, an interrupt on its way) survives a crash.
Crash ==
  /\ ~needsRecovery
  /\ needsRecovery' = TRUE
  /\ pc' = "idle"
  /\ outcome' = "none"
  /\ aborting' = FALSE
  /\ cancelling' = FALSE
  /\ unresolved' = FALSE
  /\ waiting' = FALSE
  /\ doubt' = FALSE
  /\ UNCHANGED <<row, sent, admitted, bound, asked, lateSend>>
  /\ UNCHANGED <<held, available, tried, cancelReq>>
  /\ UNCHANGED <<prompt, run, interrupt>>

\* A Cancel acknowledged before the crash ends an unsent row before startup can
\* claim it. A quarantined row keeps the Cancel for the abort path. A prompt or an
\* interrupt on its way lands before the next start.
Recover ==
  /\ needsRecovery
  /\ prompt # "transit"
  /\ interrupt # "transit"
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
  /\ UNCHANGED slot

\* Nothing else runs between a Cancel's receipt and its application, but a crash
\* can, and T3 keeps acting on what it already has.
Next ==
  \/ CancelApply
  \/ Crash
  \/ PromptLands
  \/ InterruptLands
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
        \/ SendAnswered
        \/ NotSent
        \/ RecordAccepted
        \/ RecordAmbiguous
        \/ RecordRejected
        \/ RecordUnreached
        \/ CancelCommit
        \/ CancelWait
        \/ Abort
        \/ AbortAnswered
        \/ ReconcileSend
        \/ ReconcileAbort
        \/ Complete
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

\* A task recorded as ended has no run going on its thread: an interrupt never
\* overtakes the prompt it was meant to stop.
NoUntrackedRun == row \in {"failed", "cancelled", "completed"} => run # "running"

\* While an interrupt may still reach the thread, the slot is held, so it cannot
\* land on the next task's run.
NoInterruptLeak == interrupt = "transit" => ~SlotFree

TypeOk ==
  /\ row \in {"absent", "queued", "pending", "dispatching", "active", "indeterminate", "failed",
             "cancelled", "completed"}
  /\ pc \in {"idle", "claimed", "sending", "sent"}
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
  /\ prompt \in {"none", "transit", "landed", "refused", "lost"}
  /\ run \in {"none", "running", "stopped", "done"}
  /\ interrupt \in {"none", "transit", "landed"}
  /\ unresolved \in BOOLEAN
  /\ waiting \in BOOLEAN
  /\ doubt \in BOOLEAN
=============================================================================
