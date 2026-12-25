# A lane of her own

Design for the rest of stage 3 of [ADR 0005](adr/0005-one-continuous-conversation.md): Kate answers in the chat while a long job runs, and can change model. None of it is built. Her identity is: what the owner types outside a call gets Kate's prompt, read again each time, and so does everything sent for that request later, such as a retry. Work from a call keeps the prompt its thread began with.

## Today

One foreground task may be unfinished in the whole daemon. The index `task_dispatches_one_nonterminal`, one `OperatorSlot` and one event subscription enforce that. Each session has one Brain thread, and both typed requests and work from a call run on it. So a job left over from a call holds up the chat, also in another session.

## Two lanes

| Lane   | Takes                                                         | Thread                                               |
| ------ | ------------------------------------------------------------- | ---------------------------------------------------- |
| `chat` | What the owner types outside a call                           | A new one, Kate's own                                |
| `work` | Everything else: work from a call, phone errands, Mac control | The session's present one, with its prompt and cache |

**The lane is settled when the request is committed, and stored with it.** `isOwnerChat` gives the rule, but today it looks at the call that is up when the request is sent, and that is known only in memory. The daemon will pass it into `commitCommand` instead, as it already passes `needsOwner`. Sending, follow-ups and recovery then read the stored lane. So a request typed before a call stays in `chat` even if it is sent during one, and one typed during a call stays in `work` after a restart, when today Kate would retry it.

A lane has one thread per session and one unfinished task. **No thread ever serves two lanes.** Everything below rests on that. Today a thread's ID, its binding and its rows in `brain_transcript_entries` name only session and generation, so two lanes would share a transcript. All three get the lane, and each lane counts its own generations.

**Knowing what the other lane did.** Before each run, a lane gets what happened in the session since its last one: what was said, what was finished, what is still running. It is fenced as data with its source labels, and recent calls come word for word. If something does not fit, she is told so and gets its pointer.

**A long job of her own.** The second lane does not help when she is busy in her own. She hands long work to a subagent, which already runs outside the slot, and ends her turn. A message typed while she still works joins that run at its next step, as an addition from a call does today. When to hand over is her judgment.

## What depends on the single slot

| Invariant                    | Rests today on                                                               | With two lanes                                                                                                                                                                                                                   |
| ---------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| At most one send per request | The atomic claim. The index only keeps the slot single.                      | The claim stays as it is. The index and the check for held rows become one per lane.                                                                                                                                             |
| A Cancel hits only its task  | The slot holds until an interrupt is answered                                | One slot per lane. Safe because the threads differ. A Cancel finds its lane by task ID.                                                                                                                                          |
| Recovery                     | One recovered task, one `settling` row, one subscription                     | Each lane recovers alone, in the present order. A lane that cannot settle blocks only itself.                                                                                                                                    |
| Stopping by voice            | `cancel_operator_task` stops whatever runs in the session, typed or not      | She is told of every running job with its ID, and which one the owner means is her judgment. The tool gets that ID as an argument. Without it while several run, it stops none and returns the list, so she can name one or all. |
| Helpers                      | A Cancel stops every running helper of the session                           | A helper records the task that started it, and a Cancel stops only those. One that outlives its task is a job of its own, with its own ID to stop it by.                                                                         |
| `node_repl`                  | One kernel per session, and the check for untrusted data looks at the thread | One kernel per lane. In a shared one, `work` could use what `chat` had read from outside without the check noticing, and a reset or timeout would end both.                                                                      |
| Mac control                  | `slot.free`, one grant, one spoken run                                       | Only `work` can hold the grant, so there is still one driver. Turning it off ends that run and leaves the chat alone.                                                                                                            |
| Approvals                    | The card belongs to the current task of the session                          | The card belongs to its task and lane. One is shown at a time and the next waits. One approval still covers one exact effect. A card holds up its own lane and no other.                                                         |
| Memory and forgetting        | Capture position, withheld state and cuts belong to a session and generation | They also name the lane. A secret read in either one withholds the session. Clearing a source cuts both threads.                                                                                                                 |

Two lanes could do the same thing twice. Against that she sees what is still running, and each effect keeps its own approval.

## What changes where

- **`ledger.ts`:** `lane` on `task_dispatches`, `operator_thread_bindings`, `brain_transcript_entries` and the settling state. One index per lane. One schema step. Existing rows are `work`.
- **`operator-slot.ts`:** unchanged. The daemon makes two.
- **`runtime.ts`:** most of the work. Every use of `slot` takes the lane of its task, and `handleOperatorEvent` finds it by thread ID. Queue, recovery and subscription run per lane.
- **`brain-subagents.ts`, `node-repl-worker.ts`:** the starting task on each helper, and kernels by lane.
- **`provider-openai`:** the ID on `cancel_operator_task`.
- **`service.ts`:** tool scope and cards by task instead of "the current one".
- **`brain-operator`:** opens a thread from saved history. Additions to a run also for typed messages.
- **`specs/task-dispatch`:** a second lane in the model, and a broken version in which both share a thread.

## Changing model

A thread stays pinned to its model. A change starts the next generation of the `chat` thread:

1. It waits until the lane is idle.
2. The new thread gets the last compaction summary and, for what came after it, the owner's words and the finished answers. Tool calls and reasoning do not carry over, because another provider cannot read them. A note from the daemon says which calls were made and how they ended, so she does not repeat them. Cutting a withdrawn source already writes exactly this. Pointers, source labels and the withheld state move along.
   - **So does what the thread has read from outside** (`untrustedSources`). It is worked out from the recorded tool results, which the new thread does not have. Without it, `node_repl` and standing instructions would open up again. It is saved with the thread's first record, as a cut already does.
   - **So do helpers that are unfinished or whose result she has not heard.** Results are listed by generation, so the old one would keep them. They move to the new generation in the same transaction as below.
3. History, new thread and its place as the current one are saved in one transaction. After a crash either the old or the new one is current. Deletion covers both.

**The generation records why it began:** a Reset, a model change or a move. Today every new generation counts as a Reset, apart from a move from T3. Without the reason, a model change would forget the conversation and lift a block on memory. The first request after a change is not cached.

The `chat` thread of an existing session begins in the same way, from the session's present thread.

## Order

Each step ships alone.

1. **Lanes in the data, one slot in use.** Nothing visible changes. _Tests:_ migration with a row in every state, `verify:task-dispatch` with two lanes, all present tests unchanged.
2. **Start a thread from saved history,** used for changing model. _Tests:_ names, plans and open loops survive. A finished action is not repeated. A kept-out source stays out. A thread that has read a web page still may not use `node_repl` after the change, and a helper's result arrives once. A stop after every commit, as in `interrupted-everywhere.test.ts`.
3. **The `chat` thread, still one task at a time.** What she knows is settled before two things run at once. _Tests:_ something agreed on a call is known in text and the other way round. Rehearsal calls show that work from a call is no worse without the typed history in its thread.
4. **Both lanes at once.** _Tests:_ a typed question is answered while a job from a call runs. A Cancel, crash, lost connection or waiting approval in one lane leaves the other and its helpers alone. The owner stops either job by voice. Mac control turned off during a chat.
5. **Joining a run, and handing over.** _Tests:_ a second question during her own long job. A worker that finishes after a restart is reported once.
6. **The model for the chat,** chosen after the blind comparison.

## Waits for "one chat on every device"

- One `chat` thread for the whole main conversation instead of one per session. Until then sessions wait for each other within a lane, as now.
- Showing a card on whichever device the owner uses, and typing on one device while another holds the work.
- Removing Reset. Until then it clears both lanes of its session.
- Telling her about a worker's result without a new message. Until then she gets it with the next request. A turn that nobody typed belongs with wakes.
