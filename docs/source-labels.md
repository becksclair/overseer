# Source labels

Design for the rest of the Foundation stage of [ADR 0005](adr/0005-one-continuous-conversation.md), section 4.

## The label

`{ kind, ref?, name?, isCarried? }`

- `kind`: `calendar`, `notes`, `whatsapp`, `mail`, `contacts`, `location`, `web`, `files`, `coding`, `memory`, `session` (another session), `phone` (what an errand brought back) or `connector` (any other plugin).
- `ref`: a stable ID, such as a chat or thread. It never leaves the daemon. `name` says whose chat it is. It is outside text, so it is scrubbed and fenced.
- `isCarried`: not read in this turn, but the context still holds something drawn from it. Otherwise "so, one o'clock" a turn after a message would pass as the assistant's own knowledge.

The code that reads a source attaches the label: the fence name on every tool result gives the kind, and the tool adds the rest. A helper's report carries the helper's labels, and a helper that read something kept out keeps out what the thread says after it. No text is inspected.

**Storage.** `source_labels (session_id, source, labels)` has one row for each task, spoken turn, helper and saved Brain message, and goes with the session. `labels` is JSON: an empty list means known to have no outside source, null means kept out of memory. No row means unknown. A pointer keeps the union of what it was written from in a new column, written by `settleWork` like `kept_out`, so listing needs no join.

| Carrier            | How labels reach it                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Brain turn         | From tool results and host background, kept in the record, so a restart restores them. A compaction summary keeps those of what it covers. |
| Voice turn         | The connection collects them when a fact reaches the socket. A sender that names none counts as unknown.                                   |
| Recap, owner brief | Union of the turns and tasks they were written from, through `work_sources`.                                                               |
| Hindsight          | Saved with the reply.                                                                                                                      |

## Three decisions instead of one

### Memory

A finished reply is saved with its labels, unless its context holds something kept out: secrets, screen or camera, a call with someone else, a public persona, an excluded turn, or an unknown source. That ends the capture of replies for as long as the context holds it. For a voice call this is the call, so a later call that receives none of it starts clean. For the Brain thread it is until Reset.

**A task from a call.** The Brain's finished answer is saved. A spoken turn is skipped only when it is linked to the delivery of that task and to nothing else. A turn that may also hold something of its own is saved, because a duplicate is better than a loss.

**Claims.** Code writes one line in a fixed technical format before the reply. It names the sources and says that what they state is their claim, not a fact about the owner. The author stays the assistant. Recall turns the line back into labels, so a repeated claim stays a claim. It reads only the line that code wrote. Look-alike text in a reply or a message can neither forge nor remove a label.

### Index

Title and summary show on calls for the owner's own calls whose sources are known, and for `owner_memory` pointers. Everything else stays a handle. The titles have their own budget of 2,400 bytes on top of the one for handles, so they displace none. A title from another session lends its kinds to the call, as carried labels without names or IDs.

The Brain keeps today's handles, byte for byte. Its titles move to stage 3. Today it does legwork for the voice and has handles, peek and search. The index matters to it once it is the main thread, which gets its own shape then. Showing titles now would mean blanking inputs and reasoning run by run after a withdrawal, the piecemeal editing that #612 abandoned because it kept leaking. It would also add approval cards and block `node_repl`.

### Authority

Unchanged. The checks still see every outside source in the context, also once its text has become a pointer. No label, title or memory satisfies one.

## Titles against withdrawal

Titles go into the voice context, fenced, and are checked again before every send: on an open call, on reconnect and in the startup snapshot. A title of a withdrawn session is never sent again. A call that was shown another session's titles is not kept as a fork checkpoint, since the provider would store them. Forks are opt-in and off by default.

**Limit.** A call can put a title into a request to the Brain. That request is what was said, so it stays after the withdrawal.

## Raw outside text

**Not built yet.** Replacing a tool result changes a thread that holds reasoning blocks. A real request to each provider must first show that it accepts such a thread, and that the model opens the handle when it needs the detail.

After its turn, an outside tool result becomes a stub with source, time and a handle. `peek_context` opens the handle from the thread's own local record, so prompt and tool definitions stay the same. It returns the original label and fence, and still counts as outside text for authority. The record behind the stub goes when the thread is cut or the source is withdrawn. Helper reports stay. The prompt changes once, from that result on. Threads without outside results are untouched.

A follow-up then costs an extra model step, which is audible on a call. So the text stays until hangup, and in typed chat until the next request.

## The memory service

Its development source defines one record with fixed fields and refuses any other: system, original ID, text, scope, owner, author, observer, observed, recipient, session, kind, event time and time kind. Author, observer, observed and recipient must be known household names, so an outside person cannot be named as the source. That is why the label is a line in the text for now.

The source does not contain the `/ext/overseer/v1` extension that Overseer talks to, nor the code that builds the owner card. **Open risk:** whether a claim can end up in the owner card can only be seen on a development bank, before release.

## Migration

One additive step after the existing backup. Old pointers and recaps stay unknown: `owner_memory` ones behave as today, the rest stay handles. Only old Brain records and helpers whose tool results name their source get labels, read from those records when they are needed. A call does not qualify, because what its voice was told was never recorded. Replies skipped earlier are not saved afterwards.

## Commits

1. Measure listing, automatic peek and end of turn.
2. Label type, table and migration. Labels on Brain records, tools, helpers and pointers.
3. Labels on voice turns, recaps and briefs.
4. Memory: the rule, the claim line, recall.
5. Titles on calls.
6. A check for a development memory bank.
7. Update the README and this document.

Raw outside text follows once the provider check above has passed.
