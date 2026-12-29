# One Kate on calls: implementation plan

The plan for [ADR 0007](../adr/0007-one-kate-on-calls.md) in its order of work. File and line references were checked against `main` at `2856ae6d5` (v18.3.0 and three commits). The ADR decides what is built. Where this plan and the ADR differ, the ADR holds.

**The call part is shelved since 2026-12-29: steps 2 to 4, and 5 and 6 that rest on them.** Nobody builds, probes or tests it. In 16 pairs of whole calls the prototype passed 7 against 8 on today's path, and an answer came about 10 s later ([results](../spikes/one-reader-2026-12-29.md#whole-calls-live)).

**What would reopen it:** requests are still missed on real calls after the present fixes, or there is a way to be as fast as today.

**What goes on:**

- **Step 1,** the list, by itself. What is dropped from it stands in the [ADR](../adr/0007-one-kate-on-calls.md#what-is-shelved-and-what-stays) and is marked below.
- **Kate as the part that thinks on the owner's own calls,** as a small change of its own on today's path (ADR §6). It needs nothing of step 2.

**2a was merged before this decision** (PR 943). It writes to the log only, and nothing reads it.

## What can start now

| Part                                                  | State                    |
| ----------------------------------------------------- | ------------------------ |
| 1a. The tables, and code that writes them             | On main, watches to come |
| 1b. Comparison with today's open work                 | On main                  |
| 1c. `change` and `stop` in the chat                   | Being built              |
| 1d. The app shows the list                            | After 1c                 |
| Kate as the part that thinks on the owner's own calls | Being built, by itself   |
| 2 to 6                                                | Shelved                  |

## Step 0. Goodbye without the push

Ships separately and is not part of this plan.

## Step 1. The list

**What it gives by itself:** in the app each request stands once, with its state and its exact result, whatever a call said about it. In the chat Kate can change or stop one request and leave the others alone.

### 1a. The tables, written by code

- **New:** `apps/control/src/requests.ts` with `migrateRequests`, `RequestStore`, `requestState` and `purgeRequests`.
- **Changed:** `ledger-schema.ts` (98 to 99) and `ledger.ts`: the migration, and one call each in `appendTaskEvent`, `claimTaskDispatch`, cancelling and settling after a restart. One call where work begins or ends in `brain-subagent-store.ts`, `objective-store.ts`, `reminders.ts` with `reminder-changes.ts`, `owner-cards.ts` with `approved-cards.ts`, and `phone-errand-store.ts`.
- **Watches are entries too.** An entry begins where a watch is saved (`T3WatchStore.save` in `t3-watch-store.ts`) or a rule for messages is made (`watch-rule-store.ts`), and it is done when the watch ends, not when its first news was told. Each question, approval and end that `t3-thread-watcher.ts` reports is a result of that entry, with the ID of its event. `T3WatchNews` (`t3-watch-news.ts`, PR 953) stays the judge of whether it was heard, and the entry shows what it found. **Tests:** a thread that asks twice and then ends is one entry with three results; news given on a call and not heard stays untold after it; a watch that is called off keeps its results and is no longer open; the same after a restart.
- **Two tables:** `requests` (the fields of ADR §1, without those that the ADR names as dropped) and `request_events`, which is only ever added to. A request points to its work by kind and ID. **Its state is derived from that work each time and never stored.**
- **`looked at`** comes from the receipts that `worker-results.ts` keeps for each place a helper used.
- **`made`** comes from the receipts of tools that leave something behind: a draft and its ID, a reminder, a saved preference. A draft in a messaging app has no table of ours, so the entry is the only place that knows it belongs to this request.
- **`results` only grows.** A row about something in `made` shows that thing as it stands: the words of the draft as saved, the present time of the reminder, or when it went off. Otherwise it shows the last answer, with the earlier ones below it. **Tests:** a draft that is changed more than once shows its last words, whatever the last answer said; a reminder that has gone off says so and is not shown as called off.
- Reset leaves open entries. Forgetting a turn removes the entries that rest on it. Both follow `purgeApprovedCards` and `purgeCallRecords`.

**Tests** (`requests.test.ts`, and cases in `ledger.test.ts`): each kind of work makes exactly one entry; two tasks for one request make one; every state of the work gives the right state of the entry; a restart in the middle; reset; forgetting; an old ledger (`ledger-v15.25.1.sqlite.gz`) migrates.

**Undo:** revert. The tables stay behind unused. An older build refuses a newer schema (`ledger.ts`, "version > SCHEMA_VERSION"), so going back to an older release takes the backup made before the update, as with every schema change.

### 1b. Comparison with what is shown today

- **New:** a check in `scripts/` that reads a copy of a lab ledger and compares the open entries with `openWork()` (`open-work.ts`) and with the rows of `job-alerts.ts`.
- **Gate for 1d:** on the recorded lab ledgers every open item of today has exactly one entry with the same state. Each difference is read by hand and is either a fault of today's or fixed.

### 1c. Two tools in the chat

- **New:** `apps/control/src/request-tools.ts` with `change_request` and `stop_request`, which take an ID and the owner's turn. They are bound where `reminderChangeTools` is bound (`service.ts`, `brain-tool-search.ts`).
- **Changed:** `ambient-context.ts`. For the chat, the source `work` is replaced by the list.
- A stop of one entry inside a shared run tells the run what is no longer wanted and lets it go on. PR 933 has just brought that to calls (`runtime.ts`), and the tools use the same function.

**Tests:** one of two requests in one task is stopped and the other finishes; an answer reaches the entry that waits for it; an ID that does not exist changes nothing and says so.

### 1d. The app

- **New:** `packages/protocol/src/requests.ts`, the shape in which the apps get the list.
- **Changed:** `packages/ui/src/chat/call.tsx` (the card of a call), `packages/ui/src/phone-inbox.tsx`, `call-records.ts`, `job-items.ts` and `job-alerts.ts` in `apps/control/src`. Desktop and Android share this interface code, so it is one change.
- Every result of a call is a row in its card. `call_records` says whether an answer was told. That decides only whether the row is folded and whether there is an alert. **It never removes the row.**

**Tests, four of the five faults of ADR §5** (the fifth, a question with no work, was for the reading and is dropped): the same thing fetched twice; advice from work that began in the chat; a dropped request, and a reminder that was changed; a result told only after the goodbye. Interface tests beside `phone-inbox.test.tsx` in light and dark, desktop and phone width.

**Undo:** the apps go back to the present views. The list goes on being written.

**Gate to ship step 1:** `mise run check` and CI, 1b without an open difference, and the app looked at on desktop and on Android with a fixture ledger. No live call is needed.

**Size:** about 700 lines: 300 for 1a, 120 for 1c, 280 for 1d.

## Step 2. The new call path, behind a flag (shelved)

**What it gives by itself:** nothing until the flag is on. Then Kate herself reads what is said on a call, requests run by their own entries, and a result is told by one rule.

A prototype on a local branch shows each of these parts working together. **It is lab code and is not merged.** It is there to be read: `one-kate.ts` (about 850 lines), `kate-reader.ts` (62) and the few places where it touches `index.ts` and `runtime.ts`, each marked `LAB`.

### 2a. The apps report that the owner speaks

- **Desktop** has it: `desktop-speech.ts` sends `client.desktop-speech` with a start and an end, today only for Mac control. It has to run on every call.
- **Phone line:** `packages/phone-line-bridge/src/bridge.ts` measures the caller's voice already (`speechRmsThreshold`). It sends the two edges on.
- **Android:** new. `OpenAiMediaStats.java` has the input level. It needs a detector with the same two edges, in the native layer, where the sound of the call is handled, and it must not take her own voice from the loudspeaker for the owner's.
- **Changed:** one message for all three in `packages/protocol`, handled in `service.ts` and passed to the gateway.

**Tests:** the detector on recorded audio, with quiet speech, music, a television and her voice from the loudspeaker. **On a real phone:** speaker, earpiece and headset. This part can ship by itself: until the flag is on it is only logged, which also shows how reliable it is.

**The gate "the speech report works", in numbers.** On a real phone, for each route by itself, with at least 60 utterances of the owner in the two languages together, and as many again while she speaks. The limits come from the replay in ADR §4.

| What is measured                                               | Earpiece            | Headset             | Loudspeaker                       |
| -------------------------------------------------------------- | ------------------- | ------------------- | --------------------------------- |
| She is silent: utterances missed                               | at most 2 of 60     | at most 2 of 60     | at most 2 of 60                   |
| She is silent: start reported late, median and 90th percentile | at most 0.2 / 0.4 s | at most 0.2 / 0.4 s | at most 0.2 / 0.4 s               |
| End reported too early, 90th percentile                        | at most 0.3 s       | at most 0.3 s       | at most 0.3 s                     |
| Her voice alone: false starts per minute of it                 | at most 1           | at most 1           | at most 3                         |
| She speaks: utterances missed                                  | at most 25%         | at most 25%         | **no limit,** measured and stated |
| She stops while the owner goes on: noticed within              | 0.5 s               | 0.5 s               | 0.5 s                             |

- **Then the replay once more** with the rates measured on the phone. At most 10% of the results may be given on the owner's voice on any route. It is 0 to 6% with the rates known now, and 39% on the present path.
- A route that fails goes by words until it works, and the report says which one that is. The flag stays off for the owner's calls until the routes that the owner uses on the phone have passed. Which ones these are is asked, not assumed.
- Two of the eight scenes that are repeated on finished product code before the owner's first call run over a real loudspeaker.

### 2b. The flag

A setting of the daemon, read when a call starts and kept for the whole call. Default off. The lab sets it for each run. Not shown in Settings. Calls with other people take the new path only after the owner's own calls have.

### 2c. The reading

- **New:** `apps/control/src/call-reader.ts`: one thread for each call that only grows, through `BrainOperatorManager` like the chat, on the model that the owner chose for calls. The prompt goes to `packages/provider-openai/src/prompts/`.
- The second request after 6 s, the silent note at 12 s, the attempt that counts as failed after 60 s, reading again after 1, 2, 4 and 8 s, and one last reading after the call.

**A void reading is given up at once, and the next one begins at the next pause.** The ADR asks for this and the prototype does not do it: there a void reading runs to its end, 2 to 3 s, and the next one waits for it. In the first eight live calls 15 of 28 requests stood behind at least one such reading. From the owner's last word to the entry it took 7.9 s at the median and 15.2 s at the 90th percentile, against 2.6 and 9.4 s until work began on today's path. Simulated on the owner's words of the same calls, giving it up at once saves 2.0 s at the median and 1.2 s at the 90th percentile. The thread of the chat (`BrainOperatorManager`) keeps what was sent to it, so the readings need a way to send in which a void one leaves no trace. **Test:** a pause of 0.6 s and then more words: their reading begins 0.5 s after the last of them, whatever became of the first, and the thread holds nothing of it.

**In the conversation that it reads,** code marks where her voice was cut off and which words of the owner lie over hers. Without these marks a reading can neither say `got it` (ADR §4) nor see that an answer she gave by herself is still owed (ADR §2).

**The prompt** gains four things over the one that was replayed, before it is frozen for gate a: `got it`, an answer of her own that was cut off, a question that the owner hands back, and `later` for a result they do not want to hear yet. The written cases for the first come from the twelve in the ADR's Acceptance section. Three of them have ten invented moments on a local branch (group `over` in `scripts/heard-judge-set.ts`). The others are written by a model that has not seen the design.

**Tests:** each request is compared with the one before as it is sent, and nothing above the new part may differ, also after a void reading and a repeated one. Two answers to the same words start nothing twice. A forced slow reading and one that never answers.

### 2d. The call itself

- **New:** one module in `packages/provider-openai/src/` for each responsibility: the readings and their marks, the rule for telling, the hand-offs, the status note. It reads and writes `RequestStore` through a port. The prototype holds its list in memory instead, so that part is new work.
- **Changed:** `index.ts` at five places: words of either side arrive, a hand-off arrives, a result arrives, the line sleeps or wakes, the call ends. At each of them a call with the flag leaves the present path at once.

**Required, each found the hard way in the prototype:**

1. **The list is her only source of news about what was asked.** The news of watches takes that way too, in place of the cue that `noteWatch` and `nudgeOwner` (`runtime.ts`) give a call today. Four side channels of today still brought news to her beside the list: the source `results` of `ambient-context.ts`, the receipts from `workDoneBrief` (`runtime.ts`), `noteAnswers`, and `recallSpeech`. All four are shut on a call with the flag. **A test** runs a whole call and fails if any text that holds a finding reaches the voice in any other way.
2. **While the owner wants quiet nothing goes in.** That needs one gate in `append()`, because tone, time and memory come from places that know nothing of the list.
3. **A hand-off stays open** as ADR §2 says, with both conditions.
4. A sleeping line has no hand-off open, so nothing has to be flushed when it wakes.
5. **The cue in a long wait carries where the work stands,** taken from the entry: the latest step, what waits, what else is running. That is what `cueWait` gives today through `activeWork`. The prototype left it out, and listeners failed each long wait. The time to the next cue counts from the last sound that was heard, so a cue she passes over does not double the silence.
6. **Settling a telling.** After 8 s without a word of hers a given result counts as not told, and those seconds run only while neither side speaks. A state is looked at again whenever she takes another turn or a reading says `got it`. In the prototype it was settled once and for all (`settleTelling`), and in a live call a question and a draft stood as open in the goodbye although she had told both.
7. **The status note names only what is not settled,** and none goes out once the owner is leaving. Hand-offs are not closed in a goodbye either.
8. **A result told while the owner was away stays "not told".** Once a reading finds that they are back it is hers to tell again. ADR §4 has the form, which is being probed.

### 2e. Kate at work

- **Changed:** `operator-drivers.ts`: on the owner's calls the Kate of the chat, with the list. `runtime.ts`, where a message from the work arrives.
- Each message of hers names the entry it belongs to. The entry stands in a field, and not as a number in the text: in a live call the prototype got two answers in one message, took the second for the end of the first, and showed its number in the app. **One answer may name two.** If a run ends and an entry of it has no answer, she is asked once what became of it, and only then does it count as failed. In a live call she had answered two requests in one message, and the second stood in the app as failed.
- **Each message also says whether it is a result or a question to the owner,** in a field or by a tool of its own, never read from its wording. A question puts the entry on "waits for an answer". Both paths of the live comparison filed such questions as finished: `TaskCompleted` with the question as its summary today, and `settle(entry, …, "done")` for every message with a number in the prototype. **Test:** a question, its answer after two other turns, and a question that stays unanswered.
- **An entry whose first move is a draft, a reminder or a saved wish is done only with something in `made`.** Otherwise it goes back to the work once, like one without an answer. What the voice is told about it comes from `made`. **Test:** a draft that is only written out in the answer; a connector that refuses to save.
- **A lasting wish gets a run of its own that has read nothing of others.** Standing instructions are refused when the same request has read words of others and the owner's words cannot be checked (`RULE_REQUEST_NOT_SHOWN` in `service.ts`). **That rule stays as it is.** In a live call a wish joined a run that had read a chat for another entry, and saving it was refused. So a wish is never added to a run that is under way. If it is refused all the same, the entry stays open with the reason. **Test:** a wish said while a helper reads messages for something else is saved; the same words found in one of those messages are not.
- **Nothing is left to the voice.** `callCalendarContext` is called without its `tag` on a call with the flag, as for a typed request today, and `read_call_calendar` is among her tools. A reply that holds only a note for the voice (`forVoice` with no `text`) counts as no answer, like a run that ends without one. In two of ten live calls such a note was taken for the result: the entry said "done" and held the owner's own question. **Test:** a question about a day that only this calendar covers, and a reply that is nothing but a note.
- **A `change` or `stop` carries the `made` of its entry** to whoever does the work. In a live call the correction reached the right helper, and it still saved a second draft beside the first, because nothing said that one was there to be replaced. In another a draft was changed twice while its helper was at work. Each change interrupted it just after a save, and three drafts stood there at the end. So `made` is written from the receipt of the tool also when the run is stopped in that moment, it keeps what is needed to withdraw the thing (for a WhatsApp draft its `proposal_id` and `proof`, for `confirm_draft` with `cancel`), and every later message to the helper names all that still stands. **Test:** a detail that comes after the draft is saved leaves one draft; two changes, each in the moment of a save, leave one; the same for a reminder and a saved wish; "make me a second one too" leaves two.
- **A wish about when to be told does not reach whoever does the work.** The request leaves it out, and no instruction says to hold a result back: every result is written to the list in full as soon as it is there. When it is told is decided in 2d alone. On today's path one sentence in the helper's instructions had it return nothing after "don't tell me yet". **Test:** that wish said with the request and again while the work runs. The result is in the list both times.
- **She looks before she asks.** An entry waits for the owner only when neither the places nor the conversation have the answer. "You choose" is a `change`: the work goes on with what is most likely and says so. **Test:** a fact that the web has, and the same question handed back.
- **A wish about something that has no entry,** such as moving a reminder that is weeks old, goes to her as "not listed". She looks for it where such things are kept.

### 2f. The handlers

"Give to a handler" with the owner's words and the handler's name. It calls `routeScreenIntent`, `enterAnalysis` and, while Analysis Mode is on, `judgeAnalysisTurn`. **Tests:** Mac control, screen, camera, Analysis Mode from outside and from inside, and the phone line are each reached through a reading. Step 4 deletes the present callers, so without these tests it cannot begin.

### 2g. Who ends a call

Only a reading, and only for the conversation it was made on. The code that plays the goodbye to its end (PR 923) is used as it is.

### 2h. What the app knows about telling

The facts of ADR §4 are written to `request_events`: given, whether speech followed, interrupted, words of the owner over it, to nobody. `got it` is an event of its own kind, with the reading and the turn it rests on, so that the app and a later look can tell Kate's reading from a fact. For calls with the flag they take the place of the "told" judges.

**Gates before the flag is on for the owner's calls. All of them.** The pairs were run and are not passed, so finished product code needs pairs of its own:

| Gate                                                                                       | Where it stands                             |
| ------------------------------------------------------------------------------------------ | ------------------------------------------- |
| a. **The final prompt, once, on calls that nobody has opened,** in both languages (below)  | Not run. It decides gate a.                 |
| b. 16 pairs of live calls, blind listeners, app checked after each                         | **Run, not passed**                         |
| b. The owner's condition for interruptions, and the share of results told before a goodbye | **Not met,** 45 of 48 told against 47 of 49 |
| The written cases of the ADR's Acceptance section, against the product code                | With 2c to 2h                               |
| The speech report on the owner's phone                                                     | With 2a                                     |
| An independent review of 2c to 2h                                                          | After 2h                                    |
| Then a few real calls of the owner's, with the flag on for those calls                     | Last                                        |

**What decides gate a.** Only the run of the final prompt on unopened calls. The two earlier runs were made with earlier prompts and count as evidence, not as a pass: they met the marks for missed requests and for wrong stops, and missed the one for talk taken as work in English (p = 0.07), while Spanish stayed undecided. The way of counting is fixed here, before that run:

- The prompt is frozen first. At least 12 calls in each language, none of them opened by anybody who worked on the prompt, with labels made blind and frozen before the run. Today's side is what the released path did on the same calls.
- **Missed requests** and **wrong stops:** not more than today, in each language.
- **Talk taken as work, or acted on too early:** fewer than today in each language, by a sign test over the calls with p < 0.05. A note that the owner wants quiet or has stepped away starts nothing. It is no work, is counted by itself, and each one is read by hand.
- If a language points the right way without reaching p < 0.05, the same prompt runs on more unopened calls, once, and all calls count together. If it then still falls short, the gate is not passed. The owner can then decide with the numbers in view, and nobody else can.
- Any change to the prompt after the run uses the calls up, and the gate starts again with new ones.

The pairs judge the prototype. **The product code repeats eight of them, four in each language, before the owner's first call with it,** because it is new code with a store underneath. Those calls need a clearance of their own.

**Undo:** the flag. The next call takes the present path.

**Size:** the ADR says 1,300 lines. The prototype has about 1,050 without the store, the handlers or Android, so 1,500 to 1,700 is more likely.

## Step 3. One helper per request (shelved)

**What it gives by itself:** a second request no longer waits for the first.

- **Changed:** `runtime.ts` and `brain-subagents.ts`: each entry that needs longer gets its own helper, through the slots that exist. `after` keeps the order of requests that depend on each other.
- **Tests:** two searches at once; one is dropped while both run; a correction reaches only its own; three results at once while a quick move is being made, with the wait that adds.
- **Gate:** the flag's gates, and the live calls of step 2 for how long news waits in the lane.
- **Undo:** the same flag. **Size:** about 200 lines.

## Step 4. The present path goes (shelved)

**Begins** when the flag has been on for good for some days without a lost request. **Ends** within two weeks of that day.

Growth since the ADR counted: the four gateway files have gone from 20,188 lines (`3d4bcfcdd`) to 20,639. Most of it belongs to the path that goes, such as the picking of which job a withdrawal means (PR 933). Its written cases in `which-job-set.ts` become cases for the reading.

In this order, each part a commit of its own so that a fault can be found by reverting one:

1. **Judges after the call:** `told-answers.ts`, `still-unheard.ts`, what `job-alerts.ts` works out about who heard what, the "told" marks in `worker-results.ts`, and the judges of lines and farewells.
2. **Whether a result was heard:** `unheard-answers.ts`, `unheard-looks.ts`, and in `index.ts` `judgeUnheard`, `noteAnswers`, `readBeforeCue`, `addToReply`, `awaitSilence`.
3. **Which request a hand-off means:** `delegated`, `route`, `judge`, `emit`, `recover`, `routeWaiting`, `settleStop`, `keepPromise`, `routeAfterHangUp`.
4. **Cues and how a result is said:** `sendFunctionOutput`, `scheduleNudge`, `cueWait`, `hasAnsweredHerself`, with their prompts.
5. **`intent.ts`:** the judges that the ADR names, except _Purchase_ and _Tool intent_.
6. **The fields, options and eight timers** that nothing reads any more, and the flag itself.

**Tests that go:** those of the deleted parts, about 11,000 lines. A test of what the owner sees or hears is moved to the new path first, not deleted with the code.

**Gate:** every handler test of 2f passes with the present callers removed; the whole suite; four live calls.

**The project has failed** if these four files are not at least 5,000 lines smaller, with new code subtracted and moved code not counted.

**Undo:** revert the release. There is no flag after this.

## Step 5. Tidy the handlers (shelved)

About 3,100 lines of `index.ts` move into modules for Mac control, screen and camera, Analysis Mode and the phone line. Moved only, no behavior. **Gate:** the suite, and a diff that shows moves. **Undo:** revert.

## Step 6. Approvals on calls (shelved)

**What it gives by itself:** fewer needless questions.

- **Changed:** the agreed terms go onto the entry, with the owner's words. Kate gets the cards and their states in her readings. `PurchaseJudge` and `ToolIntentJudge` go from calls, about 390 lines of `intent.ts`.
- **Gate:** 100 sealed cases in both languages without one wrong approval.
- **Undo:** the judges return. **Size:** about 200 lines.

## While this is being built

- Repairs of real faults on the present path go on.
- Goals and bookings (PRs 916 and 929), the unlocked line (926) and public personas (928) are on `main` and are taken in by 1a. Their owners should know of `requests.ts` before they add a store of their own.
- Personas and the live prompt are not touched by any step.
