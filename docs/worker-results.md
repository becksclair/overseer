# Worker results and worker models

A background worker reads the bulky material and returns a short result. Kate keeps the result, uses
it as her answer and goes back to the worker for a detail it left out. Settings decide which model
does which kind of work.

## What Kate receives

A worker files its result with `report_result`. Every path delivers the same line:

```text
[ag_7c1f4e0a52d1] Ochre East hire balance. Answered: Open hire is €301.20 before the bank charge and
€308.20 with it, so it fits the €350 ceiling. Decided by: R212 and R189 net hire less the early
rebate, plus VAT. R135, R185 and R111 completed payments of €450. R220 the €7 charge. The duplicate,
the declined payment and the bond do not count. No open points reported. From ochre-east at
export-2026-12-23. Worker profile: investigator.
```

The synthetic file behind it has 120 records and 18,351 bytes. The line has 448 bytes.

| Outcome     | Set by | Meaning                                                                                                                                                                            |
| ----------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `answered`  | worker | The evidence supports a decision. The deciding records are required.                                                                                                               |
| `empty`     | worker | It looked in the right place and nothing is there.                                                                                                                                 |
| `unknown`   | worker | The evidence does not settle it. What is missing is required.                                                                                                                      |
| `failed`    | code   | The worker broke off. This says nothing about the answer.                                                                                                                          |
| `cancelled` | code   | It was stopped before it had an answer. Actions without a card that it had begun by then are named.                                                                                |
| `unfiled`   | code   | It finished without filing. A tool that waited gets its plain text. In the background Kate is told that it finished and reads the text through the handle, because it can be long. |

That something was not done can be the answer, so a worker files `answered` for it as well. If its job was
to save, send or change something and that has not happened, it says in `undone` what is still to be
done. The line then begins with `Not done:` and not with `Answered:`.

A result filed before a turn breaks off stands. A report may have any length, and nothing is cut.
One that lacks its evidence, or that names another project, is refused with the reason, so the worker
can correct it.

When a worker found nothing, or could not settle it, the line also says which sources answered its
tools, such as `Sources it used: whatsapp-mcp.` That comes from its tool calls and not from its own
account, so Kate can tell a place that was searched from one that was not. A source whose calls were all
refused or failed follows as `Tried without success`, and one where only some did is marked. If one of
them asked for a place that is closed to workers, the line says so. What the
worker used only before its last instruction is named apart: that can be an earlier job, or the same one
if the instruction came in the middle of it. A source that answered then and only failed since is named
as both. The owner's notes are named as notes if the file or folder
it asked for is in the notes folder. A search that starts above that folder counts as files. An answer
names its records instead.

A worker cannot see the owner's screen. A plugin can mark a saved draft as pending without
showing anyone a message. Only a send request can open the message card. The daemon recognises a
saved draft when a write returns `awaiting_confirmation` and the fields the connector's message
review uses to identify it. It numbers those drafts within the live worker. For each one still
pending, the worker, Brain and voice can distinguish a saved draft from an open send card. Of a
saved one they are told where it is, for whom, what it says and that it has not been sent from
here. With only the word that it was saved she described it from memory, and wrongly. Its subject
and text can be anyone's words, so they stand as JSON strings, whole. The app shows the owner
where it is saved, in the language of the call. A failed review, such as a stale digest or a
message too long to display, leaves the draft saved. Declining a request to cancel a draft also
leaves it saved. Once the send or cancellation proceeds, the saved status goes away, even with
full access or if the outcome is unknown.

The owner can send or change a draft in its app, and Overseer hears of that only when it reads the
draft again, which every send does first. If the app says that it was sent, the draft is no longer
told of. If it has another version, its text is told from then on, or none if it cannot be shown. If
the app is still sending it, no longer shows it or does not know what came of an earlier try, it is
told that nobody knows whether the draft still stands and that it may have been sent. The plugin
pool keeps the text, so this also holds for the worker that saved it when another one asks.

A worker that gets further words for its job also gets what it has left in its apps. If its run was
stopped right after a save, it never read the plugin's answer, and it would leave a second draft
beside the first. For each draft that it saved and that still stands, it gets the ID and the call
that takes it back. The plugin pool keeps track of that for all workers, so a draft that another one
has sent is left out, and one whose sending or cancellation had no clear answer is marked. An answer
counts from when its call went out, so a save that is answered late does not bring back a draft that
was sent since. A call that was cut off before the plugin answered is named as well, since it may
have saved a draft.

On a call, each private request comes with the note that a reply saves nothing and that a draft of a
message belongs in the app that would send it. Without that note, the Brain wrote the draft into its
reply, and it was saved nowhere.

The description of `memory_recall` tells her that memory keeps by itself what the owner says. It is
worked out for each request to the model. She does not get it for a conversation or a request that is
kept out of memory, on the phone line, or while the last save is known to have failed.
The note on a call's request points there, because without that it reads as if only a tool could keep a
wish, and the Brain went looking for a note to write instead.

Calls, typed chat and turns she takes to write to the owner all get the same version of a report.
A change in a draft's state changes that version even if the worker has filed nothing new. A
separate update announces a card opening or being answered, including on another device. After
a restart the live draft labels are gone. The record of answered cards remains. Neither a change
of label nor its disappearance makes an already delivered report due again.

When a call needed approval, Overseer's record comes before the worker's account.

```text
[ag_3d0f623c2dbd] Write to Mara. Overseer's own record, not the worker's: on 2026-12-25 18:32 UTC
the owner was shown a card with the message to "Mara" through "mail" and approved it there. The
plugin answered the call. If it says that the message was sent, that means accepted for sending.
That answer does not say whether it arrived or was read. Answered: Sent, word for word. …
```

The record comes from the `owner_card` events of that worker, so it survives a restart. It also says
when the owner declined, did not answer or was never asked, when a message needed no card because they
had asked for exactly it, and when an approved call came to nothing. If the daemon ended during an
approved call, nobody knows whether it went through, and the record says so. The worker itself reads
the same answers under `ownerApprovals` in the result of its run.

When the owner changes a request, the operator can tell the worker to go on with the change, which takes
away a card that they had not answered. The event of that card then names in `replacedBy` the task that
the change came with, and the worker is told that nothing was sent or done by the stopped call. The
later request tells how the card went. The answer to the earlier request is told no further. It can
say more than what was on the card, so it stays unread in the inbox until the owner reads it or a
message of Kate's names it in `replaces`. Whatever else the worker left for the earlier request is
still told: what it found, what is not done yet, why it had failed, a card that the owner answered just
before. What it filed can also say that it waits for the card. So the model that reads what still
holds of a result is told that a later request goes on with that card (`takenOver`). What the result
says of that card is left out, and the whole of it is saved as read. A worker that was stopped before
it filed anything has nothing to tell, and a draft that it saved (`savedDraft` on its `mcp_call`) is
on record with the request.

A call that can do more than read and needs no card is noted before it goes out (`mcp_begun`), and its
end by the `mcp_call` with the same ID. If the daemon is killed in between, the next start finds a
beginning without an end. An ordinary restart cuts the call off itself. The line then says `Stopped
after it had begun the "browser" action "click", so that may have gone through.`, as it does after a
stop, and names what had been answered by then. The request that goes on reads it before it repeats
anything. If the job was over for the owner, their inbox says that nobody knows whether it was done,
also if they had heard a result that the worker filed before. Nothing is blocked and nobody is asked
again: a model can look whether the thing is there.

A result covers everything that was over when the worker filed it, also a call that failed without an
answer, since the worker could look into that. What came to its end after the last filing is news if
the daemon ended: `Answered without an error between that result and the stop: the "messenger" action
"post".`, or that it may have gone through. It is told also if the owner had heard the result, and
from the time of the stop on. A stop that finds nothing of that leaves the result as it was, and it is
not told again. The order counts and not the clock: each filing has its place among the events of the
worker (`filed`). For results that an older release filed, the time decides.

Whether a call can do more than read is taken from the tool as the plugin lists it at that moment. One
that is made again under a new sign-in counts once. A beginning that a release without these entries
left open counts to the request that it was begun for.

Plugins that send messages rarely say what their answer leaves open. The WhatsApp plugin's "sent"
means that WhatsApp accepted the message, and it reports no delivery or read receipts. So the record
and `ownerApprovals` say what is known, and neither tells anyone how to word it.

## When the source is still preparing an answer

A worker can file what it knows now with `outcome: "unknown"` and `lookAgain`. It names the
outstanding read in `about`, gives the question and where to look in `question`, and chooses
`afterSeconds` for the next check and `withinSeconds` for the whole wait. It takes account of the
source's estimate and how long the answer will be useful to the owner. An empty search alone says
nothing about whether the source is still loading.

Each distinct read gets its own worker, saved together with the report. It gets the question and
the same sources and cannot send or order anything. The report names each handle once. Repeating
the same name and question on the same worker for this request reuses an open read, even across
turns and restarts. Two questions can share a name without either answer closing the other.

A worker can report again in the same turn after the owner answers a card. If the read already
answered, found nothing, reported that the records were inconclusive or was stopped, that report
keeps the original handle. A new instruction can start a fresh read. After a failure or expiry,
even the same turn can try again.

Between checks the read remains visible in open work and can be stopped. It does not prevent a model
change. A plugin update lets the read resume after the swap. A temporary failure to open the worker, use the model or hold results in
the session uses the last delay the worker chose. Delays shorter than a second round up to a second
so they cannot start paid turns milliseconds apart. A disabled source or one now limited to a phone
line ends the read with a reason the owner can hear. A worker with a plugin that works only during a
phone call cannot file a report.

After a restart a due read can safely run again, even if the daemon stopped mid-read. The worker
can file further findings with a fresh delay while the source is still getting ready. Its first
deadline stands. If sleep or downtime skipped a scheduled check past that deadline, the worker gets
the remaining time it would have had on schedule. It can retry temporary outages within that
window. Its end is saved before the check and cannot move.

Whether awake or just waking up, if the usual delay after an outage would use up the time left,
the worker splits it between waiting and reading. Only the first outage on waking can shorten
that delay below a second.

A stop, withholding the conversation or an answer from another worker to the same part of this
request ends the wait. Kate can also close the handle when the owner has the answer another way.
An unrelated question leaves the read open. The call, or the usual job alert after it, brings the
result or a final failure with what the worker learned.

## A later look at a purchase

After an approved click a shop can take a while to say what became of the order. Kate can start a
plugin worker for that with `look_after_purchase` in `spawn_agent`, which takes the ID of the
approval. It runs in the background, also after the request or the call has ended. She and the worker
decide when and how often it looks, with `wait_to_look_again`. Its report reaches the owner like any
other late result. The answer to the request does not wait for it.

Code holds the limits, whatever access the plugin has:

- It calls tools that the plugin marks as read-only.
- It can also repeat a call that opened an address after the payment, with the same tool and exactly
  the same arguments. Only tools that are known to do nothing but load an address count: `browser_open`
  and `browser_navigate` of the owner's browser plugin, `navigate_page` and `new_page` of Chrome
  DevTools MCP and `browser_navigate` of Playwright MCP, with arguments that change nothing about that.
  A script to run in the page or a reload does not. Any other tool that takes a `url` may be a button.
  Scrolling with `browser_scroll` of the owner's browser plugin counts as reading, so an address stays
  open to a look after it.
- Nobody can tell which call paid. So the address must have been opened after the last call since the
  approval that did more than open one, and nothing until then may have named its path, in whatever
  argument of whatever call. The path counts as it is written and as a browser asks for it, so
  `/shop/./checkout` is `/shop/checkout`. An argument that is an address is taken as a whole. In any
  other one, such as a script, the parts with a slash between spaces, quotes and signs like `=` count.
  That is a comparison of text, so it can also rule out an address that has nothing to do with the
  payment, and it can miss a path that a script writes in another way or puts together. If there was no
  such call, opening an address may itself have been the payment, and nothing can be opened again. The
  same goes once a second purchase was approved in the request. Then the worker reads the open tab and
  says that it may be out of date.
- It cannot click, type, scroll, run a script or put up a card. A tool that the plugin asks the
  owner about before each call stays closed too.
- Once a look begins, every approval of a purchase in that request is closed: of any order, for any job
  and whether its click was made or not. None can be handed over any more. From then on a call of that
  request needs a new card, whichever worker makes it, if it goes to a browser or to a plugin that the
  purchase can have been made with. A plugin counts as a browser if it has one of the tools above that
  load an address. What has nothing to do with the shop goes on without one (owner decision, 2 January
  2027). Whether one yes then covers the rest of a job is the same as
  [before a look](#one-approval-one-purchase). Reading goes on, and so does a tool that says of itself that it destroys nothing and reaches
  nobody else. Overseer's own tools have their own rules. They are closed before the look is prepared,
  so that no click comes in between, and hold as before if it could not start.
- After that at most one approval holds: the one from the owner's latest answer to a question about a
  purchase, for one such call of the job that got it. Every later answer, a yes or a no, closes those
  before it.
- The question about a purchase goes by the same rule. It does not say of a closed or used approval
  that it stands, but asks the owner again.
- A look is one worker with one turn. It has ended once it filed its first result, answered, failed or
  was stopped. Then it takes no more instructions, none of its tools runs any more and nothing else can
  be filed, also while its model still talks, and its finding stays. To look again, she starts a new one in the same request, with its
  own finding and its own notice. In a later request that approval is not known, so there she uses an
  ordinary worker.
- A request has one look at a time. A second start, or an instruction to the look that runs, reaches it
  when it waits. It then gives up that wait and reports on both, to the request that started it. If it
  ends before it waits again, a second start begins a new look and an instruction is refused. Until one
  or the other is clear, that call waits. An approval that the owner gave since the look began stays as
  it was, unless the look that runs has taken on that very purchase. Its click then counts as made.
- If a worker holds the approval and nothing but reading followed it, its click was not made. Then no
  look starts, and she is told so. For an approval that she holds herself nobody can tell, because the
  record does not show what she does on the screen.

A look lives in memory with the approval. If Overseer restarts or the plugin is closed or disabled, it
ends, and the owner is told that the look broke off and that the outcome is still open. If the owner
stops it, alone or with its request, they are told that it was stopped, and the same. That is
Overseer's own sentence, so it also reaches them when nothing else of that plugin may. It says nothing
about the payment. Each look is told once. If the owner could not be told of one before the next look
ended, for example during a call, they are told of both. Only if that next one filed an answer and was
to check every purchase that the older one was to check, it takes the place of the older one. An
instruction that names no approval can be about any purchase, so a look that got one is always told. A
look that runs takes one of the places for workers in its conversation. Work on the desktop has
no later look.

What this does not cover:

- A page can lead on to another while it loads, and Overseer does not see that. So a look does not rule
  out a second payment by itself. The worker is told so, not to submit anything, and to report the
  address where it ended up if the tool shows one.
- A tool counts by its name. A plugin that gives one of those names to a button would be believed.
- A look can only read a page again that was reached with a click, as the tab shows it. An order that is
  listed later may then never appear. If the list of orders was opened by its address after the payment,
  the look can open it again. Any worker of the request can do that before the look begins, and with full
  access for the plugin it needs no new card. Without full access each opening of an address brings up
  the plugin's card, and a look puts up none, so it can never open one.
- As long as no look has begun, code stops a second click only by the rule in
  [One approval, one purchase](#one-approval-one-purchase), which says what it leaves to the model.
- A second purchase in a request with an unclear first one can cost more cards: for a click that was
  approved before the look, and for whatever its job does after the click that could pay.
- A look that turns out to be of no use only reads. It still closes the approvals.
- A later request of the owner starts anew. It has the usual cards of its plugins.

## One approval, one purchase

An approved purchase is one click, and only the model knows which one. Code knows who had the approval,
with which plugin that job then did something that could pay, and whether the result it filed settles
its job (`answered`). It never reads that from what the worker writes. If such a job ends its turn
without that result, its approval is used up. For the rest of the request each call that could pay with
the same plugin then needs a card, whichever job makes it, before any look and with full access too.

- One card is enough. It names the purchase, says that its outcome is not known and that this step could
  pay for it again. A yes lets that job go on with that plugin for the rest of the request. Another job,
  another plugin that the click can have been made with, or another purchase with an open outcome has a
  card of its own.
- The card promises that only if the next step then has no card for the same reason, and one function
  decides both. If each step has a card anyway, a yes covers that step alone and the card promises no
  more: in a plugin that does not have full access, once the request has ended, or during a look if nobody can tell what became of an approval that no worker used.
- A later look makes the outcome of its purchase open, whatever a job had said of it. Every browser counts
  from then on, beside the plugins that the click can have been made with. A purchase that is settled and that nobody looks after is no reason to ask again.
- A yes allows the rest only if the card said so. A yes to the card of a message sends that one message
  and never allows a payment, so that card says nothing of the purchase.
- The plugins are those that the job used before that turn ended. What it does with others later was not
  the click.
- Whoever asks about the same order again, or wants to hand the approval over, hears the same thing that
  the cards go by: it still stands, or it is used up and the order may have gone through.
- A job that did something that can have been the click can hand it over only with a result that settles
  its job. Otherwise nothing is filed, and it is told why. A call that never reached the plugin was no
  click, also if that is known only after the turn.
- These never need that card: reading, tools that say that they destroy nothing and reach nobody else,
  opening an address and scrolling with the tools that are known to do only that. None of them is taken
  for the click either.
- A job that gets an approval for another purchase can make that click.
- It lives in memory with the approval, so nothing of it is known after a restart.

What it does not catch, and leaves to the model:

- A second click of the same job before its turn ends, or of another job meanwhile.
- A result that is filed as settled although it is not. Once a turn with a possible click has ended with
  one, later turns of that job do not open the question again.
- An approval that she kept to herself while a worker clicked, and a click of her own, on the desktop
  or from a script. She has no plugin tools, so only a worker clicks with a plugin.
- A second click with another plugin, or in a later request.
- Another purchase by a job that the owner let go on with that plugin.
- A payment by opening an address, or with a tool that wrongly says that it is harmless.

## Who holds what

| Part                             | Job                                                                      |
| -------------------------------- | ------------------------------------------------------------------------ |
| `WorkerResultStore`              | The facts: one row for each worker turn, keyed by the worker's `agentId` |
| `AmbientSlots`, source `results` | Delivery to a live call, and working out what changed for a Brain turn   |
| `contextPointers`                | Unchanged: an index of what exists, without content                      |

There is one copy of each result, so a correction or a withdrawal has one place to happen. Copying
results into the pointers would add a second copy, and that index deliberately carries no content.

The Brain gets a result from the tool call that waited for it. If the worker ran in the background,
the next Brain turn carries it in `background`, which is untrusted. Memory capture never saves it.
It is read when the turn is admitted, after the sign-in check, so a result withdrawn during that wait
stays out. It counts as told only after the Brain accepts the turn, and that survives a restart.

- **On a call, the line comes first.** When the request that the call waits for has just been given a
  result, its answer is about to say it. The call then gets that result among what it knows only after
  the answer, or Kate would tell it twice. It gets it at once if the request goes on working, still
  waits for another worker, never waited for this one, or stopped waiting before it was done. If the
  answer fails, is stopped or cannot be handed over, the result follows right away. After a hang-up
  the next call has it.
- **Sent back for the rest.** Such a request already has an answer that says the result. The first
  thing it looks up holds the result back as before, and whatever it does after that does not.
- **Not behind a slow call.** An approval card or a phone errand can take minutes. Once any other
  tool call of the request has taken three seconds, the call gets the result without its line. Kate
  may then hear of it twice, which is better than saying "not yet" about something that is done.
- **Done before the rest.** A request can save a reminder and then wait minutes for a card. Kate gets a
  silent note as soon as a tool has saved, changed or removed something: a reminder, a standing rule
  or the watch of a coding thread. It rests on the tool's own outcome and the records
  (`done-so-far.ts`), so a lookup gives none, and neither does a refusal, except of a change to a
  standing rule. The Brain has once answered "saved" to that, and its answer was all that the call
  had. That note never quotes a new rule that was refused, as others can have written it. A later change to the same thing replaces
  its note. A call that starts while the request goes on gets the notes too, but not after a restart
  of the daemon. The result of the request can name the same again. The note says so, and that it is
  no news to an owner who has it from her. A note goes out only while the records still say the same,
  as the owner can have changed the thing in the app. Something typed that is private is not noted,
  nor is a secret on another device. If an earlier note was about the same thing, one that names
  nothing takes its place. A change of a standing rule is always noted on a call that has the rules,
  which is given each change of them anyway. What waits for a card is told with that card instead.
- **Waiting for a tap.** The note of an approval card is silent, and Kate can pass it over. It says when
  the card closes by itself, so that she knows how long it can wait. An owner who
  believes that they tapped it would then hang up although nothing was sent. So a card for something
  that they asked for on the call is followed like a result (`followWaitingCard` in `runtime.ts`)
  until they have heard that it waits. She is given it again silently, then for a reply or a silence,
  and at their goodbye. It ends once the card is answered, closes or is left behind by a Reset. That
  rests on the record of this card, so a tap on the one before it does not count, and neither does
  the owner's word that they tapped it. The card of a request that is typed during the call is in the
  chat.
- **Waiting since before the call.** The card of a message is followed as well if it was asked for
  before the call began, typed or said, and also if it only comes up during the call after another
  one. So it is on a call on another of the owner's devices, unless a secret keeps the card on its
  own. Once they know that it waits, no later call brings it up again. They know it if she has said
  so, or if they spoke of it themselves as something that they still have to approve
  (`waitsForUser` in `intent.ts`). That they take it for sent does not count. This is asked in a
  request of its own beside the one on results, and if its answer is late or missing the card stays
  open. A call that ends before
  either leaves it open for the next one. Cards for anything else are followed only on the call that
  they were asked for on.
- **A message on its card holds up nobody.** The card of a message outlasts the request that asked for
  it. The Brain's wait for a worker ends once nothing but such cards is left to wait for and it has not
  heard of them yet. It can then answer with all that is known, and the next request can start. What a
  worker found is filed before it sends, so that comes too. What becomes of the message is told apart
  from the answer, on the call or in the chat. It comes from the record of its card, so it is also told
  if the worker files nothing after that: sent, declined, not approved in time, turned down by the
  messenger, or unknown. If a step is to follow the message, the Brain waits for the same worker again,
  and that wait lasts until the card is answered. The cards of files, purchases and Overseer's
  own tools hold their request as before, also when their worker has a message to ask for as well.
  Cards of several requests come up one after the other, and the time of one that waits its turn does
  not run yet.
- **Not answered within the hour, or before a restart.** The card of a worker's message
  [stays open](architecture/operator-control-runtime.md#cards-that-stay-open), and the worker's turn ends.
  Its job still counts as one that waits on a card, so nothing is told as over. Once the owner approves
  it, the worker makes the call again in a turn of its own, and what came of it is told as after any card.
- **Interrupted before any other answer.** No other card survives a restart, neither the one that was up
  nor one that waited its turn. Nothing is sent, and the owner is told of each such message that it was not
  sent, or that nobody knows if they had approved it already. The worker's events hold which cards it was
  waiting on (`owner_card` with the state `waiting` or `queued`).
- **Done, and left out of the result.** The result of a request can leave out what it saved on the way.
  So each thing that a request from the call saves, changes or removes is followed by itself until the
  owner has heard it, from when it is done and not only from when the request ends: silently before
  Kate's next reply, and aloud once in a silence. While the request goes on it is said in place of a
  sound that would fill the wait. Only what was last done to a thing is followed. The text comes from
  the same records as the silent note, and not from the worker. She can have told it from the moment
  that note went out, so a confirmation in passing counts. It has the privacy marks of the request, and
  is let go once the thing no longer stands like that. What was typed is answered in the chat. Not
  followed is what was refused, or what was done after a restart of the daemon, on another call than the
  one they asked on, or by a request that had already ended. It is still the same call if it only lost
  its connection. What became of a standing rule or a reminder is also kept with the job until
  they have heard it, and is told [after the call](#after-the-call) if nobody did. Once Kate has
  probably said it, neither that nor the part of her answer that says the same comes back to her during
  the call.
- **Asked for on another device.** If such a request ends during a call, typed or said on a call that
  is over, Kate gets it silently and once: the request, the device, and its answer or why it failed.
  It is only for her to know, and corrects what the call had as still open. Of a request that is kept out
  of memory she learns their words and that it has ended. What a caller asked for is not told, nor does a caller hear of the
  owner's requests. A coding job that ends later than the request that started it is not in this.
- **More than one worker.** The request says with `about` what a worker is to look up, and gives those
  the same words that look for the same thing in different places. An answer goes to the call at once,
  and its line names what is still open beside it.
- **An attempt is no answer.** A worker that found nothing, failed or did not do what its job was
  (`settlesJob`) says nothing about the request while that is worked on, because the next one can still
  do it. The Brain gets it at once, and the call only when the request ends without it. Nor does the
  call get it while another worker is at the same thing, also not at a goodbye. One for something else,
  or one that waits for the owner's answer on a card, does not count. `about` is from the first job of a
  worker, so one that was given more since then counts as being at the same thing. If the request then
  went on and got something else done, the line says that it is older than the answer, which counts where
  the two differ. Code cannot tell whether that was the same thing, so it hides nothing. A tool call of
  the request also returns the other workers of it that ended since with something `undone` (`alsoEnded`),
  so that no answer is written as if it were done. It leaves out those whose words are withheld.
  `change_request` and `stop_request` give a worker the owner's message and show her nothing of what
  that returns, so no result counts as told by them. With `see_first`, `change_request` also says
  whether the owner still wants to see what the worker sends before it goes out. What needs no card
  ends with the request, so after a no the operator waits for the worker with `wait_agent`. A no
  spares the owner the next card unless that call can be one they approved, going out again: the same
  tool of the same plugin, and a yes that was not settled when their message came in. Settled means
  that the outcome is known and the worker's turn for that request is over, so an unknown outcome
  never is. `owner_words` numbers the messages of the owner as they come in, and `settled_by` in
  `approved_cards` has the first one that came once an approval was settled. A message counts from an
  earlier one if it was sent again, or if those before it in the thread had not come to an end.
  Without a note of the message, every approval counts. All of this is looked up right before a call
  goes out without a card. What the owner began to say before they tapped, and what reaches the
  daemon only once all is settled, counts as a new wish.
- **After the answer to its request.** What comes in later is followed until the owner has heard it,
  like an answer: silently before Kate's next reply, and aloud once in a silence. It comes under its
  `about`, and between markers as text from outside. It is not followed if the owner called the
  request off, or if a worker found nothing or failed at what another one of the request has found.
  While Kate still has the result where it came, a note recalls it in short. After a compaction a
  note has all of it until it is sent again.
  That goes only for one that looked something up. If it had a card or called a tool that can change
  something, the owner hears that it failed, and one that is unsure can contradict the other.
- **Which request it is to.** One run can take on several requests, and nothing says which of them a
  result answers. A judge is asked that for each part of it. A reminder names the one that it is sure
  of, and none before. What she reads of the call after a compaction names all of them until then, or
  none if they do not fit.
- **What Kate reads of one that stays open.** The judge reads each part of an answer by itself: what
  its blank lines and the items of its lists set apart.
  - Told needs a turn that says it. The judge has the last turns of the call as context and names the
    one that settles the part: one of hers that says it, or one of theirs that shows that they need no
    word of it. It chooses only among turns that nobody has read for that part yet, also those from
    before the result came. So each turn is read once, and what they go on to talk about closes
    nothing that nobody has said. If it finds the part told and cannot name a turn, all of these
    turns stay in doubt. Beside that, it is asked plainly whether they still have to hear the part.
    Both have to say that it is settled: the question for the turn alone sees one in words that only
    sound alike, and the plain one alone counts turns that were read before. That she said she would
    do it or look for it does not say that it is done or what came of it. The judge has an answer of
    its own for that, which closes nothing.
  - The words that asked for the result cannot settle it. That includes additions that came too
    late for a partial answer to cover. The judge still reads them as context and can count an
    answer she gave between requests.
  - A turn that had ended when the result came closes it only if the judge is sure of that. She could
    have told it there from what she knew, but mostly she had promised to look. So neither a doubt
    about such a turn nor a likely "told" that rests on it counts for anything.
  - A turn is offered again if the reading failed, came too late or was unsure of it. So are the
    words that they were only finishing, and on a new connection every turn that it still shows. A
    doubt about a turn lasts until a later reading clears it. While there is one, she reads once that
    they may have heard it, and no cue follows until it is cleared. A turn of hers that they spoke over
    leaves such a doubt and does not close the part. That is kept with the turn, so it holds on a new connection
    too. Less than half a second over hers does not count, since it is a sound of listening or the
    edge of a turn.
  - A turn that the result surely proves wrong does not close it, and neither do their words after
    it. Only she can have put it right later. So the correction stays open until she has given it.
  - If she gave only some of a part, that stays known and the judge reads it with later turns. The
    rest is owed like any other. She reads that they may not have heard all of it.
  - That a standing rule was saved, changed or removed is news of its own (`changesRule` in
    `intent.ts`), however small it looks beside a message or an order. It is asked about in a request
    of its own, like a waiting card: whether she has told them, in whatever words, that it holds from
    now on or no longer does. That she ordered what fits the rule, or promised to see to it, does not
    tell them. Until she has said it, it counts as open news.
  - Each part has a note of its own, with what was asked for.
  - She reads whether they asked for it and still want to know. She also reads that it came after her
    last words, as long as she has not spoken since. Until then nothing counts as perhaps told, and
    only a clear verdict closes it.
  - A part can be overtaken, as when the card that it calls waiting was approved since. Once she was
    given another result or update after it, or told that work was called off, its note also says how
    long ago she was given it and that the later one holds. That goes for a cue as well. After a
    restart it is not known what else she was given, so the note of every answer from before says it.
    It then counts from when the answer was written, which can be earlier than when she was given it.
    What a worker brought by itself is followed anew, so its note says it only once something newer
    came. Whether the part still holds is hers to judge.
  - What has become of the approval cards that were open when a result was written is looked up anew
    each time (`PluginApprovals.changedSince`), without a name or a word of what they said. The judge
    sees it beside the result. If it is sure that the result no longer holds and says nothing else
    that they still have to hear, it closes it. Otherwise the part stays open, and she reads what has
    changed right ahead of its note. A card that closed without an approval is known only until a
    restart. Other news that overtakes a result has only the age of the result to show for it.
  - What they ask her and she takes on herself has no result that could be brought back. If the judge
    of their words hears a request in them and no work is started on it, what they asked is followed
    in the same way, in their own words (`UnheardAnswers.asked`). She reads once silently, at their
    next words, that they have had no answer, and gets it once to say, in a silence or as they leave.
    Whether and how she comes back to it is hers. If the judge finds an answer or half finds one, that
    they let it go, or that it asked for nothing, such as a sentence that broke off, it does not come
    back. It is not followed after a reply that is kept back, about the camera or the Mac's screen, in
    Analysis Mode, for a caller who is not the owner, or over a restart of the daemon.
  - A result that says what she had already told them by herself is given to her silently, also if
    the voice model had handed the request over, and also if they have asked for something else
    since. A hand-off of its own is then closed without a reply. If she had finished and they had not
    talked over her, it is closed with that, and no later reading opens it again. If they had her check
    what she said and have not heard what came of that, the result is told after all (`judgeCheck`, the
    same question as after the call). It is also told if that question fails or is too late. One in several parts
    stays open until each part is found told, and one text that answers several requests until she has
    given each answer in it.
  - A result can wait while they want quiet. If somebody has begun to speak since it came in, a
    silent note right before it says how long ago that was, on which words of theirs it is, and that
    what they already have of it from her is no news.
  - Silent notes come before her replies. If she has read two and somebody waits for it, the third is
    given to her to say as the owner finishes. The judge first reads the words that they are
    finishing, in the pause that ends the turn. If these settle it, it is closed as they end, unless
    more words came after that. If something keeps them from listening, or the judge is unsure or
    late, the third note is silent as well. So it is if the words may be for the camera or, with
    the computer in use, for the computer. There is one such cue, and no silence is broken for it after
    that. One text that fits into an append is the cue itself. Otherwise what is open is with her in
    silent notes, in its order and not shortened, after a line that says that they are there to
    choose from, not to read out. The cue after them holds the news itself, of every result and in
    short if it is long, and leaves it to her what she says of it and how. The results share the
    room first and are shortened within their share, so a long one takes none of another's. In replays of 18 goodbyes,
    three times each, she passed on a friend's message in 14 of 33 when only the last result was the
    cue or the cue pointed to the notes, and in 27 of 33 with this one. What they may have heard, or
    what only says that something was done, is in the cue only if nothing else is open.
  - If they end the call with these words, a result is no longer hers to say. It waits in the app, and
    read out at the door it keeps them on the line. She reads no note of it at their goodbye either,
    and the pause after it is not filled with one. Three things are still given to her to say then,
    with one cue: that a card waits for their tap (`needsTap`), since nothing moves before that,
    what they asked her and she took on herself, since nothing else brings it back, and what proves
    wrong something that she had told them (`corrects`), since they would leave with it. To hear of these
    twice costs them less than never to hear of them. So that goes also for one that she has perhaps
    or probably told, if they would miss it (`missed` of at least a half) and it was not brought up
    before. She reads that they may not have heard it, ahead of others that are surely open. One that
    is surely open is hers to say then also if she passed it over when it was brought up. It is hers
    to say at a goodbye once. Whether they leave is asked in the pause that ends each of their turns,
    also if nothing is open, since news can come at any time after it. It changes nothing if they
    stay: what was held back is hers to add to her next reply. Her replies never wait for the answer.
    Words that may be dictated while the computer is in use are not read for it: the router judges there
    whether they want to hang up. Somebody who asks for
    something and wants to go once they have heard it is not leaving yet. Thanks and a goodbye sound as if they needed nothing more. So these words
    either surely settle a result or count for nothing. The cue goes out with the verdict, since her
    goodbye follows at once, or as soon as their voice has stopped if the verdict was faster. If she
    has begun her goodbye by then, she is not interrupted.
  - Until they speak again, the same holds for what comes after the goodbye (`isLeaving`), and once the
    end of the call is due, however it was asked for. A result that comes then closes its hand-off with
    a line that asks for no reply. She is not given its words, and it stays open: if they go on after
    all, she reads it before she answers, and otherwise it waits in the app. No silence is broken for
    an older one, and nothing tells her how running work stands. A question that holds up the work, a
    card that waits for their tap and what she took on herself are still told. So is the result that
    the end of the call itself waits for.
  - News that nobody asked for on the call is held back in the same way. An update that she is to say
    in a pause (`enqueueIdleNudge`) is refused, as in standby, so it is the app's from the start. One
    that waited for a pause already is reported with `onDropped`, not `onSent`, once the call has been
    quiet, and she says it only if they stay and its `content` still has words. It also waits for a
    reading that is still under way. A silent update (`noteWatch`) stays `waiting` for `reachOf`,
    and goes out as they speak again. What Overseer enforces (`standing`) goes out as ever. If nobody
    can read their words, all of this is as if they had said no goodbye. A goodbye outlasts a dropped
    connection.
  - While other work runs, she gets a cue after a pause: how the work stands, since when, how long
    the line has been quiet and whether the last words were theirs. What she makes of it, a hum, a
    word or something else, is up to her. In recorded waits she made one sound for each cue and was
    quiet until the next, whatever the cue said, so there are more of them and they come closer
    together (`workingNudgeMs`). Until a step of the work is known, the cue has the words that it is
    for. While a request waits for other work or for a card, the cue says that it is kept and has not
    started. Once the operator has it, the time counts from then.
  - It names the workers that still run for the request, because she can have read that another one
    found nothing. One that filed its result or waits on a card is left out. Names she may not have,
    those given after words of someone else were read, and those that do not fit into the cue are
    counted. A name can still quote a shared invite or note, so names stand between marks as data,
    the way they do in the list of open work. The latest step is cut short before the count is left
    out. While something else runs than what she waits for, the cue says neither. If a part is open
    then, the judge reads whether they still lack it and would mind hearing it. If they would not,
    the part takes the place of that cue, once. If she passes it over and it is still surely open,
    she reads of it again right before each later cue on the work, which says that it need not wait
    for that. Where they want quiet the cues are as they would be without it.
  - On a line with somebody else she gets the cue as well. The step and the names are left out
    there, since they can say what is private to the owner. The words that the work is for stand
    between the marks for data there, since they are not the owner's.
  - While the owner's microphone is muted there is no cue, nor once the call is about to end. If the
    end waits for a result, the cues go on until that is there.
  - A long result reaches her in several appends, and only the last one makes her speak. One that
    answers several requests comes silently as a whole, and what makes her speak names the requests.
    So no answer passes for all of it.
  - That something small they asked for was done, such as a reminder set, is owed to them as well. It
    has the same notes and the same cue in her reply. No silence is broken for it alone, and with
    others it comes ahead of them. A courtesy, or something small that nobody asked for, is noted once
    and then left to her.
  - What is open goes with the call over a restart of the daemon. The ledger keeps only IDs and states
    of it, and a Reset or the end of the call takes them, also of one that hangs up while it has no
    connection. A late result, which the device gives her itself, is followed as open from the moment
    the device has taken it.
  - A note that the operator left for her (`notesToHer`) is a part of its own. She reads that it is
    still hers to deal with, not that the owner has not heard it. It is never given to her to say. The
    judge reads it as something asked of her: in the words in which it was left, without what
    Overseer puts ahead of it for her, and with the day of the call, as she says "tomorrow" where a
    note has the date. She can have answered it before it came, so that closes it as well.
  - If a result shows that something she said is wrong, she reads all that she had said in that turn
    ahead of it, once for all results that show it. Until then it does not count as perhaps told,
    since it was her wrong words that sounded like it. An unsure judge says nothing of that. A result
    that only says that something was not found or could not be looked up proves nothing wrong, and
    neither does one on something that she had only promised to do. The record of a reminder has the
    date where she says "today at six". So the judge is told the day on which she spoke, where the
    call is, or it takes her for wrong when she is right. Told that beside other results, it misses
    mistakes of hers about these. So what has a date is asked about in a request of its own.
  - A turn of hers that they spoke over for half a second or more can end in the middle. What is
    missing there is unfinished, not wrong. So the judge is told of each such turn that it was cut
    off, and asked only about the words that she did say, and whether she has put them right since.
    The rest stays open like any other part.
  - The log event `unheard` names the parts of an answer by number (`part` of `parts`), with the
    probabilities that the judge gave for each (`closed`, `inPart`, `promised`, `missed`, `done`,
    `corrects` and `cutOff`, the same for a turn that they spoke over), and holds none of their
    words. `unread` counts the turns that were new to a part. `settledIn` and `correctsTurn` are
    places among the turns that the judge read, from zero.
    `settledAtMs` and `correctsAtMs` are the starts of these turns on the clock of the connection, and
    missing for a turn from an earlier one. `unheard.settled` says that a part was closed by that.
- **What the owner has heard.** `WorkerResultStore.saidOnCall(sessionId, agentId)` says `yes`,
  `partly` or `no` for what a worker says now, from the ledger. That Kate has it among what she knows
  is a `no`, and so is a correction of what they have heard. An answer that they heard counts only as
  `partly` for what its workers had found: it can be "it is on your screen" and leave the finding
  out. `yes` takes the result itself, followed after the answer. The verdict on her last words can come
  after the hang-up. The job alerts of that conversation are looked at again then.
- **How it all stands.** With a turn that she is to answer herself, she reads how everything stands
  that the owner asked for. What ended on this call is on that list too, whichever call it was asked
  for on (`finishedWork` in `open-work.ts`): done, failed or cancelled, what came of it, and what it
  has saved, such as a reminder, as that is now. It holds only what this call was given word of, and
  nothing from before a Reset. If room is short, what is over is left out first, and counted.
  "Is that all sorted now?" sounds like work to the judge of the turns. So while the list has anything
  on it, a second question goes out beside the first, with the list at hand: does it say all that they
  want to know? If so, no work starts and she answers from the list. How something out in the world is
  by now, a detail that is not on the list, a check, and anything new in the same words are work. So is
  every turn on which that question is unsure, fails or takes longer than a second. If she hands the
  same words over again, work starts.
  If its helpers put up cards, a request gets no such state: one can have been sent and another
  declined. She reads that it is over, and then what came of each card in turn (`cardsOfHelper` in
  `request-work.ts`), before or after the answer, of a message ("The message to Nora was not sent,
  because you declined it.") as of what an app was to do. If the work itself failed or was stopped,
  that is said last. The request list in the app still goes by the work alone.
  If something ended after the last word that the call was given, or the call was never given how it
  ended, the list says that it is over and that this is not known, and never that it is done.
  To ask how things stand counts as a handoff for a quiet that could not be read: it ends, and what was
  held goes out before the list. An open offer to hold a request ends with such words as with any
  others. The list still has it, so she can say that it was offered and has not started, and a yes to
  that is a new request. If she did not hand the words over, the list comes as a silent note. It waits
  for the end of a quiet, and with it she can still hand them over, which starts work.
- **Other words are no news.** A result counts as told by the facts it states, not by its text, so
  an update that words it differently neither tells the thread again nor alerts the owner. Every
  field of `WorkerResult` that the text states is a fact, a new one too. A result that was told
  before facts were kept is judged by its text once, and by its facts from then on.
  A recheck that files the same answer again is no news for the thread either, but the owner is
  still alerted that it is done if the job ended without it. An earlier release does not know this
  and tells the results of recent jobs once more after a rollback.
- **Correction.** Only the change is sent. The old result is named by handle and number and its text
  is not repeated.
- **Newer revision.** `source` binds a job to an exact project and revision. A later job on that
  project with another revision marks earlier results out of date. A correction that names no
  revision still belongs to the one its worker read. Similar names never match.
- **Compaction.** Both the call and the Brain thread are told again.
- **Revoked access.** Disabling a plugin withdraws the results of workers that used it, and their
  handles stop opening.
- **Reopening.** `send_input` resumes the worker with its own history, also after a restart. Access
  is checked again. An answer to a detail leaves the filed decision unchanged. In the background each
  one is announced with its number.

## What a general worker can read

A general worker of the owner's private session finds and reads files itself, with `find_files` and
`read_file` (`worker-files.ts`). Kate says what to look for and where, instead of pasting it in. It
is told the home folder and where the notes are (`OVERSEER_AMBIENT_VAULT_ROOT`, or
`OVERSEER_OBSIDIAN_VAULT_ROOT`).

- **What the daemon's user can open,** including text, exports in the old Windows character set and
  PDFs that hold text. There is no list of allowed folders and no filter for private files. What a
  worker reads goes to the provider of its model.
- **Some places are closed** (`closed-places.ts`), also to `spawn_agent({ files })` and
  `show_in_conversation`: `~/.overseer`, the app's data folders, the ledger in use with Overseer's own files beside it,
  the files that the daemon's settings name for keys, sign-ins and configuration, `/proc` and `/dev`,
  and files that exist to hold keys or sign-ins: private keys, keychains, password managers, the
  credential files of cloud and command-line tools, and the cookies, passwords and site storage of
  browsers. What lies beside them is open: the history, bookmarks and settings of a browser,
  `~/.ssh/config`, the settings in `~/.docker` and `~/.aws`, and Overseer's own diagnostics (owner
  decision, 2 January 2027). `~/.kube/config` holds the keys of its clusters and is closed. The refusal
  says that the place is closed, and a search from above names it under `closedToWorkers`. A symbolic
  link or another spelling leads to the same answer, and the check is made on the file that is open. A
  hard link is recognized only where the file itself is named here or is a `*.token` file right beside
  the ledger. A hard link or a copy elsewhere of a file inside a closed folder stays readable. Nothing is
  guessed from a file's name: a key that the owner keeps among their documents, or a project's own
  `.env`, stays readable. If `OVERSEER_DATABASE` puts the ledger elsewhere, only the ledger, the files
  Overseer keeps beside it and the `*.token` files below that folder are closed, not the folder, unless
  it is a project's `.overseer`. A local plugin's data folder
  (`PLUGIN_DATA`) lies beside the ledger too and can hold its sign-in, so it is closed: what such a
  plugin saves for the owner belongs in a folder of theirs, such as Downloads. This does not cover `js`
  (`node_repl`), which runs with the rights of the daemon's user.
- **The file tools only read.** Beside them each worker has a JavaScript session of its own (`js`), which
  can write files and run programs, and ends with the worker. A worker started with `reads_only` has none
  while that job lasts. Such a job may start before the owner's last addition is read, and that is all
  that the limit is for. An instruction that comes later waits until it is read. So the worker can then
  do what the new job needs, like any other, if the owner alone is in the session (`isOwnerIn`). With
  somebody else in it the worker keeps the limit, also where its results may be told. A message that one
  of its requests is called off gives it no more either.
- **Nothing is left out unseen.** An answer names the folders it did not search (hidden ones,
  `node_modules`, the home folder's `Library`, links to folders) and the files it could not read. It
  counts the files that hold no text, such as photos, and says when it stopped early. A long file comes in pages.
- **macOS asks once** before Overseer may open Desktop, Documents or Downloads. Until the owner
  allows it, the worker reports that the system refused.
- Phone calls, public personas and anyone but the owner get no file tools, as with results. The phone
  line has them on the owner's own call. A plugin worker keeps to its plugins.

## Files a plugin worker passes on

`spawn_agent({ files })` hands a plugin worker files to send on: paths on the Mac, or references to
files the owner attached in the app with a message of the same conversation. The worker is told each
file's reference, name, type and size, never what is in it. Overseer puts the bytes in place of the
reference when it calls the plugin. The approval card shows the recipient, the text and where the
file comes from.

An attached file can contain instructions meant for Kate. She starts with the reference only. If she
opens it with `open_attachments`, she keeps her tools, and what it says reaches her as text from
outside: fenced, with the label `files`, and named to each tool that she calls afterwards. Only the
owner's own words say what is done with it. Sending something still shows its card.

## After the call

`JobAlerts` watches each job that the owner delegated on an app voice call or typed on any device,
once no call is up. It waits until the job and its background workers are done, and adds a worker's
result only if the job ended before receiving it. An open app that shows the conversation gets half
a minute to report that the owner had the outcome in front of them. Without one nothing is waited for,
and one that is closed or loses its connection meanwhile has three seconds to come back. The newest message has to be in view, of a long one at least its
beginning. Somebody who reads further up has not seen it. If two came, both count once the newer one is in view, and neither before. The desktop app reports that only
if its window has the focus, nothing covers the chat, the screen is not locked, and there was input in
the last minute, or on a call input or a word from the owner in the last five. When the app starts or
its window gets the focus, it asks the computer for both, because neither needs anybody to be there.
Input from before the app started does not count, because the screen may have been locked since. The
app can also start behind the lock screen, as after an update. So the Mac app asks macOS after the
start whether the screen is locked, and again each time it needs to know, until macOS says no or the
owner unlocks it. It may have missed the unlock, and a Mac that slept without a lock screen counts as
locked and reports none. Without an answer within five seconds the screen counts as not locked. If no app reports it, a judge compares the result with what was said
on the call, part by part, because one that gives the outcome can stand beside a friend's message that
she never got to. That starts at the words in which they asked, and not when the work began, because she
can answer at once from what she knows (`#spokenRequest`). It holds over all connections of the call,
in their order. What she said before those words is left out,
since the request can be to check just that. They can also have her check it while the work goes on, and
want to know what comes of that also if it is the same. So where a part is about to count as heard, a
short question of its own asks for that (`createCheckJudge`). It can only bring the part back. If it
fails or is unsure, the part stays open.
A part is settled only if the judge can quote the words from which they know it, and
the quote is found in what was said. It first names what the quote by itself leaves out of the part, so
a promise to look does not count for what was found. It reads all of it twice. A part closes only if both
readings agree that it was told. If they differ on all that is open, that waits in the inbox and alerts
no device. A failure, a question that needs an answer, what came of an approval, and a standing rule or
a reminder that the job saved, changed or removed always alert, unless the only words that told it
came after the owner's goodbye.
One that asks them something is settled once they have answered it, and what else that part says only
if they heard it. Whatever is unknown, unsure or missing from the verdict stays open, as an alert too many costs
less than lost news. If a part cannot be understood by itself, the one before it comes with it. What is open is kept in one place, and all
that tells the owner of it reads that: the alert, Kate as she writes, a later call, and the check of
what they were told in the chat since, which can settle more of it. What was left for the voice counts
as a part of its own. So does each standing rule and each reminder that the job saved, changed or
removed, from the records and not from the answer: it is told unless she said so on a call, or the answer
that they have read or are about to get says it. What is left out of that answer does not count, so a
reminder and the sentence that confirms it cannot both go. Words of hers that they talked over count only if
what they said next shows that they took them in, such as thanks for it. The judge has to quote both. That
holds as well if she said another part of it clearly.
If nothing shows it, but her words tell the news in full, they have perhaps heard it, so it stays unread
without an alert. That holds for all news alike, also for the answer itself and what a worker found, as
every reading of a call gets its words from one place (`#judgeTalk`). A second question finds that out, with nothing in it about who talked over whom. The judge also gets the local
time at which they asked. So "at half past six" tells of a reminder if it is the same moment as the one
that was saved, and not if that is on another day. Seeing the chat alone does not settle it, and it is let
go once it no longer stands like that, as when a reminder has come up. The records are read again right
before it is told. Only what Overseer keeps itself is told like this. What a plugin saved, such as a
calendar entry or a note, is told by the answer. On a call, a laugh, a "hmm" or a remark can be taken for a job. If the result only answers in kind, such
as "😊", it is no news and settled. A short answer to something that they asked, such as "Yes, at eight",
is news like any other. The judge also says whether the result asks the owner something. It is not asked about a
job that the owner cancelled or saw, or about a failure if nothing was said on a call since. Whatever they were not told becomes one `job_result` item in
the phone inbox. `CardAlerts` brings it to the device they are at, as it does with a card: the Mac
or iPad in use at once, and the companion phone if the item is still unread 20 seconds later, or if
they are at no other device. If no device has confirmed the notification by then, the next one that
they use gets it as well. If no phone can be woken, the first device that asks for its alerts gets it, and a phone that can be woken later gets it then if it is still unread. A Mac says when it is locked, so it does not count as in use from then on. If several jobs have ended when they are back at the Mac, its app shows one alert for all of them. A click opens one that is still unread, and the alert goes once all are read.

A restart of the daemon, as with an update, alerts no device a second time. A result that a phone has
confirmed stays where it is until it is read. One that only another device has confirmed goes on to
the phone after another 20 seconds, or later once a phone can be woken. One that no device has confirmed takes the same way once more, ten
seconds after the start, when the devices have said whether the owner is at them and what they had
already shown. The phone is woken once for all of them. "Delivered" is recorded for
each device, and only when it confirms that it posted the notification. If the judge fails, the owner is alerted.

After a Reset no model reads the job or the call. That is checked before each question and after each
answer. The result then goes to the inbox as it was written.

What the conversation does not show, such as a worker's report, is kept whole. If it is too long for one
item, it goes on in the next, numbered in the title, and only the first one alerts.

If the owner changed a request in the chat and a worker was given that message, what came of it stands
below its words ("After your message “Only look at next week”:"), and what was there before stands above
them. Whoever reads the end of the job gets these words too, with the lines that were written for each
message. Only that reading finds out whether an earlier answer still holds. One that does not is kept in the inbox
as read.

The inbox shows all items about one request as one row, and the ledger keeps each of them. `InboxRows` in
`inbox-rows.ts` alone says which items a row holds, what is on top and how the request stands. What the apps
show, what alerts a device, and what a review or a removal covers all go by it.

- On top is what still asks the owner something in words. Otherwise it is what failed, if the request did,
  or else the newest. How urgent an item is only decides whether it alerts. One that was found out of date is
  never on top while there is another. The rest follows, newest first, each with its day and time.
- If the request left a reminder, a rule or a draft, the row begins with how that is now. The line that an
  answer has of its own about a draft is left out where the row says it above.
- If the request put up cards and not all of them came to what they were for, what came of each stands there
  too, in turn: what was sent, what the owner declined and what they never approved. It is read from the
  `owner_card` events each time (`RequestStore.cards`). While the request goes on, a card that waits for the
  owner or for its app is not among them, and neither is one that was taken away while its helper is still at
  work. If the helper was told to change a message that was up and put up another to the same people in that
  turn, only the other one is told, here and in what a call hears. The outcome keeps its place where the text
  below it has to be cut. The card of a call has the same lines among the results of the request, marked
  `isRecord`, and shows them with the last answer whichever came first. An app from before that shows them as
  something that a helper found. How the request stands stays "done", because the owner decided that and
  nothing failed.
- A card or a question of a coding job stays an item of its own while it waits, because it is answered and
  alerts by itself. Its link names the row of its request, and the app shows the two as one with the question
  first. Once it is over it belongs to the row.
- Of the results that the owner has not read, the one that was saved last alerts for the whole row. It can
  be about something from before the newest, such as a correction of what they were told on a call. Each
  device alerts to a result only once, also when it is unread behind a later one that they have read.
- A review or a removal names what the row held when the device showed it (`inboxRef`), so that what came
  since stays as it is. An app from before there were rows names only the item that the row goes by, which
  stands for the row as it is by then.
- All items of a request expire together, with the last of them.

Work that was for several requests keeps a row of its own, and so does what does not fit into one. What came
of a request that the owner dropped is saved as read, unless it is about a payment, about something that is
set for them or about something that they were told wrong.

A worker that waits for the owner's answer to a card can wait for days. It holds back neither the
answer to the job nor what the others found. What comes of it later is told by itself.
The item saved until then can say that a message waits for approval. Once all workers of the job have
ended, a fixed note under each such unread item says so (`#noteWorkEnded`), also if the owner stopped
them. It is saved together with what came of the work, so not while a call can still tell that. No model
reads the item, and nothing is taken out of it.

**Who decides that they heard it.** One place does, `readHeard` in `apps/control/src/heard-on-call.ts`,
for the answer, what a worker found, a rule or a reminder, what came of a watched thread, and work that
a call on another device was told of. What the call finds about it while it goes on is only a hint: it
keeps her from saying it twice, and never settles anything. The words are read after the call all the
same, also if nobody spoke after the call found it told. It lets news go only if a whole reading that
still holds finds in her words that she told them before they took their leave.
What came of an approval can only have been told since it was known. What a worker found can only have
been told in turns that began after it came in, also if they approved something in that job. She can have
said the same words earlier, about what another worker found.
Whatever else happens, the news stays as it was written. If something speaks for it that they heard it,
it stays unread and alerts no device: only one of two readings found it told, the call itself found it
told and the reading after the call cannot confirm that, she told it after their goodbye, or nobody
could read whether there was one. A failure, a question and what came of an approval alert them all the
same. News that nothing shows them to have heard alerts them as described
above, also if the judge failed or broke off. If a Reset comes in between, everything found out until
then is dropped and the check starts over without a model.

What the news asks them is read as well, also where the call itself found it told. If they approved
something for the work, she is still asked to write to them about it. A new source of news has to go through the
same place, and a row in the table "news from any source" in `job-alerts.test.ts` puts it through every
such ending. `news-settled.test.ts` lists every place that settles or removes what is owed, or marks it as
read, with why it may. It fails when another is added.

**What the entry keeps.** A job answers each thing as soon as it has it, and its result holds all of
these answers in the order in which they came. So "I'm still looking for Nora's message" stands there
next to that message, and "you have no reminders" next to the one that was set since. Once the call is
over, a judge reads what is open sentence by sentence (`EntryJudges.lines`), with the records of the
rules and reminders as they stand now and what both of them said since the owner asked, in order. A sentence goes if

- a later sentence or a record says what came of the same thing. It has to name which, and one that
  was written before it does not count.
- they took that request back, or answered what the sentence asks them. It has to name the turn that
  says so, and only turns of the owner can be named. The answer to a question that they dropped goes with it. News
  that they never heard of does not, such as that somebody waits for their decision: "never mind" can be
  said before anybody told them.

What a worker brought after the answer was written is read as newer than it. What it did not get done
before the job went on to something else is read as older, so "no draft was saved" goes where the answer
says that it is saved. If a job was to do two things and only one was done, the other stays. That holds
also if the job knew of it and its answer does not say so: something `undone` is always read beside the
answer. What stays of it begins with "Earlier in this work".

A courtesy goes if nothing else is left beside it. The records hold the reminders that were set since
the job began as well, because work that came later can have moved one.

It reads three times. Two readings have to agree, and on the same reason. If one of them finds that the
owner cannot have known of it, they cannot have taken it back either, and the sentence stays. Any other doubt or an error keeps the sentence. If the job
ended while she was still at something, that sentence stays, with a note that nothing more comes of it
by itself. The conversation keeps every reply as it was written, and "Show in conversation" on the
entry leads there. What a background worker found is not in the conversation, so it loses no sentence.
If none of it holds, as when they dropped that request, it is left out as a whole and stays in the
inbox as an entry that is already read and alerts nobody.

**What she had told them wrong.** She can say that something did not work, and the call ends before the
result that shows otherwise, or before she has put it right. A third question (`EntryJudges.toldWrong`)
finds the parts that prove wrong what she told them on the call and did not put right while they were
still there. It gets all that was said since the request, in order. Between the turns stands which part
reached her there, the turn with their goodbye is marked, and so is everything after it. Code only puts
these in their places and leaves out no turn: what a part means for words before or after it is for the
judge to say. The place of a part is the time that Live gave when it took the answer or the result, on
the same clock as the turns of that connection. Overseer keeps these only while it runs. The judge is
told of parts that never reached her on the call, and after a restart that nobody knows the order. It
reads three times as well, and two readings have to agree on the turn that was wrong. Such an entry
begins with that part, after a plain sentence that she had said it wrong. It is critical, so it alerts
their devices and stands above all others in the inbox until it is read. If she writes to them herself,
she is told to take it back first.

**What she says after their goodbye.** A second question (`EntryJudges.farewell`) finds the turn in
which the owner took their leave. What only her words after that turn tell stays in the inbox and alerts
no device, because they may not have waited for it. That includes a rule or a reminder, and a background
worker's result that the call itself found told. The goodbye is looked for in the whole call, over all
its connections, also if the news came in only after it. Each call is read by itself, so a later one
that ends without a goodbye takes nothing from an earlier one. If nobody can say when they left a
call, nothing that was said on it counts. The turns are read in the order in which they were spoken,
because the record can have a goodbye only after what she said to it. What came of an approval always alerts. In 16 recorded and made-up endings,
read 6 times each, the turn was found every time.

What the owner asks as they hang up is still judged and acted on, also if the provider ends the call
before the app reports the hang-up. If it may not have worked, or if it needed the screen, they get
an item that says so. A call that is only lost starts nothing.

Phone calls, public personas, excluded sessions and anyone but the owner receive none of this. Their
workers answer in plain text, as they did before. On the phone line, the owner's workers file results
on the owner's own call, and what comes of them after the call goes to the inbox.

## What she writes by herself

An answer that the chat already shows needs no second message. A worker's result that came in after it
does, and so does an errand or a coding job that ended. Kate writes those to the owner herself
(`own-posts.ts`), and the message alerts them like any other result unless they have it in front of them.

| What ended            | Where it waits until it is told                                         |
| --------------------- | ----------------------------------------------------------------------- |
| Background worker     | The `job_alerts` row of its job, and `brain_worker_runs`                |
| Errand                | Its inbox item, and an `item:` row in `job_alerts`                      |
| Coding job in T3 Code | A `coding:` row from its first instruction, then an inbox item as above |
| Message from a caller | Not told by her. It reaches the chat with the caller's exact words      |

- **One turn, no task.** Once the thread of the work is free and the chat answers nothing, she gets
  everything of that conversation that is untold at that moment, so jobs that end close together
  share a turn. No waiting time decides that.
  The work can have been done in another language, as a call abroad is, so she is told which one she
  speaks with the owner in that conversation: that of its persona. Goals, incoming messages and
  helpers are told the same. `card-language.ts` alone decides which chat a text belongs to, also for
  cards and fixed texts: the chat itself, for a call the chat that asked for it, otherwise the one
  that the owner used last. A question or report from an errand goes at once to another chat if only
  that one is open, and is then in the language of that one.
  Her only tool is `write_to_owner`. A waiting coding question has its own receipt. She can
  answer it directly through this tool from what she knows or ask the owner in chat with an
  alert. The owner can also [answer it in the inbox](#answer-a-coding-job-in-the-inbox).
  A question that leaves the thread’s pending list closes even if the answer’s receipt
  was lost. That its run ended closes nothing: the thread is read until T3 no longer lists the
  question or the owner has the job stopped. Whoever reads the thread takes over the whole list: what is
  not on it closes, and a new question of the same run is saved, also if Kate looks at the job or one
  of two is answered. A run that T3 does not name can be another one, so nothing new is taken from it.
  If T3 does not say which are pending, what is open stays open. The thread is
  read again, also after a restart, until T3 lists none. The end of the run does not wait for that and
  is told once. The job still reports how it ends. For other outcomes she writes a message and names
  the work it covers, says that the owner knows something already, or leaves it in the inbox. If she thinks they already know, the
  result still stays unread in the inbox without an alert, just as when she decides it needs no
  message. Only ordinary news can wait there like that because she finds it not worth a message. A
  failure, a decision, what came of an approval, a standing rule or a reminder that the work saved,
  and what both readings of a call found untold reach them with an alert, as they are. Work that was asked for on a call
  counts there also if nobody said a word after it, and typed work once she has spoken on one since.
  What they have probably heard does not come to her, unless it is longer than an inbox item can be:
  then she gets it to tell.
  She is also given those of her own messages in this conversation that the owner has not read yet,
  her answers to requests among them, and also an entry that has such an answer together with what
  workers found. If her new one makes one of them out of date, she names it in `replaces`, and its
  inbox item counts as read from then on. It stays in the chat or the inbox. What she does not name
  stays unread.
  What she writes outside the tool is not shown.
  The other tools of the conversation are withdrawn for this turn. The next request brings them back
  by name (`tools-again.ts`), so a report does not add all of their definitions to the conversation
  again. Only a tool that is new or has changed is declared in full.
- **Who knows the report.** She writes on the work thread, which receives the full reports it may
  read, including references and corrections. Only those reports count as given to that thread.
  When the chat has its own thread, it keeps its own record of which reports it has received.
  If a typed request interrupts her, she answers it first. In the chat that begins at once, without
  waiting for her turn to end. The report stays in the conversation. The instructions for using the writing tool apply only to her writing turn. When she resumes,
  she gets the full report for each open result, even if her thread already has it. The owner
  cannot see these background reports. Alongside each interrupted report she gets her answers
  since the interruption, with the same omissions and sources as chat history. If the separate
  chat received the report after the job ended, she knows she may have told the owner there.
- **An answer while a result waits.** Before a writing turn, the job judge checks any new visible
  answers to typed requests after the result arrived, across the owner's devices in the same
  conversation. Only if they clearly convey every outstanding outcome does the job go straight to
  the quiet unread inbox. What they convey of it is otherwise no longer open, for her, for the alert and
  for a call. Decisions and failures, including a worker's failure on a completed job,
  skip this check. In doubt or on an error, she still gets the writing turn. The check leaves the
  operator free for another request or a call.
- **Told once.** Whether each outcome is still untold is asked again in the transaction that posts. If
  the owner heard or read it while she wrote, or if it changed, nothing is posted and she is told so.
  An outcome that changed is offered again. The post, its inbox item and the end of the row are one
  transaction, so a restart neither loses the message nor sends a second one.
- **Heard on a call.** A worker's result that she told on a call is not posted. One that they may have
  heard only in part is still given to her, with a note that says so. Her last words are judged after
  the hang-up, and a verdict that comes in while she writes counts too.
- **An update of something watched.** On a call she gets it to say in the first pause. Something else can
  come up right then, so from there on it is followed like a result: she learns that nothing shows they
  heard it, and when she tells it is hers to decide. A newer update of the same thing takes its place,
  also one that she is not given, as in standby.
- **A message in hand.** When she takes on a message for which a card could open, she learns that it is
  only being prepared, that no card for it is open yet and that its final words are not known
  (`messageInHand`). Once one opens, she is given that and its text.
- **A coding job that is also watched.** Its end is told once, as the end of the job, since a watch knows
  only that the run is over. The watch leaves its event unread until then. If the job cannot be
  followed any more, the watch tells it. If the owner had the end from a watch before, nothing is
  posted, and what came of the job stays unread in the inbox without an alert.
- **A coding job that was stopped with its request.** That is told like any other end, because the
  owner stopped the request and may not have thought of the job. One that they had stopped by itself,
  or that a Reset ends, is not told.
- **Two minutes at most.** An outcome waits no longer than that for other work, for a call on another
  device or because she was interrupted, however often. The owner then gets it as it is, with an alert.
  Nothing begins that time anew except a restart. A card can hold the operator for days, so nothing
  waits with one at all, whichever came first. A card in the chat does not hold her up: she writes on
  the other thread.
- **The owner comes first.** A message, a call, a Reset or the switch ends her turn, and so does a
  request from somebody else who is on the line. What she has not posted stays untold.
- **During a call.** A call in the conversation of the job is told of a worker's result in the
  background, and what she did not say there follows after the hang-up. On a call on another device she
  is given a worker's result, or how a coding job ended, to say in a pause. It counts as told only once
  the owner has heard it. If they hang up before that, she writes, and knows that she had it to say.
  If no pause comes within two minutes, it alerts them as it is. So does a coding job, at once, if no
  call can be told: in standby, on the phone line, or if the outcome or its request may not be known
  there. An errand that ends during any call of the owner's still alerts them as it is.
- **One last request.** If the model finishes normally with work still undecided, the same turn
  gets one more request naming only those open IDs. The Brain requires a tool call on Fireworks
  and OpenAI Codex. Claude Sonnet and Opus 5.6 get the same reminder without a forced call. She
  still decides what to post, what the owner knows and what can wait quietly. The request ends
  after that response, even if it called the tool. A worker alert starts with the new result and
  keeps the earlier answer after it.
- **It never tries forever.** If her turn fails, takes longer than two minutes or ends without a
  decision, or if three of her messages are refused, the owner gets the outcome as it is, with an
  alert. `own_post.failed` in the diagnostics log has the reason. The same happens if the switch is
  off, or if no model may read the outcome.
- **Data stays data.** The outcomes are outside background, fenced and one JSON line each. The message
  has the sources of what she was given. The notification says only that a job is finished, failed or
  needs a decision, as before. The inbox copy follows the same limits as the conversation on
  other devices. A Reset does not release the results of an earlier request, even if they reach
  the inbox afterward. A call checks the sources again at the pause when it can say the result.
- **The switch** is one row in `own_writing`, read and changed through `GET` and
  `PUT /v1/settings/own-writing`. It governs unasked messages in chat. She can still tell the
  owner on a call when it is off. If they hang up before hearing the result, it alerts them as it is.
  A change made on another device in the meantime is refused with the current value.

**Adding a cause.** Something else that ends, such as a watch, needs no path of its own. If its outcome
is an inbox item, save it with normal priority and call `JobAlerts.tellItem` with its key in the
same transaction. Name its sources in `itemSources`, or no model reads it and it alerts the owner
as it is.

## Answer a coding job in the inbox

When a coding job in T3 Code asks something, its inbox item has all of its questions, with every choice.
The owner answers there, on any of their devices, by choice or in their own words. One request can hold
several questions. Nothing goes out until each of them has an answer.

- **It asks for no approval.** The item is the same one that alerts today. The question
  does not appear in the chat unless Kate writes about it.
- **An agent wrote it.** The question is shown in full and as plain text. Links in it don't open.
- **The same path as other cards.** `conversation.cards` carries these questions in `inbox`, which older
  apps ignore. An answer is a `conversation.answer` with a `QuestionRespond` command. Older apps keep
  showing the question as text, without a form.
- **One answer counts.** `CodingInbox` passes it to the lane that sends Kate's own answers, one at a time.
  The lane reads the thread first and sends only if T3 still lists that question. The receipt in
  `command_receipts` is saved before the answer goes out, and nothing sends it a second time after a
  restart. If T3 then turns out to be down, the receipt is removed, because nothing was given.
- **One account of it.** The item, the chat and the calls all read the same: the last answer of the owner
  that T3 confirmed. Without one, an answer of Kate's or a stop settles the question, and answers that T3
  never confirmed did not count. They are named, all of them, only if nothing else is known.

| What happens                                                 | What the owner reads                                                  |
| ------------------------------------------------------------ | --------------------------------------------------------------------- |
| T3 took the answer                                           | The item says what they answered, on every device                     |
| Kate answered it, or it was answered or withdrawn in T3      | The item says so. Words that were not sent stay beside it             |
| The job was stopped, or cannot be reached any more           | The item says so, and names an answer that T3 had not confirmed       |
| T3 cannot be reached now                                     | The answer was not sent. What they entered stays, and they can retry  |
| T3 refused the answer                                        | The question still waits                                              |
| T3 did not confirm it, or the daemon restarted while it went | It is not confirmed. They can send it again, and T3 counts one answer |

Kate learns the question and the answer: in the call that is open or in the next one, and once in each
thread that talks with the owner. She is told how it stands as the item says it: T3 took the answer, or
did not confirm it, and the question is over, or its job is out of reach and it may still wait in T3
Code. Another device's thread or call learns it only if that conversation is shared with the other
devices and everything behind the job may be named there. After a Reset of the conversation that started
the job, she learns it nowhere.

A question has no form, and is answered in T3 Code, if its card is above 200 KB as the apps get it, does
not fit their schema, or lacks IDs or distinct choices to answer by. One such card would otherwise cost an
app its connection or all of its cards. When the daemon starts, a question that has waited since before
its item was marked as one gets that mark.

## Which model does what

Settings → Worker models, shared by Mac, iPad and Android through
`GET` and `PUT /v1/settings/worker-profiles`. A choice is saved at once, and typing when it pauses or
the field is left. The outcome is shown beside the profile that was changed.

| Profile              | Default                               | Billing                          |
| -------------------- | ------------------------------------- | -------------------------------- |
| Everyday work        | DeepSeek V4.1 Flash, Low              | By use                           |
| Investigations       | GPT-6.1 Terra, Medium, Fast requested | ChatGPT plan                     |
| Complex optimization | Claude Sonnet 5.6, Medium             | By use, on the Anthropic API key |
| Business calls       | GPT-6.1 Terra, Low, Fast requested    | ChatGPT plan                     |

Kate reads each description with its model, effort and billing, and chooses with
`spawn_agent({ profile })`. No code looks at the wording of a request. Without a profile, the usual
worker model runs. The descriptions carry the evidence: in the earlier experiment Terra gave the same
wrong optimum twice and was confident both times. Kate is told to pick the optimizer from the start,
because a worker cannot be relied on to hand such a job over.

- A worker whose model has no credential, or an expired sign-in, is refused before it starts. No other
  model is tried.
- An optional monthly limit covers workers started from a profile on models billed by use. It is
  checked before each turn, so a running worker can finish over it. Deleting a conversation does not
  lower what was spent. The default is no limit.
- The requested tier and the tier the provider reports are stored separately. Codex can report
  `default` for a priority request that did run faster.
- A plugin skill that names its own model or effort still overrides the profile for that turn.

## Business calls

A call that Kate places to a business runs on the Business calls profile. Her own Brain keeps its
model. The voice on the line is unchanged too: the profile decides which Brain model works for it.

- **Read once.** The model, effort and speed are read just before dialing and kept for that call. A
  phone that reconnects, a daemon restart or a change in Settings does not move it. After a restart
  while it rings, any outbound call that connects within three minutes takes the model that was
  dialed. It connects without its brief, as before. A redial is a new call and reads Settings again.
- **Refused, not replaced.** If the model has no credential, its sign-in has expired or it does not
  offer the saved effort, nothing is dialed and Kate gets the reason. A call for later is refused the
  same way, before it is promised, also when the owner has just approved it. It is checked again when
  it is due, and so is the closing time, because a sign-in check can outlast it. A refused retry waits
  for the owner with the reason on the errand and in the phone inbox. An exhausted plan limit is only known
  once a request is sent, so it can still fail during a call. No other model is tried then either.
- **No extra context.** The profile names a model and nothing else. The call has the brief it had
  before, and what it may agree to has not changed.
- **No monthly limit.** The limit covers workers. It never stops a call.

These stay on Kate's own model, as before: inbound calls, including a business calling back, the
callback that brings the owner a question, a call Kate did not place, and a call already in progress
when a version with this change starts.

`business_call_models` in the ledger has one row for each such call: the errand, the provider, model,
effort and tier that were requested, and the models, efforts and tiers the provider named. A
simulated call copies the same record to `businessCalls` in its `report.json`. It has no transcript
and no key. `usage_events` has the tokens of each request, and `phone_errands` with
`phone_inbox_items` has the outcome and what stayed open.

Codex can name another effort than the one requested, because it reports the thread's default while
the chosen effort travels with each turn.

## What is proven

Tests with synthetic workers and a loopback provider cover delivery by all three paths, every
outcome, correction, staleness, compaction, revoked access, reopening after a restart, the settings,
the limit and both tiers. Business calls run through the real runtime and Brain against loopback
providers: the model, effort and tier on the request, a change during a call, reconnecting, a
restart, a refusal before dialing, and Kate's own Brain staying on another model.

The settings page was opened in the Android app on an emulator and in the Mac app in a virtual
machine, in light and dark, with a save, a refused save and a change made on another device. On an
iPad simulator it passed in light and dark, with touch, scrolling, saved and refused changes. A
JavaScript stand-in took the place of the native bridge there.

## What is not

- **The model evidence is small.** Five synthetic typed requests ran once each with the present
  wording. Every worker filed a result and Kate used it. The answers matched the known solutions. She
  named a profile for four of the five jobs, and gave one optimization to Investigations, which
  reported that the records held two mandates and solved both. With the earlier wording she named a
  profile once in six jobs. In that job she had the right result, worked it out again herself and ran
  out of output before answering. One run each does not show how often either happens.
- **No live call has used a result**, so nobody has listened to how she speaks about one.
- **No real call to a business has run on the Business calls profile.**
- **The iPad app's own request path is unproven.** It compiles, and the page was only used with the
  stand-in. With the app dark and iPadOS light, the native list of a dropdown stays light on every
  settings page.
- Staleness is known only within one session, and only when a job names its project and revision.
