# Source labels

Design for the rest of the Foundation stage of [ADR 0005](adr/0005-one-continuous-conversation.md), section 4. **Proposed.** Read from the code at `0fbc15d1`; nothing is built or measured yet. **C1** to **C9** mark real choices, each with the recommended option.

## The label

`{ kind, ref?, name?, isCarried? }`

- `kind`: `calendar`, `notes`, `whatsapp`, `mail`, `contacts`, `location`, `web`, `files`, `coding`, `memory`, `session` (another session) or `connector` (any other plugin).
- `ref`: a stable ID, such as a chat or thread. It never leaves the daemon. `name` says whose chat it is. It is outside text, so it is scrubbed and fenced.
- `isCarried`: not read in this turn, but the context still holds something drawn from it. Otherwise "so, one o'clock" a turn after a message would pass as the assistant's own knowledge (**C1**: carry labels for as long as the context holds what they describe).

The code that reads a source attaches the label: the fence name on every tool result gives the kind, and the tool adds the rest. A helper's report carries the helper's labels. No text is inspected.

**Storage.** `source_labels (session_id, owner_kind, owner_id, kind, ref, name, carried)` covers voice turns, Brain records and recaps, and goes with the session. Kind `none` means known to have no outside source. No row means unknown. Pointers keep a copy in a new column, written by `settleWork` like `kept_out`, so listing needs no join.

| Carrier            | How labels reach it                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Brain turn         | From tool results and host background, kept in the record, so a restart restores them. A compaction summary keeps those of what it covers. |
| Voice turn         | The connection collects them when a fact reaches the socket. They replace `privateStartup`. A sender that names none counts as unknown.    |
| Recap, owner brief | Union of the turns and tasks they were written from, through `work_sources`.                                                               |
| Hindsight          | Saved with the reply.                                                                                                                      |

## Three decisions instead of one

- **Memory.** A finished reply is saved with its labels unless its context holds something kept out: secrets, screen or camera, a call with someone else, a public persona, an excluded turn, an unknown source. That still ends the capture of replies until Reset (**C2**: keep, and revisit when Reset goes away).
- **Index.** Title and summary show for the owner's own calls whose sources are known, and for `owner_memory` pointers. Everything else stays a handle.
- **Authority.** Unchanged. The checks still see every outside source in the context, also once its text has become a pointer. No label, title or memory satisfies one.

**Delegated voice requests** save no answer today, because the dialogue passed along counts as private. The Brain's finished answer is saved, and the spoken version is not, so nothing is saved twice (**C3**).

**Claims.** Before the reply, code writes one line: which sources it drew on, and that what they say is their claim, not a fact about the owner. The author stays the assistant. Recall turns the line back into labels, so a repeated claim stays a claim. The local copy of the memory client accepts only fixed record fields, so a field of its own would need a server change (**C4**: the line now, a field later). **Open risk:** the service derives the owner card from memories by itself. Before release, a development bank must show that a claim does not end up there.

## Raw outside text

After its turn, an outside tool result becomes a stub with source, time and a handle. `peek_context` opens the handle from the thread's own local record, so prompt and tool definitions stay the same. Helper reports stay. The prompt changes once, from that result on. Threads without outside results are untouched.

A follow-up then costs an extra model step, which is audible on a call. So the text stays until hangup, and in typed chat until the next request (**C5**).

## Titles against withdrawal

**On calls,** titles go into the voice context, fenced, and are checked again before sending. Such a call is not kept as a fork checkpoint, since the provider would store them. Forks become rarer (**C6**: accept).

**For the Brain,** the stored thread keeps today's handles, byte for byte. Titles, summaries and labels go into a fenced block added to the current request only, where the call dialogue already is (`#withDialogue`), and are checked against the database before each request. What a run copies from it (**C7**):

| Copy                         | On withdrawal                                                                                                                                                                |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Opened by peek or search     | A recorded read. The thread is cut as today.                                                                                                                                 |
| Its answer                   | Stays, as section 7 says.                                                                                                                                                    |
| Tool inputs and reasoning    | A table notes which run was shown which pointer, by ID. Those runs lose their stored inputs and reasoning. Results, answers and all else stay. Summaries never include them. |
| Instructions to a helper     | A running helper is removed. A finished one keeps its result, loses its instructions and cannot be resumed.                                                                  |
| Instructions to a coding job | They stay in T3 Code, and the job stays visible. Our unsent copy is blanked.                                                                                                 |

Deleting a session thus touches many threads, but removes no conversation from them. Handles alone would leak nothing and miss the goal. Counting every title shown as a read would cut nearly every thread.

- **Limits.** A tool result that echoes its input can still hold a title, and so can a coding thread. A request already sent cannot be recalled. A run under way goes on, and its later inputs are blanked as they are written.
- **Prompt cache.** Each turn re-reads the previous one uncached, as calls already do for their dialogue. With no title to show there is no block and no change.
- **Approvals.** A labelled title is outside text, which makes some tools ask or refuse. In every typed turn it would add approval cards and block `node_repl`. So labelled titles appear only where the context already holds outside text or call dialogue. A clean typed thread gets the unlabelled titles, and handles for the rest (**C8**). Saving a standing instruction refuses every outside source except call dialogue. There, and only there, the block counts as dialogue, from which it was written (**C9**).

## Migration

One additive step after the existing backup. Old pointers and recaps stay unknown: `owner_memory` ones behave as today, the rest stay handles. Only old Brain records and helpers whose tool results name their source get labels. A call does not qualify, because what its voice was told was never recorded. Replies skipped earlier are not saved afterwards.

## Commits

1. Measure listing, automatic peek and end of turn.
2. Label type, table and migration.
3. Labels on Brain records, tools and helpers.
4. Labels on voice turns, recaps, briefs and pointers.
5. Memory: the rule, the claim line, recall.
6. Titles on calls.
7. Titles for the Brain and their withdrawal, after #613 lands. First, prove that each provider accepts a thread with blanked inputs and reasoning. Where one does not, those runs keep only what was said, with the daemon's note.
8. Raw outside text becomes a pointer.
9. Measure again. Update the ADR and README.
