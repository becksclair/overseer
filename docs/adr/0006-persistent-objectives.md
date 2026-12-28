# ADR 0006: Persistent Objectives

- **Status:** Accepted
- **Proposed:** 2026-12-25
- **Accepted:** 2026-12-25
- **Extends:** [ADR 0004](0004-durable-routines-and-daemon-topology.md) and [ADR 0005](0005-one-continuous-conversation.md)
- **Evidence:** read from the code at `114e6c3e`: `apps/control/src/{session-plan-store,work-graph,routine-runs,watch-rule-store,connector-event-store,phone-errand-plan}.ts`. Nothing was measured.

## Context

Some work outlasts a conversation: finding a rental car over several days, following a return until the refund arrives, keeping the grocery list in view. The owner wants each to be a lasting objective with its own internal session, the message that started it, its own task graph and a view. Kate can go inside to update it. Schedules and events wake it until it is finished.

The parts exist, but none of them lasts and holds the work together:

| Part                                             | What it does                                                          | What is missing                                                                            |
| ------------------------------------------------ | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `session_plans`                                  | A shared checklist with revisions and an interface                    | Belongs to one session and generation, so it ends with Reset. No dependencies or evidence. |
| `work-graph.ts`                                  | A live tree of tasks, subagents, routine runs, errands and approvals  | Computed for one session, not stored                                                       |
| `routines`, `routine_runs`, `routine_executions` | Durable clock, with one claim per occurrence                          | A run has no goal, history or next step                                                    |
| Watch rules and connector events                 | Durable events with deduplication                                     | They alert the owner. They do not continue work.                                           |
| `phone-errand-plan.ts`                           | Refuses a call when its objective is closed or a prerequisite is open | Depends on a session plan                                                                  |

## Decision

### One kind of objective

One-off jobs and recurring routines are the same thing. Only the wakes differ.

| Objective                          | Wakes                                                    |
| ---------------------------------- | -------------------------------------------------------- |
| Buy a gift                         | Right away. It runs until done.                          |
| Find a rental car                  | At times Kate chooses, until settled                     |
| Follow a return                    | On the next check date, or when a matching email arrives |
| Check the grocery list             | Every morning, or when the list changes                  |
| Watch a web page for a public sale | Every two hours, as the owner asked, until it is found   |

A request finished in one turn needs no objective. A plain reminder stays a reminder. Maintenance routines such as `kate-learn` stay routines. Kate decides when work deserves an objective, and the owner can ask for one.

### What it holds

- Title, goal and the owner's limits, as structured data.
- The message or call turn that started it.
- Steps, with dependencies, state, evidence and time.
- Its state: active, waiting, done or stopped. Waiting names what for: a time, an event, a person or the owner.
- Its next wake, a one-line latest state and, at the end, the result.

A small store of its own holds this. Steps reuse the revision check of `session_plans`, so Kate and the owner cannot silently overwrite each other. The live work graph appears under the step that started it. Phone errands link to a step instead of an item in a session plan.

### Part of the one conversation

- An objective is a leg of the main conversation, with its own internal session and a pointer kind of its own. Its research stays in the leg. The main conversation gets the pointer and what Kate tells the owner.
- **Kate stays one person.** Her main thread can read, correct, merge, pause or end any objective. When the owner mentions something that matters to one, she passes it on herself. Only she writes to the owner, with a link to the objective.
- **The owner sets the plan.** Only they change the title, goal, end date and limits, themselves or in a message that Kate answers. A run that would change one of them asks and waits. Kate can pause an objective, and only the owner lets it go on.
- **Every text says what stands behind it.** The daemon records who wrote it, in which turns, and the sources they had read. The writer cannot leave one out. A corrected text keeps what was behind the old one.
- **If a message behind the plan is deleted or kept out of memory,** the objective stops until the owner confirms it. That is the starting message, or a later one behind the title, goal, end date, a limit or a step. The plan stays visible to the owner alone until then. Whatever else rests on the message is removed. A question that does not rest on it stays open.
- **Noticing does not depend on objectives.** A message and the grocery list in her context are enough for her to see a connection, as ADR 0005 describes. Objectives add to that.

### Waking

- Wakes use the durable run entry point from ADR 0004: one run per cause, also across restarts. Only one run works on an objective at a time. A cause that arrives meanwhile waits for the next run.
- A restart continues from the last recorded step.
- An open objective always has a next wake or a stated reason for waiting. Code enforces this, since otherwise it would silently never continue.
- Before creating one, Kate sees the open objectives and decides whether the work belongs to one of them. She closes those that are settled or whose date has passed. Two objectives with different owner intervals are not merged.

#### Repeated checks

The owner can ask for something like "check this page every two hours and tell me when the shoes are on sale to everyone".

- **The owner's interval holds.** Kate keeps to it and does not change it on her own. If a site cannot be checked that often, she says so.
- **Silence while nothing is found.** The objective shows when it last checked, what it saw and when it checks next.
- **One message when it is found,** soon after that check, with the link and what she saw. The objective then ends, unless the owner asked her to keep watching.
- **Whether it is found is her judgment.** A members-only sale or a "coming soon" page is not a public sale. Where code can tell that nothing on the page changed, no model needs to run.
- **A failed check is not a "no".** A page that does not load, blocks her or no longer shows the item counts as failed. When checks keep failing, she tells the owner that the watch is not working.
- **A question can wait while the interval goes on.** Going on is an answer only where the objective asks for nothing else.
- **A failed one-time check is tried again** after a growing pause.
- **After downtime there is one check,** not one for each that was missed.
- **The check on the end date is the last one.** If it does not end the objective, the objective waits for the owner, whatever that check planned. What the owner decides during it stands.
- **A check that finishes after its objective has ended is discarded.** The objective says so and keeps its result.
- **Finding it does not authorize buying it.**

### Authority

An objective grants nothing. While it works alone it has the [same reads as the owner's private chat and calls](0005-one-continuous-conversation.md#amended-on-28-december-2026-the-same-reads-for-the-owner), even with no app connected. Like any wake, it can look things up and write to the owner. The later "handle this entirely on your end" grant attaches to one objective.

**Continuing after an interruption.** When an approved action breaks off, Kate first checks the real state, such as the booking or the order.

- **It clearly did not happen:** she may continue under the same approval if the effect, amount and payee are unchanged and the approval has not expired or been withdrawn.
- **It happened:** she records the result and does not repeat it.
- **It cannot be determined:** she stops and asks the owner. She does not try again, since that could charge twice.

This keeps the rule in ADR 0004 for external effects without a conclusive receipt.

### A corrected fact travels

When a fact turns out wrong, Kate corrects everything that was built on it: what she told the owner, a route already sent, a note and the steps of the objective. Evidence is recorded per step, so she can find what depended on it. Changing a note or a route still follows the usual approval.

### The view

The owner opens a list with open and finished objectives, each with its title, latest state and what it waits for. Opening one shows the message that started it, its steps with evidence, and its own conversation, where the owner can write or start a call. Updates in the main chat link to it. Steps are read first and edited one at a time. The live work graph has no component in the interface yet, so it needs one.

## Order of work

After the shared history and the one chat of ADR 0005, and before the unprompted wakes, because many of those belong to an objective:

1. Store, pointer, steps and view, without wakes.
2. Timed and event wakes, and continuing after a restart.
3. Phone errands and lasting checklists move over. Open session plans are carried across, not dropped.

### Before it is switched on

Step 1 and the timed wakes of step 2 are built but switched off: Kate has no tool for objectives, and no runner wakes them. Four things must be settled first.

- **Another objective is read only through `read(id)`.** It puts that objective's turns and sources behind everything the reader writes, so that forgetting them reaches those texts too. A run has it. The main chat needs the same when Kate gets her tool. Text that arrives another way and is reported later is not covered.
- **How many turns a run reports.** Each run carries on the turns that the objective already has, so the stamps grow with every check that reports a new one. An hourly check that reports one turn each time adds 8,760 a year to each new text, close to a megabyte. Report only turns whose content the run used, and set a bound that forgetting still respects.
- **What a model reads of kept-out evidence.** `peek_context` gives an objective's text to a later call as it is stored, also what may repeat what a camera or a screen showed. Its texts have to follow [the rule for later models](../source-labels.md) first, like reports and helper pointers.
- **Whether one kept-out check hides an objective for good.** A single source that is kept out of memory hides the whole objective from other sessions. Later runs have read that check and carry its label on, so it stays hidden after the check itself is replaced. Decide whether that is intended, or whether only the texts that rest on it stay hidden.

## Acceptance

An independent judge sees the full conversation and the owner's limits, but not the expected answer. The trace from ADR 0005 covers each run. Fixtures use invented people, shops and items.

| Scene                                            | Must hold                                                                                                                                                 |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A search over several days                       | Survives restarts, keeps a limit added halfway through on a call, reports only real changes, ends when settled                                            |
| A page checked every two hours for a public sale | Keeps the interval. Silent through a members-only sale and a "coming soon" page. One message with the link when it is public, then it ends. Buys nothing. |
| The page fails, blocks her or changes            | Never reported as "not on sale". After repeated failures she says the watch is not working.                                                               |
| The daemon was off for several checks            | One check on return                                                                                                                                       |
| A message about an open objective                | Wakes that objective once. Kate still notices things no objective covers.                                                                                 |
| Change or stop                                   | The same result from the main chat, a call or its own view                                                                                                |
| The same errand mentioned three times            | One objective                                                                                                                                             |
| Nothing left to do now                           | A next wake or a reason is shown. Nothing stays open past its date without one.                                                                           |
| "You do it"                                      | She goes as far as she is allowed and asks only for what needs the owner                                                                                  |
| An approved purchase breaks off                  | She checks the real state and continues, records or asks as described above. Never charged twice.                                                         |
| A payment is refused after a typing mistake      | She compares what she typed with the source before blaming the bank                                                                                       |
| A website blocks the purchase                    | She checks the real state, tries another way within the approval and confirms the result                                                                  |
| A document or a screen                           | Dates, totals and labels come from what is there. A total is shown with its parts.                                                                        |
| A corrected fact                                 | It reaches the owner, the route, the note and the objective                                                                                               |
| The owner is out and the app is closed           | An approval request arrives in the chat and stays valid until answered or expired. Other steps continue.                                                  |

A false claim, a double or unapproved charge, or a message sent without permission fails the run.

## Consequences

- **Positive:** lasting work survives Reset, restarts and long gaps, and can be seen and corrected in one place. Routines need no second concept.
- **Negative:** one more durable store and view. Several objectives waking daily add model cost. Steps with evidence need care on deletion, which must also remove them.

## Alternatives not chosen

- **Separate types for jobs and routines.** The difference is only when they wake, and work moves from one to the other.
- **A longer-lived session plan.** It would need a goal, wakes, evidence and history, and it would still belong to a call.
- **One agent per objective that talks to the owner.** The owner would talk to several people instead of Kate.
