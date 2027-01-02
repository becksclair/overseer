# A lane of her own

Design for the rest of stage 3 of [ADR 0005](adr/0005-one-continuous-conversation.md): Kate answers in the chat while a long job runs, and can change model. Built so far are her prompt for what the owner types, and steps 1, 2, 3, 4 and 6 of the [order](#order-each-step-shipping-alone) below: the chat has its own thread and its own model where that model has a usable account, and goes on while a call is up and while a job of a call runs. Without one, or with `OVERSEER_CHAT_LANE=0`, everything runs in `work`, and what is typed during a call waits for the work of that call.

In the whole daemon one foreground task may be unfinished in each lane. One `OperatorSlot` and one event subscription per lane enforce that. So a job left over from a call holds up the next work of a call, and no chat.

## Before she answers

A model judges whether looking further could change the response, even for a detail mentioned in passing. It sees the conversation and the latest words or event. The chat, the owner's messages to her number and work from a call share this check. On a call the voice gateway can already have asked it. Every app event starts the same search directly, without a judgment.

When a search starts, the daemon opens the errand lists and calendars. It requests live appointments from yesterday through the next two weeks. A temporary worker on the subscription Brain route (GPT-6.1 Terra, reasoning off) plans the relevant reads in parallel. It sees the conversation, prior findings and compact tool signatures. Connected apps have one second to supply their read catalogs. A failure names the missing app and reason.

The daemon runs the plan together, reusing any default reads it covers. In conversation only the selected evidence goes to the assistant. App events receive the errand lists and both calendars even if the subscription is unavailable. Every other read needs a selection, including inbox and contact lists that take no arguments. The planner can specify literal matches within a list and reads from that app to open matching records and their attachments by ID. A download link lets the assistant save a file without looking up the tools or opening the mail again. The assistant gets the source, time and arguments, including misses, failures and pending reads. Calendars and errand lists stay whole. Other records share roughly 16,000 characters, with short ones first. A focused passage says what it leaves out and counts as delivered, including on an event. If the planner reopens a cached excerpt or reads that same record again for a new question, she gets the full result. The observation time alone doesn't make a calendar new. The calendar includes pending writes and markers for events she added. She can act on relevant discoveries as on her own reads.

An explorer gives a computer file or note search two seconds. It stops the walk and any PDF reader, labels partial results as incomplete and allows 100 milliseconds for the walker to return them. Her own `find_files` keeps its 25 seconds.

Text overlaps the decision with setup and waits up to three seconds for it. If a search starts in time, she waits for the selected reads to finish, up to five seconds overall. A later positive decision still starts a search. A source that failed or timed out is tried again without holding up another answer for the next minute. A successful response restores the usual wait.

The Brain picks up new results before each model request in the same run, even after the initial prompt. This also covers app events and work handed over from a call. These updates carry their sources and stay with the run. They never interrupt tools, create an owner turn or start a new reply.

The conversation keeps pending and undelivered findings alongside the most recent completed search. The Brain records which facts its thread already has and receives only new evidence in a separate fenced block. Each event has its own prompt. Each finding is marked as received independently, even while another source is still pending. Findings that arrive too late for the event still reach the next regular turn without piling up in later events, judgments or search plans. These observations keep their source labels without counting as tools the request itself used. A reset clears the affected conversation.

On a call the search runs alongside the existing quiet preparation and memory recall. One explorer sweep runs at a time. Only the newest spoken context worth checking waits behind it. The same worker route condenses new results into short dated facts for the voice, grouping simultaneous results without waiting for a slow source. The worker gets what the voice already heard and considers each remark afresh, so one mail can answer two different questions. Only new facts go to the voice. A failed read names the source. If the summary fails, the voice gets source passages directly. Work handed over by the call starts immediately and can reuse the same search. Calls with others retain their existing limits.

## Two lanes

| Lane   | Takes                                                         | Thread                                               |
| ------ | ------------------------------------------------------------- | ---------------------------------------------------- |
| `chat` | What the owner types, also while a call is up                 | A new one, Kate's own                                |
| `work` | Everything else: work from a call, phone errands, Mac control | The session's present one, with its prompt and cache |

Some of what is typed belongs to the work as well: while the owner has handed the Mac over in that session, and a request that comes with a window, a chosen Drive document or a contact, as only `work` can look at those. A session that somebody else called first stays one thread, with the limits of a caller. Where the owner has a chat, a caller is refused and the owner is told.

A lane has one thread per session and one unfinished task. **No thread ever serves two lanes.** Everything below rests on that.

**The lane is settled when the request is committed, and stored with it.** The daemon passes it into `commitCommand`, as it does `needsOwner`. So neither a later call nor a restart changes who answers.

**Both lanes share the session's one count of generations.** Transcripts, plans, capture positions, effort and helper results name a thread by session and generation, so they and the thread ID stay as they are. Only the binding has the lane, with one active row for each. A new thread takes the session's highest generation plus one, and the next context epoch. The binding also names the thread it replaces or began from, since that need not be `generation - 1`.

**Clients know a session by its `work` thread.** There is always one, and Reset, the session list and what is said on a call go by its numbers. The `chat` thread begins with the first typed request, in the same transaction, and starts at the same event as the `work` thread. A Reset ends both, so the generations between two Resets are one conversation. A secret read in any of them withholds all.

**Knowing what the other lane did.** Before each run, a lane gets what happened in the session since its last one, fenced as data with its source labels:

- **What was said,** in the way that it hears of [other devices](source-labels.md#said-on-other-devices): what the other lane was asked and answered, and how a request there ended. What does not fit is named, with its pointer. A session that is withheld, or that somebody else called on, has no pointers, so there the text says that only the owner can see the rest.
- **What its helpers found.** Each result is told once in each lane, with a mark of its own.
- **What became of approvals,** once they are answered. A card that still waits in the other lane is not told.
- **What is open:** requests, helpers, coding jobs and phone errands of both.

The `chat` thread begins with the history of `work`, so none of that is news to it. A request is saved before its prompt is put together, so of two that come in at the same moment, the later one always knows of the other.

**What she can read.** Both lanes draw on the [same owner sources](adr/0005-one-continuous-conversation.md#amended-on-28-december-2026-the-same-reads-for-the-owner). The daemon reads lists from the dashboard and opens a note by path. With a synced folder it can search the vault too. A connected mail plugin can read messages even without a separate mail reader. The built-in Fastmail reader gives subjects and dates and the Gmail reader counts messages in the selected label.

**During a call** both are at it at once: the voice hands its work to `work`, and what is typed is answered in `chat`. The voice is told silently when a typed request comes in, in its words, and when it has ended, with what the chat wrote. She does not read it out. If they come to it, she knows of it and can add what the chat left open: only she knows whether that answers it, and she holds things from the call that the chat does not. The calendar that a device shares with the call is not one of them, because both lanes can read it (`read_call_calendar`). The words of a private one stay out of both notes. If the same message to the same person is asked for in both ways, the check for repeats at the send holds the second one back on a card, also if both began in the same moment. A plugin with full access has no such check, and there it is left to what each side knows.

**A long job of her own.** She hands it to a helper, which already runs outside the slot, and ends her turn. When to do that is her judgment. A message typed while she still works joins that run at its next step, as an addition from a call does today.

## Stopping

**By voice.** The judge of each turn also gets the list of what can be stopped, once that is more than the call's own work: tasks at work or held, typed or not, and helpers still at work after their task ended. It answers which one the owner means: one, all, unclear or nothing on the list. The gateway then sends `cancel_operator_task` with the ID of that job, or once for each. With one job of its own a call stops it as before, without the question. Words that are for nothing on the list stop nothing, unless something is running on the Mac.

If it is unclear, or the judge is not sure enough, nothing is stopped. Only a single job that is the call's own is stopped on less. Kate gets the list and asks, and the judge reads the answer together with her question. After a hang-up nobody can ask, so the owner is told that nothing was done, through `onRequestDropped`. Two things do not wait for an answer: work on the Mac stops at once, and a call that ends is not held up.

**On another device.** The list has the jobs of every session in the owner's conversation, each with its device, and a stop reaches them as an answer to a card does. The daemon checks both sessions again when the stop arrives. A call with somebody else, and a session outside of the conversation, can stop nothing elsewhere. Kate then says that it goes on. She says that a job has stopped only after the daemon has ended it and its helpers. A message that the owner approved is still sent, so if that takes longer than a few seconds she first hears that the stop was asked for, and later that the job has stopped. No result of such a job comes on the call, so she is given this to say, with the name of the job if the call may know it. The daemon takes the same Cancel from an app on another device. The apps have no button for that yet.

**A spoken addition names no job.** What is said to be added goes to the call's own work, or begins new work if there is none. The `work` thread knows what the chat is at, so it can tell when the words were about that.

**A typed one is passed on by the chat.** Each prompt of the `chat` thread lists the owner's other open requests from the list in the ledger (`requests.ts`), each with its ID, how it stands and a question that it waits on. A request whose helper reports that it did not do its job is not done, unless other work began for it after that. A request whose card is still up is listed as waiting, also after a restart, until the owner answers it. If a message is about one of them, she passes it on with `change_request` or stops that request with `stop_request`. Whether it is about that is her judgment. The work gets the owner's message word for word, once, and nothing else of the chat. With it comes what the work has already made for that request and still stands, such as a saved draft, so that it does not make a second one. A task takes such a message if it is work from a call, and as the answer if it waits for one. If its task is over, the message goes to the helper or the coding job that still works on it, as far as this thread can reach that. If a task has not begun, the message is stored with it (`delegation_steers`) and goes with its first prompt, so already its first step goes by it. That happens once, also across a restart, and not at all if the work is stopped before. A private message is not passed on.

**A stop is for one request.** If nothing else rests on its work, it is the owner's Cancel, with the helpers of that work, and the call hears of it. If a helper or a coding job is at another request as well, that goes on: the worker is told which request was called off, with the owner's words, and what it had made for it. While a card of such a helper is up, it is told nothing, because a message would take the card away. The result says what is left, what was already sent or done by the daemon's record, and what could not be stopped. A coding job that T3 Code no longer lets the daemon stop, or that nobody knows to have the message, is reported as just that. A goal is ended with its own tool, and a phone call that is under way goes on.

**Work on another device** is on that list as well, and takes a message in the same way. In the thread of that work, such a message comes beside the prompt and not as its text, so it leaves the thread again if its device is withheld, Reset or deleted. What the work had not been given by then it never gets. Of a device that is withheld, the list says only that something runs there. That can be stopped, but takes no message.

**In the app** Cancel stops the newest task of the session that still runs, and the one before it when pressed again.

**Helpers.** A helper belongs to the task that gave its present instruction, because `send_input` reuses it, and a Cancel stops only those of its task, and none of the other thread. `brain_worker_runs` has that `task_id`, but only for helpers that file results, so the live helper keeps it too. One whose task has ended is a job of its own. Its ID names the present instruction and not the helper, so a late stop never hits what the helper was given since. A task that only waited for the helper of an earlier one leaves it and its card alone when it is cancelled.

**Nothing new begins after a stop.** From the moment it is accepted, no call of the job or its helpers goes out, whatever its permission. The plugin pool asks for that before it reads what a card is to show, and again right before each request to the plugin goes out, also when that one repeats a request after a sign-in was renewed. It reads the recorded state of the task, so it holds after a restart too. A message that is already on its way finishes, and what became of it is recorded and told. A job that only outlives its call goes on, because hanging up is no stop. Built.

**Other actions are cut off.** An action without a card that had begun may have gone through all the same, so the result of the helper names it and says so, also beside an answer that the helper had filed before. One that was still waiting for its sign-in and never went out is not named. Built.

**The operator can refuse a stop.** Then the job goes on, and its helpers go on with it. While the stop is under way they begin nothing. Built.

**A job asked for while the stopped one is still ending waits for it,** and then begins by itself. After a restart it gets the tools that a job keeps when it outlives its call, as long as the owner who asked still holds the conversation. If they do not, it fails and says why. It also still knows which words of theirs it came from, and that a lasting wish was heard in them. Both are kept with the request (`heard` of `TaskAccepted`), so a correction is judged by their own words after a restart, too. Without them, a change after outside text was read is refused. Built.

**Coding jobs.** A stop also interrupts the coding jobs that worked only for stopped requests, once the operator has accepted it (`isStoppedWithRequest`). Nothing is deleted: the thread in T3 Code stays, with its branch and what was done so far. The owner is told once that the job was stopped and can be taken up again. It goes on if another request that was not stopped has worked with it, or if the owner has written in its thread themselves. If it ends by itself first, that is what is told, also if T3 never confirmed that it had its task. The same goes for such a job if the operator refuses the stop. If T3 cannot be reached, the regular sweep of the coding jobs makes up for it, also after a restart. Each try looks again right before the request goes out, and only for the run that the stop was for: T3 stops whatever runs at that time. Built.

**A stopped coding job can go on.** Kate can write to it again, and it takes up its work in the same thread. While T3 is still stopping it, she is told to wait for that. An instruction that was written before a stop, and still waited for its turn, is not sent afterwards, because it would revive the job. She is told why. If T3 never confirmed the task and the thread has had no run, she is told to start a new job instead. Each stop has an ID of its own (`stop_id`), because T3 carries out a repeated one only once. Built.

**Neither lane may instruct, interrupt or close a helper of the other.** `list_agents` and `read_agent` show them, and every other tool says that they belong to the other thread. Only the owner's Cancel reaches across, from the app, a call or `stop_request`. Built.

## What else depends on the single slot

| Invariant                    | Rested before on                                                 | With two lanes                                                                                                                                                                                                                                                                                                                            |
| ---------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| At most one send per request | The atomic claim. The index only keeps the slot single.          | The claim stays. The index and the check for held rows become one per lane.                                                                                                                                                                                                                                                               |
| A Cancel hits only its task  | The slot holds until an interrupt is answered                    | One slot per lane, found by task ID. Safe because the threads differ.                                                                                                                                                                                                                                                                     |
| Recovery                     | One recovered task, one `settling` row, one subscription         | Each lane recovers alone, in the present order. One that cannot settle blocks only itself.                                                                                                                                                                                                                                                |
| `node_repl`                  | One kernel per session                                           | One kernel per lane, and one for each worker, goal check and phone call. In a shared one, a reset or a time limit would end the work of the others, and a caller would find what the owner left. The variables of the owner's own two are saved after each script in `js-variables`, beside the ledger, and come back into a new process. |
| Mac control                  | `slot.free`, one grant, one spoken run                           | Only `work` can hold the grant, so there is still one driver. Turning it off leaves the chat alone.                                                                                                                                                                                                                                       |
| Approvals                    | The card belongs to the current task of the session              | The card belongs to its task and holds up only that lane, and the card of a message not even that once the request is answered. One is shown at a time, also within a lane: that of another request waits its turn. A helper counts as waiting for approval once its own is up. One approval still covers one exact effect.               |
| Memory and forgetting        | Capture position, withheld state and cuts belong to a generation | Unchanged, as a generation is still one thread. Clearing a source cuts both.                                                                                                                                                                                                                                                              |

## What changes where

- **`ledger.ts`:** `lane` on `task_dispatches`, `operator_thread_bindings` and the settling state, with one index each per lane. One schema step, 90, in `operator-lanes.ts`. Existing rows are `work`. Built.
- **`runtime.ts`:** most of the work. Each request goes to the thread of its lane. The daemon has two of the unchanged `OperatorSlot`. `handleOperatorEvent` finds the lane by thread ID. Queue, recovery and subscription run per lane. Built.
- **`intent.ts` and `index.ts` in `provider-openai`:** the judge's list of jobs, the ID on a stop, and three questions in a request of their own: whether the words stop something, which job, and whether they ask for anything else. A job that is named with certainty stops, whatever else the words are taken for. A stop that does not say which leads to her asking. While only the call's own work can be meant, they are asked only once the turn sounds like a stop, and a stop that is not confirmed is asked about while the work runs on. Words that clearly just tell her to be quiet or to wait a moment, or that are said to somebody else, leave it running without a question. Built. `scripts/which-job-eval.ts` counts how the judge answers them.
- **`brain-subagents.ts`, `node-repl-worker.ts`, `service.ts`:** tool scope by lane, helpers of the other lane to look at, Cancel by task, kernels by lane and cards by task. Built.
- **`brain-operator`:** opens a thread from saved history. Additions to a run also for typed messages.
- **`specs/task-dispatch`:** a second lane in the model, a broken version in which both share a thread, and one in which recovery looks for the other lane's thread. Built.

## Changing model

A thread stays pinned to its model. A change starts a new thread in the same lane:

- **History.** It gets the last compaction summary and, for what came after, the prompts as they were sent and the finished answers. Whole prompts, because they also hold what she was told of helpers, cards and other sessions, and what the thread has is not told again. Tool calls and reasoning stay behind, because another provider cannot read them. A note from the daemon says which calls were made and how they ended, so she does not repeat them. Cutting a withdrawn source already does this.
- **What limits her.** Source labels and the withheld state move along. `untrustedSources` does not: outside text counts only for the request that read it, and none goes on in another thread.
- **What is still open.** The plan, helpers with what she was told of them, coding jobs, answered cards, phone errands, reminders and results for the next call move along. In the old generation she could neither hear of them nor instruct them.

All of it is saved in one transaction with the new binding (`continued-thread.ts`), so after a crash either the old or the new thread is current. Deletion covers both. Turns of the old thread that memory has not saved yet are still saved from there.

**The owner is told to wait** during a call, while a task of the session is unfinished, while a helper is running and while a phone errand is being dialled or is on the line. Those last two act with the permission of the thread that they began in. A model saved in Settings waits for the same things without a word, and then takes over with the next request.

**The chat's own choice in Settings** changes only the `chat` thread. An unfinished request keeps the model and effort it began with, and what was typed behind it begins on the new model, also after a restart. Only the chat's own helpers, waiting cards and phone errands hold its thread. A call and the work in the other lane do not.

**A request from a call runs on the Brain's model in either lane.** The owner's own call to the phone line can use the free chat lane while work for a call on another device holds `work`. The `chat` thread of that session then begins on the Brain's model and effort, or changes to them, and goes back with the next typed request. If something of the chat holds its thread, the request takes the `work` lane and is held up there as usual.

**What it costs.** The new model has nothing cached, so its first request writes the whole history to its cache.

**The binding records why it began:** with the session, a Reset, the owner unlocking a phone call, a move from T3, a model change or the first `chat` thread. Only the last two go on from the conversation before. An unlock counts as a Reset, and so does a reason that was never recorded. If a model change did too, it would forget the conversation and lift a block on memory.

The `chat` thread of an existing session begins in the same way, from its present thread, which goes on beside it. So what is open stays where it is, and the session keeps its **one plan**, which either lane can change, the owner sees and a call is told of. A copy for each would drift apart.

**What only makes sense on a call does not come along.** Work that a call asked for is told how to leave a question about the calendar for the voice to answer. No voice reads what the chat answers, so its first thread begins without that paragraph (`withoutVoiceNotes`). A note that the work left for the voice is no part of its reply there, and the daemon says in its place what was left. The thread for work keeps both. A chat that began before this was built keeps its copy until a Reset or a summary.

## While the owner is away

A long chat costs a full cache write after every break, because Claude keeps what it has cached for five minutes. So the chat is condensed between two sessions, once the owner has really left it (`DEFAULT_AWAY_TIMES` in `compaction.ts`):

| When                              | What happens                                                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 4 minutes after the last request  | A summary is written and saved as a `prepared` record. The thread still has every word.                             |
| The owner is back within the hour | They go on with every word. The summary stays for later, until a newer one replaces it.                             |
| 1 hour after the last message     | The summary takes the place of what it covers. The last 40,000 tokens or so stay as they are.                       |
| The daemon restarts in between    | The record is read again. If the hour is over by the next request, the summary is put in place before that is sent. |

- **The summary goes on from the cached chat.** It is asked for as one more message after the last answer, with the same instructions, tools and effort, so that nearly all of it is read from the cache. The owner never sees the message or its answer, and neither gets into the thread. Nothing is prepared after a request that another model took over from Claude, that brought files, or that did not end with an answer.
- **Every summary for later is saved,** also one that was written because the chat came near its size limit. So a restart loses neither.
- **Only at rest.** Nothing is prepared or put in place while a call is up or its last words are still being saved, or while something of the chat is under way or waits for the owner: a job, a helper, a question or a card (`isThreadAtRest` in `runtime.ts`). A coding job without a confirmed end does not count, because nobody would ever say that it is over.
- **Only if it is worth it.** It has to save 50,000 tokens or more, with the summary as it was really written.
- **Nothing is lost if it fails.** A new message ends the writing. So does a stop of the daemon. A summary that was cut off, is empty or calls a tool is not kept. The thread then stays as it was, and the usual limits still apply to it.
- **The usual limits** condense a chat that grows too long without a break, and one long job. For Claude that is at 700,000 tokens, with a summary written ahead at 630,000 (`CLAUDE_COMPACTION_CONFIG`), and for every other model at 400,000 and 360,000, or less if its window is smaller. If another model answers in Claude's place, its own limits hold.
- **A withdrawal** takes a summary with it if that was written with what is taken back. A summary from the owner's absence was written with the newest words too, which it does not cover. So its record says how far it had read (`readThrough`), also once it is in use, and a summary that goes on from it keeps that.
- **A Reset** closes the threads, and only the thread that the owner types in now is ever condensed. So nothing of the old conversation is sent again.

The words themselves stay on record. The handle beside the summary opens them ([source-labels.md](source-labels.md)).

## Order, each step shipping alone

1. **Lanes in the data, one slot in use.** Built. Nothing visible changes. _Tests:_ migration with a row in every state, `verify:task-dispatch` with two lanes, all present tests unchanged.
2. **Start a thread from saved history,** used for changing model. Built, for the `work` thread, which has every request until step 3. The Brain model saved in Settings takes over the `work` thread of each session in the owner's conversation before its next request or call. `PATCH /v1/sessions/<id>/operator-model` changes one session, until its next work if Settings names another model. _Tests:_ names, plans and open loops survive. A finished action is not repeated. A kept-out source stays out, and a web page read before still blocks `node_repl`. A helper's result arrives once. A stop before and after the change, which is one commit.
3. **The `chat` thread, still one task at a time.** Built. _Tests:_ something agreed on a call is known in text and the other way round. Each thing is told once, also after a stop at any commit. Still open: in rehearsal calls, work is no worse without the typed history in its thread.
4. **Both lanes at once.** Built. _Tests:_ a typed question is answered while a job from a call runs. A Cancel, crash, lost connection or waiting approval in one lane leaves the other and its helpers alone. The owner stops either job or both by voice, and an unclear stop leads to a question. Mac control turned off during a chat. A reused helper stops with its present task only.
5. **Joining a run, and handing over.** _Tests:_ a second question during her own long job. A helper that finishes after a restart is reported once.
6. **The model for the chat:** Claude Sonnet 5.6 at medium effort, set apart from the work's model ([ADR 0002](adr/0002-model-routing-and-fail-closed-auth.md)). Built. The environment gives the starting value and the owner's choice in Settings wins. The lane is on when the chosen or the starting model has a usable account, and `OVERSEER_CHAT_LANE=0` switches it off. `scripts/chat-model-lab.ts` tries the model against a stand-in.

## Waits for "one chat on every device"

- One `chat` thread for the whole main conversation instead of one per session. Until then sessions wait for each other within a lane, as now.
- Typing on one device while another holds the work. Cards already come to whichever device the owner uses ([ADR 0005](adr/0005-one-continuous-conversation.md), section 6).
- Removing Reset. Until then it clears both lanes.
- Telling her a helper's result without a new message.
