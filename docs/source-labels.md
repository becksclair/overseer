# Source labels

Design for the rest of the Foundation stage of [ADR 0005](adr/0005-one-continuous-conversation.md), section 4.

## The label

`{ kind, ref?, name?, isCarried? }`

- `kind`: `calendar`, `notes`, `whatsapp`, `mail`, `contacts`, `location`, `web`, `files`, `coding`, `memory`, `session` (another session), `phone` (what an errand brought back) or `connector` (any other plugin).
- `ref`: a stable ID, such as a chat or thread. It never leaves the daemon. `name` says whose chat it is. It is outside text, so it is scrubbed and fenced.
- `isCarried`: not read for this turn. An earlier one read it, or it came unasked, as in a briefing. Otherwise "so, one o'clock" a turn after a message would pass as the assistant's own knowledge. One turn later the label still has its name, and after that only its kind.

The code that reads a source attaches the label: the fence name on every tool result gives the kind, and the tool adds the rest. No text is inspected.

**Three states.** What is known of a text is a list of labels, `kept-out` or `unknown`, and the type has no other way to say it. An empty list means that there is no outside source. `kept-out` means that memory must not keep the text. `unknown` means that nobody recorded its sources. Joined with others, `kept-out` wins over `unknown`, and `unknown` over any list. Only a text with a list is kept in memory. `private-memory.ts` holds both decisions: whether a conversation may use memory at all, and whether memory may keep a single turn of it. A conversation that was withheld because a secret was read may still search memory: withholding ends what is saved, and a search saves nothing. A place where labels can be missing, such as an old record, reads them as `unknown`.

**Saved together.** A text and its sources are written in one step, so nobody can read the one without the other. A helper's report is stored with what the helper had read by then and what its instruction drew on. Its status and summary change together with its labels. The line about a helper that filed nothing still repeats the name of its task, so it has the sources of that instruction and of what the helper read. If one of them was not recorded, it is `unknown`. A reply comes back from a restart with the labels it was given with.

**Storage.** `source_labels (session_id, source, labels)` has one row for each task, spoken turn, helper and saved Brain message, and goes with the session. `labels` is JSON: a list or `"kept-out"`. No row means `unknown`. A reply from after a limit of its call is read with what the limit says too (see below). A pointer keeps the union of what it was written from in a new column, written by `settleWork` like `kept_out`, so listing needs no join.

| Carrier            | How labels reach it                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Brain turn         | From tool results and host background, kept in the record, so a restart restores them. A compaction summary keeps those of what it covers. |
| Voice turn         | The connection collects them when a fact reaches the socket. A sender that names none counts as unknown.                                   |
| Recap, owner brief | Union of the turns and tasks they were written from, through `work_sources`.                                                               |
| Hindsight          | Saved with the reply. The record of a stretch of a call has the union of its turns.                                                        |

## Three decisions instead of one

### Memory

A finished reply is saved with its labels, unless its context holds something kept out: secrets, screen or camera, a call with someone else, a public persona, an excluded turn, or an unknown source. A file that the owner attached is not kept out. It has the label `files`. That ends the capture of replies for as long as the context holds it. For a voice call this is the call, so a later call that receives none of it starts clean. For the Brain thread it is until Reset.

**What is said on a call** is saved from the committed turns in the ledger, in stretches. A stretch gives one record with the owner's words and one with the assistant's, each with that speaker's turns in order. So authorship is exact, and a short answer keeps its context. Nothing is left out for its length or because both spoke at once. An interrupted turn is saved with the text that the ledger holds.

- A stretch ends before one speaker's words pass 1,500 bytes, which leaves room in one document for the envelope and the line with the sources. It also ends when the call does, by a hangup, a crash or a lost connection. A single turn that is longer is split like any long reply.
- `hindsight_speech_positions` says for each session how far each speaker is saved. It moves in the same commit as the receipt. The owner's record goes first, so after a crash between the two, the owner's position still marks where the stretch ends. The next start saves the rest and nothing twice.
- Each turn is judged by what the ledger says right before its record is sent. A turn is left out if it is excluded, displayed, tied to a task, `kept-out` or `unknown`. The other turns of the stretch are saved.
- Words that may be about the screen are excluded in the ledger until the judge decides. While a turn is still being judged, no stretch of that call is saved, so that one that turns out to be ordinary is not missed. This also holds for calls that have ended, each until its own last words are judged, whether the app or the provider ended it first. When nothing is open any more, saving starts again without waiting for new words. The request that opens Analysis Mode is excluded once it is recognized, together with what the assistant already answered to it.
- Only a leg of the main conversation is saved like this. The phone line is none, and a session that a phone call used is none any more. Public personas, a withheld conversation and one that is being deleted are dropped as in Brain chat.
- **What a call may still give.** Whatever a call gets, or may have got, leaves a row in `hindsight_call_limits` with the last sequence of the session at that moment. The replies after the earliest row of the call stay out, and after the earliest Reset the owner's words do too. Only a verdict that a turn was not about the screen removes a row, and only the one of that turn.
- So nothing has to be corrected in time, and the order of events cannot matter. A cause never touches the row of another. While a verdict is open, its row counts like any other. If the connection or the daemon goes first, it stays, and the words count as about the screen for whatever takes over.
- The causes are a source that may not be named, when it reaches the context, a Reset, in the same commit, because the call still knows what was cleared, and each turn that may be about the screen, before it is recorded.
- The rows of all connections of a call count together, through the ID they share in `voice_call_usage`. A connection that takes over starts as `kept-out` if there is any. The next call has another ID.
- The label of a reply is not changed either. `recordedSources` reads it as `kept-out`, or as `unknown` after an `unrecorded` limit, if it comes after a limit of its call, for the history of the next call, for recaps and for the transcript that a task gets. An ordinary verdict also writes again the labels of pointers made from replies since that turn.
- **After a Reset**, a later model gets nothing that was cleared. That is everything up to the Reset, and every word of a call that had one, because what was said after it can repeat what was said before. `readCleared` gives both from the same rows. It holds for recaps, start context, pointers, archives, side questions, problem reports, the transcript that a task gets and the judges of job results and WhatsApp replies. The call that goes on keeps what was said in it since the Reset, also after a reconnect or a restart. The turns that its connection keeps in memory for its own judges and for recall are dropped too, and a request that still waits for its delegation is given up, so the next one does not go to it. Pointers from other sessions are still looked up for the call, bound to the new thread.
- Analysis Mode stays on over a Reset, with a new Brain. What it can look up about the call is cleared as at a hangup, an open question gets no answer, and it sees only the subagents of the current thread.
- A call that a Reset overtakes while it connects does not begin. Whether its start is still current is asked right before each offer, with or without a fork, and nothing is awaited in between. It fails like any call that cannot connect, and the next one starts afresh.
- A problem report is checked again before its files are uploaded and before each attempt to launch it. If something in it was cleared meanwhile, it is refused with a message to send it again.
- What was looked up in the background for the conversation goes at the Reset, also a lookup that is still running. That a WhatsApp message is unread, or that something failed, did not come from the conversation and stays.
- A request that is finished after its call hung up belongs to that call. If a Reset came in between, it starts nothing.
- The recap of such a call tells only the work asked for since the Reset, and that part of the call is not shown. No model writes it, so the owner's brief says the same. If the call had ended before the Reset, no recap or brief is begun. A brief that was written or already asked for stays, and only the owner reads it. The session itself keeps every word for the owner.
- A job from before the Reset can end after it. No judge then reads whether the owner already knows the result, so they may be told twice.
- **Calls of other sessions.** A call that is up, in another session or in the same one, may have been told of what is taken back. It cannot unlearn that, so less of what it says is told on. `call_told` keeps, for each call, exactly what the words it was given came from: a recap or another pointer of which it got the words, what was said elsewhere by the numbers of its events, or a session as a whole where nothing says which part. Whoever builds a text returns these things with it. They are written as the text goes out, after every wait and check that could still hold it back, together with what else the text changes about the call, such as a limit or whether the call is private. If one of them can no longer be shown by then, the text is built again. If the write fails, nothing is sent. A name without words, or a stand-in for a hidden reply, is not recorded.
  - What a call is told as it begins is written for each offer, under an ID of its own, and moves to the call once that is accepted. Something that is taken back in between limits the offer, and the limit moves along.
  - Work that a call asked for counts with all that its thread had read when it was done, or when a part of it was told. What the thread reads afterwards does not count.
  - The rows belong to the whole call, over all its connections. They outlast a lost connection and a restart of the daemon, and go when the call hangs up. A call whose end was never recorded, as after a crash, counts as up. A call that had already ended keeps its recap.
  - After a Reset, a deletion or a withheld leg, nothing of such a call is told to a later model, as if it had a Reset itself. After a late verdict, the owner's words stay, and only her replies from where the call was first told are held back. Calls that were told nothing of it are not touched.
- **What stays open.** Such a call in another session keeps its own earlier words in its own side questions and when it reconnects, so they can repeat what was cleared. It takes two calls in two sessions at once, and memory and the recap of that call are limited all the same.
- **Where both apply.** What a Reset cleared is left out first. It has no stand-in, title or source. Kept-out words in what is left are then withheld or replaced as below, and labels come from what remains. A call that had a Reset counts as limited, so its replies since then read as `kept-out`. Work that was given one of them, and a T3 task that such a call asked for, is kept out in turn: a later reader gets its request and title, not what it found. A late result from before the Reset limits no call that comes after it. A request typed while a call is up takes that call's kept-out words along, as a spoken one does, but nothing said on a call that had a Reset.
- **What a later model is told.** Kept-out words do not get into long-term memory, and no later call or task is given them as background: start context, recaps, pointers, archives, history, transcripts and background reports. A spoken reply or a task's words that are `kept-out` may repeat what a camera or a screen showed, so such a reader gets "(This reply is not shown here.)" in their place. A task keeps its request, title and status and no summary. A note that was left for a voice and shown to the owner instead belongs to no task, so a problem report gets none of its words. The new call draws nothing from what it was not given, so one call with the camera does not limit every call after it. A connection that replaces the media of a call goes on with it only if it names the same call, or, naming none, if nobody else took the session meanwhile. Anything else is a new call, with nothing of the one before. A call that goes on keeps what it said, and a request that it made as it ended is answered from its own words, even when the next call is already up. `source-labels.ts` holds the rule (`isHiddenReply`, `isHiddenTask`, and `hiddenReplies` for a whole session at once), and every reader asks it. Words and their labels are read together, right before they are sent. A call reads its start context again right before each offer. A task that waits keeps which turns it takes along and reads them when it is sent, also after a restart. A task that was stored before those turns were kept is sent without its replies. A recap says that part of the call is not shown, and the owner's own history keeps every word.
- **Where the rule stops.** It is not a ban on every model outside the call. A helper that serves this very task or call, writes nothing that a later model reads and keeps nothing may read them: the judge of a job alert, the completeness judge, narration, answer picking and the turn classifier, which also sees a worker's open question. So may the brief on the call card, which only the owner reads and which is written from the whole call. If writing it fails, the card says that it is missing and offers a retry. The partial recap does not stand in for it.
- **Found out late.** A task or reply can turn out to be `kept-out` after a recap was written from its words. No later call gets that recap then, one of the same session included, and its pointer is not listed or opened. An archive that has it is written again without it. A recap whose own label is `kept-out` is held back the same way, as an older one can be that a limit of its call kept out, which none of its turns shows. A recap that holds only the title of such a task stays.
- **What a thread already has** goes too. A recap that is kept out is closed to its own session, so `leg_reads` records a session's reads of its own recaps as well, whether the thread opened one or its prompt listed its title or summary. A line that only names the pointer is no read. An archive counts as changed when it holds back a reply that it showed before, not only when its title, summary or search text changes. A Brain thread is then cut where it first had the words: stored tool results and the handles to them go, with the helpers and coding jobs that it instructed afterwards, and only what was said stays. Nothing withdraws what a thread said or wrote from such words, or what a T3 Code thread was sent. A call that is up and was told such words keeps them, and her replies from there on are kept out as well.
- **A result the owner asked for** is delivered, also into the next call. That call has then heard it, so it is limited by the sources of the task before the text is sent.
- **Helpers.** A filed report follows the rule for tasks: a later call or job reads what was asked and how it ended, and the call that asked for the work also gets what was found. A helper's pointer gives no model the words of kept-out work. A job that asks for a helper with its own tools still gets all of it, and draws on it.
- **Nothing recorded is not kept out.** A reply or task from before sources were recorded, a T3 task from before its sources were, is told as before. A call that starts with one names only the sources it can, and a limit of its own (`unrecorded` in `hindsight_call_limits`) keeps its replies out of memory. Those replies read as `unknown`, so recaps and later calls still have them. A recap written from them stores `unknown`, and a call that hears it is limited the same way: at its start, and from the list of recent pointers, a look-up or a briefing while it is up. That is not a recap with no labels at all, from before there were any, which is told and names nothing. Anything else with nothing recorded that reaches a call after it started, such as what the Brain found in such a recap or an outside pointer from before labels, still limits it like any unnamed source, so recaps of that call leave out her replies from then on.
- **A T3 task** is recorded before the worker is told anything, because it sees no camera or screen and can only repeat what it is told. It is `kept-out` if the call that asks is limited by then, and otherwise has what the turns of that connection drew on, and everything that is sent along with the prompt: the transcript, the background and where the device is. A worker that was told something unrecorded has a task that stays out of memory, whatever is added later. A request that the owner types has no source. An addition by voice and an answer to the worker's question add what the call holds at that time. A Brain task is recorded by what its thread reads, which includes the sources of the transcript sent to it.
- **Archives** store the words, so that a search finds them, and hide them when the archive is read. The pointer's title and summary, which are listed as stored, take nothing that would be hidden.
- **What remains.** A task has the sources of everything its Brain thread had read, so once a thread saw a camera, or held anything whose sources nobody recorded, its later tasks are `kept-out` until Reset, and recaps leave their replies out. Recording for each task only what it read would need two things. The source of each tool result would be noted on the task that ran the tool, apart from what the thread already carried. And a task would have to run where the camera content cannot reach it, in a thread of its own or one whose summary dropped it, since no record can say whether carried text shaped a reply.
- **Also left as it is.** A recap that was written while a turn was still being judged stays partial after an ordinary verdict. A normal hang-up waits for the verdict first.
- **Before more is switched on.** Live forks (`OVERSEER_LIVE_FORKS`, off by default) restore a whole recording, with what a recap leaves out, so a checkpoint has to be checked against the limits and labels of its call when it is stored and when it is chosen. Objectives are switched off, and what a model reads of one is not filtered this way yet ([ADR 0006](adr/0006-persistent-objectives.md#before-it-is-switched-on)).
- `call-memory-rule.test.ts` says the rule once more as a small model, and compares it with what is saved of many calls whose events come in a random order.

**A task from a call** can be in memory twice: as said on the call, and as the request and the finished answer that the Brain saves. That is not avoided. A duplicate is better than a loss.

**Taken back late.** The owner can keep a task out of memory while its messages wait to be saved. Each message that memory may keep names the requests it belongs to, and the current policy is read again right before it is sent. A picture or file shown for a task is always marked as excluded, for itself alone, and so is the note that it could not be shown, so it does not keep the task out of memory or of the owner's own history. What a later call is told or opens, which is pointers, recaps, archives, snapshots and start context, is stricter: there the display hides only itself when every source of the task is named. A task that is `kept-out`, as after a camera or a screen, or whose sources nobody recorded, stays out of it with what it showed. What was said on a call does not name the task that came of it. Keeping that task out later does not take back the spoken words. Excluding the spoken turn itself does. Withdrawing a task stops after one step, so a repetition of a recap of a recap can remain.

**Whose words.** Only what the owner said is saved as theirs. A prompt that the daemon writes itself, such as the one that asks for the rest of an answer, says so, and its answer is saved like any other. What the daemon adds to a request goes in a block of its own. A handed off snapshot shows the owner's screen, so its task is kept out. If the daemon stops before a prompt has reached the thread, the recovery saves the owner's words from its admission, once.

**`node_repl`** stays kept out, because its reach cannot be known. A cell runs in a process of its own. The daemon sends it code and gets text and images back, and never hears of a call that the cell makes. A cell has files, network, child processes and a browser, and what earlier cells left behind is still there. So a result can hold a password or a screenshot without saying so.

**Claims.** Code writes one line in a fixed technical format before the reply. It names the sources and says that what they state is their claim, not a fact about the owner. The author stays the assistant. Recall turns the line back into labels, so a repeated claim stays a claim. It reads only the line that code wrote. Look-alike text in a reply or a message can neither forge nor remove a label. A long text is recalled in parts, and a part could begin with such a text. So one that contains it anywhere gets a line of its own, in every part.

The line keeps what a reply read apart from what the conversation only held:

```text
OVERSEER SOURCES v1 {"read":[{"kind":"whatsapp","name":"Mira"}],"earlier":[{"kind":"notes"}]} What the text takes from "read" is the claim of its source, …
```

If nothing was read for a reply, `read` is empty and the line says so. Otherwise one briefing would mark every later reply as someone's claim, and the line would say little. The recalled text makes the same difference.

**Long replies.** The service cuts a document after 3,000 characters, envelope included, and recall returns the pieces on their own. So a reply with a line is split into documents that stay below 2,800, between lines or sentences where possible, and each has the line. If names make the line longer than 1,000 bytes, the names of earlier sources go first, then all names. The kinds always stay.

### Index

Title and summary show on calls for the owner's own calls whose sources are known, and for `owner_memory` pointers. Everything else stays a handle. The titles have their own budget of 2,400 bytes on top of the one for handles, so they displace none. A title from another session lends its kinds to the call, as carried labels without names or IDs.

The Brain keeps today's handles, byte for byte. Its titles move to stage 3. Today it does legwork for the voice and has handles, peek and search. The index matters to it once it is the main thread, which gets its own shape then. Showing titles now would mean blanking inputs and reasoning run by run after a withdrawal, the piecemeal editing that #612 abandoned because it kept leaking. It would also add approval cards and block `node_repl`.

### Said on other devices

The owner has one conversation, and each session has a Brain thread of its own. Before a typed request the thread is given what was said elsewhere since it was last told (`said-elsewhere.ts`): what was typed in the other legs and her answers, what was said on calls there, and what was said on calls in its own session. It comes as a record with device, date and time. It holds no new request and gives no permission.

- **Read as the request is admitted.** Words, stand-ins and labels are read in one step without waiting, through `readSharedTurns`, which is also behind `readSharedMessages`. So a withheld leg, the phone line, excluded tasks and what a Reset cleared are not in it, and kept-out words have their stand-in. A reply whose sources nobody recorded is named and not repeated, because the thread would then keep nothing more in memory. She can open it, and the text says once what that changes. A session that works on an objective is told nothing and opens no handle.
- **How far a thread was told** is stored with the admission of the prompt that carried the text (`told`), as the parts of each leg that it covers. What is told next is every part that no mark covers. A prompt that is dropped, cut or could not start loses its mark along with the text, so exactly that text comes again, wherever it was. If nothing is new, nothing is added to the request.
- **What is not settled** is listed in the mark, whatever the size of the text: a request without an end, a turn of a call that is kept out, and a spoken reply that is not shown. Once one may be told, it is, however old it is and however much else there is.
- **Taking back.** The words are recorded in `leg_reads` as `said:<session>:<events>`, also those from calls of the thread's own session. A Reset, a deletion or a withheld leg takes back everything from it for the others. A task or turn that is kept out later takes back the texts that held it (`said-reads.ts`), and so does a call that knew what was taken back.
- **Size.** Up to 48,000 bytes are given word for word, newest first. A message over 12,000 bytes is shortened. The text says what was shortened or left out, lists the recaps of the calls in that time, and names a handle, `said_<from>_<to>`, which `peek_context` opens. A handle is a stretch of time, from the first to the last message that was left out, also if a clock went back. A page of 500 events names the handle for the one before it, which also has the event that it goes on from. What may be read is decided when a handle is opened, and only the words that a page shows are recorded.
- **After a summary** the texts that it covers are not told again, and it can leave out any part of them. So one line stands beside it with a handle for all of them (`describeTold`). It is stored with the summary, and goes with it when the thread is cut.
- **What it counts as.** It is `background` for `untrustedSources` only if something in it draws on outside sources, and `transcript` if something in it was spoken. What the owner typed and an answer from no source count as they do in the session where they were said.
- **A call that starts** gets up to 4,000 bytes of what was last typed in the other sessions, read again right before each offer. Its own session and the recaps of other calls come as before. A call that was told something is no fork checkpoint.
- **Not told:** delegated work, which brings the words of its call, and an addition to a task that is running.

### Authority

Unchanged. The checks still see every outside source in the context, also once its text has become a pointer. No label, title or memory satisfies one.

## Titles against withdrawal

Titles go into the voice context, fenced, and are checked again before every send: on an open call, on reconnect and in the startup snapshot. A title of a withdrawn session is never sent again. A call that was shown another session's titles is not kept as a fork checkpoint, since the provider would store them. Forks are opt-in and off by default.

**Limit.** A call can put a title into a request to the Brain. That request is what was said, so it stays after the withdrawal.

A fork takes the provider some time, and a source can be withdrawn meanwhile. So what the call is told is put together again right before it is sent, and also before the ordinary offer that follows a refused fork. It only gets smaller: what is new waits for its usual way.

## Raw outside text

When a request to the Brain begins, the outside tool results of earlier requests become stubs with source, time and a handle. `peek_context` opens the handle from the thread's own local record, so prompt and tool definitions stay the same. It returns the original label and fence, and still counts as outside text for authority. The record behind the stub goes when the thread is cut or the source is withdrawn. Helper reports and other results of the daemon stay. The prompt changes once, from that result on. Threads without outside results are untouched.

A follow-up then costs an extra model step, which is audible on a call. So the text stays until hangup, and in typed chat until the next request. An addition, a retry and a prompt that is sent again after a restart belong to the request they go on with, so they still have it, also in another call. Each run records its request, its call and that it stubs, so a restart builds the same prompt. A run that was cut off changes nothing: the text goes when the next independent request begins. An existing thread changes at its next request.

**The wording was tested.** Real requests to `gpt-6.1-terra`, `claude-sonnet-5-6` and `claude-opus-5-6` accepted threads with signed reasoning and stubs. With the note inside the fence, both Claude models took it after a few turns for all that the call had ever returned, and withdrew answers that were right. The note now stands before the fence and says that the daemon took the text out later. Test a change of this wording with a conversation of several turns.

**Limits.** Only tool results become stubs. Host background inside a prompt stays. A summary may repeat what was still in full when it was written. After a summary, a handle is known only if the summary names it. A Brain run without `peek_context`, such as a helper or a desktop task, changes nothing.

## The memory service

Its development source defines one record with fixed fields and refuses any other: system, original ID, text, scope, owner, author, observer, observed, recipient, session, kind, event time and time kind. Author, observer, observed and recipient must be known household names, so an outside person cannot be named as the source. That is why the label is a line in the text for now.

The source does not contain the `/ext/overseer/v1` extension that Overseer talks to, nor the code that builds the owner card.

Checked on the development bank with `scripts/check-claim-memory.ts` and invented text:

- The service accepts the line, and recall returns the label with every piece of a claim, also of one with about 8,000 characters. Before replies were split, later pieces came back without it.
- What the service derived from the claims named their source in words, as in "The WhatsApp source … claims that …". That is the work of a model, so it is no guarantee. The check prints these texts for a person to read.
- Text in a reply that looks like a label did not become one.

**Open risk:** whether a claim can end up in the owner card. The grant for the development bank may not read the card (403), so nobody has seen that yet.

## Migration

One additive step after the existing backup. Old pointers and recaps stay unknown: `owner_memory` ones behave as today, the rest stay handles. Only old Brain records and helpers whose tool results name their source get labels, read from those records when they are needed. A call does not qualify, because what its voice was told was never recorded. Replies skipped earlier are not saved afterwards.

An answer that was waiting to be saved during the update is saved as a claim of the sources that its thread had read by then. What the old version kept out stays out. Old messages do not name their requests, so those that still wait are dropped if any task of the conversation was excluded since the last Reset. The old version gave every plugin result the same fence name, `portable-mcp`, also that of a camera, so such a result is `unknown`.

Spoken turns are saved from the moment of the update: the position of every session starts at its current end. The queue of the old version is dropped with what still waited in it. The old version did not record what a call had seen. So if one goes on across the update, only the owner's words are saved from it, and nothing if it began before the last Reset. A ledger whose move to the main conversation failed has no positions, and saves no speech until the move succeeds.

Schema 87 adds `call_reads` and an index for the connections of a call, and writes the archives of calls that had a Reset again without what it cleared: the title and summary are stored with the pointer, so leaving words out on reading is not enough. A call that is up across this update has no record of what it was told before, so a Reset elsewhere does not reach it.

Schema 88 writes once more the archives of sessions that hold kept-out words or a limit of a call. One written before those words were labelled can still quote them in its title or summary. What other sessions had opened of a changed one is taken back, also where all that changes is that it holds a reply back, which `conversation_legs.archived_held_back` records from here on. The old version did not record what a session read of its own recaps, so the step searches each session's current Brain thread for where it first had the words of each and records that, for a verdict that comes later. It also takes back what any thread has of a recap that is kept out by then. `call_told` takes the place of `call_reads`. What a call that is up was told by the old version is carried over by session, since nothing says which part it was.

Other recaps and pointers that quote what a Reset cleared stay in an existing ledger, but no model is given them, because their call began before the Reset. One gap stays: a call that began after the Reset may have been told such a recap by the old version and repeated it, in its own recap or in memory. Nothing recorded that, so these are not found.

## Commits

1. Measure listing, automatic peek and end of turn.
2. Label type, table and migration. Labels on Brain records, tools, helpers and pointers.
3. Labels on voice turns, recaps and briefs.
4. Memory: the rule, the claim line, recall.
5. Titles on calls.
6. A check for a development memory bank.
7. Attached files, and what was read apart from what was only held.
8. Long replies in parts that keep their line.
9. Raw outside text.
10. Calls saved in stretches from the ledger.
11. Update the README and this document.
