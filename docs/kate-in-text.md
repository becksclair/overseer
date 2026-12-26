# A lane of her own

Design for the rest of stage 3 of [ADR 0005](adr/0005-one-continuous-conversation.md): Kate answers in the chat while a long job runs, and can change model. Built so far is her prompt for what the owner types outside a call, and steps 1 and 2 of the [order](#order-each-step-shipping-alone) below: the ledger knows both lanes, and everything still runs in `work`. A session can go on with another model.

Today one foreground task may be unfinished in the whole daemon. One `OperatorSlot` and one event subscription enforce that. Typed requests and work from a call share the session's one Brain thread. So a job left over from a call holds up every chat.

## Two lanes

| Lane   | Takes                                                         | Thread                                               |
| ------ | ------------------------------------------------------------- | ---------------------------------------------------- |
| `chat` | What the owner types outside a call                           | A new one, Kate's own                                |
| `work` | Everything else: work from a call, phone errands, Mac control | The session's present one, with its prompt and cache |

A lane has one thread per session and one unfinished task. **No thread ever serves two lanes.** Everything below rests on that.

**The lane is settled when the request is committed, and stored with it.** `isOwnerChat` gives the rule, but today it looks at the call that is up when the request is sent, which only memory knows. The daemon will pass the lane into `commitCommand`, as it does `needsOwner`. Then neither a later call nor a restart changes who answers.

**Both lanes share the session's one count of generations.** Transcripts, plans, capture positions, effort and helper results name a thread by session and generation, so they and the thread ID stay as they are. Only the binding has the lane, with one active row for each. A new thread takes the session's highest generation plus one, and the next context epoch. The binding also names the thread it replaces or began from, since that need not be `generation - 1`.

**Clients know a session by its `work` thread.** There is always one, and Reset, the session list and what is said on a call go by its numbers. The `chat` thread begins with the first typed request, in the same transaction, and starts at the same event as the `work` thread. A Reset ends both, so the generations between two Resets are one conversation. A secret read in any of them withholds all.

**Knowing what the other lane did.** What was said in other sessions and on calls already reaches a typed request this way, and so does why an earlier typed one failed: see [Said on other devices](source-labels.md#said-on-other-devices). Before each run, a lane gets what happened in the session since its last one: what was said, finished or is still running. It is fenced as data with its source labels, and recent calls come word for word. What does not fit is named, with its pointer.

**A long job of her own.** She hands it to a helper, which already runs outside the slot, and ends her turn. When to do that is her judgment. A message typed while she still works joins that run at its next step, as an addition from a call does today.

## Stopping

**By voice.** Today a judge reads each turn and sees one `activeTask`. On "cancel" the gateway stops whatever runs in the session, naming no task. With two lanes the judge gets every running job with its ID: tasks, typed or not, and helpers still at work after their task ended. If several run, it also answers which one the owner means: one, all or unclear. The gateway then sends `cancel_operator_task` with that ID, or once for each job. An addition finds its job the same way.

If it is unclear, nothing is stopped or added to. Kate gets the list and asks, and the judge reads the answer together with her question. After a hang-up nobody can ask, so the owner is told that nothing was done, through `onRequestDropped`.

**Helpers.** Today a Cancel stops every running helper of the session. A helper belongs to the task that gave its present instruction, because `send_input` reuses it, and a Cancel stops only those of its task. `brain_worker_runs` has that `task_id`, but only for helpers that file results, so the live helper keeps it too. One whose task has ended is a job of its own, stopped by its own ID.

**Neither lane may instruct, interrupt or close a helper of the other.** `send_input` and `close_agent` already refuse one of another generation. She sees it among the running jobs, and only the owner's Cancel reaches across.

## What else depends on the single slot

| Invariant                    | Rests today on                                                           | With two lanes                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| At most one send per request | The atomic claim. The index only keeps the slot single.                  | The claim stays. The index and the check for held rows become one per lane.                                                     |
| A Cancel hits only its task  | The slot holds until an interrupt is answered                            | One slot per lane, found by task ID. Safe because the threads differ.                                                           |
| Recovery                     | One recovered task, one `settling` row, one subscription                 | Each lane recovers alone, in the present order. One that cannot settle blocks only itself.                                      |
| `node_repl`                  | One kernel per session. The check for untrusted data looks at the thread | One kernel per lane. In a shared one, `work` could use what `chat` had read from outside unnoticed, and a reset would end both. |
| Mac control                  | `slot.free`, one grant, one spoken run                                   | Only `work` can hold the grant, so there is still one driver. Turning it off leaves the chat alone.                             |
| Approvals                    | The card belongs to the current task of the session                      | The card belongs to its task and holds up only that lane. One is shown at a time. One approval still covers one exact effect.   |
| Memory and forgetting        | Capture position, withheld state and cuts belong to a generation         | Unchanged, as a generation is still one thread. A secret read in either one withholds the session. Clearing a source cuts both. |

## What changes where

- **`ledger.ts`:** `lane` on `task_dispatches`, `operator_thread_bindings` and the settling state, with one index each per lane. One schema step, 90, in `operator-lanes.ts`. Existing rows are `work`. Built.
- **`runtime.ts`:** most of the work. The daemon makes two of the unchanged `OperatorSlot`. `handleOperatorEvent` finds the lane by thread ID. Queue, recovery and subscription run per lane.
- **`intent.ts` and `index.ts` in `provider-openai`:** the judge's list of jobs and its question which one is meant, and the ID on a stop or addition.
- **`brain-subagents.ts`, `node-repl-worker.ts`, `service.ts`:** Cancel by task, kernels by lane, tool scope and cards by task.
- **`brain-operator`:** opens a thread from saved history. Additions to a run also for typed messages.
- **`specs/task-dispatch`:** a second lane in the model, a broken version in which both share a thread, and one in which recovery looks for the other lane's thread. Built.

## Changing model

A thread stays pinned to its model. A change starts a new thread in the same lane:

- **History.** It gets the last compaction summary and, for what came after, the prompts as they were sent and the finished answers. Whole prompts, because they also hold what she was told of helpers, cards and other sessions, and what the thread has is not told again. Tool calls and reasoning stay behind, because another provider cannot read them. A note from the daemon says which calls were made and how they ended, so she does not repeat them. Cutting a withdrawn source already does this.
- **What limits her.** Source labels, the withheld state and `untrustedSources` move along. The last is worked out from recorded tool results, which the new thread lacks, so `node_repl` and standing instructions would open up again. It is saved with the first record, as a cut already does.
- **What is still open.** The plan, helpers with what she was told of them, coding jobs, answered cards, phone errands, reminders and results for the next call move along. In the old generation she could neither hear of them nor instruct them.

All of it is saved in one transaction with the new binding (`continued-thread.ts`), so after a crash either the old or the new thread is current. Deletion covers both. Turns of the old thread that memory has not saved yet are still saved from there.

**The owner is told to wait** during a call, while a task of the session is unfinished, while a helper is running and while a phone errand is being dialled or is on the line. Those last two act with the permission of the thread that they began in.

**What it costs.** The new model has nothing cached, so its first request writes the whole history to its cache.

**The binding records why it began:** with the session, a Reset, the owner unlocking a phone call, a move from T3, a model change or the first `chat` thread. Only the last two go on from the conversation before. An unlock counts as a Reset, and so does a reason that was never recorded. If a model change did too, it would forget the conversation and lift a block on memory.

The `chat` thread of an existing session begins in the same way, from its present thread.

## Order, each step shipping alone

1. **Lanes in the data, one slot in use.** Built. Nothing visible changes. _Tests:_ migration with a row in every state, `verify:task-dispatch` with two lanes, all present tests unchanged.
2. **Start a thread from saved history,** used for changing model. Built, for the `work` thread, which has every request until step 3. The apps cannot choose a model for an existing session yet, only `PATCH /v1/sessions/<id>/operator-model` can. _Tests:_ names, plans and open loops survive. A finished action is not repeated. A kept-out source stays out, and a web page read before still blocks `node_repl`. A helper's result arrives once. A stop before and after the change, which is one commit.
3. **The `chat` thread, still one task at a time.** _Tests:_ something agreed on a call is known in text and the other way round. In rehearsal calls, work is no worse without the typed history in its thread.
4. **Both lanes at once.** _Tests:_ a typed question is answered while a job from a call runs. A Cancel, crash, lost connection or waiting approval in one lane leaves the other and its helpers alone. The owner stops either job or both by voice, and an unclear stop leads to a question. Mac control turned off during a chat.
5. **Joining a run, and handing over.** _Tests:_ a second question during her own long job. A reused helper stops with its present task only. One that finishes after a restart is reported once.
6. **The model for the chat:** Claude Sonnet 5.6 at medium effort, set apart from the work's model ([ADR 0002](adr/0002-model-routing-and-fail-closed-auth.md)). The setting exists and step 3 puts it to use. The lane is off until `OVERSEER_CHAT_LANE=1`, and stays off without a usable Anthropic key, so a release can ship without it. `scripts/chat-model-lab.ts` tries the model against a stand-in.

## Waits for "one chat on every device"

- One `chat` thread for the whole main conversation instead of one per session. Until then sessions wait for each other within a lane, as now.
- Typing on one device while another holds the work. Cards already come to whichever device the owner uses ([ADR 0005](adr/0005-one-continuous-conversation.md), section 6).
- Removing Reset. Until then it clears both lanes.
- Telling her a helper's result without a new message.
