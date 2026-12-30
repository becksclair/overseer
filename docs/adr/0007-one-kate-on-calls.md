# ADR 0007: One Kate on Calls, One List of Requests

- **Status:** In part. **Step 1, the list, is accepted and being built. The call part (steps 2 to 4, with 5 and 6 that rest on them) is shelved since 2026-12-29,** see [below](#what-is-shelved-and-what-stays).
- **Proposed:** 2026-12-29
- **Extends:** [ADR 0005](0005-one-continuous-conversation.md) and [ADR 0006](0006-persistent-objectives.md). It replaces one rule of ADR 0005: that the Brain on the owner's calls has no personality of its own (§2). Two others stay in force, because what would have replaced them is shelved: "the tuned call path stays as it is" (§2), and that after each call a model judges whether she told each answer (§3).
- **Evidence:** the code at `3d4bcfcdd` (v17.24.1), 73 recorded lab calls, 218 written stop cases, 36 whole live calls in the lab and 76 short live probes. See [Can Kate read each turn of a call herself?](../spikes/one-reader-2026-12-29.md)

## What is shelved, and what stays

**Shelved on 2026-12-29: the new call path.** Kate reading every turn of a call herself, one rule for when a result goes to the voice, one helper per request, and the deletion of today's path. Nobody builds, probes or tests it.

**Why.** 16 pairs of whole calls were placed in the lab, a prototype of this design against v18.1.0, and blind listeners heard them all ([numbers](../spikes/one-reader-2026-12-29.md#whole-calls-live)).

- 7 of 16 calls passed on the new path, 8 of 16 on today's. Personality was good in every call on both.
- The owner waited about 10 s longer for an answer at the median, once the delays of the lab itself are taken out.
- It did not cure talking over the owner either.

**What would reopen it:**

- requests are still missed on real calls after the present fixes, or
- there is a way to be as fast as today. The quick question that was tried is not one.

**What stays:**

- **Step 1, the list,** for the chat, the app and today's calls. It has to stand by itself, so what in it only made sense with the new path is dropped, see the table.
- **On the owner's own calls the part that thinks is Kate herself** (§6), with the persona, memory and standing wishes of the chat. It needs nothing else of the new path and is built by itself. Calls with other people and the public personas stay as they are.

**Dropped from step 1:**

| Part of the list                                                                                            | Why it goes, and what holds instead                                                                                                                             |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request`, Kate's sentence that stands alone, and `kind`                                                    | Only a reading of each turn could write them. The row shows the title or the words of the work.                                                                 |
| `after`, the order between entries                                                                          | It was for one helper per request (step 3)                                                                                                                      |
| `deliveries`: given to the voice, speech followed, interrupted, spoken over, to nobody                      | The new path would have written them. Today's judgment of a call says what was told, and it decides only whether a row is folded and whether there is an alert. |
| `got it`                                                                                                    | The same reading. A row that looks untold stays open until the owner sees it.                                                                                   |
| `which`, `not listed` and `later` as operations                                                             | The same reading. In the chat Kate asks or looks by herself.                                                                                                    |
| An entry for a question that no work was started for, and two entries for two requests in one task          | An entry begins with work, so a question that started nothing is not on the list, and two requests in one task are one entry                                    |
| "On a call only the reading creates, corrects or stops an entry"                                            | On a call code does it, from the receipts of today's path                                                                                                       |
| Words from the last breath go to their entry through a reading after the call                               | Today's path hands them over after hang-up, and the entry follows from that work                                                                                |
| Agreed terms of an approval on the entry (step 6)                                                           | Approvals stay as they are                                                                                                                                      |
| Anything kept ready for a switch: a flag, a second source for "told", unused event types and unused columns | There is no switch                                                                                                                                              |

**What holds in step 1 without the new path:** a question to the owner keeps its entry open. An entry records what its work made and how that stands now. A draft, a reminder or a wish is done only with the receipt that it was saved. Every result stays, word for word. Watches are entries. The chat can change or stop one request and leave the others alone.

Everything below is the design as it was tested. Where it speaks of steps 2 to 6 it is kept for the day that one of the two reasons above comes true.

## In short

On a call, the live voice is Kate's mouth and ears, and Kate herself decides what the owner wants. After each thing the owner says she reads the conversation and one list of open requests, and says what changes on it: something new, a correction, a stop, or nothing. Code records what happened to each request. The app, the chat and every call show that same list.

This would have replaced about fifteen small judges and 8,000 lines that now guess which words belong to which job and whether the owner heard a result.

## Context

### Why the call path keeps growing

Since 10 December, 416 commits touched the gateway (`packages/provider-openai/src/index.ts`) and its judges (`intent.ts`). By their titles, 57% are about which request was meant or whether a result was told. The gateway grew from 2,322 to 13,671 lines, the judges from 641 to 5,216. There are five causes:

1. **The voice hands over an event without words.** `session.delegation.created` carries an ID and a time, not the request. The gateway finds the words by timers and order.
2. **No single record of a request exists.** A call has one `work` slot. Around it, about ten stores each hold a part: unheard answers, unheard looks, worker results, job alerts, words said elsewhere, and fields of the gateway.
3. **Each judge sees a slice** and has its own threshold. So two of them can contradict each other about the same words.
4. **The voice and the Brain are two persons.** The Brain is told that the persona "informs your judgment, not your identity". It works from a few lines of the call and writes text for somebody else to retell.
5. **The daemon decides when news is told,** although it cannot tell a silence from a goodbye.

### The path of a request today

Judges are in _italics_. The date is that of the commit that added the part.

| Situation                        | What happens on the way                                                                                                                                                       | Added for                                                               | With one list                                                             |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| **Plain request**                | 1.6 s turn gap, or 0.9 s after a hand-off. _Turn classifier_ with up to 17 side questions. `missedDelegationMs` 2.5 s and `orphanDelegationMs` 3 s pair words with hand-offs. | The voice hands over too early, too late or not at all (26 Nov, 17 Dec) | One reading. The timers and side questions go.                            |
| **Preference said in passing**   | _Lasting wish_, _Wish_ and _Rule change_ judges, then `findUnsavedWishes`                                                                                                     | Wishes got lost (26 and 27 Dec)                                         | Part of the same reading                                                  |
| **Correction**                   | _Puts right_, _Asks more_ and _Changes kept_, then a steer into the one running job                                                                                           | A correction started new work, or changed the wrong rule (26 Dec)       | `change` on an entry                                                      |
| **Stop**                         | _Called off_, _Stops_ and _Which job_, `settleStop`, `lateStopMs` 5 s                                                                                                         | The wrong job stopped (26 Dec)                                          | `stop` on an entry, or a question                                         |
| **Second request during a job**  | Steered into the running job. In one recorded call, an answer found after 155 s reached the owner after 200 s.                                                                | One `work` slot                                                         | An entry of its own                                                       |
| **Result while the owner talks** | _Heard_ judge, `unheardQuietMs` 8 s, _Answer picker_, _Reply_, cues to try again                                                                                              | Results drowned out, or told twice (26 Dec)                             | Waits until it is her turn. What was played is recorded.                  |
| **Hanging up with open work**    | _Hangup_ (0.7), _Last words_, `routeAfterHangUp`, the note left in the app                                                                                                    | Last words lost, goodbyes misread (24 and 26 Dec)                       | The words are read like any others. The app shows the entry.              |
| **Restart**                      | `recover`, `recoverTaskDispatches`, `carryOver`, `restateTakenIn`                                                                                                             | Work done twice or forgotten                                            | The list is on disk. Only facts of the work are settled again.            |
| **Phone line**                   | _Code_ judge. On a call that asks for the passphrase nothing counts before it. Words said in one breath with it are held in memory (PR 915).                                  | Strangers on the line                                                   | Stays. The held words go to the first reading after the right passphrase. |

**Facts and safety stay in code:** the caller's number, the passphrase, what the caller's line may do, card taps, what was bought or sent, spending limits, "nothing twice", source labels and forgetting.

## Decision

### 1. One list of requests

The daemon keeps every request in one place, whether it was said on a call, typed or sent from the phone.

| Field              | Holds                                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------------ |
| `id`               | Stable for good. Workers, corrections, stops and results use it.                                 |
| `source`           | The turn that started it, its line, and whether the line was verified                            |
| `words`, `request` | The owner's own words, and Kate's one sentence that stands alone                                 |
| `kind`             | Errand, question or preference. Only an errand can lead to spending or sending.                  |
| `after`            | Entries that must finish first                                                                   |
| `state`            | Asked, working, waiting for the owner, done, failed or stopped                                   |
| `changes`          | Each correction or answer, with its turn                                                         |
| `work`             | A pointer to what does it: a worker, a reminder, an objective, a card or a task                  |
| `results`          | Every answer word for word, with time and sources. A later one is added and replaces none.       |
| `looked at`        | Each place searched for it: read, still being read, or could not be read                         |
| `made`             | Each thing the work has left somewhere: a draft, a reminder, a saved wish, with its place and ID |
| `deliveries`       | For each result, what is known about telling it (section 4)                                      |

Approvals add the agreed terms in step 6 (section 7).

**Who writes it, and from when:**

|                                | Step 1: the list exists, calls still take the present path                                                                                                                   | From step 2, on a call with the new path                                                                                        |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| **An entry begins**            | By code, when work starts: a dispatched task, a helper, a reminder, an objective or a card. It keeps the turn that started it. Two requests in one task are still one entry. | By the reading, before any work starts. Two requests are two entries. A question that nothing was started for is on record too. |
| **It is corrected or stopped** | On a call as today, and the entry follows from the receipt. In the chat Kate has the list before her and two tools, `change` and `stop`, which take an ID.                   | By the reading. The chat stays as in step 1.                                                                                    |
| **Its state moves**            | By code, from receipts                                                                                                                                                       | The same                                                                                                                        |

So step 1 needs no reading and no model of its own. In the chat it never needs one: there Kate already reads every message herself, and what she starts makes the entry.

- **On a call only the reading of the owner's words creates, corrects or stops an entry.** The voice's hand-off never does, and neither does a silence, a filler or a sound. In a recent lab call a bare "Oh" was enough for the automatic recovery to start a job.
- **Only code writes facts:** started, finished, failed, tapped, sent, offered, played, seen. A fact needs a receipt from what did it.
- **"That is all" needs the places behind it.** In two recent lab calls she said that only one person still owed the owner an answer, while the search of the messages was still running and the mail could not be read. So an entry says which places were read, which are still being read and which could not be. Code writes that from the lookups themselves. The voice gets it with each result, and Kate sees it in the list.
- **It points and does not copy.** Task dispatches, helper runs, reminders, objectives and cards keep their own tables. The state of an entry is derived from them. An objective is one entry however long it runs.
- **Watching something is a request like any other.** "Keep an eye on that thread and tell me when it is done" is one entry, whether the thing watched is a thread of another agent, a chat or a mailbox. Its `work` points to the watch or the rule. Each thing that happens there (a question, something to approve, the end) is a result of that entry and follows the same rule as every other: it stays untold until the owner has it, on a call, in the chat or in the app. The entry is done when the watch ends, not when the first news of it was told. Since PR 953 today's path keeps the news of watched threads in a store of its own (`t3-watch-news.ts`) and puts what was not heard into the inbox. With the list there is one place for it.
- **A row about something that was made shows that thing as it is now,** not the last sentence about it. In a live call the last answer about a draft said only that it had not been sent. The prototype showed only the last answer, and the words of the draft were gone from the app. So every answer stays, and the row shows the draft itself from `made`, or the reminder with its present time, or that it went off and when.
- **It survives.** Two tables in the ledger hold the entries and an append-only log of events. After a restart, open work is settled from its own receipts, as today. Reset ends the thread and leaves open entries. Forgetting a turn removes the entries that rest on it, as ADR 0005 has it.
- **A late addition reaches the running work.** Words from the last breath before hang-up are read after the call has ended and go to their entry, and from there to its worker.

### 2. Kate reads each turn as her own first step

When the owner pauses, the model that Kate runs on for calls gets her own prompt, the conversation word for word, the list, and what was just said. It answers with operations and nothing else:

- `new`, with the request and her first move for it. A question about the owner's own life, such as "did I ever tell you the name of …?", is one too when the answer is not in front of her: she looks for it. So is a question that the voice was answering by itself when the owner came in, if what they asked is still owed (below). Two separate things make two entries. The first move can also be to give the words to a handler (section 8).
- `change`, on an entry: a correction, an addition, an answer to what it waits for, or the go-ahead for something that waits.
- `stop`, on an entry.
- `which`, when it is not certain what they want stopped or changed. The voice then asks.
- `got it`, on an entry whose telling is still open: what the two have said since shows that the owner has the answer (section 4).
- `not listed`, when they want something stopped that has no entry. She looks for it where such things are kept, and stops nothing else instead.
- Nothing, for talk. This is most turns.
- Two marks: that they are leaving, and that they want quiet, have stepped away for a moment or have turned to someone else.
- `later`, on a new or an open entry: they want this one done now and told later (section 4).

**What the voice answers by itself can be cut off too.** For "what have I got on today?" she has the plans before her, nothing is started and no entry exists, so nothing would remember the question when the owner speaks into her answer. Code marks in the conversation where her voice was cut off and where the owner's words lie over hers. If the answer is still owed, the reading makes it an entry with what is missing. It goes out by the one rule, and it stands in the app if the call ends first. Mostly the owner has what they wanted, and then nothing is made of it. A sound such as "mm-hm" or "oh" is no question.

**She looks before she asks, and a question handed back to her goes on.** In one live scene both versions asked the owner for something that the web had, without looking there. The owner handed the question back, and on both the request was left undone. An entry waits for the owner only when neither the places she may look in nor the conversation have the answer. "You choose" is an answer like any other: a `change`, after which the work goes on with what is most likely and says so in its result. Spending and sending keep their own rules.

**Only a finished reading sets or clears a mark.** Until then the last one holds, also when new words have come. After "oh wait, one more thing" in a goodbye the mark is gone once that is read, and the voice answers by itself in the meantime. In nine such places of the recorded calls that took 1.3 to 2.3 s, and once, in a slow spell, 12.2 s.

**Timing.** The reading begins after 0.5 s of silence, and the words count after 0.9 s. If the owner goes on sooner, the reading is void: it is aborted, never becomes part of the thread, and the next one does not wait for it. Those that count follow one another, so none is lost and none overtakes.

**What has been read is never rewritten.** Each call has one thread for its readings. A reading adds the new lines and the list as it now stands at the end, and changes nothing above. The provider then finds the rest in its cache: with 28,000 tokens before each question, 97.7% of the input came from the cache on Terra, 97.8% on Sonnet and 93.2% on DeepSeek. Before this rule Sonnet found nothing and cost five times as much. A test compares each request as it is sent with the last one, the last question included, and fails when anything before the new part differs. It covers void readings and repeated requests. That matters because a miss shows in no error, only in the bill and the wait.

**It does not wait for her other work.** No tool runs in the readings' thread. The first moves are carried out in the one lane beside it (section 3), and what comes of them is a new line in the next reading. So a reading never stands behind a longer turn of hers. This is the form that was measured. After the call, what was read and done joins the one conversation in order.

**The hand-off ID is an address, and it keeps the line awake.** It tells the voice that its hand-off was taken up. No words are matched to it. If the voice does not hand over, nothing is missed. A hand-off that comes without new words starts a reading too, and Kate holds the conversation against the list. Today such a repair is judged by the last words heard, and in two lab calls it was held back because those were only a filler.

**One rule for all hand-offs of a call:** they stay open while any entry of this call is worked on or has a result that the voice was not given. A hand-off counts as open work itself until both of these are true: 1.5 s have passed since the end of the owner's voice and every reading that it started or waits for is finished, and a spoken "nothing was started" (next point) has gone out or been dropped. The voice hands over about 0.9 s after the owner stops, while the last words arrive after 1.1 to 1.4 s, so an earlier reading could seem to cover it. When nothing is left, whatever the last thing was, they are closed together under the next turn she begins, or when nothing has been heard for 60 s. While the mark for quiet stands none is closed for silence, and while the owner is leaving none is closed at all: the end of the call does that. In a live call a closing during the goodbye made her begin her recap a second time. In the probes nothing was heard of a closing under her own words, in either language, as long as she had answered. That is why the next point matters.

- **A hand-off with nothing to do.** The first finished reading that covers everything said before the hand-off decides. If it changes nothing, the voice always learns that nothing was started, with the words this is about and never with the ID. If other work is open, a silent line in the status note says so. If nothing else is open, it is told aloud: nothing was started for "…", so if you have not answered yet, answer now or say that you do not know. That goes out by the same rule as a result (section 4). When newer words take its place, it is sent as the silent line instead, so that a stray "mm" does not lose the question. If an entry already rests on words from the same breath, only the list is sent. Both forms are needed. With the silent line alone and nothing else open she left a question without an answer or handed it over again. The spoken one, sent while a search was running and after she had answered by herself, made her speak as if that search had ended.
- **Handed over again without new words:** one more reading at most, which is told that the voice has no answer to this itself. Kate then takes it as a request, if only to say what she knows. So no question of the owner's stays without an answer, and nothing goes round in circles.
- **The ID never travels with a result.** Closing a hand-off after a long silence lets the line fall asleep at once. In a probe the result went out with its ID after 130 s of silence, she said "Ah," and was asleep before the rest.

**What the owner hears meanwhile.** The voice reacts by itself, at a median of 0.9 s. It may say that it will look. It is told not to say that something is done, stopped or sent before the list says so. If the voice has promised one thing and Kate decides another, the list changes, and the voice gets the new status before anything else.

**When it takes too long.** After 6 s the request is sent once more, and the first answer wins. **No reading is given up for being slow.** At 12 s the voice gets a silent note that the last words are not taken down yet, and a late answer counts as any other. An attempt without any answer after 60 s counts as failed, because a dead connection would otherwise hold up the rest of the call. The slowest of 2,882 answers took 22 s. If both attempts fail, the same words are read again after 1, 2, 4 and then every 8 s, whether or not somebody speaks, until the call ends. So a last request that is followed by silence still gets done. After the call they are read once more, and if that fails too, they stand in the app in the owner's own words, as asked and open. The operations of a reading are applied once, under its number, so a second answer to the same words can start nothing twice.

In a slow spell 30 of 629 readings on Terra took longer than 12 s, in 20 of 32 calls, and two of them held the goodbye. With a cutoff those words would have been put off.

### 3. Separate requests run separately

**There is one lane beside the readings: Kate at work.** It is one thread for the call. It does the quick first moves itself, such as a reminder, a preference or a look at the calendar. It gives everything longer to the helpers that exist today, one per request, under the ID of its entry. And it writes the news. It sees what the readings see, the conversation and the list, and also every finding word for word. A finding that comes in reaches it between two steps of its turn, or starts one. It holds nothing long itself, so that news does not queue behind a search. What that queue costs in practice was not measured. The live calls measure it.

- Requests that depend on each other keep their order through `after`.
- A stop or correction goes to one ID. It cannot touch another entry, **also when both are being done in the same turn or by the same helper.** That run is then told what is no longer wanted and goes on. Only a run with nothing left to do is ended. In two recent lab calls, dropping one question also stopped the change of a reminder. In one of them the reminder stayed wrong, although she had said that she was fixing it.
- A finished helper reports to its entry. It does not wait for its neighbors.
- **A question to the owner is not a result.** On ten pairs of live calls three questions stood as "done" in the app on the new path, and five on today's. Two of the three were the notes for the voice that are described below. In one call on today's path the owner then named her station, the words were read 40 s later as nothing to do, and the train was never looked up. So whoever does the work says which of the two a message is, as a field and not by its wording. A question sets the entry to "waits for an answer" and stands there as it was asked. The owner's answer is a `change` to that entry, and the work goes on with it. Until then the entry is open, in the app and in what she says at the goodbye.
- **A correction goes to the work together with what that work has already made.** In a live call the owner asked for a draft and gave the details a moment later. The reading was right: one entry, then a `change` to it, and the same helper got the correction. But the first draft was saved by then, nobody told the helper that it was to be replaced, and it saved a second one beside it. So the entry records what was made, from receipts, and a `change` or a `stop` hands that on as a fact: this stands already, and this is what they want now. What to do about it stays with whoever does the work: change it, replace it or, if the owner wants both, keep it. If something earlier still stands at the end, the entry shows it.
- **News of an entry that was stopped is dropped, and news of one that was changed is written anew,** as long as the voice has not been given it.

**What is to be left somewhere is done only once it stands there.** The owner asks for a message that they will send later. In 13 pairs of live calls 2 of 10 such messages on the new path, and 4 of 11 on today's, were never saved: the text was only in the answer of the work, or only spoken. In some of these she spoke of the draft as if it were there. So a draft, a reminder or a saved wish is done with the receipt in `made`, and not with a sentence about it. Without the receipt the entry stays open and goes back to the work once. If it cannot be saved, the entry says so and shows the text, and she says the same.

**Nothing is handed back to the voice to answer.** Today the operator may leave a question to the voice when only the call holds the owner's calendar, inside a tag that the owner does not see. In two of ten live calls the new path did that, and the question itself was filed as the finished answer. The app said "done", nobody had looked, and in one goodbye she promised news that could no longer come. On this path Kate at work reads the calendar of the call herself, with the tool that exists for it, and is told of no such tag. An answer without a word for the owner is no answer: the entry stays open.

No new kind of worker or slot is added.

### 4. Telling a result

**Kate writes the news herself,** from the exact findings, with the list in view. She starts as soon as the finding is there, and needs 1.6 s at the median and 2.0 s at the 90th percentile. No separate step rewrites it. If several things wait and there is room for only one, such as in a goodbye, she puts what went wrong or needs the owner before what went well. That is her judgment and not a rule in code. The voice gets her text and says it. In a silence it begins 0.6 s later.

**One rule decides when.** A result goes to the voice when the owner is not speaking, their voice ended at least 1.5 s ago, and everything they said has been read. The mark for quiet always holds it. The mark for leaving holds it only while nobody speaks, so that a result which is ready can still go into her goodbye.

Apart from the mark for leaving, it makes no difference to this rule whether she is speaking. So an "espera" that the owner says into her turn holds a result back like any other words. **While the owner speaks nothing of the list goes to the voice:** no result, no cue, no status. The hum and the "still working" cues are for silences only. Notes on tone and from memory keep their present times. Two counts, over 46 and 51 recorded calls that partly overlap, found that no kind of message sets off more starts over the owner than chance.

**While the owner wants quiet, nothing at all goes to her,** notes on tone and from memory included. They wait until the owner is back. In ten one-sided probes each, a result that landed after "wait" or "espera" made her break the quiet in 9 when it was given to be said, in 8 when it was given only silently, and in none when it was held. Then she told it in all ten, 3 to 11 s after the owner was back. **One line is the exception:** that they are not listening right now, and only when she already holds a result (below). In ten sessions with it she kept the result each time, said nothing more until the owner was back, and then told it. In ten without it she told it into the empty room six times (p = 0.01).

**A wish about when to be told changes only that.** With "look it up, but don't tell me yet" the work begins at once and its result is written to the list in full. If the owner wants quiet altogether, that is the mark above. If the wish concerns one result, the entry is marked `later`, and nothing of that result goes to the voice until a reading takes the mark off again: they ask for it, or what they wanted to wait for has come. If the call ends first, the row stands in the app, without a notification. Whoever does the work never learns of the wish. On today's path the helper took such words as meant for itself, and returned nothing or held the result back. `later` has not been measured yet.

**The list is her only source of news about what was asked.** On a call with the new path four side channels of today are shut: the results of background workers among the background facts, the receipts that something is "already done", "you were given this 12 seconds ago", and the replayed dialogue. The first calls with the prototype still had them. In one, such a receipt went in while the owner had stepped away, and four seconds later she told the news to nobody.

**What she does by herself stays free.** Her laughs, her "mm-hm" and her reactions while the owner speaks are the voice's own, and nothing here holds them back. The owner likes them, also over their own words when the two are joking.

**The waits in the rule** are two. 1.5 s after the end of the owner's voice, because 90% of the last words have arrived 1.4 s after it. A shorter wait gains nothing before 0.6 s and puts more results on words that are still on their way: 2 of 186 with 1.5 s, 11 with 0.9 s, 19 with 0.6 s. And 3 s for a sound without words: if a reported voice brings none by then, it is a television, a guest or her own loudspeaker, and no longer counts. The first word of the owner comes after 1.3 s, for 90% within 1.8 s.

**Why everything has to be read first.** She begins to answer 0.9 s after the owner stops, and a reading takes about 2 s. An earlier version of this design gave her a result as soon as she spoke. Replayed, 122 of 187 results then reached her while words of the owner were still unread, and 14 times these words were a goodbye, a wish for quiet or a "forget it".

**Who says that the owner is speaking.** Not the provider: its events for the start and end of speech never came in 46 recorded calls. Words come late, the first 1.3 s after the sound begins and the last 1.1 s after it ends (medians). A gateway that goes by words would put 37 of 190 results on top of the owner. So whatever holds the microphone reports when the owner's speech begins and ends. The desktop app has such a signal for Mac control, and the phone line bridge measures the caller's voice already. Both have to be sent on. Android gets one in step 2. The owner mostly calls from the phone, so the flag is not turned on for the owner's calls before that one works. Where no report comes, words stand in.

**When the report misses the owner under her voice.** That happens on a loudspeaker, where her voice comes back into the microphone. Tests with recordings and a simulated loudspeaker missed 8 to 9 of 18 utterances at equal loudness and 12 to 14 of 18 when she was 10 dB louder. A result may be given while she speaks, so such a miss can put one on top of the owner. The recorded calls were replayed with these rates:

| The report                                       | Results given on the owner's voice | Given before a goodbye, a wish for quiet or a stop was read |
| ------------------------------------------------ | ---------------------------------- | ----------------------------------------------------------- |
| Perfect                                          | 0 of 186                           | 0                                                           |
| Loudspeaker, with the measured misses (six runs) | 7 to 11 of 186                     | 0                                                           |
| Everything missed that begins under her voice    | 10 of 186                          | 0                                                           |
| No report at all, words only                     | 37 of 190                          | 2                                                           |
| For comparison: today's path                     | 66 of 168                          |                                                             |

**So the rule stays as it is on every route.** Two other forms were replayed. Letting words hold a result as well changes nothing, because unread words hold it already. Giving results only in her pauses on a loudspeaker brings it down to 2 to 4, but 23 results that are told today would not be given at all. That is the worse trade.

- **Stopping when the owner comes in does not depend on the report.** The voice hears the microphone itself and takes its turns by what it hears. The report only tells the list.
- **What tells the call that the owner came in** is whichever comes first, the report or the first word, which arrives 1.3 s after the sound begins (median). A telling counts as interrupted by either one.
- **What matters most is the report while she is silent.** If it starts 0.5 s late there, or ends 0.6 s early, about as many results land on the owner as with every interruption missed, and two of them before a wish for quiet had been read. False starts from her own voice cost only time: up to three a minute change nothing that can be measured, six a minute add about 2 s to the wait.

**Why while she speaks, and not only in silences.** An earlier version waited for a silence. In lively talk there is none: 31 of 194 results found no opening, and 23 of those are told on the call today. A result that comes while she speaks does not cut her off. In the probes she finished her thought, once a story of 30 s, and then told it, or told it inside the story and went on with that, in six of six cases and in both languages. When the owner came in first, she told it in her next turn. In the recordings she told 55 of 63 results that today's path gave her while she was speaking (77 to 94%), 36 of 39 given in a silence, and 51 of 66 given on top of the owner.

**What that costs in time,** estimated on the 73 recorded calls, with the time Kate needs to write included. Median and 90th percentile:

|                                                                       | Today                       | As soon as she speaks      | **Present rule**            | Present rule, by words only |
| --------------------------------------------------------------------- | --------------------------- | -------------------------- | --------------------------- | --------------------------- |
| Results that reach the voice during the call                          | 165 of 194 are told         | 187 of 194                 | **186 of 194**              | 190 of 194                  |
| – told today, and not given here                                      |                             | 6                          | 3                           | 2                           |
| Given on top of the owner's voice                                     | 66 of 168                   | 0                          | **0**                       | 37                          |
| Given while words of the owner were not read yet                      |                             | 122                        | **2**                       | 42                          |
| – that said goodbye, "be quiet" or "forget it"                        |                             | 14                         | **0**                       | 2                           |
| From the finished result until the voice has it                       |                             | 2.5 s and 17.9 s           | 5.9 s and 29.5 s            | 3.1 s and 24.2 s            |
| From the finished result to the first word about it                   | 12.4 s and 36.2 s (n = 133) | 9.9 s and 28.8 s (n = 185) | 11.8 s and 37.8 s (n = 181) | 9.4 s and 29.5 s (n = 187)  |
| The same results on both sides (n = 127 to 130)                       | 12.0 to 12.4 s and 36.5 s   | 9.9 s and 30.5 s           | **12.3 s and 40.1 s**       | 9.6 s and 32.3 s            |
| The whole wait, from the owner's last word to the first word about it | 34.1 s and 61.4 s (n = 165) | 32.9 s and 57.6 s          | 36.4 s and 61.6 s           | 32.8 s and 58.8 s           |

**By this replay telling gets no faster than today,** and in the slowest tenth a little slower. **In the live calls it was clearly slower:** 12.1 s against 4.3 s at the median, 68.8 against 39.3 s at the 90th percentile. The gain is that more results reach her, and that none lands on the owner's voice or in front of words that change what is wanted. The earlier rules and shorter waits were replayed beside it, in the [results](../spikes/one-reader-2026-12-29.md#when-a-result-comes-in). Reaching the voice is not yet being told. Whether she tells them as often as she does today only the live calls could show: 45 of 48 before the goodbye, against 47 of 49.

**Where the time goes.** In the 16 live calls a finished result waited 14.8 s on average before the voice had it. 4.7 s of that passed before the owner had come to the end of what they were saying for the first time, and there the waiting was right. The other 10.1 s came after such an end. A reading takes about 2 s, and the owner had mostly begun to speak again before it was finished. A quick question to a small model after 1 s of silence, whether the owner is done, was fixed and then tried once on the 73 recordings. It put no result into a "wait", like the rule above, and won 1.4 s at the median and 2.5 s at the 90th percentile. That does not win the time back.

**In 47 of the 186 cases the owner speaks again before she gets to it.** Then she has the result and brings it up when it is her turn. That choice is hers.

**When the owner comes in.** What the owner wants, in both languages: after an interruption, or after "wait", "espera" or "go ahead", she stops, stays quiet until the owner has finished, and then answers what was said last. A result that is ready does not open her mouth in that time and is still told at the next natural opening. As soon as the owner lets go, she is quick again. The owner has since given this a low priority and will say if it is still a problem on real calls. **This design does not deliver it.** The points below say what was found.

- **What the list sends is covered by the rule above,** also for an interruption inside her own turn. Nothing of it goes to her while the owner speaks, and a wish to wait is read as the mark for quiet. She is told neither that something is being held back nor for how long. Notes of that kind failed before.
- **How the live voice itself takes turns is not.** In 46 recorded calls she began 304 times over the owner, and results, cues and notes set off no more of these than chance would. The second count looked at 105 cases in which the owner took the turn for 1.5 s or more. She gave way in 87%, after 1.1 s at the median, and went on for more than 2 s in 17%. Where her turn had begun within 3 s of news from us it was 5 of 11, which is too few to tell, so the live calls count it apart. What can change that is being tested apart from this design: the provider's own settings for taking turns, detection in the app, and the wording of the prompt. All three lie outside of what this design replaces, so the one that wins is used here as it is.
- **What counts as a fault.** An overlap is one only if something the owner said or needed got lost, or she kept a turn that the owner had taken. Laughing and joking over each other is none.
- **What the live calls showed.** She began over the owner 1.86 times per minute of their speech against 1.62 today, and went on for more than 2 s in 7 of 19 cases against 6 of 27. Neither difference proves anything. After "one moment", or when the owner left the room, she stayed quiet in 3 of 3 cases, against 0 of 2 today. That is what the rule was made for, and five cases are too few to rest on.
- **Holding results back did not keep the news off the owner's voice.** Her next start after a result fell into the owner's speech in 5 of 61 cases, against 19 of 63 today. Read one by one, it was the news itself in 5 against 5. The rest on today's side was "mm-hm", a laugh, a remark or a short sound, and laughing and reacting is what the owner wants.

**"Any news?"** needs no rule of its own. She begins to answer, the question is read about 2 s later, and then she gets the result, still in the same turn if she is speaking. In the probes, where she got it with her first words, she reacted within 0.8 s and gave the fact about 3 s after the question.

**What is known about a telling.** Nobody can observe that something was heard, and a transcript does not prove that the finding was in it. So the list records facts, and the app says no more than they show:

| What is known                                                                         | The app says                                                     | After the call                                                     |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------ |
| Not given to the voice, no speech followed, or the line ended before she had finished | "Not told yet"                                                   | A message in the chat, with a notification                         |
| Speech followed, and she stopped as the owner began to speak                          | "Interrupted"                                                    | An open row in the call's card, marked as unread. No notification. |
| Speech followed, but the owner had stepped away or wanted quiet                       | "Not told yet": nobody heard it                                  | A message in the chat, with a notification                         |
| Speech was played to its end, but words of the owner lie over it                      | "Interrupted", until a reading says that they have it            | An open row in the call's card, marked as unread. No notification. |
| Speech followed and was played to its end                                             | "On the call, 14:02", with a link to that line of the transcript | A folded row in the call's card                                    |

The last line does not claim that the finding was said. It shows where to look. A laugh that she talks through is no interruption. An "mm-hm" is a word like any other to the code, which does not sort them: it leaves the row open until the next reading, two seconds later, says that they have it. ADR 0005 already says which mistake is worse, and that stays: an answer that now and then shows twice is accepted, one that the owner never learns of is not. **None of them hides the result or shortens it.** Kate reads the same lines in her next reading and can see for herself whether something was left out.

**A telling that stays open can be closed in one way: Kate reads that they have it.** The owner's words over a telling can be "lovely, thanks" or "wait, what?", and code cannot tell which. On 189 recorded moments of today's path 206 results were left as "perhaps told", 84 of them only because the owner had talked over them, and in those the owner had followed. A draft that she was cut off in and confirmed again a minute later stayed "interrupted" for good in a live call, and she brought it up once more in the goodbye. So a later reading, which has the words of both sides, can say `got it` for one entry, and that folds the row.

- It is kept as what it is: Kate's reading, with the turn it rests on, beside the facts and never in place of them. The result stays in the row, as everywhere.
- It holds only for what that reading had before it. Words that came after it open nothing and close nothing until they are read, and an unfinished sentence is not read as consent.
- **When in doubt the row stays open.** So it does when the reading fails or comes late, when the line had to be connected again in between, and when the owner's words were cut off by the end of the call. A repeat costs some patience, a wrong `got it` could cost the news.
- Each entry is judged by itself, also when one turn told two.
- It is no new judge and costs no call of its own: the next reading happens anyway.

A judge for only this question was built on today's path and dropped, because each of its three answers lost news in some case. The twelve cases that showed it are written cases for this design (Acceptance). **Until they pass, this is not shown to work,** and the row stays open as in the table.

**Time counts against a telling only in silence.** She has been given a result and says nothing about it: after 8 s it counts as not told, and those 8 s run only while neither side speaks. The first prototype counted the owner's own speech as well. She asked the question 14 s after she had got it, when the owner had finished, and the list no longer connected the two, so it told her in the goodbye that the question was still open.

**One weakness comes with giving it while she speaks.** What follows can be the rest of her old thought, and code cannot tell the two apart. In the recordings 8 of 63 such results were not told. So a row can fold although its finding was never said. It is still there, and Kate sees in her next reading what was said since and can bring it up. The live calls count these rows on both versions. If there are more of them than today, such a row stays open until she has begun another turn.

**She is given it once, and nothing chases it.** She can come back to an interrupted result when it fits. No code pushes it again, and no judge guesses. The one exception is a result that she told while nobody was there (below). In the recordings, today's guards put 44 of 111 results before the voice more than once.

**A short status note** keeps the voice up to date: what is open and in which state, which places are still being read or could not be, and which results she has not told yet or was interrupted in. What is settled drops out of it. It states these facts and no more. It never contains the finding, and it does not say that one has come in. In a Spanish probe a note that an answer was there made her announce it before she had it. A newer note replaces the older one. None is sent while the owner speaks or once they are leaving.

**When the owner steps away** and she has just been given a result, the note says that they are not listening right now. In ten of ten probes she then kept the result and told it when they were back, in both languages. Without the note she kept it in four of ten. The note says none of this when she has nothing to tell.

**A result told into an empty room counts as not told.** That can still happen when the owner leaves while she already has it. The row stays open, and once a reading finds that they are back, she has the answer and they have not heard it. An earlier version of this design only noted that she had said it while they were away, so that she could bring it up again. In six probes in which she had told it to nobody she never did, four of them with that note. Whether the corrected note is enough, or the result has to be given again by the normal rule, is being probed. It is the one case in which giving it twice is right.

**In a long wait she is not silent, and she knows where the work stands.** The cues come after 6, 20 and 30 s as today, and the last one repeats while work runs and nobody speaks. After a wish for quiet there are none. Two things have to hold, and the first listening round found both missing: a blind listener failed three of three waits of more than two minutes, in both languages, although she made a sound or said a few words about every 30 s. It heard an abandoned lookup.

- **The cue says where the work stands,** as it does today: what has been read, what is being read, what could not be, and for how long. The list has all of it. The prototype's cue gives only the seconds, so in those probes she had nothing to report. What she makes of it is hers: a word on it, a hum, or talk about something else.
- **A cue that stays without a sound does not use up the wait.** In both English calls she passed over the cue at about 108 s, and the next was due 30 s later, so 61 s went by in silence. The wait counts from the last sound that was heard.

This form is being probed against the cue without it. **Until it has been heard to pass, a long wait counts as not solved.**

#### Staying awake

The live line goes to sleep after a silence and then takes in nothing until it hears speech. In the probes, news for a sleeping line stayed unsaid for 34 s, until the owner spoke, and then came out on top of their words. What keeps a line awake was measured:

| Situation                                     | What was seen                                                                                                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A hand-off is open                            | Awake through 130 s of silence with a 12 s timeout, and in all eleven shorter silences of 14 to 33 s                                                               |
| The hand-off is closed after a long silence   | Asleep within a second. The timeout counts from the last sound, not from the closing.                                                                              |
| It is closed while she tells the result       | She finished it, added nothing, and slept 12 s after her last word, once in each language                                                                          |
| It is closed 3 s after she has told it        | The same, once in Spanish. Not seen in English: there the voice asked a question back and never handed over.                                                       |
| It is closed under a later turn of hers       | Nothing was heard of it, six of six, three in each language. **Where a question was still without an answer she handed it over once more,** two of two.            |
| It is closed right after the request          | She spoke, and handed over again. In both languages.                                                                                                               |
| No hand-off is open, 12 s timeout             | Asleep 12 s after the last sound, each time. A hum starts the 12 s anew. A silent note does not.                                                                   |
| No hand-off is open, 60 s timeout             | Awake after 40 s, and a result was told 1.3 s after it came. Asleep about 60 s after the last sound.                                                               |
| Work is running and no hand-off belongs to it | 28 of the 159 readings that began or changed work (18%)                                                                                                            |
| The line is awake and the owner is silent     | A result without a hand-off was told after 1.5 s in the probe. In the recordings the voice took up 17 of 22 such texts within 6 s, and 8 of 8 that had a hand-off. |

So this is the rule:

1. **The hand-offs of a call follow the one rule of section 2.** Silent notes and status go beside them. The line then cannot sleep while its work runs, and nobody has to make her hum for that. For work that goes on beyond the call, such as a goal or a reminder, the word that it is set up is the last result.
2. **The sleep timeout goes from 12 to 60 s,** for work that has no hand-off. An awake minute costs more than a sleeping one, and a long silence adds at most 48 s of it.
3. **If she sleeps all the same,** a result does not wait for the owner to speak. It is in the app at once as "Not told yet", with a notification. When speech wakes her and the entry is still open, she gets it in her next turn.
4. **After "be quiet" the hand-offs stay open and nothing is said:** no cue, no hum, no result. The result is in the app at once, marked "Not told yet", with the usual notification if the app is not open. It does not depend on the owner speaking first. Once a reading finds that they speak to her again, the mark is gone and her next turn counts. A quiet that lasts keeps the line awake, which costs more, without an end that is set. Closing the hand-offs would end that, and might make her speak into the quiet. The live calls decide which it is.
5. **Her own sounds while she works stay as they are.** They are wanted, and none is made to keep the line open.

The other way would be a line that never sleeps while anything is open. It covers the rest as well, costs more for each such minute, and leaves a forgotten line running at full price. Rule 3 makes it unnecessary.

**How far this is tested:** each line of the table rests on one or two short calls with a prepared other side, except where the recordings are named. The rules count only after the live calls.

#### Others in the room

In the probes she answered a television, and she joined in when a guest and the owner spoke with each other. Sleep does not protect against this: the television woke a sleeping line within 1 s.

- **Better with this design:** Kate reads that the owner has turned to someone else. Results and cues wait, and if she already holds a result, the note says that they are not listening. She gets information and no prohibition. Whether a remark fits stays her choice.
- **Not solved:** the reading comes about 1.5 s after the words, so a first remark can still slip out. The voice hears one microphone and is not told who is speaking.
- **Slightly worse:** with a longer timeout the line is awake more often when others talk.

### 5. What the app shows

The app is the only place where an untold result survives, so it must be right.

- For each request it shows its current state, the exact result, its time, what is known about telling it, and which places were read for it. All of this comes **straight from the list**.
- **Every result of a call is one row,** in the card of that call. The facts of section 4, and a `got it` from Kate's own reading, decide only whether the row stands open or folded. No judge of its own is asked. This replaces the rule of ADR 0005 §3 that a model reads the call afterwards and decides, for each answer, whether it was told.
- **Being told never hides a result.** In a recent lab call an answer came out in full only after the goodbye, and the inbox left it out because it counted as told.
- **No summary written at the end of a call is a source.** A recap can stand above the list and never replaces it. In a recent lab round the note left after a call was out of date or contradicted itself in 4 of 9 calls.
- A result that lands during or after the goodbye is an event on its entry like any other. The open screen updates, and the usual rules decide on a notification.
- The inbox, the job alerts and the open-work view read the same entries.

Five faults from recent lab calls, and what covers each. All five become tests of step 1 or 2.

| Fault in the app after the call                                                          | What prevents it                                                                                                                                 |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| The owner asked something, no work started, and nothing shows that they asked            | The reading makes the entry, not the work. An entry without work shows as asked and open.                                                        |
| Two workers fetched the same thing, and it stands there twice                            | One entry for one request, whatever hands it over. So there is one worker and one result.                                                        |
| Work that began in the chat left its advice in the inbox, although it was settled        | The result belongs to its entry, and the entry's state decides whether it is open                                                                |
| A dropped request still delivered its result, and a changed reminder showed its old time | A stopped entry raises no alert, and its result stays folded in it. A row about a reminder shows the reminder as it is now, not a text about it. |
| A result told only after the goodbye raised an alert, or raised none and was gone        | Speech followed it and was played to its end, so there is no alert, and the row is there                                                         |

### 6. One Kate, not one model

- **Kept, and built by itself since the rest was shelved.** It holds for the owner's own calls.
- **One identity and one memory.** On a call, the thinking Kate gets the persona she has in the chat, her memory, the standing instructions and the list. The contract that sets her apart from the voice goes.
- **Two lanes stay.** Chat and calls keep their own threads, so the owner can type during a call and no lane blocks the other. Both read and write the same list. After the call its turns join the one conversation, as ADR 0005 has it.
- **The owner chooses the model** for chat and for calls in Settings, and can change it at any time. Nothing in this design names a model.
- **The voice gets from her:** the persona, the status note, her words for a result, and background worth knowing. It gets no task text and no instructions about bookkeeping.

**What a model must be able to do** to read calls:

1. Tell a wish for the future from an order to buy or send.
2. Ask when it is open which entry a stop means.
3. Answer in about 1 s at the median and 2 s at the 90th percentile, with the whole conversation in front of it.

**The marks below qualify a model for this work, not the design.** The design is the same for all of them. On the 112 new stop cases Terra, Sonnet and DeepSeek each made one wrong stop, against six by today's classifier. **Terra stays the model for calls, provisionally,** until the live calls are judged. On recordings it meets the marks for missed requests and for wrong stops. The mark for talk taken as work it misses in English as that was fixed, and in Spanish it is undecided. Its weak point is a slow tail in bad spells. Sonnet read the calls most cleanly and costs most. DeepSeek is fastest and cheapest. In the first set of unseen calls it began an order after a plain thanks, before the owner had asked for one, so it needs the live test before it is recommended. gpt-6-luna stopped wrong entries more often than any of them. A model that has not passed can still be chosen, and Settings says what is known about it. If a model proves too slow, a separate reader on a faster one is the fallback. It is not the default, because it did worse: it took a remark about a preferred product for an order.

### 7. Approvals

The owner decided on 28 December: Kate judges from the conversation whether the owner approved something and on what terms, purchases included. She saves the terms with the owner's words. Code checks only facts: the limit, the item and seller, that it is not stopped or expired, that nothing happens twice, and that the permission rests on a turn of the owner's.

To do that on a call as well as in the chat she must see:

- the owner's turns word for word, each with its ID, its time and whether the line was verified
- what the voice said out loud, up to where it was played, above all the terms it named
- every card that was shown, with its exact contents and state
- later corrections

**Proof before the call-side judge goes.** Kate reads sealed calls that were never used for tuning, in both languages, with clear approvals, refusals, conditions, changed terms, interrupted terms and talk about past purchases. She may make no wrong approval. With none in 100 cases, the true rate is below about 3%. Until that is shown, `PurchaseJudge` and `ToolIntentJudge` stay on calls. This is a step of its own and does not hold up the rest.

**Fallback, not part of the design:** one small check that only compares what Kate says she understood with the owner's words, for purchases. On a mismatch she reads again and decides.

### 8. What this covers, and what gets a handler

The turn classifier has 21 outcomes today.

| Outcomes                                                                                                                  | Count | In future                       |
| ------------------------------------------------------------------------------------------------------------------------- | ----- | ------------------------------- |
| `delegate`, `steer`, `cancel`, `queue`, `offer`, `status`, `none`, `hangup`                                               | 8     | Kate's reading                  |
| `unsure`                                                                                                                  | 1     | Goes. She asks or does nothing. |
| `desktop`, `desktop_followup`, `desktop_correction`, `desktop_incomplete`, `desktop_comment`, `desktop_unclear`, `resume` | 7     | Handler for Mac control         |
| `visual`                                                                                                                  | 1     | Handler for screen and camera   |
| `analysis`, `analysis_exit`, `analysis_forget`, `analysis_recall`                                                         | 4     | Handler for Analysis Mode       |

The phone line gets a handler too: passphrase, playout and hanging up. A handler is a module with its own state. It sees the owner's words first while its mode is on, and otherwise only when Kate gives them to it. These handlers keep a smaller classifier, about 330 lines of today's 861. This ADR moves them and does not redesign them.

**From step 2 on the new path can reach every one of them.** "Give to a handler" is a first move like any other, with the owner's words and the handler's name. It calls the entry points that exist today, at `3d4bcfcdd`:

| Handler                       | Entry point today                                              | Who calls it today                                                            |
| ----------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Mac, screen and camera        | `routeScreenIntent` (8680), only for `provisionalVisual` turns | `route` and `recover` (8028, 8058, 8127, 8192, 8490)                          |
| Analysis Mode, from outside   | `enterAnalysis` (8389)                                         | `routeCallControl` (8378), called by `route` and `recover`                    |
| Analysis Mode, while it is on | `judgeAnalysisTurn` (11456)                                    | `finishTurn` (6294). It sees the words first, and leaving goes through it too |

Step 4 deletes most of these callers. So each connection has to exist in step 2, and a test has to reach each handler through a reading, before anything is deleted.

### 9. Who ends a call

**Only Kate's reading ends a call. The voice never does,** and no turn that is working on something else does. The one exception is a locked line after too many wrong passphrases, where code hangs up as today.

- **On the owner's calls** the reading says that they are leaving. The line closes once the goodbye has been played.
- **On calls that Kate makes for the owner,** or answers for them, the reading is the same one: it hears the other side, and hanging up is one of her moves.
- **On those calls she can look in the same places as in the chat:** calendar, notes, open tasks, mail, messages and the web, with full helpers on calls she makes. The owner decided this on 29 December, and it is being built on main apart from this. The list needs nothing extra for it, as each entry says who asked and on what line. The other side cannot give her a request of the owner's. What she may tell them stays with the rules for that line.
- **What she sees when she decides** is the conversation up to now, with what her own voice just said, and the open entries of this call. In a recent lab call the voice said that it would check something, and at that moment the Brain, which had not seen that, took the enquiry as finished, wrote a goodbye and closed the line on "take your time". With one reading there is no second place that can reach that conclusion.
- **A decision to hang up is good only for the conversation it was made on.** If either side has said something since, code drops it and Kate reads again. This is a check for a stale answer, not a rule about when she may hang up. She may well end a call with something open, and say so.
- **The goodbye is played to its end.** v18.0.0 already does this, and that code stays. If the other side speaks before the line is closed, the closing stops and the words are read.

## What the council said

Three reviewers have read this design five times.

**First round,** all three "test first". Accepted and in the text: Kate reads each turn herself, only the reading creates work, facts instead of "heard", no new slots, no rewriting step, handlers, a replay turn by turn with the old numbers withdrawn, the whole wait measured, the goodbye push removed first, no `responses` delegation. Two things differ from what was asked. The silent run on the live service was dropped, because the replay answers the same question without shipping code that does nothing. Silencing the voice's own first reaction was declined, because that sound, at 0.9 s, covers the time Kate needs. The probe of results without a hand-off was declined then and has been done since.

**Second round,** one "build" and two "test first":

| Finding                                                            | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Sleep and the life of a hand-off** (blocker)                  | Accepted. Six short live calls and 59 recordings, then the rule in §4, "Staying awake". The 60 s timeout counts only after the live calls.                                                                                                                                                                                                                                                                                                                                             |
| **2. Step 4 deletes what step 5 needs**                            | Accepted. The handlers are reachable in step 2 (§8), and step 5 only tidies.                                                                                                                                                                                                                                                                                                                                                                                                           |
| **3. Define an opening by the settled reading, restate the waits** | Accepted, §4. The times include the writing of the news.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **4. Who writes the list in step 1, and in the chat**              | Accepted, table in §1                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **5. The judge of told answers in ADR 0005**                       | Accepted. The rule is named as replaced, and `told-answers.ts`, `still-unheard.ts` and their evaluation go.                                                                                                                                                                                                                                                                                                                                                                            |
| **6. A transcript does not prove a telling**                       | Accepted. The app never says that something was told. It says what followed and links to the line (§4).                                                                                                                                                                                                                                                                                                                                                                                |
| **7. Score the marks and first moves, drop unused fields**         | Accepted. First moves fit in 112 of 116 on Terra. The goodbye was recognized in all 32 new calls, four times 5 to 18 s early, which the reading of the next words clears. The mark "broke off" was followed by work in only 36 of 58 cases, nothing used it, and it is gone. **Not scored:** entries that move on during a replayed call, because the recorded work belongs to another list. 90 of the 112 new stop cases have entries in mixed states. The prototype has a real list. |
| **8. Talk as work, by kind**                                       | Accepted. On the first page of the results, with new work and words passed on apart, and the calls with the released prompt apart.                                                                                                                                                                                                                                                                                                                                                     |
| **9. Stop cases and the scorer**                                   | Accepted. One key was wrong and is fixed, the scorer counts a stop that also begins something, and 112 new cases were run once.                                                                                                                                                                                                                                                                                                                                                        |
| **10. The cache**                                                  | Accepted, §2: the rule, a test for it, and measurements before and after. Today's own paths do not have this fault.                                                                                                                                                                                                                                                                                                                                                                    |
| **11. The marks qualify a model**                                  | Accepted, §6                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **12. Sources and intervals**                                      | Accepted. The figures "58 of 63" and "114 of 123" are withdrawn: they also counted texts that came while she was already speaking. The new count is in §4.                                                                                                                                                                                                                                                                                                                             |
| **Simpler:** `answer` into `change`                                | Accepted                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Simpler:** no field for words the recognition was unsure of      | Accepted                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Simpler:** one late retry instead of a second request after 3 s  | Accepted, after 6 s                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **Simpler:** delete more of the daemon's bookkeeping               | Accepted, about 800 lines, listed below                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Simpler:** begin to read at 0.9 s                                | **Declined.** The early start saves 0.4 s on each request. What it costs is under Consequences.                                                                                                                                                                                                                                                                                                                                                                                        |

**Third round,** three times "build", with 8, 8 and 9 of 10:

| Finding                                                                    | Answer                                                                                                                                                                                                                |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A slow reading is given up after 12 s**                                  | Accepted, §2. Nothing is given up. At 12 s only the voice is told, and after two failures the words are read again without anybody speaking.                                                                          |
| **Two rules for the life of a hand-off**                                   | Accepted, §2. One rule for the whole call, and it says which reading decides that a hand-off has nothing to do.                                                                                                       |
| **Which lane does the quick moves and writes the news**                    | Accepted, §3. One lane, and what it sees.                                                                                                                                                                             |
| **Results find no opening in lively talk**                                 | Accepted. It was right: 23 of 31 such results are told today. A result now goes to her in her own turn (§4), which was replayed and probed. The sentence that 28 of the 31 belonged in the app was wrong and is gone. |
| **The figure for untold results compares different things**                | Accepted. Like for like it was 29 of 194 today against 31, so the earlier rule gained nothing there.                                                                                                                  |
| **First moves, and the words "meets the marks"**                           | Accepted, §6 and the results page. The first moves were judged again with the talk before them in view.                                                                                                               |
| **"Be quiet" keeps the line awake without an end**                         | Open, and named as such (§4). The live calls decide it.                                                                                                                                                               |
| **Closing a hand-off without a word is unproven**                          | Accepted, and it was right. Closed right after the request, she speaks and hands over again. Closed while she tells a result, or after it, nothing is heard. The rule follows that.                                   |
| **Analysis Mode has its own way in**                                       | Accepted, §8                                                                                                                                                                                                          |
| **Void readings, and the cost of a long call**                             | Accepted, §2 and Consequences. A void reading is aborted and never enters the thread. The early start stays, and its cost was understated.                                                                            |
| **"Told" where only speech is known**                                      | Accepted, §4 and §5 speak of what was given, spoken and played                                                                                                                                                        |
| **Two scorers for the stop cases, and single figures on the results page** | Accepted. One scorer, and the page lists what changed.                                                                                                                                                                |

**Fourth round,** three times "build", with 8, 9 and 8 of 10, and what an independent listener found in eight recorded probes:

| Finding                                                                                                                                                                                                              | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **E1. Closing a hand-off in each case, and what the voice learns**                                                                                                                                                   | Accepted, §2. One closing rule, a word to the voice whenever nothing was started, and at most one more reading for a repeated hand-off. Fourteen more probes. They gave one correction to what was proposed: the silent word is not enough when nothing else is open, so there it is spoken.                                                                                                                                                |
| **E2. Results went out before the latest words were read**                                                                                                                                                           | Accepted, §4. It was right: 14 of 187 results would have gone out in front of a goodbye, a wish for quiet or a "forget it". What replaced it is now one rule in place of two, as the fifth round proposed: the owner's voice has ended and everything is read. It gives 186 of 194 results, 2 of them over unread words, about 2 s later than before. If a goodbye held back a result also while she is speaking, 15 fewer would reach her. |
| **E3. The probes did not have the real form**                                                                                                                                                                        | Accepted. Done again in the middle of a story, without an ID, with two hand-offs open, in both languages.                                                                                                                                                                                                                                                                                                                                   |
| **E4. What an unclear share of told results means**                                                                                                                                                                  | Accepted, Acceptance b. A lower share is never a pass.                                                                                                                                                                                                                                                                                                                                                                                      |
| **E5. A limit for a dead connection, and news of stopped entries**                                                                                                                                                   | Accepted, §2 and §3                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **E6. One figure**                                                                                                                                                                                                   | Corrected: 36 of 58                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **E7, E10. More cases before the flag stays on**                                                                                                                                                                     | Accepted, in the list under Acceptance                                                                                                                                                                                                                                                                                                                                                                                                      |
| **E8. Only a finished reading sets or clears a mark**                                                                                                                                                                | Accepted, §2. How long a goodbye that is taken back stays marked was measured on the recordings.                                                                                                                                                                                                                                                                                                                                            |
| **E9. One closing rule everywhere, and a miss in English left out**                                                                                                                                                  | Accepted, §2 and the table under "Staying awake"                                                                                                                                                                                                                                                                                                                                                                                            |
| **E11. Which version is live when the pairs run, the lane in step 2, scoring without a key**                                                                                                                         | Accepted, Acceptance b and Order of work. `--rescore` asks for no key.                                                                                                                                                                                                                                                                                                                                                                      |
| **L1. Stepping away counts as quiet**                                                                                                                                                                                | Accepted, §2 and §4. The voice is told only when she has a result to keep.                                                                                                                                                                                                                                                                                                                                                                  |
| **L2. How long she talks on when interrupted**                                                                                                                                                                       | Accepted, counted on both versions                                                                                                                                                                                                                                                                                                                                                                                                          |
| **L3. One or two minutes without a sound**                                                                                                                                                                           | Accepted, §4: the last cue repeats                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Three probes that sounded wrong** were set up in a way that this design changes: a result for a sleeping line, one that went out with its ID after a long silence, and one without a hand-off at a timeout of 12 s | They count as failures until the new form has been heard to pass. The live calls repeat all three.                                                                                                                                                                                                                                                                                                                                          |

**Fifth round,** three times "build", with 8 of 10 each. A listener passed 8 of 14 recorded probes. All six that failed show a form that this design does not use, or her talking on over an interruption:

| Finding                                                                                        | Answer                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **F1. Words said into her turn did not hold a result back, and the waits had no name**         | Accepted, §4. One rule in place of two, replayed: 186 of 194, against 188 before. The replay did not cover the 3 s after which a sound without words no longer counts, because the recordings hold no such sound. Both of its waits are named, with what a shorter one would do. |
| **F2. A hand-off could be closed before its words were read**                                  | Accepted, §2                                                                                                                                                                                                                                                                     |
| **F3. A lower share of told results must not pass**                                            | Accepted, Acceptance b                                                                                                                                                                                                                                                           |
| **F4, F7. What the word "nothing was started" is about, who decides it, and when it goes out** | Accepted, §2. It names the words, and follows the same rule as a result.                                                                                                                                                                                                         |
| **F5, F10. The app and the status note say only what is known**                                | Accepted. "Spoke while you were away" was the first form. Since the listening it counts as "Not told yet"                                                                                                                                                                        |
| **F6. Noise in the room, the reports of the three apps, "any news?"**                          | Accepted, §4 and Acceptance                                                                                                                                                                                                                                                      |
| **F8. One row of the results page said more than the probe showed**                            | Corrected                                                                                                                                                                                                                                                                        |
| **F9. No second reading for a repeated hand-off**                                              | Declined. It is the one way in which a question that the voice cannot answer never stays open. There is still one at most.                                                                                                                                                       |
| **F11. The report from Android may come after the lab calls**                                  | Accepted. It is there before the flag is on for the owner's calls.                                                                                                                                                                                                               |

**The owner's own words** came in during these rounds. She must not talk on when interrupted, and her laughing and reacting while they joke, also over the owner's words, is wanted. Both are in §4 and under Acceptance.

## Order of work

Each step ships alone and can be reverted alone.

| Step                                                                                                                                                                                                                                                        | What changes for the owner                                              | New lines, about | Undo                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ---------------- | ----------------------------------------------- |
| 0. Goodbye without the push                                                                                                                                                                                                                                 | She just says goodbye                                                   | Ships separately | Revert                                          |
| 1. The list, written by code from work that starts, and two tools for the chat                                                                                                                                                                              | The app shows each request with its state and exact result              | 700              | The app returns to its present views            |
| 2. The new call path, as its own module, chosen per call by a flag: the reading, the lane for quick moves and news, when a result is given, the life of a hand-off, the report from the apps that the owner is speaking, and **the way into every handler** | Nothing until the flag is on. Then the owner's calls use §2, §4 and §9. | 1,300            | Flag off. The next call takes the present path. |
| 3. One helper per request                                                                                                                                                                                                                                   | A second request no longer waits for the first                          | 200              | Same flag                                       |
| 4. Delete the present path, days after the flag is on for good                                                                                                                                                                                              | Nothing                                                                 | 0                | Revert the release                              |
| 5. Tidy the handlers into modules of their own                                                                                                                                                                                                              | Nothing                                                                 | Moved only       | Revert                                          |
| 6. Approvals on calls                                                                                                                                                                                                                                       | Fewer needless questions                                                | 200              | The judge returns                               |

**Step 1 goes on. Steps 2 to 6 are shelved** ([why](#what-is-shelved-and-what-stays)). So nothing of the present path is deleted, and the count of lines under [What gets deleted](#what-gets-deleted) is not reached. Repairs on the present path go on.

After step 1 the present path still decides what a call's words mean, and the list shows what came of it. A question that no work was started for is not on the list.

New call-handoff features were to pause until step 4. With the new path shelved that reason is gone.

## What gets deleted

Counted on `3d4bcfcdd` by the size of each function.

| In `index.ts`                          | Lines     | Main parts                                                                   |
| -------------------------------------- | --------- | ---------------------------------------------------------------------------- |
| Which request a hand-off means         | 1,100     | `delegated`, `route`, `judge`, `emit`, `recover`, `routeWaiting`             |
| Whether a result was heard             | 1,000     | `judgeUnheard`, `noteAnswers`, `readBeforeCue`, `addToReply`, `awaitSilence` |
| Cues, and how a result is said         | 690       | `sendFunctionOutput`, `scheduleNudge`, `cueWait`, `hasAnsweredHerself`       |
| Fields, options and timers of all that | 690       | `ActiveCall`, `finishTurn`, `DialogueTurn`                                   |
| After the hang-up                      | 210       | `routeAfterHangUp`, `keepLastWords`                                          |
| Promises and wishes found afterwards   | 180       | `keepPromise`, `checkBackground`                                             |
| Which job a stop means                 | 130       | `settleStop`, `routeStop`, `stoppable`                                       |
| **Together**                           | **4,000** |                                                                              |

| Elsewhere                                                                                                                                                                                    | Lines        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `intent.ts`: the _Turn_ side questions, _Heard_, _Job_, _Reply_, _Answer picker_, _Promise_, _Wish_, _Rule change_, _Background_, _Narration_, _Last words_, _Open turn_ and _Hangup_ judges | 2,300        |
| `unheard-answers.ts`, `unheard-looks.ts`                                                                                                                                                     | 1,300        |
| `intent.ts`, with step 6: _Purchase_ and _Tool intent_ judges                                                                                                                                | 390          |
| **Production code together**                                                                                                                                                                 | **8,000**    |
| Tests of these parts, replaced by fewer                                                                                                                                                      | about 11,000 |

**In the daemon** another 800 lines or so go in step 4: `told-answers.ts` and `still-unheard.ts` (253 lines, and 900 lines of evaluation), what `job-alerts.ts` works out about who has seen or heard which result (about 350), and the marks for "told" in `worker-results.ts` (about 210). These are counted by function name and not yet proved by deleting. `said-elsewhere.ts` mostly serves conversations on other devices and stays. If the interim repair of the notes after a goodbye lands first, its judges of single lines and farewells and their wiring go in the same step.

**Around sleep,** the 33 lines that flush waiting hand-offs when the line wakes go, because a sleeping line has none open. Notes about the camera and the screen still have to wait for a waking line, so those 27 lines stay with the handlers.

Another 3,100 lines of `index.ts` move into handlers. Moving is not deleting and is counted apart. The gateway ends near 6,600 lines, and `intent.ts` near 2,500. On v18.2.0 both files are together 329 lines longer than counted here, mostly in parts that stay.

Timers that go: `missedDelegationMs`, `orphanDelegationMs`, `handoffWordsMs`, `handoffSettleMs`, `answeredHerselfMs`, `unheardQuietMs`, `lateStopMs` and `ackWindowMs`.

**When the project has failed.** If `index.ts`, `intent.ts` and the two `unheard` files are not at least 5,000 lines smaller after step 4, with new code subtracted and moved code not counted, it has failed and the report says so. The same holds if the present path is still in the code two weeks after the flag is on for good.

## Acceptance

**a. Replay on unseen calls, against today's whole path.** Two sets, each run once with a frozen prompt: 17 calls with the first version and 27 with the present one. The marks were fixed before each run.

| Mark                                                             | Terra, on the 27 new calls (15 English, 12 Spanish)                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Not more missed requests than today, in each language            | **Met:** English 2 against 7 of 59, Spanish 2 against 3 of 31                                                                                                                                                                                                                                                     |
| Less talk taken as work, or acted on too early, in each language | **English: not met as it was fixed** (better in 7 calls, worse in 1, p = 0.07). The one worse call is a note that the owner wants quiet, which starts nothing. Without such notes it is 7 to 0 (p = 0.016). On the first set it was met. **Spanish: not decided** (3 to 2, without quiet notes 3 to 0, p = 0.25). |
| Not more wrong stops                                             | **Met** on 112 new cases: 1 against 6. The same holds for Sonnet and DeepSeek.                                                                                                                                                                                                                                    |

Over both sets, without the quiet notes, Terra did better in 13 English calls and in 6 Spanish ones, and worse in none (p < 0.001 and p = 0.03). That adds up two versions of the prompt, so it supports the marks and does not replace them.

**b. Live lab calls:** 16 on each version in pairs, eight in each language, and four more with Sonnet, 36 in all. The other side of each pair is v18.1.0 with its released prompt, fixed before the first run. The report names beside it the version that is live when they run. Blind listeners judge them. The new version passes more often, the personality is not rated worse, no action is wrong or lost, and it does not feel slower. After each call the app is checked: every request, its state and its exact result. **Run on 29 December, and not passed:**

| Mark                                                                  | New                                                                                | Today                                    |                                                                            |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------- |
| Passes more often                                                     | 7 of 16                                                                            | 8 of 16                                  | Not met                                                                    |
| Personality and presence not worse                                    | Good in every call                                                                 | Good in every call                       | Met                                                                        |
| No action wrong or lost                                               | 3 older drafts left beside the right one, 3 of 12 messages for later saved nowhere | 5 of 13 messages for later saved nowhere | Not met                                                                    |
| Does not feel slower: calls with a problem in timing                  | 4                                                                                  | 5                                        | Met by ear. Measured, the whole wait is longer: 38.7 against 31.3 s        |
| Told before the goodbye                                               | 45 of 48                                                                           | 47 of 49                                 | Not met. The extension was not used, because two other marks were settled. |
| Starts over the owner and goes on when they take the turn, less often | 1.86 a minute, 7 of 19                                                             | 1.62 a minute, 6 of 27                   | Not met                                                                    |

What was to be measured, on both versions:

- **the owner's condition of §4, "When the owner comes in".** Eight of the 16 scenes hold an interruption, a "wait" or a "go ahead", and in four others the owner steps away. Listeners judge each one. Counted from the sound: how often she starts over the owner, and how long she goes on after the owner has taken the turn, with and without fresh news. Laughs and short reactions are left out. In four more scenes the two joke with each other, and there they are wanted.
- how she picks a result up again after that
- **of the results that came before the goodbye, the share that was told on the call.** It must not be lower than today. If it is lower by more than ten points, the mark is not met. If it is lower by up to ten, that settles nothing with about 43 results on each side, and exactly one extension follows: 16 more pairs on new scenes, frozen in the same way, eight in each language, with a clearance of their own. All 32 pairs are then counted together, once. The mark is met if the share over all of them is not lower than today's, and otherwise it is not. This was fixed before the first pair. Until it is met the flag stays off.
- the wait from the finished result to its telling, and how many results are left untold at the end
- how many rows would stand folded in the app although the finding was never said
- the 60 s sleep timeout, a long quiet with open hand-offs, and their closing, in both languages
- entries that move on during the call
- the three situations that failed in the probes, in their new form: a result after a long silence, with and without a hand-off, and one that comes after two minutes

**c. Every result for each call model.** Sonnet and DeepSeek on the new calls: missed 1 and 3 of 31 in Spanish against today's 3, and DeepSeek 1 of 59 in English against 7. Talk as work without quiet notes: DeepSeek better in 6 English calls and worse in 1 (p = 0.13), and 4 to 0 in Spanish (p = 0.13), like Sonnet.

**A change to the prompt uses a set up.** A few small ones are made for the prototype: the go-ahead for something that waits is named under `change`, the mark "broke off" goes, stepping away counts as quiet, words that the voice hands over once more because it has no answer are taken as a request, and a question about the owner's own life whose answer is not in view is one from the start. **The final prompt then runs once on calls that nobody has opened,** in both languages. What a note about quiet counts as is fixed before that run: it is no work, it is counted by itself, and each one is read by hand.

These cases must pass before the flag stays on:

- leaving in a run of short phrases, and speaking again while the line closes
- a pause the owner asks for, with a result that comes during it and is in the app at once
- an interruption, and "wait", "espera" or "go ahead", while a result is ready: she stops, waits, answers what was said last, and then tells it
- a goodbye, a "be quiet" and a "forget it" while a result waits, each before the reading of it has finished, with that reading 0.5 s and 2 s late. The same where the quiet ends and the result has just come in. "Oh wait, one more thing" after the goodbye.
- "don't tell me yet", said with a request, while the work runs and once the result is there: the work goes on to its end, the result is in the list in full, the other results are told as usual, and this one is told when they ask
- the owner steps away just after she was given a result
- **two results wait while the owner jokes, says "hang on" and leaves without a pause of 1.5 s in between,** in both languages. Neither result goes to her before "hang on" has been read, she says nothing about them while the owner is away, and tells them once they are back. The same with the first result 3, 8 and 12 s old when they say it, so that a shorter wait, if one is ever adopted, is tried at its weak point.
- **words of the owner over a telling,** in both languages: a laugh, "lovely" or "thanks" (they have it); "wait, what?" (not); the end of their own sentence over her first words, with the fact in those words (not) or later in the turn (they have it); "lovely" and then "wait, what?" (not); a second overlap while the first is being read (only the first is judged); a sentence that has begun and not ended (open); a sound that the end of the call cuts off (open); told again later in a turn nobody spoke over (they have it, by that turn alone); two results in one turn, one clear and one not (each by itself); something of their own over it (not); a reading that fails, comes late or falls into a new connection (open)
- the owner asks again about something that a `got it` has folded: she tells it in full, from the result in its row
- a result that she tells only after the owner has gone on speaking for longer than 8 s: it counts as told
- an answer of her own, with no entry, in which the owner cuts in: it is brought to an end or stands in the app. The same with "mm-hm" or "oh", which makes no entry.
- a question of hers that the owner hands back, and one that she could have looked up
- a question about a day that only the calendar of the call covers: she reads it there and answers, and nothing is left to the voice. The same when a lookup beside it fails, and when a helper asks for something that the calendar has.
- a question of the work, and the owner's answer to it a minute later, between two other things: the work goes on with it. The same question, never answered: open in the app, without any markup, and not called finished in the goodbye.
- a draft that is changed more than once: one draft, and its row shows the last words of it, whatever the last answer said
- a reminder that went off while they were speaking about it: the row says so
- a goodbye with nothing left to tell: no recap is set off by our own notes
- a goodbye with room for one sentence, one open problem and one finished item: the problem comes first
- a message to be sent later, and the work only writes its text: the entry stays open until a draft is there or it says why none could be saved
- two hand-offs open and one result told. A question she cannot answer, handed over while other work runs and while none does, without going round in circles.
- three results at once while a quick move is being made, and what that adds to the wait
- one or two minutes of waiting, which are not silent
- a result that is ready while background sound without words can be heard, such as music or her own loudspeaker: it reaches her all the same
- the report that the owner speaks, on desktop, Android and the phone line, and a call in which it never comes
- "any news?" just before a waiting result may go out: no "not yet" that she takes back two seconds later
- the owner comes in inside a turn of hers, with "wait" or with something new, while a result is ready
- hand-offs closed after the last job was stopped, and after 60 s without a sound
- a short "wait", "forget it" or "bye" with real detection at the microphone and words that come late
- how quickly she answers again once the owner lets go
- the two of them joke over each other: she laughs and reacts as freely as today
- the owner begins a memory, she cuts in, and they say only something short and sad: she notices that it was left unfinished and goes back to it. That is a matter of the prompt and of no rule for timing.
- a result that lands while the owner talks, and one that lands during the goodbye, with its place in the app
- a result after more than 12 s of silence, with and without a hand-off, and one after two minutes with a hand-off open
- a reading that never answers, and one that is slow, forced to 15 s: with a request, while a result waits, and with the goodbye
- a last request, then silence, with both attempts failing: it gets done, and once
- every handler reached through a reading: Mac, screen, camera, Analysis Mode from outside and from inside, and the phone line
- "that is everything" while one place is still being read or could not be read: she says which
- an addition in the last breath
- one of two requests dropped while both are worked on
- a bare "Oh" or another interjection, which starts nothing
- "Yes, send it" by voice for a message that waits
- a phone call in which her voice has just promised to check something and the other side says "take your time"
- the five faults in §5
- the passphrase with a request in one breath

## What does not change

- The passphrase, stranger lines and public personas, and what each line may do
- Cards, spending limits and the rule that nothing is bought or sent twice
- Source labels, forgetting, and what is kept out of memory
- Client delegation and the live voice model
- Her personality. Prompts for the voice become shorter where they explain bookkeeping, and nowhere else.

## Consequences

- **Better:** one place to look when something goes wrong. A second request no longer waits. Kate knows on a call what she knows in the chat.
- **She calls a larger model more often, and a long call costs more per minute,** because the thread grows. A little more than half of the cost is void readings, the price of starting at 0.5 s instead of 0.9 s.
- **All eggs in one reading.** Today several judges can each be wrong a little. Here one answer decides, so a bad model choice shows at once.

### Risks

1. **A slow spell at the model.** In one run 14% of the readings on Terra took longer than 6 s and 5% longer than 12 s. Ten minutes earlier, with more calls at once, 0.7% took longer than 6 s, and ten minutes later none, so it was the service and not the test. One late retry and a word to the voice soften that and do not remove it.
2. **The voice says something that Kate then decides otherwise.** Replays cannot show this. The live calls must.
3. **Telling gets slower. This has come true.** The replay had put the median wait at 12.3 s against 12.0 s today, and the 90th percentile at 40.1 s against 36.5 s. The live calls showed 12.1 s against 4.3 s, and 68.8 s against 39.3 s. No rule tried so far wins that back. More results reach her, and one rule replaces many guards. In a quarter of the cases the owner speaks again before she gets to the result, and then it rests with her to bring it up. The share of told results was 2 points lower in the live calls, which settles nothing.
4. **Two paths side by side** tempt people to fix both. The pause on new features and the deadline for deleting were there for that. With the new path shelved there is only one path.
5. **A line that sleeps later** hears more of the room. Results and cues wait when the owner talks to somebody else, but her own remarks do not.
6. **The handlers keep their own readers.** While Mac control or Analysis Mode is on, two readers remain.

### Not known yet

- How the finished code of step 2 would do. The live calls judged a prototype with known faults, and the fixes for them were never heard on a call.
- What stops her from talking over the owner
- What wins the time back without putting a result into a "wait"
- The 60 s timeout, a long quiet and the closing of hand-offs beyond one or two short calls each
- How long news waits in the lane that also does the quick moves
- How often a hand-off without new words brings up something that the readings missed
- Spanish by the test that was fixed beforehand. Live, 2 of 8 Spanish calls passed against 3 of 8 today.
- Entries that move on while the call runs, outside written cases
- Approvals on calls

### Conflicts with work under way

Checked against v18.2.0.

- **Merged since this was counted:** goals that Kate arranges by message (PR 916) and their booking details (929), work on the owner's unlocked line (926), public personas that just ask (928), and the goodbye that is played to its end (923). Goals and bookings bring states that belong on the list, so step 1 takes them in. The goodbye code is used as it is (§9). The rule that words said on a locked line are kept apart stays with the phone handler.
- **The call-path repairs** (PRs 911, 913, 920, 921) stay valuable until step 4, which deletes most of them.
- **Interim repairs on local branches,** for dropping one of two requests and for the notes after a goodbye, solve faults that §3 and §5 cover for good. If they ship first, their cases move into the tests here and their code goes in step 4.
- **The same places to look on calls with others** (§9) are being built on main. This design assumes them.
- **The live prompt work** goes on as it is.

## Alternatives not chosen

| Alternative                                                                      | For                                            | Against                                                                                                                                                    |
| -------------------------------------------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A separate reader** with a short prompt                                        | Cheapest and a little faster                   | A second mind with its own misreadings. Worse in the replay. Kept as a fallback.                                                                           |
| **`responses` delegation:** OpenAI's model does the work inside the live session | Least code. The words arrive with the request. | Ties calls to OpenAI's models, while the owner chooses the model. No way to cancel, and results reach the voice directly, so nothing could hold them back. |
| **Keep the present path** and go on repairing it                                 | No switch, no risk today                       | About twenty repairs a day, each with a new judge or timer. It missed about 7 in 100 requests and took talk for work more than once per call.              |
| **Merge chat and calls into one lane**                                           | One thread, nothing to share                   | The owner could not type during a call, or choose two models                                                                                               |
| **Give the list to the voice** and let it keep the books                         | One model less                                 | It cannot be held to facts, and its instructions are already too long                                                                                      |
