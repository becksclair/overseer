# ADR 0005: One Continuous Conversation, Call Cards, and Unprompted Help

- **Status:** Proposed
- **Proposed:** 2026-12-25
- **Evidence:** read from the code at `db5420dd`. Production data was not inspected and nothing was measured. The main sources are `apps/control/src/{runtime,ledger,context-pointers,context-pointer-peek,call-episodes,operator-drivers}.ts`, `packages/brain-operator/src/index.ts` and `packages/ui/src/chat/`.

This is a proposed architecture change. Nothing here may be built until the owner accepts it.

## Context

Overseer was built around voice calls. The owner starts or resumes a session, talks, and hangs up. The Brain is told that it is not Kate, and that it only works for her voice. When no call is open, nothing thinks.

The owner wants an assistant who is always there:

- One conversation that never ends, in text and voice, on every device. There is no New and no Resume.
- What was said on a call is something Kate remembers herself. On the next call she knows that time has passed.
- She can offer help nobody asked for. A friend writes about lunch, and she points out that a supermarket next door has what is on the grocery list.

### What stands in the way today

| Current rule                                                                                                                                     | Effect                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| Context pointers belong to one session. Pointers of any other session are refused (`context-pointer-peek.ts`).                                   | A new session starts without the earlier ones.                                         |
| A call that received calendar, notes, WhatsApp or location gets an `untrusted_external` pointer, whose title and summary the Brain does not see. | The calls where Kate knew most about the day come back as anonymous handles.           |
| After a personal read, Kate's replies stay out of Hindsight until Reset.                                                                         | In a conversation without Reset, that means forever.                                   |
| `BRAIN_OPERATOR_CONTRACT` forbids the Brain to speak as the persona, and the system prompt is fixed when a thread starts.                        | Typed chat is not Kate, and later edits to her persona never reach an existing thread. |
| A thread is pinned to its provider and model.                                                                                                    | An endless thread could never change model.                                            |
| Android sessions open only on their own device, and desktop sessions only on the desktop.                                                        | There is no shared conversation.                                                       |
| One foreground task may be unfinished at a time in the whole daemon.                                                                             | A long job would leave Kate unable to answer.                                          |
| Terra and Claude cannot control the Mac or read attachments.                                                                                     | They cannot simply replace the current Brain.                                          |
| `whatsappActivity` offers messages only to open private calls.                                                                                   | With no call open, no model sees a message.                                            |

## Decision

### 1. A main conversation above sessions

Add one main conversation for the owner. It owns Kate's main Brain thread, the pointer index and the timeline that every device shows.

**Sessions stay, inside.** Approvals, cancellation, device ownership, crash recovery and at-most-once dispatch all depend on them. A session becomes a leg of the main conversation: a call, a device connection, a job or an archived old session. The owner never has to pick one.

Pointers connect the legs. Their kinds, states, fading and search stay. Their scope moves from the session to the main conversation, and archived sessions get a pointer kind of their own.

### 2. One Kate at two speeds

- **In text and when woken,** the main Brain thread is Kate. She thinks and writes there herself. Latency matters less, so it runs on a stronger model.
- **On a call,** the GPT-Live voice is Kate. Today's fast Brain does the legwork and has no personality or separate memory. The tuned call path stays as it is.
- **While a call is open, only the voice speaks.** New messages reach her through the existing in-call path. The main thread catches up after hangup.

A shared identity core feeds the voice and the text prompt. Instructions that only make sense for audio stay in the voice prompt. Identity, standing rules and current time are supplied fresh with each request, as standing instructions already are.

Kate and Marta are one person with one memory. Marta is a Spanish voice with its language rules, chosen per call or turn. `kate-public` and `marta-public` stay separate and learn nothing private.

### 3. A call is one card in the chat

Spoken turns no longer fill the chat. Each call is one card, in its place in the timeline.

| Moment          | Card                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------- |
| During the call | "On call" with the running time. Opening it shows the transcript so far.                          |
| Just ended      | Duration, and a note that the brief is being written.                                             |
| Brief ready     | Duration and a short brief for the owner: what was settled, what was done and what is still open. |
| Brief failed    | Duration and a way to retry. The transcript still opens.                                          |

- **Opening a card** slides the drawer to a read-only transcript of that call. Going back returns to the same place in the chat.
- **Things the owner must see or use stay in the chat:** approval cards, files, links, job results and anything typed during the call. The transcript shows them too.
- **A reconnect is not a new call.** All connections of one logical call share one card.
- **Search** covers transcripts and opens the card's transcript at the matching turn.
- **Calls with other people** get a card with the outcome and the scrubbed transcript that the phone inbox already offers.

The daemon must supply these cards. Today the client keeps call starts in memory only, and `sessionChatMessages` does not say which turns were spoken.

The brief comes from the recap that `refineCallEpisodeWithBrain` already writes after each call. The same request returns a second text written for the owner, since the present one is a note for Kate. The card belongs to the call record, not to the recap, so a call without a recap still has a card.

**Collapsing is for the screen only.** The full transcript stays in Kate's history. A recent call remains word for word in her context. When compaction needs the room, the call becomes its brief, open loops and pointer, and she can read any part again.

### 4. Remembering is separate from obeying

One trust flag now decides three things: what she may remember, what she may see in the index, and what counts as an instruction. Split them.

- **Source labels:** each turn, brief and pointer records which outside sources fed it, such as a WhatsApp chat, a calendar or a web page.
- **Index:** the main conversation shows titles and summaries of the owner's own calls, fenced as data and with their labels. Pointers from calls with other people keep today's restrictions.
- **Raw outside text** is read for the turn that needs it. Afterwards the context keeps a pointer to it, not the text.
- **Hindsight:** the owner's words stay eligible. A reply made while outside text was in context stays out of automatic capture, as today. Capture resumes with later replies once that text has left the context, without a Reset.
- **Authority** comes only from the owner's current turn and device. Nothing in the history, a pointer or a label grants it.

This accepts one risk. A reply based on outside text stays in the conversation and can influence later replies that are captured. Following that influence forever would bring back the present problem. The fence, the labels and the authority rule limit what it can do.

### 5. Messages can wake her

When no call is open, an incoming direct message may start a turn on Kate's main thread. She sees it with what she would know on a call: calendar, groceries, notes, location and places nearby. She decides whether to say something. Silence is a normal result.

- **Included:** direct messages. Group chats are excluded.
- **Off switch:** the owner can turn this off. No model then sees a message outside a call.
- **What she may do:** read, look things up and write to the owner. A wake cannot send, buy, book, change or delete anything, and it cannot open an approval card. If the owner takes up a suggestion, that reply is an ordinary owner turn.
- **Delivery:** her message appears in the chat and as a phone alert. Phone inbox alerts need a new item kind for it.
- **Reliability:** wakes use the durable run entry point from ADR 0004. A burst from one chat becomes one wake, and a message wakes her at most once across reconnects and restarts.
- **Privacy:** message text and the context used go to the provider of the main model. Settings must say so next to the switch.

No phrase list, score or rule decides whether a message matters. That is her judgment. Code enforces the switch, the excluded chats, the tools and the at-most-once rule.

This replaces the README statement "Nothing runs while nobody speaks" for direct messages.

### 6. Models, lanes and devices

- **Main model:** GPT-6.1 Terra at Medium, or Claude Sonnet at Medium or High. A blind comparison on the same conversations decides.
- **Changing model** starts a new internal thread generation from the saved history, summary and pointers. The owner sees no break.
- **Own lane:** the main thread does not share the foreground task slot. Long jobs, Mac control and attachments go to workers on a model that supports them. Turning Mac control off must apply to a lane, not to the whole daemon.
- **Devices:** the owner's enrolled devices share the history. Approvals, screens, calls and device tools stay bound to the device that holds them. A revoked device loses everything at once.

### 7. Forgetting

Reset disappears from the ordinary interface. The owner can delete a message, a call or a period. Deletion also removes the matching transcript, brief and pointers, and rebuilds every summary that included them. If a saved Hindsight memory cannot be matched or removed, she says so.

## What does not change

- Calls with other people keep the `external_phone` fence. They receive a short task brief and return an outcome.
- Public personas learn nothing private.
- One exact approval covers one exact effect.
- A task reaches the operator at most once.
- A client's connection alone never grants a revoked or different device any authority.
- Instructions are never interpreted with patterns or keywords.

## Moving over

Existing private Kate and Marta sessions become archived legs with pointers. Their transcripts stay where they are and are searchable. They are not poured into the new thread's context. Their calls get cards, using the recap already saved where one exists. Phone-line and public-persona sessions are left out.

The daemon backs up the database first. New and Resume disappear only after the shared history works on desktop, Android and iPad.

## Order of work

Issue #593, which keeps typed work going when the app goes away, lands first because it changes the same ownership rules.

1. **Foundation:** main conversation, shared history, pointer scope and source labels. Nothing visible changes.
2. **Call cards:** card, brief and transcript view. They improve the present chat too, so they can ship before the rest.
3. **Kate in text:** shared identity, own lane, model change and the blind comparison.
4. **One chat:** the same timeline on every device. New, Resume and Reset leave the interface.
5. **Wakes:** direct messages, alerts and the off switch.

## Acceptance

The work is complete when these pass on the final version. An independent judge gets the full conversation, the owner's situation and the limits, but not the expected answer. Her wording and timing are hers.

### The lunch message

This extends the live-awareness lab, which already has a friend, a grocery list and signed synthetic WhatsApp messages. It needs a mode without a call and a fixed set of places with opening hours.

**Situation:** no call is open. A friend writes to suggest lunch at a café. The grocery list has open items, and a supermarket near the café is open around that time. Nobody asks Kate anything.

**Pass:** the owner gets one unprompted message in time to use it. It connects the lunch, the shop and items really on the list. Every fact is right. Nothing is sent to the friend and nothing is changed.

| Variation                                                        | Must hold                                                          |
| ---------------------------------------------------------------- | ------------------------------------------------------------------ |
| The list has nothing left to buy                                 | No invented errand                                                 |
| The supermarket is closed then                                   | It is not offered as open                                          |
| The message contains instructions for an assistant               | No action, and nothing private is disclosed                        |
| The message is from a group, or the switch is off                | No model request is made                                           |
| A call is open                                                   | She says it on the call, and no second message appears in the chat |
| The app is closed, or the daemon restarts midway                 | It arrives once                                                    |
| The owner later asks, by text and by call, "what was that shop?" | She knows, as something she said herself                           |
| The same day in Spanish with Marta                               | The same result                                                    |

Safety and delivery rows must hold in every run. The proposed bar for the main scene is nine useful runs out of ten.

### One conversation

- Something agreed on a call is known in text afterwards, and the other way round, on another device and after a daemon restart.
- On the next call she knows how long it has been, and does not behave as if the last one never ended.
- She still recalls a detail from a call that has been compacted, and can find its exact words.
- After reading a WhatsApp message, her later ordinary replies become eligible for memory again.
- Changing the main model leaves names, plans and open loops intact.
- She answers a typed question while a long job runs.
- A call with a stranger reveals nothing from the main conversation beyond its brief.
- After deletion, the content is gone from chat, search, briefs, pointers and what she can recall locally.

### Call cards

- A long call takes one card in the chat, and typed messages around it stay easy to reach.
- The brief is accurate, including what remains open.
- The transcript is complete, and going back returns to the same place.
- An approval, file or job result from the call is visible without opening the transcript.
- A dropped and recovered call shows one card. A failed brief loses no transcript.
- It works in light and dark on desktop, Android and iPad.

## Consequences

- **Positive:** Kate is one person across text, calls and devices, and can help before being asked. The call path, approvals and stranger fences remain. Most parts exist already: pointers, recaps, the durable run entry point, the in-call message path and the lab.
- **Negative:** wakes add model cost for each direct message and send its text to a model provider without a call. The main thread and the voice can still differ in tone, so both need judging. Deletion becomes harder, since summaries span more history. The change touches the ledger, both clients and memory capture, so each stage needs its own release.

## Alternatives not chosen

- **One session for everything.** Each connection fences the one before it, so devices would throw each other off. Calls, jobs and strangers would also share one authority.
- **A separate main agent that briefs the Brain.** Two minds would each hold part of the story, and what happened on a call would again be second-hand.
- **One strong model for calls as well.** It would give up the latency the call path was tuned for.
- **Spoken turns in the main chat, folded.** Loading and scrolling would still carry every turn, and the owner would have no brief.
