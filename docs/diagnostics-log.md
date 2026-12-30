# Local diagnostics log

The released Mac app keeps a private log of its voice calls, so a developer can
explain a failed call afterwards. The log stays on the Mac that made it. It is
never sent to a model, the memory system, a problem report or any service.

## Where it is

`~/Library/Application Support/Overseer/diagnostics/`, beside the session
ledger. If the ledger is elsewhere, the folder is beside it there. Only the
owner can read the folder (mode 0700) and its files (mode 0600).

Each file is JSON Lines, one event per line, named
`diagnostics-<UTC start>-<process>-<number>.jsonl`. Every event has:

| Field                     | Meaning                                                        |
| ------------------------- | -------------------------------------------------------------- |
| `at`, `t`                 | Wall-clock time, and milliseconds since the daemon started     |
| `run`, `seq`              | The daemon process and the position of the event in it         |
| `v`                       | App version                                                    |
| `type`                    | What happened                                                  |
| `session`, `task`, `step` | The call, the operator run and the tool call, where they exist |

## What it holds

- **Conversation.** Each turn of both speakers in full, turns started over the
  other speaker, words that were dropped, call start, end, standby and
  reconnection, and everything the voice model was told to say or note.
  `call.result_given` says when it was given a result, and to which request
  (`delegationId`), also if it was only noted. `appends` has the numbers of the
  first and the last thing that was sent to the voice model with it, on the
  session in `providerSessionId`.
- **Parts of a result.** `part.due` each time that an answer is due on the call before
  its work has ended, also as the work begins to wait for a card. `part.outcome` has
  what became of it. Both have the same number in `part`, so that a slow one is not
  taken for a later one. The outcome is one of these:
  - `told`: the voice session took it without an error. That does not show that the
    voice model received it or that anybody heard it. After the owner's goodbye, for
    example, the session keeps it and only notes that there is something.
  - `held_back`: it may not be told now. `failed`: no call could take it, or sending it
    went wrong. After either one, the end of the work still has to carry it.
  - `dropped`: it no longer applied.
  - `work_over`: the work had ended or was ending, and its end carries it. If it goes on
    after all, the part is due again at once.
  - `nothing_new`: all that had come in was told already or withdrawn.

  A `part.due` without an outcome was still on its way. An answer whose work ends
  before it is due has neither.

- **[Speech timing](testing/owner-speech.md).** `owner.speech` records speech
  edges and when reporting starts or recovers. `owner.speech.summary` counts
  reports and gaps at call end, including calls with no reports. These events
  contain timing and state only.
- **Judging and routing.** The text judged, the verdict with its confidence,
  probabilities and latency, the chosen route and its reason, and turns that
  did not become work. Requests and answers of the smaller judges too.
  `judge.reply` holds only the verdict on whether a reply covered its request
  (`complete`, `partial` or `failed`), so that they can be counted.
- **The desktop.** In use, released, held, resumed or stopped, with the
  reason.
- **Brain runs.** The request, the offered tools, every model request with its
  start, first output, HTTP status, finish, usage and error, the final text,
  withheld reports, and the error behind a generic failure message.
- **Her own messages.** When a turn that tells of ended work starts, is stopped or
  writes, and why one failed (`own_post.*`).
- **Cards that wait their turn.** When a request has to wait until a card of the other lane is
  answered (`approval.queued`).
- **Reading a message aloud.** For each session of the voice (`read_aloud.compared`), how many words
  the text has, how many were said and how many of them match, and whether it was `read`, `stopped`
  early or `misread`. The words themselves are not kept.
- **Tool calls.** Name, arguments, textual result, refusal code and reason, the
  Mac service's own message, and duration. This covers window lists and element
  text, and the results of every other tool, such as mail or calendar reads.

The log therefore holds private content. Treat a copy like a recording of the
call, and do not attach one to a public issue.

## What it leaves out

- Image and sound bytes, WebRTC session descriptions, request headers and
  environment variables.
- What the camera shows. The log has that a scene note was sent and its length.
  The same goes for a note that an answer from a look may not have been heard.
  A spoken question about the camera and its answer stay, like any other words.
- API keys, bearer tokens, cookies and other recognizable credentials, which
  are replaced with `[redacted]`.
- The key of a saved draft, in the notes on the scripts of the plugin worker whose app it belongs to.
  The plugin's message review names it, and it reads `[draft key]` there. This keeps the notes free of
  it. It is no protection: without the owner's yes on the card the key sends nothing, the worker's own
  record has it, and after a restart a key that the daemon has not met yet can be in a note.
- File handles of the desktop tools, replaced with a short stand-in that is the
  same wherever the handle recurs.
- Text for a protected field. When the Mac listed the target as a password
  field, or refused it as protected, or nothing shows where the text went, only
  its length is kept. Words the caller speaks aloud are kept as spoken.

One text value is kept up to 256 Ki characters, and one event up to 2 Mi. A
longer value is cut, and `truncated` on the event gives its path, full length
and kept length.

## Turning it off

Set `OVERSEER_DIAGNOSTICS=0` in `~/.overseer/daemon.env` and restart the app.
Nothing new is written, and existing files still expire. The folder can be
deleted at any time.

The log is on by default only in the daemon that the Mac app starts for itself.
A server or standalone daemon serves other people's devices and does not log
unless it is given `OVERSEER_DIAGNOSTICS=1`, which also turns the log on in a
development or test run.

## Retention

A new file starts with each run of the daemon, each UTC day and every 16 MiB.
Files are removed after 14 days, or sooner, oldest first, to keep the total
within 200 MiB. Only regular files with the log's own name pattern are removed.

Writing never waits for the disk during a call. If the disk fails, the daemon
prints one message without content, keeps up to 32 MiB of events in memory and
tries again. Events beyond that are counted in a `log.dropped` event.

## Reading it

```sh
bun scripts/diagnostics.ts                  # the latest call
bun scripts/diagnostics.ts --last 3
bun scripts/diagnostics.ts --session <id>
bun scripts/diagnostics.ts --file <path>    # one file, for example a copy
```

It prints a timeline of each call: the turns, verdicts, tools with their
arguments and outcome, errors and timings. Long values are shortened on screen
only. `--all` prints them whole, with the events that repeat others. An
incomplete last line, left by a crash or a write in progress, is skipped and
counted.

## Adding events

Call `note(type, fields)` from
[`diagnostic-note.ts`](../apps/control/src/diagnostic-note.ts). It does nothing
while the log is off and never throws. Redaction and limits are applied in one
place, [`diagnostic-sanitize.ts`](../apps/control/src/diagnostic-sanitize.ts).
Tool calls are recorded where a binding is handed to the operator, so a new tool
needs no change here. A new tool that types text needs its argument name in
[`diagnostic-tools.ts`](../apps/control/src/diagnostic-tools.ts).
