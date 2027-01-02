# overseer

`overseer` is the persona-agnostic realtime voice runtime for BexOS. It gives a selected persona a manually started, full-duplex voice presence backed by `overseerd` for control, persistence, and operator execution. Voice sessions start and resume independently of T3 Code.

[Brain](#brain-driver) runs every voice and typed session. T3 connects on demand for [coding jobs](#delegate-coding-to-stock-t3), recording and report workflows, thread inspection and historical cleanup.

See the [Halo design reference](docs/design/halo.md), [ADRs](docs/adr/README.md), [Harness Migration Roadmap](docs/architecture/harness-migration-roadmap.md), and [Spike 0 evidence](docs/spikes/minimal-agent-harness-2026-11-29.md).

## Releases

The macOS and Android apps share one release on Vesper. Bump **major** for a substantial new capability, **minor** for a smaller feature, and **patch** for bug fixes, dependency updates, or minor tweaks. For a mixed release, use the largest applicable bump.

On Svartal, run `bun run release:publish vX.Y.Z` from the clean checkout at that tag. The update channel's addresses come from `~/.overseer/release.env`, not the repository. See [Publishing Overseer to Vesper](docs/vesper-updates.md) for that file, version examples, tagging, and update verification. [Publishing from Linux](docs/vesper-updates.md#publish-from-linux-without-a-mac) adds `--without-mac` to update Android and Linux while keeping the last Mac build.

## First workable slice

The first release checkpoint is deliberately narrow:

- Desktop and Android clients. Android supports text conversations and starts voice on demand. A user-started call has native mute, audio routing and an ongoing notification.
- OpenAI GPT-Live voice behind a [pluggable provider boundary](docs/architecture/voice-providers.md).
- Provider-native direct media: client WebRTC plus a daemon sideband.
- The first operator task binds a Brain thread to the session. A saved session resumes its own history.
- A deterministic `overseerd` control service for authentication, ordering, replay, persistence, approvals, and task correlation.
- Durable finalized dialogue and normalized task history until explicit per-session or delete-all removal.
- Tailnet access and [one-time Android pairing by QR or text](docs/architecture/desktop-interaction-and-enrollment.md#enrollment-qr-and-device-management), with revocable credentials stored in Android Keystore.

The first slice does not include additional consult sessions, generic worker swarms, CUA, generated presentation surfaces, distributed orchestration, wake words, push-to-talk, general-purpose offline action queues, or automatic provider failover. The only automatic failover is the opt-in quiet-prep [static fallback](#static-fallback), which moves one background check to a configured second provider when the first refuses before sending because its credential is missing or expired. Possible future delegation to OpenClaw Hermes is explicitly deferred and does not shape this vertical.

The KDE desktop now includes a transparent foreground voice bubble backed by the reviewed private Electron Wayland input-regions snapshot. Only its explicit Hide and End rectangles accept pointer input; transparent gaps remain click-through. Overseer retains app-specific DOM hit-region discovery, while broader compositor support and KWin policy hardening remain separate concerns.

Project delivery uses one direct build/install path plus proof through the real consumer. Release candidates, staging generations, provenance inventories, completion attestations, promotion machinery, and rollback frameworks are not part of the project plan and must not be reintroduced without an explicit request for a concrete external release operation.

The runtime now admits one bounded coordinator-originated child coding/project task at a time. Every child is joined to its parent delegation and coordinator thread generation/context, and may return only semantically sanitized, capability- and principal-authorized status, completion, blocker, and decision reports. Durable report admission/recovery feeds the bounded projection back to the same T3 coordinator thread; only that coordinator can emit user-facing progress, structured questions, or the parent terminal result. This introduces neither a consult runtime nor a generic worker swarm.

## Architecture

```mermaid
flowchart LR
    U["User"]
    D["KDE desktop"]
    A["Foreground Android"]
    OA["OpenAI Realtime<br/>WebRTC"]
    OVR["overseerd<br/>control and history"]
    OC["Brain<br/>internal operator"]
    T["Tools and workspace"]

    U <--> D
    U <--> A
    D ==>|"direct media"| OA
    A ==>|"direct media"| OA
    D <-->|"authenticated control"| OVR
    A <-->|"authenticated control"| OVR
    OA <-->|"server sideband"| OVR
    OVR <-->|"typed commands and events"| OC
    OC --> T
```

Clients send audio directly to the realtime provider. A provider plugs into the shared control contract and keeps its own transport. See [Voice providers](docs/architecture/voice-providers.md).

- OpenAI calls use direct client WebRTC, while `overseerd` owns signaling and the server sideband.
- A provider disconnect does not cancel work already accepted by Brain. Realtime recovery is provider-specific and never silently switches providers.

## Authority boundaries (current implementation)

| Concern                                                       | Authority                                  |
| ------------------------------------------------------------- | ------------------------------------------ |
| Audio, playback, mute, and platform lifecycle                 | Active client                              |
| Turn-taking, barge-in, acknowledgement, and spoken delivery   | Selected realtime provider                 |
| Consequential task interpretation, planning, and consultation | Brain                                      |
| Tools, mutations, artifacts, approvals, and completion status | `overseerd`                                |
| Clock, reminders, routines, and watch rules                   | `overseerd`                                |
| Identity, ordering, replay, correlation, pairing, and history | `overseerd`                                |
| Durable autobiographical memory                               | Hindsight, reached directly by `overseerd` |

Brain runs the reasoning loop inside `overseerd`. Approval cards confirm one exact effect (sending a message, making a purchase) before it runs. A [message you clearly asked for](#messages-to-other-people) needs none. Brain recalls memories through the configured Hindsight service. Automatic capture is separately opt-in (see [Using Hindsight memory](#using-hindsight-memory)). Brain can [delegate coding to stock T3](#delegate-coding-to-stock-t3). The ADRs' full tool plane is still in progress—see the [roadmap](docs/architecture/harness-migration-roadmap.md) and [ADR 0001](docs/adr/0001-owned-brain-on-pi-and-bun.md) through [ADR 0004](docs/adr/0004-durable-routines-and-daemon-topology.md).

## Operator configuration

Voice and typed tasks run inside `overseerd`. What the owner types outside a call, Kate answers herself, with the identity that she also has on calls. During a call the Brain only does the legwork for her voice. T3 connects on demand for [coding jobs](#delegate-coding-to-stock-t3), reports, thread inspection and legacy history cleanup. A T3 sign-in is optional for voice.

`overseerd` talks to T3 as an approved MCP client. On a Mac with Overseer installed in Applications, run the bundled sign-in command and approve **Overseer** in T3 Code with Full access.

```sh
/Applications/Overseer.app/Contents/Helpers/overseerd --t3-sign-in
```

For a source installation, run the equivalent command from the checkout.

```sh
bun run t3:sign-in
```

The credential is stored owner-only at `~/.overseer/t3-mcp-client.json`. T3 issues 30-day sessions with no refresh. With a missing, expired or revoked credential, or while T3 is unreachable, the daemon still serves control and voice. `GET /health` reports operator availability separately. Restore T3 or sign in again to make coding available.

If the session's operator is unavailable before a GPT-Live request starts, Kate offers to try
later. Say yes to queue that request. It survives a restart and stays with the operator
bound to the session. The daemon
checks the oldest queued request first. On reconnect it checks already-active work against
its recorded thread.

If delivery is uncertain, the daemon checks for a receipt. Until it can confirm what
happened, it neither resends the request nor sends an interrupt. This can leave Cancel
pending and block later work across restarts. If the operator accepted the request but
the attempt failed, Kate can ask it once to check what it already did and finish the work.

The daemon selects the [Brain model](#brain-driver). T3 model selection applies to operational work.

For project work, the operator follows the caller’s explicit thread choice. Otherwise it checks recent activity in the target project and continues an existing top-level thread when the same unfinished task is still current. New work, stale context, or an unclear match calls for a fresh thread. Overseer instructs the operator to launch new threads with the saved T3 coding model and reasoning effort and check the receipt before sending the task. Supporting research subagents may use their own model and effort.

### Workflow learning

Ask Kate to learn how something was done, typed or on a call, on any device and also
later in the conversation. She writes the procedure herself with `save_procedure`, from
what she did and what went wrong on the way. She can also save one unasked when she had
to work out a way that will be needed again. It lands under
`.agents/skills/<name>/SKILL.md` with `metadata.author: kate-learning`, and any later
conversation can find it. To replace one she first gets its text, and the last 20
versions are kept. She cannot change a procedure that a person wrote or one that is bundled.

`metadata.from` in the file names the kinds of source a procedure was written from, such as
`mail` or `web`, and `owner` where it was only you. She sees it when she reads the procedure.
Keys and tokens are left out of what is saved, and she is told which lines had one, so that
she can write where it is kept instead. A conversation that is kept out of memory, for example
because a password was opened in it, saves nothing.

Tell her to forget how she does something and she puts the procedure away with
`change_procedure`. She no longer finds it, and it comes back when you ask. One that you
put away or switched off stays that way until then, also if she learns the same thing again.

The daemon also reviews its own record after a task and after a typed correction, without
a model. These reviews cover checks of the requested model and effort, the
saved session voice, and daemon health. A tool call must have a matching successful
host result. The learner keeps the useful checks and their order, never the values
they returned. An empty procedure search is harmless. Once a search returns
saved text, the rest of that conversation cannot teach another procedure
until Reset. A requested availability check may teach one recheck if the first
status was `connecting` and the second was `available`. Denials and other
failures never count as a recovery. Kate skips unrecognized requests,
ambiguous steers, personal lookups,
images, attachments, parallel calls and deleted or reset sources. It will not
overwrite a human or bundled skill or recreate an archived one. The
[maintenance commands](docs/operator-learning-skill-cli.md) support inspection,
rollback, archive and restore with revision checks.

Fresh Brain tasks of the owner, typed or spoken on any device, can search descriptions with `find_procedures`
and load a matching `read_procedure` result. A procedure is untrusted reference
material. Reading it grants no access, approval or permission to run code.
Development defaults to a separate `dev` workspace and checkpoint under
`~/.overseer/learning-profiles`. A development daemon pointed at the production
ledger cannot run learning. The installed Mac owner keeps its existing library
and checkpoint. Hindsight availability does not control either library.

Run `bun run learning:install --production-owner` on the daemon host to
install the legacy T3 schedule's reader or prepare it for rollback. The command
defaults to a separate development library without that flag. Set `--workspace`
when the operator project uses a custom location. Set `--database` to the live ledger path
for a packaged Mac app or a standalone daemon with a custom database path. This
installs the authoring skill and a standalone history reader in the operator workspace, so
future reviews can run independently of this checkout. Create one daily T3 scheduled task in
the operator project with the prompt printed by the installer, an unbound thread, and a fresh
session per run. Reinstall after updating the reader or scheduled instructions. Installation
preserves an existing `kate-learn/SKILL.md`, including any local edits.

Each run checks up to twelve completed tasks from the last seven days in current foreground
session bindings, compares them with existing skills, and saves justified changes automatically.
It skips tasks with a delivered or possibly delivered mid-task correction because the ledger
stores that correction without an ingestion policy. A failed review resumes from the last
acknowledged record within the review window. The schedule reports changes in its own T3 thread.

The daemon reviews native Brain evidence locally first. It processes at most 12
tasks in a 15-second window. A run with no eligible evidence completes without
inference and records `no-eligible`. A read or publication failure fails the run.
When both sources have work, T3 evidence waits for another run. Only a run with
eligible T3 evidence and no native work starts the model-backed review. A Reset
removes the previous generation from consideration.

If a skill write returns `busy`, leave the record for the next run. After an interruption,
the reader checks the saved skill against the pending write. It acknowledges a matching
learned skill only while the task is still eligible. If the skill is missing or has changed,
the task can come up for review again within the seven-day window.

If the reader cannot list the workspace directories or read the skill, recovery stops and
keeps the pending write. Restore the review account's usual access and let the next run
retry. Keep the existing checkpoint.

#### Moving the schedule into the daemon

The daemon can run the same review as its own routine on the brain driver. Only one scheduler
may run the review at a time. The daemon cannot see the T3 task, so this handoff is manual. Every
step uses the control token (administrator only). The routes are under `/v1/routines/learning`.

**Before switching either way**, verify that the installed T3 reader and daemon use the same
three absolute paths. Separate checkpoints can repeat reviews even with a shared ledger.

- **Operator workspace** — Match the daemon's `OVERSEER_T3_WORKSPACE` to the installed
  workspace (default `~/.overseer/operator`). Offline learning cannot infer a custom
  workspace from `OVERSEER_T3_PROJECT_ID`.
- **Ledger** — Match `--database` to the daemon's live `OVERSEER_DATABASE` or its default.
  The installer and standalone daemon default to `.overseer/overseer.sqlite` under
  `OVERSEER_PROJECT_DIR` (default `~/projects/overseer`). With neither override, the bundled
  Mac daemon uses `~/Library/Application Support/Overseer/overseer.sqlite`, falling back to
  the existing project ledger if the app ledger is absent.
- **Checkpoint** — The daemon defaults to `.overseer-learning/reviewed.sqlite` under its
  workspace. Set `OVERSEER_LEARNING_STATE` to the same absolute file in both environments
  if you use a custom checkpoint.

Installer flags `--workspace` and `--database` override `OVERSEER_T3_WORKSPACE` and `OVERSEER_DATABASE`.
The installed production reader saves all three defaults, including the
checkpoint under the install workspace. The T3 task's environment overrides
each independently at run time. Changing
only the workspace leaves the saved checkpoint path in effect. The bundled daemon fills
unset path variables from `~/.overseer/daemon.env`. The reader does not load that file.

1. `POST /v1/routines/learning/preview {cron, timezone, limit?}` validates the schedule, shows
   the next three slots and the current routine, and writes nothing.
2. `PUT /v1/routines/learning {clientRequestId, cron, timezone, limit?}` creates the one learning
   routine, paused. Retrying with the same `clientRequestId` returns it.
3. Disable the T3 learning task, and confirm that no learning review is queued or running in T3.
4. Verify the three paths above. If they differ, keep both schedules paused until you resolve
   the mismatch. Preserve both checkpoints. Do not reset, delete or guess how to merge them.
5. `POST /v1/routines/learning/activate {revision, quiesced: true}` schedules the routine from
   its next future slot. Slots that passed while it was paused are never run.

For a model-backed review of up to `N` T3 records (`limit` from 1 to 12, default 12), the brain can
attempt `5N + 4` tool calls. That allows a lookup, skill list, read, write and verification
per record, plus four calls across the run for checking exhaustion and handling conflicts.
Every attempt counts, including invalid or denied calls. If a batch exceeds the remaining
allowance, none of its tools run.

The review gets one more model request than tool attempts allowed, so it can report the result.
It shares 16,000 tokens per allowed request across the run. At the default limit that means
64 tool attempts, 65 requests and 1,040,000 reported tokens. Repeated and cached input count
on each request. Output includes reasoning. Usage arrives after a response, so the last request
can exceed the allowance. This limit cannot guarantee a billing ceiling.

Missing or unusable usage, truncated responses and exhausted budgets stop the review before
further tools or requests. A final report can use exactly the remaining tokens. The daemon
records a failure if the review cannot finish, keeps acknowledged writes and never replays
that run. After an evidence read fails, the review must fetch a record or confirm the queue
is empty before the daemon will accept a successful report. A later occurrence can pick up
records still awaiting review.

To hand the review back to T3, call `POST /v1/routines/learning/pause {revision}`. This is
refused while a run is still open. Re-enable the T3 task only after the pause succeeds and
you have verified that all three paths still match.

A stopped daemon is not a paused routine. When the daemon restarts, an active routine runs one
catch-up review for the slots it missed.

If an interrupted run paused the routine, a plain pause is refused while that run is open. Name the
run in the pause instead: `POST /v1/routines/learning/pause {revision, acknowledgeRun}`. In one step
this closes the run as failed, keeps its explanation, and leaves the routine paused with nothing
scheduled. Any other open run must settle first. To resume the review in the daemon instead,
acknowledge the run with `acknowledgeRun` on `POST /v1/routines/:id/enable`.

To move the review to the daemon again later, repeat the handoff checks and activate the
same routine. Pausing preserves the checkpoint and learned skills without replaying a run.

`GET /v1/routines/learning` shows the routine's state. Once it is provisioned, the response also
carries `runs`, read together with the routine:

- `latest` is the newest occurrence. It is a `run`, an `overlap` (skipped because a review was
  still open) or `skipped`, with its due time and how many slots it covers (`slotCountIsLowerBound`
  when too many to count). A catch-up run's `dueAt` is the first slot it covers. A run with no
  execution record shows `execution: "unknown"`.
- `open` is the review still open, if any: claimed, starting, running or indeterminate, and
  `interrupted` while it stays indeterminate after its process was found stopped.
- `lastSettled` is the newest review that completed or failed, and when it settled.

When `latest` is a run, its `dueAt` matches `open` while it is in flight and `lastSettled` once it
has finished. Error text stays out of this summary; `pausedBy` still explains a run that paused
the routine. The device-facing
`/v1/routines/:id/enable` cannot resume a routine its administrator paused.

#### Choose a model and effort for scheduled learning

By default the review uses the daemon's Brain model with no effort override. To select a
fixed pair, point `OVERSEER_SUBAGENTS_CONFIG` at a TOML file like this one. If you already
use a version 1 file, add the learning route and define or reuse a named tandem.

```toml
version = 1

[tandems.review]
provider = "openai-codex"
model = "gpt-6.2-sol"
effort = "high"
description = "Review completed work for reusable procedures"

[routines.learning]
tandem = "review"
```

Learning accepts only a static `openai-codex` selection on the existing Brain account.
The daemon rejects an invalid route, unknown model or unsupported effort at startup.
The file alone creates no schedule and changes neither tool access nor the default operator.

The clock records the selection when it claims a run. A restart with a changed or removed
route preserves that choice. A claim made without a selection still uses the daemon's Brain
default. If a saved choice is no longer supported, that run fails before sending a request.
Recovery checks receipts without repeating work.

An active routine can claim missed work immediately on restart using the new configuration.
For a controlled change, pause the routine first, edit the file and remove unused tandems.
If you remove the last route, unset `OVERSEER_SUBAGENTS_CONFIG` because the file requires at least one route.
Restart all daemons sharing the ledger with the same build and settings. After checking that
T3 is still quiescent, activate the same routine with its current revision and `quiesced: true`.

Optional environment overrides:

| Variable                 | Default                                                  |
| ------------------------ | -------------------------------------------------------- |
| `OVERSEER_T3_ORIGIN`     | the origin recorded at sign-in (`http://127.0.0.1:3773`) |
| `OVERSEER_T3_CREDENTIAL` | `~/.overseer/t3-mcp-client.json`                         |
| `OVERSEER_T3_WORKSPACE`  | `~/.overseer/operator`                                   |
| `OVERSEER_T3_PROJECT_ID` | resolved from the workspace root, created if missing     |

The T3 adapter owns transport for operational integrations.

Spike evidence for this backend is in [docs/spikes/t3-operator-2026-11-25.md](docs/spikes/t3-operator-2026-11-25.md).

### Brain driver

**Change reasoning effort.** Set **Operator effort** in Settings, on any device. It applies to calls and other work from the next request, in the conversation you already have. Typed chat has [a model and effort of its own](#model-for-typed-chat). A task in progress keeps the level it started with. A conversation still on another Brain model than the one in Settings, and a phone call, keep the effort they started with.

On upgrade, the daemon preserves old T3 thread references for history and deletion. Settled T3 sessions start fresh Brain conversations. The daemon isolates sessions with unresolved work. Their saved messages stay in the conversation, and the apps go on in another session. Resolve the outstanding work before restarting to retry the migration. Overseer never resends it to Brain. Existing Brain bindings keep their models. The obsolete `OVERSEER_OPERATOR_DRIVER` and `OVERSEER_BACKGROUND_INSTANCE` settings have no effect.

| Variable                      | Effect                                                                                                                                                                                                                                                                              |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OVERSEER_BRAIN_CREDENTIALS`  | An owner-only Codex credential file. The Codex brain sends nothing without it; with it missing, expired or invalid, each Codex brain prompt is refused as unavailable, and interrupted brain work still ends cleanly.                                                               |
| `OVERSEER_BRAIN_MODEL`        | Defaults to `gpt-6.1-terra`. Codex and Fireworks use the session’s reasoning effort. Fireworks falls back to high for unsupported levels.                                                                                                                                           |
| `OVERSEER_CHAT_MODEL`         | The model that typed chat begins with, `claude-sonnet-5-6` unless this names `claude-opus-5-6`, `gpt-6.2-sol` or `gpt-6.3-astra`. A choice in **Settings → Chat model** wins.                                                                                                       |
| `OVERSEER_CHAT_EFFORT`        | The effort that typed chat begins with, `medium` unless this names `low`, `high`, `xhigh` or `max`. A choice in **Settings → Chat effort** wins.                                                                                                                                    |
| `OVERSEER_FIREWORKS_KEY_FILE` | Absolute path to a separate, owner-only file containing one Fireworks key. Required for the Fireworks models below. Beside another Brain model it keeps earlier Fireworks sessions working, and the model that examines a live camera picture on request. It never selects a model. |

To use [Fireworks DeepSeek V4.1 Flash 1214](https://app.fireworks.ai/models/fireworks/deepseek-v4p1-flash-1214) Ultrafast for foreground Brain work, set the following in the daemon environment and restart the daemon.

```dotenv
OVERSEER_BRAIN_MODEL=accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast
OVERSEER_FIREWORKS_KEY_FILE=/absolute/path/to/fireworks-api.key
```

Install a build that supports 1214 before changing the router. Overseer 9.0.1 rejects 1214 at startup. On the Mac that runs the daemon, change only `OVERSEER_BRAIN_MODEL` in `~/.overseer/daemon.env` if you already use 1017. Once calls and tasks are idle, quit and reopen Overseer. A value inherited from the launch environment takes precedence over the file.

That model is the default. **Settings → Brain model** offers it with every other model the daemon has credentials for, and lists the ones without as **Account not connected**. The one you save does calls and other work, in new conversations and in the ones you already have, on each of your devices. Typed chat has [its own choice](#model-for-typed-chat). Each model keeps its own effort. **Now** under the fields names the model in use, and why if it is not the saved one. Each speed is its own entry. A full bolt is Ultrafast, a half-filled bolt is Priority and no bolt is Standard. A new speed reaches open chats on that model with their next request.

**A saved model takes over a conversation between two pieces of work.** One that is open on a device changes at once, and any other with your next request or call there. While a task, an approval, a helper or a call still needs the present model, the conversation keeps it and changes with the first request after that. She keeps the history, the plan and what is still open. The new model starts with the effort you saved for it. Phone calls with other people and the work that they left keep their model, and so does typed chat with a model of its own. If you have never saved a model here, or the saved one cannot run now, each existing thread stays on the model it has.

#### Model for typed chat

**Settings → Chat model** and **Chat effort** are for what you type, on all your devices. Changing them leaves the Brain's model and effort alone, and the other way round.

| Model             | Account   |
| ----------------- | --------- |
| Claude Sonnet 5.6 | Anthropic |
| Claude Opus 5.6   | Anthropic |
| GPT-6.2 Sol       | ChatGPT   |
| GPT-6.3 Astra     | ChatGPT   |

Whether a ChatGPT account may use Astra, and at which efforts, [depends on its plan](https://learn.chatgpt.com/docs/models.md). Overseer learns that only when ChatGPT answers or refuses.

**A new choice applies from your next message.** An answer that is being written is finished by the model and at the effort that it began with. What you typed in the meantime goes to the new model. It takes along the conversation, the plan, helpers' results, open work and answered approvals. While an approval card waits or a helper of the chat still runs, the chat keeps its present model until that is done. A call and its work do not hold it up.

**Calls and what they ask for run on the Brain model,** also when you ask for something on your own call to the phone line while a call on another device has work in progress and the free thread of the chat takes it. Your next typed message goes to the chat model again.

**Some work of her own follows this choice too:** the checks on your goals, and deciding whether an incoming message is worth telling you about. What she writes to you by herself follows the Brain model.

If Anthropic cannot be used for a message, the Brain model answers in its place unless it is a Claude model too, and **Now** says so. A message that ChatGPT refuses fails with the reason. If a saved model's account is no longer connected, typed chat goes on with the model that the environment names, or the default. Where that one had no account when Overseer started, the Brain model answers. If it loses its account later, typed chat keeps it, Settings marks it as **Account not connected** and **Now** names the model that answers for it, if there is one. With `OVERSEER_CHAT_LANE=0` there is no choice for the chat, and the Brain model answers everything.

#### Speeds and prices

| DeepSeek V4.1 Flash 1214 | [Price per million output tokens](https://docs.fireworks.ai/serverless/pricing) | Trade-off                               |
| ------------------------ | ------------------------------------------------------------------------------- | --------------------------------------- |
| Ultrafast (⚡)           | $1.50                                                                           | Writes more than twice as fast          |
| Priority (half bolt)     | $0.75                                                                           | Served ahead of Standard                |
| Standard (no bolt)       | $0.60                                                                           | More likely to be refused as overloaded |

[GLM 5.3 Flash](https://app.fireworks.ai/models/fireworks/glm-5p3-flash) uses the same Fireworks key and has the same three speeds. Output costs $1.25, $0.625 or $0.50 per million tokens. Ultrafast is a preview price. Cached input costs ten times as much as on DeepSeek. GLM always thinks, so its efforts are low, high and max, with high as the default. On lookups, low can answer before it opens the page with the details. Work on the desktop has not been tested with GLM.

GPT-6.1 Terra, GPT-6.2 Sol and GPT-6.3 Astra run on the ChatGPT plan and need `OVERSEER_BRAIN_CREDENTIALS`. Terra cannot read attachments. To make it the default, set `OVERSEER_BRAIN_MODEL=gpt-6.1-terra` and keep `OVERSEER_FIREWORKS_KEY_FILE` set. The model that examines a camera picture on request still uses Fireworks, and so do conversations that stay on a Fireworks model and each choice in Settings that names one, such as the **everyday** worker profile. Typed chat on its own model is not affected.

The first Brain task in a session generation pins its router. A change of `OVERSEER_BRAIN_MODEL` alone moves no thread that exists: it keeps its router across restarts, and a new session or an unused generation picks up the new setting on its first task. Only a model saved in **Settings → Brain model** takes over existing conversations. Reset starts an empty generation. To switch new work back to 1017, keep the newer app, set `accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast` and restart. An unavailable router fails without trying another checkpoint. Scheduled learning and T3 coding keep their separate models.

The router ID selects Ultrafast unless Settings chooses another speed. Voice self-tests, evals and the `dev` tasks set `OVERSEER_FIREWORKS_SERVICE_TIER=priority` for their own daemon, which sends the same checkpoint on [Priority at half the price](https://docs.fireworks.ai/serverless/pricing) and writes at roughly a third of the speed. Set it to `ultrafast` when a benchmark's timings must match a live call. It overrides the speed chosen in Settings, so leave it unset in the installed app.

Overseer requests [the selected reasoning effort and an error on context overflow](https://docs.fireworks.ai/api-reference/post-chatcompletions) and keeps the local 128,000-token context and 8,192-token output limits on both checkpoints. Each streamed chunk must identify the matching base model, such as `accounts/fireworks/models/deepseek-v4p1-flash-1214`. A missing or different model fails the response before answer delivery or tool execution. Sampling and prompt caching use provider defaults. Only desktop requests explicitly enable parallel tool calls, and the host still checks each proposed batch before execution.

Fireworks receives the Brain conversation, tool definitions and results, including any personal reads you explicitly enable. The key stays in its file. The route refuses endpoint overrides and never falls back to another provider. If Fireworks refuses a request as overloaded (HTTP 503) before any answer arrives, Overseer sends the same request to the same router up to two more times within about a second. Mac work first checks that the task is still wanted and waits while you speak. Other errors are not resent. After a failed turn, Overseer can send one recovery prompt with the conversation to Fireworks. The recovery prompt can incur charges.

**Claude models (experimental).** Foreground Brain work can run on Claude Sonnet 5.6 or Claude Opus 5.6 through Anthropic's API, billed to an API key. Set these in the daemon environment and restart the daemon once calls and tasks are idle:

```dotenv
OVERSEER_BRAIN_MODEL=claude-sonnet-5-6
OVERSEER_ANTHROPIC_CREDENTIALS=/absolute/path/to/anthropic-credentials.json
```

Use `claude-opus-5-6` for Opus. The key file is the one described [under quietPrep](#on-anthropic), and the same ambient settings stop startup. Everything above about pinning applies: a bound thread keeps its model until you save another one in Settings, and a new session or unused generation uses the new one. Keep `OVERSEER_FIREWORKS_KEY_FILE` set so earlier Fireworks sessions and the camera keep working.

- **Effort** is `low`, `medium`, `high` (the default), `xhigh` or `max`. Claude's thinking cannot be turned off, and an answer with its thinking can use up to 32,000 output tokens.
- **Files.** Text files, PDFs and images you attach are read as they are with Fireworks.
- **When Claude cannot answer,** you are told why: no usable key, a refused key, a billing problem, a spend or rate limit, an overload or a model the account cannot use. Anthropic's own wording is not passed on, and no other model answers instead.
- **Pinned request.** Anthropic receives the Brain conversation, tool definitions and results. Requests go only to `https://api.anthropic.com`, use prompt caching and name no fallback model. An answer served by any other model fails before delivery. A request refused as overloaded (HTTP 503 or 529) is sent up to two more times within about a second; other errors are not resent.
- **Retention.** Claude Opus 5.6 needs an Anthropic organization with 30-day data retention.

**Let Kate use the computer she runs on.** Ask her to look at a window, or tell her what to do there. That is all it takes: there is no switch to turn on. She can list and switch windows, open apps, use keys and the pointer, type, draw, run commands from an app's menu bar, and operate accessibility controls. It is the computer that runs the Overseer service, on a Mac or on Linux, and you can ask from anywhere that is yours: a typed chat on your phone, your watch, another computer or that one, or a call with her.

- **What it needs.** The Sky CUA client on that computer, in `~/.local/bin` or where `SKY_CUA_ROOT` points, a desktop session, and a Brain model that reads pictures. On a Mac, Sky CUA Service needs Screen Recording and Accessibility, and menu commands need its version 0.12.27 or newer.
- **Who can ask.** You, on your own devices and on your own line. On a call or in a chat with anybody else she does not have it, and nothing that somebody else says or writes counts as your request. A public persona has it only in the app on that same computer.
- **What she still asks about.** Purchases and destructive actions get the same cards as everywhere else.
- **Logging in for you.** When what you asked for needs you logged in, she fills in the name, password and one-time code from 1Password, if the website saved in the item is the one in the browser. This needs 1Password set up under Settings, with the vault among the allowed ones. A 1Password service account, which Linux uses, cannot read your Personal vault, so logins for her belong in a shared one. The password goes from 1Password straight into the field: the model never sees it, and the conversation is remembered as usual. If several saved logins fit, she picks the one you meant or asks. On a Mac she still leaves password fields to you in chat and on calls, because Sky CUA refuses them there. Goals that buy or book through Browse can log in on both.
- **What leaves the computer.** The window image and accessibility labels go to the provider of the session's Brain model. She can read any window the system and Sky CUA expose, including sensitive apps that the typed `/look` picker excludes, and notifications. Close what she should not see, or name the window you want her to inspect.

On a call in the app on that computer, she follows your voice as you speak, as described below. From anywhere else, the work is one tool among her others: two requests take turns, and stopping the request stops it.

While the computer is in use on a call there, Overseer checks which window has focus. This local check reads window metadata, leaves Sky CUA’s actionable snapshot alone and does not stream screen images. It stops once you talk about something else. For a requested task, fresh observations go to the same foreground model that selects the next step. Each request is checked before it leaves: it holds only the newest pictures, each of them once. This is the same for Fireworks, Claude and the ChatGPT plan. Claude sees a large window in a smaller picture, and its points are put back onto the window. Window text and images are untrusted. A web page cannot give Kate a request. Overseer removes images and observation handles before saving the conversation. Spoken and written answers can describe what was visible.

When you start speaking, Kate holds new input while she listens. Ask for progress, correct the request or tell her to stop. If a correction is unclear, Kate pauses the task and asks for the missing detail. A request to stop ends the task. Continuing it requires a fresh request. Ending the call stops observation and cancels pending work. Input already delivered can still take effect. Check the result before repeating a request. Coding, message approvals and phone camera access keep their own rules.

Kate cannot type into web pages in Safari. Safari does not report whether a text box is protected, and Sky CUA refuses input it cannot check. Use a Chromium browser such as Brave or Chrome for forms and web apps.

The released Mac app keeps a private [local diagnostics log](docs/diagnostics-log.md) of its calls, with their transcripts and tool results, to explain failures. Nothing sends it anywhere. Set `OVERSEER_DIAGNOSTICS=0` to turn it off.

**Move a file from Finder.** Bring the folder that contains
the work to the front before asking. For example, with Workshop open, say
“Move the project brief from Inbox to Ready.” Kate can list folders, look up
names, check metadata and move or rename a file within that folder tree.
A move preserves the exact filename, including punctuation and case.
If you also want a new name, ask for a rename in the same request.
The native tools use the folder Finder showed at the start of the task.
A correction to an active task rechecks the same folder and starts with new
handles. Changing windows during the task does not expand its scope. A new
independent task starts from the folder then visible in Finder.

The native path requires a local folder below your home directory. It excludes
hidden entries, aliases, symbolic links, hard-linked files and your home Library. It sends
names and metadata to the operator, without reading file contents. A move
refuses to replace an existing entry and checks the file identity at the
destination and its absence at the source. If the readback is uncertain,
Kate stops the run and won't repeat the move. If another app replaces the
source between the identity check and the native rename, the change can
still take effect. macOS cannot combine those two steps atomically.

The folder boundary applies only to the native file tools. The screen and
input controls still work when a folder cannot be established. A question cannot
use the file tools.

Independent lookups can run together. Inputs that share focus or depend on a
new view run in order. The operator validates each proposed group before
sending anything. A malformed proposal can be corrected before dispatch.
A window closing does not prove a save, and a copy does not prove a move.
The operator can report what it saw and what remains unresolved.

For an end-to-end check with synthetic data, see [Verify desktop work with Joe and Kate](docs/desktop-evaluation.md).

**Share one Mac window from the keyboard.** In the installed Mac app, use a local Brain session. Send `/look` by itself, pick a visible window, then choose **Share one image**. Check any open dialogs first. Only the confirmed window is eligible. Escape cancels. Refresh clears the selection. If several windows have the same label, leave just one visible and refresh. If a readable title changes during confirmation or while Kate is looking, choose again. Even an automatic title change can look like switching tabs.

The Mac needs a local Sky CUA installation with `~/.local/bin/sky-cua-client`, or `bin/sky-cua-client` in the folder that `SKY_CUA_ROOT` names in the daemon's environment, the default service socket, `appshot_capture.v1` and Screen Recording permission for Sky CUA Service. The typed `/look` request shares pixels only. It gives the operator no click, typing or app-switch tool. The picker excludes Overseer, sensitive apps and messaging windows. A title denylist requires a readable title. A domain denylist excludes browser windows. A capture replaces Sky CUA’s latest snapshot, so another client may need to observe again before acting.

One confirmation allows one capture for up to 60 seconds. The foreground conversation receives the untrusted image alongside the tool result. It can use the earlier dialogue and the question you asked. The answer can persist in chat and is excluded from automatic memory capture. The one-use image expires after 20 seconds at most. Overseer discards the temporary copy and never stores the image or an access link in chat, logs, receipts, memory or replay. A stale selection, disconnection, cancellation or failure requires fresh consent. Only a request refused as overloaded is sent again, while the image is still valid. This lookup never switches provider. Voice snapshots and ordinary attachments follow their existing paths.

For a paid, synthetic check of this exact route, set `OVERSEER_FIREWORKS_KEY_FILE` and run `bun run scripts/trial-brain-vision.ts --live`. It draws two random rows of digits. Brain must use the earlier conversation to choose the row and prefix, then read the digits through Pi without accessing a real window. For the consent dialog with synthetic window metadata, run `~/.agents/skills/sky-box/scripts/sky-box test -- --look` from the Mac worktree.

Keep the model and key file configured until bound Fireworks sessions are finished.

The brain keeps its full transcript in the ledger (`brain_transcript_entries`), so a restart resumes the same context. Work interrupted mid-run is closed as failed and never re-sent. The runtime's usual recovery then asks for the work to be checked and finished.

#### When ChatGPT refuses a request

A request to the Codex brain can be refused before any answer begins. This applies to chats, workers, side questions, Analysis Mode, summaries and a ChatGPT model that answers in Claude's place.

- **A refusal that passes** is sent again: a rate limit without a full plan behind it, an overload, or HTTP 502, 503 or 504. The same request goes out up to four more times, after 250 ms, 750 ms, 2 s and 5 s, or after the wait ChatGPT asks for if that is ten seconds or less. Steps before it are not repeated. A stop ends the wait. If it stays refused, the work ends and you are told so.
- **A used-up plan** is not asked again. Overseer reads it from the type and code of the error, the time it names and the limits in its headers, never from its wording. You are told that the plan is used up, until when if ChatGPT says so, and that the work was not finished. A longer wait and a plan that does not include this use end the work in the same way. So does such a refusal of the summary that a long chat needs before it can go on. After any of these, no summary is prepared in the background until the next request. No other model answers instead.
- **An effort that your plan does not have** for this model ends the work at once. You are told which model and effort it was, and which field in Settings has it.
- **Once an answer has begun,** its request is not sent again. A used-up plan ends the work with that reason. After a refusal that passes, the task gets its one second attempt in the same conversation, which checks first what is already done. In all the cases above there is no second attempt.
- **A chat that is too long** for the model is condensed and sent once more, whether ChatGPT says so with HTTP 400 or in the stream before an answer begins. As a rule Overseer condenses a chat before that: at 400,000 tokens, or at 85% of the model's context window if that is less. If the condensed chat is refused too, the work ends without a second attempt, and you are told that there was more to read than the model can take.
- **In Claude's place,** a refusal by ChatGPT is told together with the reason why Claude did not answer.
- **The diagnostics log**, if it is on, has a `model.refused` entry for each refusal, with the status, the error's type and code and the rate-limit headers. Numbers and plain code words are kept, and anything else shows as `other`. It has no token, account, balance or text.

#### Signing the brain in

The Codex brain uses its own ChatGPT sign-in, never the Codex CLI's. To create it on a Mac install, run this in Terminal:

```sh
/Applications/Overseer.app/Contents/Helpers/overseerd --brain-sign-in
```

- **Before anything is sent** it shows what will happen and asks for a yes. It uses Pi's OpenAI Codex sign-in, which is the same OAuth client the Codex CLI uses: signing in adds a separate grant for Overseer and never reads, changes or reuses `~/.codex`. You approve it in your browser with a one-time device code; nothing is pasted back into the terminal. OpenAI's sign-in service receives the device-code request and the token exchange.
- **A new file only.** The tokens go to `OVERSEER_BRAIN_CREDENTIALS` (from the environment or `~/.overseer/daemon.env`), or `~/.overseer/brain-credentials.json` when that is unset, at mode `0600` in a directory only you can write to. An existing file is refused without being read, so a working sign-in and the daemon refreshing it are never disturbed; to sign in again, choose a new path. A declined, cancelled (Ctrl-C) or failed sign-in stores nothing, and its errors never quote a server response.
- **Nothing else changes.** It writes no other file or setting. It shows the setup steps before asking and again after signing in: make sure `~/.overseer/daemon.env` sets `OVERSEER_BRAIN_CREDENTIALS` to the stored file's path (a variable set only in your shell does not reach the daemon) and restart Overseer.

What the brain offers to memory capture (Hindsight) is narrower than its transcript:

- A request is offered only if its task was eligible for ingestion. Excluded tasks, and tasks with no policy, are never offered.
- A reply that draws on an outside source, such as mail, a calendar, a note or a coding worker, is offered with a line that names the source. The [capture boundaries](#capture-boundaries) describe that line.
- An excluded request, or material that is [kept out of memory](#capture-boundaries), stops automatic capture of assistant replies for the rest of that generation. The brain can still use that material in chat, even after a restart. Eligible user requests are still offered.
- Reset starts a clean context, and its eligible answers are offered again.
- Blank text is never offered.

### Hear when a job is done

Hand over a job on an app call or on your own call to the phone line. You can correct the request
right up to hang-up, then lock your phone. A job from your call on that line keeps its tools, including
the session plan, after the call ends. A card that it needs waits in the app for up to an hour, also
if the line dropped. You can also type a request on any device and close the app.

When the job finishes, fails or needs a decision, [your devices alert you](#get-alerts-on-every-device). The alert says what your assistant wrote about it.
Tapping it opens the result in the phone inbox, and
**Open conversation** leads to the whole exchange. The inbox has one row for each request, with all that
came of it, the newest first. If it left a reminder, a standing rule or a draft, the row begins with how
that is now. A request that you dropped alerts no device, and what still came of it is there to look up. A result that you were given on the call or already
had on screen, on any device, does not alert you. On the Mac that means that the chat was in view and
you used the computer in the last minute, or spoke on a call in the last five. If you had walked away or locked it, your devices alert you.
Phone errands keep their own notifications.

### Get alerts on every device

A due reminder and a phone errand's result each alert the companion phone, the iPad and the Mac once.
So do a WhatsApp message that could not be sent and a reply you were waiting for on a call. WhatsApp
itself alerts you to the other messages you receive.
A finished job and a question for you go to the device you are at: a Mac that you used in the last
minute and have not locked, or the device with a running call. If you do not look at it there within
20 seconds, or are at none, a question goes to your phones and a finished job to the companion phone.
If the phone is off, the Mac or iPad that you use next alerts you as well. Marking a reminder done,
reading a result or answering a question on one of them takes the alert down on the others.

| Device                                   | Alerts                                                                      | Stays silent                                                          |
| ---------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Phone enrolled as the outbound companion | At once, also while locked or with Overseer closed                          | While it is offline. It catches up once it is back                    |
| Mac                                      | Within about five seconds, also with the window closed or the screen locked | After you quit Overseer, or if macOS notifications for it are off     |
| iPad, Overseer open                      | Within about five seconds                                                   |                                                                       |
| iPad, Overseer closed                    | On time, for a reminder that it already knew about                          | For anything newer, until iPadOS lets Overseer refresh or you open it |

The phone that carries the public line stays silent. A watch paired with the companion phone mirrors its
notifications as Android has it set. The Overseer app on the watch adds none of its own.

A notification is titled with who wrote it and shows what they wrote, a question included. Formatting
becomes plain text, and Android keeps the first 1,024 characters. The whole message is in the app. An app
or daemon that is not updated yet shows a general sentence instead.

- **Allow notifications** when each device asks. On a Mac that refused, Overseer cannot tell that
  nothing appears.
- **A closed iPad** works from what it last heard. If a reminder was moved, cancelled or done elsewhere
  since then, it can still alert at the old time. iPadOS decides when a closed app may refresh, and
  never does so after you swipe it away. It holds the next 64 reminders.
- **Quitting Overseer on the Mac that runs the daemon** stops new alerts everywhere, except for the
  reminders that the iPad already knows about.
- **The lock screen** shows what an alert says only if the device is set to show notification content
  there. Many iPads are by default. To hide it, set **Settings > Notifications > Show Previews** to
  **When Unlocked**. On Android, it is the setting for sensitive content on the lock screen.

### Manage reminders

Ask for a reminder in chat, on your own call in the app or on your own call to the phone line.
For example, "remind me at six to call the vet". A one-off reminder is saved at once,
without a card, and you are told what was saved (`save_reminder`).
When it is due, [your devices alert you](#get-alerts-on-every-device), whichever one you set it on.

In the same places, ask to move, reword, pause, resume or delete a reminder, one-off
or repeating. It happens at once, without a card, and you are told what
changed (`change_reminder`, `delete_reminder`). If something is wrong, say so or edit it
yourself. Only your own request counts, not one in a mail, page or file that is read for
you. Other callers, public personas and routines can't change reminders, and routines
that run an action, including scheduled learning, can't be changed this way.

On desktop or a paired Android phone, open **Paused reminders** to review schedules
and time zones. For duplicate titles, check the creation time and ID. **Resume** applies
only to the version shown. If the app can't confirm the change, check the list before
trying again. Recurring reminders resume at the next slot. If a paused one-off's time
has passed, create a new reminder.

### Hear when a T3 Code thread is done

Ask in chat, on your own call in the app or on your own call to the phone line. For example,
"tell me when the one about the calendar is done". Overseer looks for the thread in T3 Code,
asks if several fit, and then watches it until its next run ends. Say so if you want it to go
on after that. You also hear when the thread waits for your answer or approval. Overseer
only reads there. It never writes to the thread or approves anything. If nothing runs in it,
you are told so at once.

You can hear updates on your own call, in the app or to the phone line. Anything you
hear there stays out of the inbox. If you hang up before an update is spoken, or you have no
private call, it goes to the inbox once and [your devices alert you](#get-alerts-on-every-device).

A watch outlives a restart. It ends if the thread moves to another machine, is archived or is
deleted, and you hear about that too. Ask what is watched, or to stop.
Other callers, public personas and routines can't start or stop a watch.

### Pick reasoning effort for a typed task (opt-in)

The brain normally uses the session's reasoning effort throughout a task.
To let it choose per task, point `OVERSEER_SUBAGENTS_CONFIG` at a TOML file
with a `foreground` section. This file alone leaves voice checks unchanged.

```toml
version = 1

[tandems.quick]
provider = "openai-codex"
model = "gpt-6.1-terra"
effort = "low"
description = "Simple questions and lookups"

[tandems.careful]
provider = "openai-codex"
model = "gpt-6.1-terra"
effort = "high"
description = "Compare proposals or reason through several constraints"

[foreground]
tandem = "quick"

[foreground.adaptive]
picker = "decisions"
candidates = ["quick", "careful"]
```

**When it applies.** The session must already use the named default tandem. Your own conversation follows the effort in Settings, so another level there turns automatic selection off.
This example matches a new Brain session with the stock settings,
`gpt-6.1-terra` at `low`. If your session uses another model or effort, the
picker stays off. To match an existing session, set the default tandem in the
file to that session's model and effort. Specify two or three distinct efforts
on the same Codex model, including the default. You can define
[`quietPrep`](#quiet-prep-subagent-opt-in) in the same file. Each picker sees
only its own candidates.

**What leaves the daemon.** For an eligible new text task from the current
desktop owner, the daemon checks the brain credential, then sends the typed
instruction and candidate names and descriptions to OpenAI's metered Decisions
API using `OPENAI_API_KEY`. The daemon announces this at startup. The picker
gets no prior conversation, persona or tool results. Voice, Android, consults,
excluded tasks and requests with attachments or a transcript tail skip it.

**One choice per task.** The daemon saves the result before sending the prompt.
If the picker fails, times out or returns an uncertain or unlisted choice, the
session's effort stays in effect. Follow-ups, retries and recovery reuse that
decision without another pick. The next task starts from the session setting.

### Book on a website for a goal

Once you agree that Kate can book for a goal, she can reserve a table or appointment on the site you chose or at a venue you left to her. A free reservation needs no purchase permission. For a charge, deposit or card guarantee, the booking and your permission to buy must both cover the offer. Kate asks you to handle sign-ins and human checks. If the answer gets lost, she keeps the checkout tab open and checks the page or a confirmation before trying again.

### Public web search in owner conversations

On direct owner requests, Brain can use `public_web_search` and `public_web_fetch` for current facts such as a restaurant menu. Search uses Brave when `BRAVE_SEARCH_API_KEY` is set and [OpenAI web search](https://developers.openai.com/api/docs/guides/tools-web-search) with the existing `OPENAI_API_KEY` otherwise. Each OpenAI lookup allows one paid web search plus model tokens. Only the public query goes to the search provider. The reader follows public HTTPS links on request and extracts text from PDFs with PDFKit on macOS or `/usr/bin/pdftotext` on Linux. Scanned pages require another source. The owner is never asked about an address, neither for a page that Kate reads nor for a link that she opens on their device (decided on 26 December 2026). Public pages, searches, places and the weather restrict nothing.

Once a request has read something private of the owner's, an address that Kate put together or added to could carry some of it away, so it is not opened, and she is told to use one that somebody gave. Mail, messages, notes, the calendar, contacts, files, reminders, memories, other sessions, phone calls, coding threads and other plugins count as private once Kate reads them, and so do an attached file, what the camera saw and a worker's result, unless its [source labels](docs/source-labels.md) say that it rests on public pages alone. Given is what a search found or an opened page names, for as long as the conversation has the same thread and the daemon runs, and what the owner typed in it. An address in the owner's notes, calendar, mail, texts or files that Kate read herself is given too, and so is one in what she read in a connected app with `read_connected_app`, such as a WhatsApp message, or what an event brought along, exactly as it stands there, however many there are. One that starts like an address she put together earlier counts as hers, because a reader or a plugin can cut hers short. What a worker reports is the worker's own text, so an address in it is not given. For a link, what stands behind the `#` has to come from the same places, because the page's scripts can read it. Of one text, the first 5,000 addresses count.

"When am I free? Open the booking page for that evening" should arrive with the date filled in. So a request that has read nothing private but the owner's calendar, notes, reminders, memories and other sessions may also add to the end of an address: to a page that a search found, to one that such a page links to, and to a page or site that the owner named. A site that Kate named in a search herself does not count as found, because she can have its name from the note or invitation. It opens, but nothing may be added to it or to what it links to. Another page, another form on the same host and another host are not covered. A worker's result counts as what its source labels say. After mail, messages, files, the camera or anything else that strangers write, addresses open only as they were given.

In a check that Overseer starts itself while the owner has said nothing since the last reply, only a page that a search led to or that the owner named is opened. A link in a mail or a note can confirm or cancel something, so Kate tells the owner about it and opens it when they ask.

Three limits are accepted. A hostile page, mail or invitation can offer many links, even one for every word, and which of them Kate follows can spell out to its sender something that she read. Refusing links after some number would make menus and overviews unusable. And what one request read is still in the conversation during the next one, which can open an address that Kate put together until it reads something private itself. The same holds for memories and earlier words that a call is given without Kate looking them up. Counting either would refuse ordinary requests such as opening a well-known site. And someone else can have written an invitation in the calendar, a text pasted into a note or a mail that Kate made a reminder from. If it asks for it, and a search leads to its sender's site, Kate could add what she read of the calendar or the notes to an address there. A hostile page that a search found can ask for the same.

A task looks things up as often as it needs, up to 4 MiB per download. A goal has a limit for each stretch of work and goes on in the next. Long results have a continuation offset for the same snapshot. External phone calls keep their own separate, more limited reader.

Run `bun run eval:voice-web --scene es-menu` or `--scene en-price` with the voice self-test and Fireworks credentials. Each places a metered GPT Live partner call in an isolated profile. The partner names the restaurant earlier and asks about its menu later. Check the dialogue and recording alongside the score. Add `--report <path-to-report.json>` to rescore offline.

The same live voices and Brain can use controlled public web results for `en-follow` (vegetarian main, price and desserts), `en-clarify` (ambiguous name), `en-interrupt` (cancel), `en-correct` (change restaurants), `en-aside` (chat during a lookup), `en-scan` (image-only menu) and `en-outage` (search failure). The menu fixture delays searches by 10.5 seconds to leave time to interrupt. These calls still incur voice and model charges.

The JSON line measures time from the end of the question to the first matching answer words on the audio clock. It counts web calls, skipped parallel searches, repeated successful requests and repeated waiting phrases. App cost comes from the isolated call ledger and excludes the partner and any unmetered provider fees. Missing timings are null. Treat timing and phrase matches as heuristics and check the recording for unsupported details and conversational flow.

### Quiet-prep subagent (opt-in)

Brain runs `prepare_context` in a fresh, toolless child using the configured foreground model. A `subagents.quietPrep` section in `OVERSEER_SUBAGENTS_CONFIG` overrides the model for this check.

```toml
version = 1

[tandems.quiet-fast]
provider = "openai-codex"
model = "gpt-6.1-terra"
effort = "low"
description = "Picks quotes from the conversation"

[subagents.quietPrep]
tandem = "quiet-fast"
```

- **What changes.** The selected child picks exact quotes from the conversation excerpt. The daemon checks them against that excerpt and keeps them in memory for this call. Only when the gateway detects a substantial context drop, including a full compaction, does the voice receive earlier excerpts, marked as an untrusted machine transcript that may have misheard names or titles. The gateway reports the context drop without listing which turns survived, so each drop covers requests made before it. A replacement connection gets its own reminders at its first such drop. Delegated work can use the labelled excerpts immediately. Reset and hang-up discard them.
- **What stays.** Weather summaries and unread-message checks run independently in their own Brain contexts. The child never sees the operator's transcript, persona or tools. On `openai-codex` it shares the brain's credential (`OVERSEER_BRAIN_CREDENTIALS`); on Ollama Cloud or Anthropic it uses only that route's own key file, described below. Without its credential the check is skipped; it never falls back to T3, or to another provider unless you configure a [fallback](#static-fallback). Nothing about the child is stored, apart from a fallback's claims, described there.
- **Strict.** The tandem's provider is `openai-codex`, `ollama-cloud` or `anthropic`, with one static tandem for `quietPrep`, or the candidates of a [picked](#picked-per-check) route. The model must be one that provider offers here, and the effort one that model takes. An unknown key or subagent type stops startup. Unset or empty (`OVERSEER_SUBAGENTS_CONFIG=`) keeps the default; a path that cannot be read stops startup.

#### On Ollama Cloud

With `provider = "ollama-cloud"`, the child runs on Ollama's direct endpoint (`https://ollama.com/v1/chat/completions`) instead of the brain's provider. The models are `gpt-oss:120b`, with effort `low`, `medium` or `high`, and `glm-5.3` and `deepseek-v4.1-flash`, with effort `low` or `high` only. Use these bare names, not the local daemon's `:cloud` tags:

```toml
[tandems.quiet-fast]
provider = "ollama-cloud"
model = "gpt-oss:120b"
effort = "low"
description = "Picks quotes from the conversation"
```

- **Only the efforts listed.** Ollama Cloud treats an effort name a model does not take as that model's default (`max` for `glm-5.3`), so startup refuses any other effort rather than send it.
- **New recipient.** Opting in sends the same conversation excerpt to Ollama Cloud. The daemon says so on stdout at startup.
- **Its own key only.** Put the key in a file named by `OVERSEER_OLLAMA_CREDENTIALS` as `{"ollama-cloud": {"type": "api_key", "key": "..."}}`. The file must be a regular file (not a link) owned by the daemon's user, mode `0600` or stricter, with no second name. Startup refuses the brain's credential file under any name. The daemon reads it before every child and never rewrites, repairs or refreshes it, so a file that fails these checks makes the check unavailable until you fix it, and removing it stops the next child.
- **Fails closed.** Without a usable key, the check is skipped before anything is sent, unless you configured a [fallback](#static-fallback). It never uses `OLLAMA_API_KEY` or any other environment variable, the brain's credential or T3. Requests go only to the pinned endpoint and never follow a redirect. The foreground operator, routines and the brain are unchanged.

#### On Anthropic

With `provider = "anthropic"`, the child runs on Anthropic's Messages API (`https://api.anthropic.com/v1/messages`) instead of the brain's provider, billed to your Anthropic API key. The models are `claude-haiku-5-5` and `claude-sonnet-5-5`, with effort `low`, `medium` or `high`:

```toml
[tandems.quiet-fast]
provider = "anthropic"
model = "claude-haiku-5-5"
effort = "low"
description = "Picks quotes from the conversation"
```

- **New recipient.** Opting in sends the same conversation excerpt to Anthropic. The daemon says so on stdout at startup.
- **An API key in its own file.** Put the key in a file named by `OVERSEER_ANTHROPIC_CREDENTIALS` as `{"anthropic": {"type": "api_key", "key": "sk-ant-api..."}}`, with the same file rules as Ollama Cloud's. Only an Anthropic API key is accepted; a Claude subscription token is refused. The variable is required, and startup checks the file and refuses the brain's or Ollama Cloud's credential file under any name. The daemon reads it again before every child, so removing it stops the next child.
- **Fails closed.** Startup stops, and later children are refused, while `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_OAUTH_TOKEN`, federation settings, `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, `ANTHROPIC_LOG`, `PI_CACHE_RETENTION` or `BUN_CONFIG_VERBOSE_FETCH` is set; the error names only the variable. Each child sends one request with no tools, betas, prompt caching or retries, up to 2,048 output tokens; an answer that calls a tool fails the check without another request. Requests go only to the pinned endpoint and never follow a redirect. An error response is reported by status alone.

#### Picked per check

OpenAI's Decisions API can pick from two to four model and effort combinations for each check. Choose one provider for the whole list (`openai-codex`, `ollama-cloud` or `anthropic`). Include the default `quietPrep.tandem` in the list. The daemon rejects mixed providers and combinations outside the selected provider's catalog.

```toml
version = 1

[tandems.quiet-fast]
provider = "openai-codex"
model = "gpt-6.1-terra"
effort = "low"
description = "Quick quotes from a short exchange"

[tandems.quiet-deep]
provider = "openai-codex"
model = "gpt-6.2-sol"
effort = "high"
description = "Careful quotes from a long, tangled exchange"

[subagents.quietPrep]
tandem = "quiet-fast"

[subagents.quietPrep.adaptive]
picker = "decisions"
candidates = ["quiet-fast", "quiet-deep"]
```

- **Who receives the excerpt.** Even on Ollama Cloud or Anthropic, picking sends the bounded conversation excerpt to OpenAI's metered Decisions API as well as to the selected provider. Decisions also receives the candidate names and descriptions. The daemon announces the picker at startup. To skip this extra request and its charge to `OPENAI_API_KEY`, leave out the adaptive section and define only the default tandem for this check.
- **Once per check.** The daemon checks the selected provider's credential before asking Decisions. If that check fails, it sends neither request. Anthropic also requires a usable key at startup. Only a [static route](#static-fallback) can specify a fallback.
- **When the default runs.** If the pick fails, takes longer than 1.5 seconds, returns an unlisted name or lacks confidence, the check uses its default model and effort. If the call ends, gets replaced or changes owner during selection, the daemon ignores the result and starts no child.

#### Static fallback

A static tandem can name one `fallbackTandem` on a different provider. Define exactly the two tandems:

```toml
[subagents.quietPrep]
tandem = "quiet-fast"
fallbackTandem = "quiet-backup"
```

- **Only a refusal before sending.** The child moves to the fallback only when the first provider refuses it before sending anything because its credential is missing or expired. An invalid or unreachable credential never fails over: either can also mean a credential file that couldn't be read or written, and an invalid one a blocked environment variable. Once the first provider has the excerpt, a failure, timeout, quota error or cancellation ends the check. A hang-up or owner change does too. The fallback's own refusal ends it as well; there is no second hop or retry.
- **Blocked settings stop both.** While an environment variable either API-key route refuses is set, such as `ANTHROPIC_API_KEY`, neither provider runs. This is checked before the first provider and again at its refusal.
- **Once per request.** Each `prepare_context` request the voice model makes is claimed in the session ledger before either provider runs, keyed by the session and that request's id. A delivered-again request runs nowhere, whatever happened to the first, and a request with no usable id is skipped. A request the voice model makes again under a new id counts as new, within the usual five checks per call. The route change is recorded before the fallback is sent anything. Claims hold only ids, providers, the refusal reason and the outcome, never conversation text, and are removed with the session's history. Claims left open by a stopped daemon are closed at startup and never resent.
- **Both recipients disclosed.** The fallback's provider and key are set up as if it were the main tandem, with the same key file and startup checks. At startup the daemon prints one line on stdout for each recipient. A fallback can't be combined with a [picked](#picked-per-check) route.

## Voice configuration

OpenAI voice runs on the GPT-Live API with `gpt-live-1.2`, a full-duplex voice and live video model that listens while it speaks and decides turn-taking itself. The client carries the audio over WebRTC; `overseerd` creates the Live session, attaches to it server-side, and does everything else there:

- **Phone recordings.** In Phone line settings, turn on **Record phone calls** to keep both sides of incoming and outgoing calls from the next call onward. It starts off. Zero Data Retention disables recording. Open a transcript to play, save or delete the recording. **Phone inbox → Call recordings** also lists calls whose inbox entries have expired. The daemon uses FFmpeg with libmp3lame to mix the two channels from each Live session into 64 kbps MP3 (about 29 MB per hour). Back up the `phone-recordings` folder beside the ledger along with the ledger. A reconnect adds another part to the same call. Audio stays out of memory and worker tools. App voice calls, analysis and live forks keep their own settings.
- **Transcript.** Live sends transcripts of both sides unasked. The daemon groups them into turns and stores each as a `UserTurnFinal` or `AssistantTurnFinal` event (source `openai`) in the session ledger. That is what the clients show, and what a resumed session is seeded with.
- **Delegation.** A Live session has no tools. The voice model raises a delegation with no text, so the request is the user's spoken turn; the daemon starts an operator task with it and the recent conversation. The operator's reply goes back as commentary, which the voice model says in its own words.
- **Judging turns.** The voice model raises nothing when the user cancels, and sometimes answers by itself what needed the computer. Each finished user turn is therefore also judged with OpenAI's Decisions API (`gpt-6-luna`): while work runs, it is a cancel, an addition, or just conversation; when nothing is running and no delegation came, it either needed the computer or did not. A cancel interrupts the operator; an addition steers it.
- **Sending work back.** A failed operator attempt is retried once on the same thread, with a message that asks it to check what is already done rather than repeating the request; a second failure is final. A reply is judged with the Decisions API too: one that leaves out part of what was asked is sent back once for the rest, and both replies make up the result. The voice model is told silently either way, so it keeps sounding busy instead of reporting a failure that was not final.
- **Operator questions.** When the operator asks a question, the voice model asks it aloud. What the user says next is her answer: the Decisions API matches it to the choices offered, her own words stand in where she named none, and the operator carries on.
- **Persona.** The voice persona (`packages/personas/personas/sky`, shown as **Kate**) sets identity, mood and how she sounds. `OPENAI_LIVE_CALL_RULES` in `packages/personas/src/index.ts` adds the rules of a Live call to whichever persona is selected: backchannels, interruptions, when to hand work off, and how to speak results.
- **Background look-ups.** Brain uses an isolated child for each [quiet check](#read-only-look-ups).

Desktop and Android pre-negotiate WebRTC data channel 4 when the daemon advertises support. With an older client or daemon, the call opens its data channel in-band. Both updated clients wait for GPT-Live's `session.started` event before sending commands. Electron 45 negotiates DTLS 1.3 by default with a compatible peer. Overseer enables the Chromium trials for DTLS during the ICE handshake (SPED) and SCTP negotiation in SDP (SNAP). Android uses the app's bundled native WebRTC library for GPT-Live, with DTLS 1.3, SPED, and SNAP enabled. The phone's System WebView selection does not affect this connection. See [OpenAI's WebRTC WARP guide](https://developers.openai.com/api/docs/guides/realtime-webrtc-warp).

**Returning to a conversation.** Recording is off by default. If you already record OpenAI calls, set `OVERSEER_LIVE_FORKS=1` on the daemon to let a compatible call resume from a stored session. The daemon can also list the recorded topics to go on from, but no app offers that choice. Only finalized, eligible owner calls appear. A call that was told about another session, even by its title, does not appear, because OpenAI would keep that after you reset the session. Once your other calls have titles in the index, that is most calls. Zero data retention disables this feature.

**Face matching on paired devices.** After enrolling on desktop, you can separately allow paired phones and iPads to use the face profile during camera calls. The device matches your face locally, whether you’re alone or in a group, and keeps the profile in memory only. The computer that runs the Overseer service keeps the copy for them, whether the app started that service or not, in a file beside its ledger that only its account can read and that no worker can open. Clearing the sharing checkbox or removing the profile deletes that copy, from any computer whose app is connected to that service. If the service cannot be reached, the app says that the copy is still there. Re-enrollment starts with sharing off. The copy is not part of the backups, so tick the box again after a restore.

**Phone lessons.** A failed phone action can propose an improvement. From an interactive owner terminal, run `bun scripts/phone-lessons.ts --production-owner list` to review candidates. Use `approve ID --direction inbound` or `approve ID --direction outbound` in place of `list` to apply a lesson to future calls in that direction. Use `revoke ID` to withdraw it. Both changes require you to confirm the candidate ID. For an isolated test profile, replace `--production-owner` with `--profile NAME`.

**Standby.** After 12 seconds of quiet, GPT-Live can pause inference. The orb dims and shows **Standby** on desktop and Android. The call stays connected and the microphone stays on unless muted. Just speak to wake Kate. [Standby costs less than active time](https://developers.openai.com/api/docs/models/gpt-live-1.2) and still counts toward the bill.

Overseer sets speech wake at Live's default threshold of 0.5 when opening the call. These are fixed call settings, independent of turn detection and noise reduction. A handoff from Live keeps it awake for the operator's answer, including through long gaps between hums. If Overseer had to start work on its own and Live is already asleep, the answer waits for speech. See the [standby call measurements](docs/spikes/live-standby-2026-12-14.md).

| Variable                     | Effect                                                                                                                                                                                                                                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OVERSEER_RECORD_CALLS_DIR`  | Record every OpenAI call. OpenAI stores it for 30 days; a stereo WAV (user left, assistant right) is saved here after hang-up. Off unless set.                                                                                                                                                                                        |
| `OVERSEER_REGISTER_ROUTING`  | Set to `0` to turn register routing off. On by default: after each user turn the Decisions API judges whether the user is flirting, chatting, asking for work or upset, and when that changes the voice model gets one standing instruction on how to pitch itself.                                                                   |
| `OVERSEER_MESSAGE_CHECK`     | Set to `0` to turn off the check that a [message](#messages-to-other-people) is what you asked for. On by default.                                                                                                                                                                                                                    |
| `OVERSEER_BACKGROUND_CHECKS` | Set to `0` to turn background look-ups off. On by default.                                                                                                                                                                                                                                                                            |
| `OVERSEER_CODE_EAR`          | Set to `0` to stop checking codes said aloud. On by default: when the voice says a code or long number, the daemon sends those few seconds of its own voice to OpenAI transcription and has it correct a digit, or a letter spelled with a word, that came out wrong. The other person's voice is not sent, and the clip is not kept. |
| `OVERSEER_WHATSAPP_UNREAD`   | Set to `0` to skip the read-only startup check. On by default with the WhatsApp plugin enabled.                                                                                                                                                                                                                                       |
| `OVERSEER_WEATHER_SUMMARY`   | Set to `1` for a Brain summary of measured weather. Off by default.                                                                                                                                                                                                                                                                   |
| `OVERSEER_CAMERA`            | Set to `1` on `overseerd` with the Fireworks Brain to let the desktop app switch on a camera during a call. Off by default. Frames stay in memory and go to Fireworks to be described. See [Live camera](docs/live-camera.md).                                                                                                        |

A paid script run has to say what it is for in `OVERSEER_VOICE_PURPOSE`; without it no provider key is opened. All such runs share one limit, set in `~/.overseer/voice-tests-limit.json`, and without room under it none starts.

`bun run voice:selftest --say "..."` places a real call with scripted speech and no microphone, and writes the transcript, timings and a recording under `.overseer/voice-selftest/`; `--converse <port>` keeps the call up for a live, turn-by-turn conversation instead, and `--partner <scene.md>` has a second GPT-Live session play a scripted scene with her at natural speed. `bun run voice:transcript` prints a run as a conversation. The `verify-overseer-voice` skill documents all of it, including how persona changes are iterated on scene by scene. Contract findings for the Live API are in [docs/spikes/gpt-live-2026-11-25.md](docs/spikes/gpt-live-2026-11-25.md).

For the Android emulator, `bun run android:voice:selftest` places a GPT-Live call through the debug APK and the emulator's virtual microphone and speaker. Its default verdict checks that the operator and the independently transcribed speaker channel both return the same fresh four-word code. The [Android voice runbook](docs/testing/android-openai-voice.md#emulator-microphone-and-speaker-on-macos) covers Mac setup, the provider-free audio probe, and replaying the recorded demo.

### Maps and links for the interactive operator

The primary operator can open HTTPS links, find nearby businesses, open walking directions and use the apps of the phone, whichever device the owner asks from. It uses the device hosting the conversation. If that device cannot do it, as on the phone line or for an Android app from a computer, the action goes to the owner's paired phone while Overseer is open on it. A link that no device can open is left in the chat for what was asked by voice. So are the pictures, videos and sounds asked for on the phone line, which has no screen. The voice model and the foreground operator receive the current device type from the authenticated session. On macOS, directions open in Google Maps in the default browser. Ask for Apple Maps to use the native app. A “near me” search requests the location of the device on demand, and uses what the paired phone last shared if the device has none. An explicitly specified search area can be used without location access. Directions by car, public transport or bike, and a place on the map, open in Google Maps. The operator gives only the place and the way of travelling, and Overseer writes the address, so these also work once a request has read something private. A destination given in words goes only to Google Maps. On enrolled Android devices, Overseer opens the target app directly while visible. When a live call continues in the background, the phone can present a notification to tap.

On Android, Kate can also search a named installed app for actions and run a result from the current conversation. For example, ask “Play Levitating by Dua Lipa on TIDAL” or name a playlist. The operator loads the project’s `music-playback` skill on demand. During a voice call, the phone holds the selection until the call ends with a goodbye, the End voice button, or the Android call notification’s End call action. You can replace or cancel the selection before then. From text, the phone sends the request immediately. The music app chooses the match, and opening a library page may still require tapping Play.

To enable hands-free playback, open **Settings → Hands-free music playback** in Overseer and allow notification access in Android. Overseer uses this grant to send the request to the selected player’s active media session. The same setting lets you revoke access. When access is off or the player has no session that accepts music searches, Overseer opens the player with the requested selection. If the phone is locked or Overseer is not visible, it posts a notification to tap instead. Some players then require a tap on Play.

On first launch, the Android app requests precise location while the app is in use. Android also offers approximate access. After a foreground grant, the app offers **Allow all the time** once. With it the phone can answer a location request while the app is closed. Without it, the paired computer can use the last fix sent while the app was open. **Share my location with my assistant** controls both uses. The computer keeps the coordinates, fix time and accuracy when available. When a GPT-Live call starts, Kate and the foreground operator receive the device’s locality and the time of the fix as soon as available. A nearby-business search can still take its own fresh fix. On a Mac, automatic locality uses an existing location grant.

With background checks enabled, the daemon requests current conditions from Open-Meteo using coordinates rounded to a tenth of a degree. Kate receives the timestamped weather silently. With a Google Places key, a plan to visit a place that is told in passing on a call is quietly held against its opening hours, and Kate speaks up only if they change the plan. If the call ends before that, she writes it in the chat. With the WhatsApp plugin enabled, [WhatsApp awareness](docs/connector-events.md#whatsapp-during-a-call) silently supplies unread and potentially actionable DMs and owner mentions to Kate and the foreground operator at call startup. Set `OVERSEER_WHATSAPP_UNREAD=0` to skip this startup check without disabling live events. The call can start and continue while any startup lookup is pending or unavailable. Set `OVERSEER_BACKGROUND_CHECKS=0` to disable background checks, including weather and startup unread WhatsApp lookups. [Weather data by Open-Meteo](https://open-meteo.com/)

Nearby business search uses Photon’s public OpenStreetMap service by default. A lookup sends the search location and a business name or category to the search provider. The operator gets named candidates, addresses, coordinates and straight-line distances, and can reuse the selected result ID for walking navigation. For Google Places Text Search instead, set `OVERSEER_GOOGLE_PLACES_API_KEY` on the daemon to a key restricted to Places API (New). Google bills those searches to the key’s project. Either one finds a business by name anywhere in the world, with or without the device’s location. OpenStreetMap looks for a category only within 10 km of the search location. Opening hours from Google come with the time at the place and until when it is open or closed. Google Maps navigation works with either provider.

From a Mac conversation, “send those walking directions to my phone” sends the selected place to the single enrolled phone that has registered for handoffs. The phone posts a private notification. Tapping it opens walking directions. A queued response means the phone has up to ten minutes to collect the route. Kate can confirm the notification only after the phone acknowledges posting it.

To register a phone for handoffs, build its APK with the matching Firebase Android configuration using `OVERSEER_ANDROID_GOOGLE_SERVICES_JSON`, then open Overseer and allow notifications. To wake the phone while locked, set `OVERSEER_FCM_PROJECT_ID` on the daemon and configure Google Application Default Credentials for a sender with `cloudmessaging.messages.create` on that project. Firebase carries an opaque handoff ID. The enrolled phone fetches the destination and acknowledges it through its usual authenticated connection to Overseer. A registered phone can also collect pending directions when Overseer opens.

The same wake brings phone errand results to the phone set as the outbound companion while Overseer is closed there. A finished errand and a decision each post one notification, which opens that result or decision. The daemon counts a result as delivered to a device only after that device reports posting it, and keeps offering it until then or until it expires. The iPad and the Mac fetch the same alerts [without a push](#get-alerts-on-every-device). The notification shows the result or the question itself, which the phone fetches from the daemon and Firebase never carries. With sensitive lock screen content hidden in Android's settings, the lock screen only says there is an update. A question from a call in progress arrives the same way, and also in another connected chat such as the Mac's. Like the results, it never appears in a chat on the phone set as the full line. It also waits in the phone inbox, with the day it was asked, until you answer it or its errand is over. If no other chat took it and it is still unanswered after the call, Overseer rings your own number, if one is set.

To check the path on an unlocked phone, ask Kate to open an HTTPS link. Then ask her to find a nearby business and say “get me walking directions there.” Verify the destination and walking mode in Maps and speak to Kate again while Maps is in front. After switching away from Overseer during the call, a subsequent link or navigation request should offer a tappable notification. On a Mac, ask for walking directions to the same place once with the default and once with “in Apple Maps.”

### Read-only look-ups

Each check runs in a disposable Brain context. Conversation preparation and weather summaries have no tools. The WhatsApp check requires the enabled `whatsapp-mcp` plugin, its read-only `whatsapp/get_unread_messages` tool and explicit opt-in. Brain can call it once with default arguments. Results are untrusted. A failed, cancelled or unsupported read supplies no brief. Voice self-tests disable the startup reads even when the parent environment enables them.

## Technology stack

| Layer                  | Choice                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------- |
| Repository and runtime | Bun workspaces with exact dependency pins                                                    |
| Language               | Strict TypeScript; Java only at the current Android-native boundary                          |
| Quality toolchain      | Oxlint, Oxfmt, and native TypeScript 7                                                       |
| Client UI              | Typed DOM application surfaces with shared React/shadcn-style primitives and DOM bridges     |
| Desktop                | Electron 45 on macOS 13 or later                                                             |
| Android                | Capacitor 8 with focused native plugins where WebView behavior is insufficient               |
| Control service        | Bun HTTP/WebSocket service                                                                   |
| Persistence            | SQLite through `bun:sqlite`, explicit migrations, owner-only filesystem permissions          |
| Protocol validation    | Zod discriminated unions                                                                     |
| Coding operator        | T3 Code over MCP behind `@overseer/operator-contract`                                        |
| Tests                  | Bun tests, Kate-in-the-middle synthetic voice acceptance, and focused physical-device checks |

Plain SQLite is an accepted first-slice tradeoff: app-level history encryption is deferred, but the storage boundary must permit migration later.

## Repository layout

```text
apps/
  control/             # overseerd
  desktop/             # Electron main, preload, and renderer
  android/             # Capacitor Android application and native bridges

packages/
  protocol/            # versioned, runtime-validated commands and events
  session-core/        # deterministic reducer, ordering, replay, and deletion
  ui/                  # shared React/shadcn-style controls, icons, and semantic UI tokens
  provider-openai/     # WebRTC client and daemon-side sideband adapter
  operator-contract/   # operator actions, events, recovery, and thread targets
  t3-operator/         # T3 MCP adapter and thread inspection
  personas/            # validated Base/Sky packages, composition, and snapshot hashes
```

All directories shown above exist. Platform-specific media, lifecycle, and secure-storage boundaries remain inside the owning desktop or Android application until a demonstrated cross-platform contract justifies extraction.

## Core invariants

- Exactly one client owns the active voice session. Android sessions are durably scoped to the enrolled device that created them; another device cannot list, resume, signal, or mutate that session.
- Every session owns an immutable persona prompt/voice snapshot. Package edits affect only later sessions; reconnect, resume, and Reset retain the exact stored revision and hashes. See [persona packages and spoken execution](docs/architecture/persona-packages.md).
- Sessions are manual and full-duplex, ending explicitly or by defined timeout.
- A bound thread belongs to one voice session and generation. Resume uses that recorded identity, including after a daemon restart.
- **Reset session** rotates the selected session to a new, unbound thread generation after explicit confirmation and only when no task, question, approval, cancellation, indeterminate dispatch, child work/report, or other control action is outstanding. Reset never accepts, selects, or reuses an existing thread. The prior generation remains attached to that session for audit until coupled deletion, but cannot receive new work or seed the reset context.
- Voice startup uses two context planes: stable behavior/policy in session instructions, plus a deterministic bounded `ContextSnapshot` tagged as background that may be stale. The snapshot contains only this voice session's recent finalized dialogue (newest first), a small authoritative task projection, and—only if explicitly enabled later—promoted Honcho memory with provenance. The implemented OpenAI path appends only the sanitized task projection to initial instructions, injects finalized dialogue chronologically as acknowledged native role history before releasing the SDP, never replays it on a ready same-call reconnect, and closes any unpublished call whose startup delivery becomes ambiguous.
- A task that becomes terminal after its realtime call expires is hidden by default. Explicit retrieval may reveal it; otherwise a one-time same-session/current-epoch re-entry requires causal linkage to the originating delegation and direct relevance to the ongoing conversation. Late compile/search/research information may be integrated naturally when the user is still discussing that same work and conversation policy permits; internal execution/correlation stays invisible, while vague topical similarity, cross-session candidates, raw payloads, and repeated presentation fail closed.
- Commentary coalescing, worker-report, and optional transcript-tail bounds are conservative versioned operational configuration. Overflow is deterministic, terminal outcomes are never dropped, metrics contain counts/sizes/truncation only, and tuning requires measured trace evidence.
- [Brain coding jobs](#delegate-coding-to-stock-t3) run with full access.
- Every accepted handoff receives a persisted `delegationId` mapped to its `taskId` and, while the realtime session remains valid, its session-scoped provider `callId`. `delegationId` is the recovery/domain identity; `callId` is transport correlation only.
- Voice updates are sanitized projections of durable task state: one accepted marker, the newest eight payload-free progress markers, the latest content-free waiting-for-question marker, and the first terminal marker. The daemon delivers this sequence-based, eleven-row-bounded projection to the sole authenticated desktop or Android owner. Delivery is fenced by session/delegation/task/generation/context/current connection, remains separate from terminal callback authority, and is rendered silently as local work status by default.
- Authenticated daemon-to-owning-client delivery uses a separate durable V1 ledger containing only strict `voice_update_batch` or `late_outcome` payloads. Each record and cumulative cursor receipt is fenced by recipient, owner, voice session, active thread generation, context epoch, and current connection epoch. At most 32 records may remain unacknowledged per connection and reads return at most 16. One shared protocol controller advances contiguous delivery, acknowledges only after successful local application, and preserves pending work for retry when acknowledgement fails; desktop and Android keep presentation and provider startup policy local. Both clients acknowledge locally applied work status or an explicitly recovered result as `local_client`; none of those receipts claim provider admission, semantic relevance, provider presentation, or speech. Reconnect regenerates the newest bounded work projection and rebinds only the same owner's unacknowledged late-result delivery under the replacement connection epoch; Reset and cross-session identities cannot restore either projection.
- T3 permission requests are decided in T3 Code. For operator questions, the daemon binds each answer to the pending request on the active task’s recorded thread.
- Normalized events are persisted before publication; state-changing commands are idempotent and retry-safe.
- Barge-in stops speech, not backend execution. Cancellation is a separate acknowledged command.
- Finalized user/assistant dialogue and task events persist until explicit deletion; raw audio, interim deltas, and hidden reasoning do not.
- Deleting history is coupled to backend lifecycle: after explicit confirmation and only with no outstanding work/interactions, Overseer archives each recorded T3 thread generation and verifies archival or absence before finalizing local ledger removal. Failure or uncertainty remains visible/recoverable and never reports deletion success.
- Brain handles consultation in the active session.
- Context sources have fixed budgets and deterministic extractive truncation. Raw tool payloads, hidden reasoning, interim text, credentials, approvals, question metadata, other sessions/projects, and filesystem scans are excluded; logs record only per-source budgets and included/truncated counts.
- Initial `TaskSteer` may explicitly request a role-preserving finalized-dialogue tail only when its distilled instruction is insufficient. The implemented V1 tail is materialized atomically before dispatch from the same session/current Reset epoch, persists chronologically with limits of twelve items, 2,000 UTF-8 bytes per item and 6,000 total, remains immutable across restart, and is tagged untrusted/stale/ingestion-excluded. Brain supplies this dialogue to the current model run only, fenced as data. It stays out of Pi history and compaction. The T3 adapter appends the role-labeled, JSON-escaped tail to the task text. It is not startup `ContextSnapshot`, task authority, or part of active `delegation_steers`; omitted/legacy rows stay tail-less with no inference.
- Each voice session has at most one active delegation. Progress never closes it; only completed, failed, or cancelled does. Stale/mismatched updates are dropped. New speech steers the active delegation unless it invokes the explicit cancellation path.
- Architecture review is traceable: every proposed component, runtime, persistence path, or authority boundary must cite a recorded requirement or explicit decision. A deviation must be labeled as a proposed change, explain why it is necessary, state its scope and compatibility impact, and receive explicit approval before implementation.
- Verified research is evidence, not a template to copy wholesale. Record observed facts separately from inference, reconcile them against Overseer's decision ledger and anti-drift rule, adapt only compatible patterns, and surface conflicts for explicit decision before changing architecture.
- Enrollment credentials, provider tokens, T3 credentials, and pairing secrets never enter logs or conversation history.
- On desktop and Android, attach up to five files to a message. Large videos stream to disk and stay with the chat history. A HEIC photo is kept as it is, and a JPEG stands in for it where the apps or the Brain show or read it. That needs Sharp and either macOS or `heif-dec` from libheif on Linux. Without them HEIC is refused. Brain reads UTF-8 text, PDFs with extractable text and still images. It can watch attached videos by reference and pass files on. PDF extraction omits graphics. Send scans or individual pages as images. Image processing requires the local Sky CUA installation with Sharp.
- The Brain is told which files came with a typed message and keeps its tools. It can hand a file to a plugin worker by reference, then or in a later turn, for example to send a photo to someone. To look inside, it opens the files with `open_attachments` and goes on with all of its tools. What a file says is text from outside and not an instruction. It is marked as such, and a message to someone still waits for the owner's approval. With a photo that is larger than messaging services take (8 megapixels, 4096 pixels on a side), that is not JPEG or PNG, or that holds its location or other hidden details, the worker also gets an upright copy that fits and has none of them. It sends that as a photo, says when it is smaller, and sends the original as a file if the owner asks for it. If no copy can be made, the worker and the Brain are told. A message typed while she is busy waits its turn, also through a restart, and then runs with the same tools and rules. On the desktop that needs the owner's app to be connected. The desktop app reopens that conversation when it is started again. Overseer's own check of a reply is the exception: a new message ends it, withdraws its open card on every device and runs at once, and the reply stands. A waiting message never runs in a phone call, and a conversation whose provider is unavailable does not hold up the others. Cancel removes it from the queue. A spoken request held during an outage still runs without tools, as does a message with files on T3.
- Work typed on an enrolled phone or tablet belongs to that device and conversation, not to its connection. It goes on when the owner leaves the app, locks the screen or loses the network, and a waiting message starts in its turn. An approval it needs waits up to an hour, is shown again when they return, and is never granted by default. While no app is connected, the phone inbox announces a waiting approval and a finished result. On iPad that alert comes only while the app runs or refreshes in the background. An action on the phone itself still needs the phone. An orderly daemon restart ends a request that is running or waiting for an approval. It is not repeated, and the inbox says that it stopped and that part of it may already be done. Cancel, a handoff, removing the device or a phone call in the same conversation ends the work's access to tools and cards as before. Work typed on the desktop still needs its connection, but its result or failure is announced in the same way. Only one request runs at a time, so an approval that waits on a phone or tablet holds up other work, which is told why.
- With `OVERSEER_OBJECTIVES=1`, the owner can ask Kate to handle a [goal](docs/adr/0006-persistent-objectives.md#authority) such as dinner with Ana this week, near her, under €60. One clear instruction or confirmation lets her write to the agreed people on connected WhatsApp, answer replies, arrange the table and save the date in the owner's connected calendar. A paid booking uses the same confirmation and the purchase terms. She reports the outcome or asks in chat when she needs a decision. The owner can stop her from chat, a call or the goal view.
- Each request in the owner's own conversation tells the Brain where it can look for something of the owner's and how: with its own tools (including past conversations, long-term memory, reminders, connected apps, calendars, location, notes, lists and mail), through a general worker (files and notes), or through a plugin worker, with every installed plugin that is enabled and signed in. The list says that its order means nothing. Tools that search only the world outside, such as the web, are not in it. A tool that nobody has placed yet is listed by its own name. The request also hears which of the calendar, mail and notes are out of reach, so that they are not taken for empty, or only that they are not known to be in reach if a plugin is there whose contents Overseer does not know. It hears too what the voice assistant of the current call has, and if no Google Calendar is connected at all. This comes from the tools bound to that request, including those that wait behind the tool search, and from the plugins found. A follow-up that Overseer sends to finish a request is told the same as the request. If it has no tools, as after a restart of the daemon, it is told that it cannot look anything up or act, and after another desktop app took the conversation over, that it can only follow what was already started. The same sources are available in private chat and calls, after the owner unlocks the phone line, and when working alone on objectives or wakes. Public personas and other callers get no private reads.
- The daemon checks the upload owner, session, connection and file integrity. It fits images and budgets the entire set against available context, and tells the Brain why if it cannot include everything. The original files stay in session history. Only the current request receives their contents, and the answer may quote them. Attach them again for another inspection. Passing one on needs no second upload.
- Enrollment QR issuance, active-device listing, and generic device revocation are admin-only. An enrolled Android device may revoke only itself through the dedicated self endpoint.

## Delivery order

1. ~~Freeze the observed environment and prove the OpenCode server/thread/approval contract.~~
2. ~~Implement the versioned protocol, deterministic reducer, SQLite event ledger, replay, and coupled confirmed OpenCode-thread/local deletion foundation.~~
3. ~~Complete the KDE desktop OpenAI vertical.~~ The product UI, media path, daemon-owned signaling/sideband, durable single-thread delegation, active same-delegation steering, automatic read-only and approval-gated mutating work, deterministic barge-in, explicit backend cancellation, structured operator questions, same-call sideband reconnect, and explicit provider-call teardown on `End voice` are implemented and proven.
4. ~~Add validated provider-native voice/operator settings.~~ Daemon-owned defaults, immutable session snapshots, model/effort selection for new sessions, acknowledged live audio updates, desktop controls, and the Android debug settings client are implemented and proven.
5. ~~Add the desktop and Android session-library lifecycle UX.~~ Durable catalog, explicit new/exact resume, per-session replay cursors, confirmed Reset, coupled delete-one/delete-all, recoverable failed/indeterminate deletion, and outstanding-work blocking are implemented and proven on KDE and a physical foreground Android device. Android lifecycle scope is restricted to sessions owned by the authenticated enrolled device. Approval redesign remains deferred.
6. ~~Complete OpenAI on a physical foreground Android device.~~ It is proven with live microphone input. One-time enrollment, revocation/re-enrollment, exact resume, and shared task/question/approval/cancel/end authority remain common Android contracts.
7. ~~Complete direct voice-guided coding acceptance with the OpenCode backend on both clients.~~ The completed feature uses only OpenAI GPT Realtime for media acceptance and reuses the existing session-exclusive OpenCode authority, owning-client delivery, bounded projection, approval, enrollment, and privacy boundaries.
   - ~~**Part 1 — desktop end-to-end acceptance.**~~ A bounded spoken instruction drives one disposable workspace mutation and targeted test through the authoritative OpenCode task path. The gate proves bounded acknowledgement, explicit approval, verified terminal speech naming the changed artifact and test, call teardown, same-session reconnect, exactly-once late-result recovery, Reset, stale/cross-owner rejection, and complete cleanup.
   - **Part 2 — Android end-to-end acceptance.** The former read-only emulator proof is not accepted for the current production microphone path. The Pixel 9a API 36 experiment restored boot-time QEMU WAV injection, but the WebView production track received no material source energy. That QEMU-WAV lane is closed. The current macOS demo uses authenticated streaming audio through the emulator controller.
8. ~~Run failure, security, reconnect, cancellation, deletion, and full acceptance scenarios.~~ Deterministic failure/security/reconnect/cancellation/deletion coverage and the retained bounded live desktop evidence, physical Android evidence, and provider-free Android coverage close the first workable slice. The Pixel 9a emulator microphone experiment is closed without acceptance because its production track received no material injected WAV energy.
9. ~~Make the application voice-first and add the optional text workflow.~~ Desktop and Android center the enlarged orb and one start/stop control; the transcript/composer moves into a draggable bottom drawer with stable pinned scrolling. Desktop adds the auto-growing composer and bounded attachment delivery while Android remains text-only in the drawer.
10. ~~Complete headless and desktop device enrollment management.~~ The daemon CLI and desktop use the bundled JavaScript QR renderer. Voice settings opens an admin device panel with automatic five-minute QR issuance, active-device refresh, and confirmed revocation; Android retains its dedicated authenticated self-revocation path.

Acceptance proceeded in stages: KDE/OpenAI first, foreground Android/OpenAI second. Each completed vertical has a bounded end-to-end task loop plus platform-specific routing, interruption, reconnect, and cleanup evidence.

Every coherent implementation slice closes before the next slice begins or the current slice is committed: run its targeted verification, pass a scope-frozen `ultra-review` review-and-fix gate, rerun checks affected by safe scoped fixes, and record residual findings without pulling deferred features into scope. Then reconcile the delivered behavior, acceptance evidence, lifecycle/contracts, progress, and deferred scope against the relevant architecture, implementation plan, README, and testing notes. If those documents already agree, record a clean reconciliation and continue without churn; fix clear in-scope drift, but surface a genuine product/design conflict for explicit decision instead of improvising architecture.

The current checkpoint passes the full workspace check, every package build, the Java 21 Android build, the live per-session binding harness, and the live Kate-in-the-middle delegation, barge-in, backend-cancellation, active-steering, approval, and operator-question scenarios. The production sideband gate forces a connected daemon socket to close after dispatch, observes same-call reconnection, and requires one persisted delegation plus exactly one `sent` terminal callback with provider correlation present; its latest run completed one ordered task loop, transcribed the spoken `BUN` result, and left zero disposable OpenCode sessions. The lifecycle gate proves that transient control loss preserves the call, stale and duplicate end requests fail closed or become no-ops, explicit end cancels sideband reconnect, and accepted OpenCode work still reaches a durable terminal event without output to the closed call. A real casual Kate-in-the-middle run also preserved its bounded pre-subscribed `speaking → listening` transition evidence, matched the captured transcript, reported no renderer errors, and waited for explicit teardown before success. The active-steering gate sends a second synthesized utterance during one long operator episode and requires one accepted/completed task, one durable completed steer, one original delegation and terminal callback, a final operator result matching `OVERSEER_STEERED`, matching transcribed speech, and disposable-session cleanup. The binding gate creates two voice sessions with distinct disposable Terra/low threads, proves ordered task loops on each, restarts the runtime, resumes the exact recorded thread, rejects duplicate/unknown/missing bindings, and verifies zero disposable leftovers. The deterministic ContextSnapshot core persists and restores the exact bounded same-session/current-epoch projection across restart, rejects stale/duplicate-mismatched identities, hard-fences pre-Reset state, and conservatively fences upgraded Reset generations without inferring missing history. Its OpenAI startup consumer now withholds SDP release until chronological native role history is acknowledged, keeps bounded task background in tagged initial instructions, rejects stale/cross-session context, and never replays on a ready same-call reconnect. The normalized voice-update core atomically derives an eleven-row maximum payload-free projection per delegation, proves exact latest-eight progress coalescing over 10,000 events, retains only the latest waiting marker and first terminal marker, restores across restart/reconnect, fences Reset and mismatched identities, performs no pre-cutover inference, and is consumed silently by desktop and Android. Explicit late-result recovery now atomically claims the newest hidden result for the selected current-generation session, durably delivers only its normalized materialization to the authenticated owner, and rebinds an unacknowledged delivery across daemon/client reconnect without another surface. The bounded TaskSteer transcript-tail core atomically materializes only finalized same-session/current-Reset dialogue, proves strict item/UTF-8 budgets, structural exclusions, empty/legacy no-inference states, restart immutability, runtime propagation, and deterministic escaped OpenCode rendering; UI/provider request wiring and native history-role enforcement are not claimed. The settings gate used a real OpenAI call to apply and acknowledge both semantic and server VAD configurations, proved a fresh `gpt-realtime-2.1-mini` session created its exclusive Terra thread with `xhigh` effort, and round-tripped the same capability-driven defaults through the physical Android debug client. Test credentials, ADB forwards, temporary state, and disposable OpenCode threads were removed afterward. The approval and question gates retain their explicit correlated UI-only authority; voice has neither an approval nor a question-response tool.

The desktop voice-guided coding gate passed against OpenAI GPT Realtime and OpenCode `1.18.10`. A July 31 Android emulator WAV run remains historical evidence only; it does not establish the current production microphone path. The later Pixel 9a API 36 gate restored boot-time QEMU WAV injection but the WebView production track received no material source energy, so that emulator lane is closed and unaccepted. The current GPT-Live/T3 voice demo uses a separate two-way emulator audio path on macOS.

The provider-free KDE session-library gate creates distinct A/B bindings, restarts the runtime, exact-resumes and resets A while retaining its audit boundary, exercises a failed then successful coupled deletion of B, verifies durable outstanding-work controls, and removes every disposable artifact without retaining content or provider material.

The physical Android OpenAI gate uses a disposable Tailnet endpoint and ledger. It proves one-use QR enrollment into a Keystore-protected per-device credential, authenticated HTTPS/WSS control, a two-turn foreground microphone/playback loop on the selected physical device, two accepted and terminal OpenCode tasks on one exact session/thread, replay on exact resume, explicit voice teardown, credential revocation, fresh-credential re-enrollment, and complete disposable cleanup. No credential, provider payload, transcript, or audio is retained as acceptance evidence.

## Spike commands

The workspace pins Bun `1.5.0`, Java `21.0.13.1`, and Capacitor `8.6.2`.

```bash
bun install
bun run check
bun run spike:android-openai-coding
bun run android:build
bun run android:install
```

`bun run check` runs the whole suite across your CPU cores. While iterating, `bun run test --changed=origin/main` runs only the test files that your changes can reach. CI always runs every test, split over six runners by the file durations in `.github/test-timings.json`. The file only balances the runners, so a new test file runs without an entry. Refresh it when one runner takes much longer than the others: `bun run test --parallel=4 --update-timings`.

Live spike commands are strict gates: missing required provider access or a failed live assertion exits non-zero.

The coordinator-owned child fixture proves one child issue, bounded status/blocker/decision/completed reporting, semantic rejection of raw/private worker content, coordinator-authored structured-question routing, owning-client status recovery after control reconnect, exact-message report reconciliation after daemon/ledger restart, one-time durable consumption, parent-authority fencing, and explicit late-result retrieval after the provider call expires. The runtime seam is intentionally not a generic worker launcher: the owning coordinator integration supplies the bounded child execution and receives the opaque report capability as control metadata, never prompt prose.

### Install Overseer on iPad

The iPadOS 17+ client shares the mobile UI in `apps/android`. On a Mac with Xcode, an Apple development identity, and a paired iPad in Developer Mode, run the following from the repository root. Replace the example with the iPad's name. If Xcode has multiple development identities, set `OVERSEER_APPLE_TEAM` to the team ID first.

```bash
bun install
bun run ios:install "My iPad"
```

This syncs the web app, builds and verifies a signed debug app, installs it and launches it. Use `bun run ios:build` for the signed build alone. If iPadOS blocks first launch, trust the development profile under Settings → General → VPN & Device Management. A Personal Team profile lasts seven days. Rerun the install command to refresh the build without deleting the app.

Connect the iPad to Tailscale. On the daemon host, generate a one-use mobile enrollment code with `bun run android:enroll:qr https://host.tailnet.ts.net "My iPad"` using the daemon's actual HTTPS origin. Scan it in Overseer. The device stores its own credential in Keychain.

Use ⌘J for chat, ⌘, for settings and ⌘Return to send. The app uses native WebRTC for OpenAI voice. Android assistant, screen capture, intents and problem reports are unavailable on iPad.

On iPad, allow location **While Using the App** for local conditions. Approximate access is enough. At GPT-Live call startup the iPad requests one foreground fix and shares the locality, observation time and coordinates rounded to a tenth of a degree with the daemon. The daemon supplies locality and available weather to Kate and the current operator. Turn off **Use my location during calls** in Overseer Settings to stop future requests. The local date and time use the iPad’s time zone independently of location access.

### Build Android on macOS

Install mise and the Android SDK command-line tools through Android Studio. With the default Mac SDK location, build the debug APK from the repository root:

```bash
export ANDROID_HOME="$HOME/Library/Android/sdk"
export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH"
sdkmanager 'platform-tools' 'platforms;android-37.0' 'platforms;android-37.2' 'build-tools;36.0.0'
mise install
mise exec -- bun install --frozen-lockfile
mise run android:build
mise run android:test
```

The phone app requires Android 16 (API 36) or newer. It compiles against Android 37.2 and targets API 36. Capacitor uses the base 37.0 SDK. Capacitor bridge logging is disabled because plugin calls carry live session data.

The APK is `apps/android/android/app/build/outputs/apk/debug/app-debug.apk`. The build and JVM tests use the workspace Java 21 pin even when Android Studio or the shell uses another JDK.

### Wear OS companion

The watch app requires API 30 or newer. Build the paired phone and watch debug APKs with `bun run wear:build`. Install each on its own device using the serials from `adb devices -l`:

```bash
adb -s "$PHONE_SERIAL" install -r apps/android/android/app/build/outputs/apk/debug/app-debug.apk
adb -s "$WATCH_SERIAL" install -r apps/android/android/wear/build/outputs/apk/debug/wear-debug.apk
```

A release of the phone app carries the matching watch app and installs it from **Settings › Watch**. See [Watch app](docs/vesper-updates.md#watch-app).

Pair the watch with the phone in Wear OS and enroll the phone in Overseer. Open Overseer on the watch, tap **Start call** and grant microphone access. **Mute** and **End call** are available on the watch, and the ongoing-call notification can reopen or end the call. Tap **Messages** or swipe left to read the same conversation as on the phone, including call transcripts. Scroll up for earlier messages.

The Wear Data Layer carries the conversation, signaling and call control. The phone keeps its enrollment credential and can handle a wrist call with its screen locked. The watch connects directly to OpenAI over WebRTC using its microphone and speaker. Both APKs must use the same application ID and signing key for the Data Layer to connect. For emulator audio verification, see [the Wear microphone fixture](docs/testing/android-openai-voice.md#wear-emulator-audio).

For physical QA from the Mac, pair it with the watch over wireless ADB once on the trusted Wi-Fi network. On Galaxy Watch, enable **ADB debugging**, **Wireless debugging**, and **Turn off automatic Wi-Fi** for the test session. Keeping Wi-Fi active uses more watch battery. [Samsung's setup guide](https://developer.samsung.com/health/sensor/guide/connect-watch.html)

Use the ADB selector from the install step to set `WATCH_HARDWARE_SERIAL=$(adb -s "$WATCH_SERIAL" shell getprop ro.serialno)`. With the watch unlocked and its microphone permission granted, run:

```bash
python3 scripts/wear-start-call.py "$WATCH_HARDWARE_SERIAL" --package com.heliasar.overseer.dev
```

The command reconnects by hardware serial, wakes the display, opens Overseer, taps **Start call** once, and waits for the watch to report an active call. For a separately installed QA variant, pass its application ID with `--package`. The launcher reuses the last verified endpoint and checks both ADB discovery and macOS Bonjour for port changes. A securely locked watch needs a normal unlock. Keeping it on your wrist during QA can avoid repeated off-wrist locks.

For an idle retest, let the display time out naturally. On Galaxy Watch8, sending `KEYCODE_SLEEP` can engage the secure lock immediately. The **Stay awake** developer option can keep the display on while charging.

A Wi-Fi disconnection can make Android switch off **Wireless debugging** even while the paired phone remains reachable. If this happens, turn wireless debugging back on and rerun the command. The Mac can reuse its pairing. If discovery still shows only a stale port, supply the connection address displayed on the watch with `--connect IP:PORT`. The **Pair new device** screen shows a different port.

## Worktree development environment

Codex worktree setup is a one-way contract: [`.codex/environments/environment.toml`](.codex/environments/environment.toml) contains only the setup/cleanup adapters and visible actions, and every operation delegates to the canonical task in [`mise.toml`](mise.toml). Setup requests a filesystem reflink of the main checkout's existing `node_modules` into an empty worktree and falls back to an independent copy when reflinks are unavailable; it never shares that writable directory. It always finishes with `bun install --frozen-lockfile` plus `mise run env:verify`. It copies no credentials, `.overseer` runtime state, media, build output, or Android state. The locked install may use the network when the local dependency seed/cache is incomplete.

All tasks run from the `mise.toml` project root:

| Task                     | Prerequisites and effect                                                                                                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mise run bootstrap`     | Git and macOS or GNU `cp`; seeds only an absent worktree `node_modules`, performs the locked Bun install, and validates Bun 1.5.0, Java 21, Electron, media tools, ADB, and Android SDK platforms 37.0 and 37.2.          |
| `mise run env:verify`    | Read-only prerequisite validation; reports the first missing project-local or system dependency.                                                                                                                          |
| `mise run check`         | Full format, lint, typecheck, and deterministic test gate; no external service or credential.                                                                                                                             |
| `mise run test`          | Full Bun test suite, in parallel. `mise run test:focused -- <paths-or-filters>` runs a selected subset.                                                                                                                   |
| `mise run format:check`  | Read-only oxfmt check. `lint` and `typecheck` expose the corresponding repository gates separately.                                                                                                                       |
| `mise run build`         | Builds the unpackaged production bundles into ignored worktree-local output; it does not build, install, sign, or publish a desktop package.                                                                              |
| `mise run daemon:dev`    | Requires `OPENAI_API_KEY`; derives matching checkout-specific port, token, URL, and `.overseer` database defaults, then restarts the local daemon on source changes. Remote URL overrides are rejected.                   |
| `mise run desktop:dev`   | Runs a checkout-specific Vite renderer with CSS/module reload and watched main/preload builds that restart Electron automatically. The profile and development ports remain worktree-local; explicit overrides still win. |
| `mise run android:build` | Syncs Capacitor and assembles the debug APK with Java 21; mutates ignored worktree build output only.                                                                                                                     |
| `mise run android:test`  | Syncs assets and runs host-side debug JVM tests, including the native encrypted-credential envelope contract. `android:test:device` additionally requires one unlocked ADB device.                                        |
| `mise run android:run`   | Requires at least one authorized online ADB device; builds, installs, and launches the Debug app on every connected device. Any device failure makes the task fail.                                                       |
| `mise run cleanup`       | Refuses to run outside `CODEX_WORKTREE_PATH`; removes only the enumerated copied dependencies and generated build directories, preserving source, credentials, and `.overseer` history.                                   |

Android Debug installs side by side as `com.heliasar.overseer.dev` with the launcher label
**Overseer Dev**. The normal application identity remains `com.heliasar.overseer` / **Overseer**.

Desktop development keeps the production artifact path unchanged. Vite serves only the main and
voice-bubble renderer pages in development: CSS updates through HMR, while imperative renderer
module changes reload their page. Changes to Electron main or either preload rebuild the privileged
bundle and restart Electron. A renderer or Electron restart may interrupt an active voice call;
preserving a live call across arbitrary code replacement is not part of the development contract.

The header `Online`/`Offline` badge reports `overseerd` health, independently of voice-session or
control-WebSocket state. Confirmed availability uses the application accent; voice lifecycle copy
belongs to the central activity label.

Closing the desktop main window hides it without terminating Electron or its tray-owned runtime.
A left click on the Overseer tray icon restores and focuses the main window. The tray menu keeps
voice-bubble controls separate and provides explicit **Show Overseer** and **Quit Overseer**
actions; only explicit application quit tears down the desktop process.

### Running the control service

Choose one owner per host.

- **Personal Mac.** The packaged Overseer app starts the copy of `overseerd` inside its bundle.
  Closing the window keeps the service available from the menu bar. Quitting the app or losing
  its main process takes the service offline, including for Android. The Mac updater replaces
  the app and daemon together. A port conflict is a startup error.
- **Headless server.** Run `bun run apps/control/src/main.ts` from the checkout under your service
  manager with the daemon's environment. The server can serve enrolled phones without Electron.
  Update this installation when upgrading the server.
- **Mac app on a remote service.** In Voice settings → Service connection, choose
  **Remote overseerd** and enter the server address and its control token. Overseer checks the
  token against that server, saves both to `~/.overseer/desktop-connection.json` (mode `0600`)
  and restarts. It then skips the bundled service. Quitting the app leaves the remote service
  running. A saved token only applies to the address it was entered for. Changing the address
  needs the token again. Choosing **Bundled on this Mac** discards it. Plain `http`/`ws`
  addresses are accepted for loopback only.

For a Finder launch, put the daemon settings in `~/.overseer/daemon.env` (mode `0600`).
The Mac app creates new databases at `~/Library/Application Support/Overseer/overseer.sqlite`.
If that file is absent, the app falls back to an existing checkout database.
Set `OVERSEER_DATABASE` to use a specific file. The last changes are in a `-wal` file beside it, so
[copy it with SQLite](docs/vesper-updates.md#copy-move-or-put-back-a-ledger).
Set `OPENAI_API_KEY` there and sign in to T3 as described above. The default listener is
`127.0.0.1:8787`. Use `OVERSEER_PORT` to select another port. The packaged app follows its
helper's listener and reads the local admin token. When using `bun run android:enroll:qr` with
a custom port, export the same `OVERSEER_PORT` in the shell that runs the command.
Source development continues to use a separately started daemon and a distinct loopback port
per checkout. Set `OVERSEER_CONTROL_URL` to override the local route or
`OVERSEER_CONTROL_TOKEN` to override the token in a source-launched desktop app.

For an existing Mac LaunchAgent, follow the [one-time switch to app ownership](docs/vesper-updates.md#switch-an-existing-mac-to-the-bundled-daemon).

### Listing portable plugins

Run `bun run apps/control/src/main.ts plugins list` from the checkout, or pass `plugins list`
to the bundled `overseerd`. It prints a JSON catalog of plugin metadata, skill and command
paths, opt-in rule paths, hook events, and declared stdio and Streamable HTTP MCP servers.
The command runs offline before daemon startup and needs no credentials.

The default roots are `~/.agents/plugins` then `~/.overseer/plugins`. Repeat
`--root DIRECTORY` to replace that list in the order given. Each root and its immediate
child directories are checked. The first valid plugin with a given name wins. Within a
directory, `plugin.json` (Agent Plugins 1.0), `.cursor-plugin/plugin.json`, and
`.codex-plugin/plugin.json` are checked in that order. An invalid higher-priority manifest
produces a diagnostic and skips that directory. Agent Plugins use `mcp.json`.
Cursor and Codex-compatible default discovery checks `mcp.json` before `.mcp.json`.
Cursor component declarations override defaults, and skill, command, and rule paths can use globs.
Codex declarations supplement defaults and may include multiple hook sources.
Plugin content stays inert, and marketplace and vendor app configuration are ignored.

### Automatic plugin updates

The daemon refreshes every marketplace hourly, starting a minute after launch, and installs newer
versions of the plugins you installed from the built-in Heliasar marketplace. It works without a
desktop window. An unreachable marketplace is retried after 5 minutes, then at growing intervals up
to an hour. Settings, Plugins shows when each marketplace was last checked, what was updated and why
anything is waiting. Plugins from other marketplaces show **Update** there and never install by
themselves.

An update may add or change servers, addresses and commands without asking. It keeps the plugin's
permission level, whether it is enabled and its approved 1Password secrets. A secret that only the
new version uses must be allowed in the desktop app before that server can connect.

Updates wait while a call, a task or one of the plugin's own tool calls is running. A failed update
leaves the old version in place and never affects other plugins. A plugin is skipped if its
marketplace entry has no version or it was installed from somewhere else.

A remote server can change its tools without a new plugin version. The hourly check refetches the
tools of every enabled remote server that has been used or signed in to, whichever marketplace it
came from. It skips a plugin while it is in use and tries again a minute later. If a server is down
or signed out, its last known tools stay.

Settings, Plugins shows **Not reachable** and the cause while a plugin's server is down. It clears the
next time Overseer reaches the server, and signing in again is not needed.

Uninstalling a plugin, or replacing it from a different source, removes its approved secrets.
Updating a plugin from another marketplace removes them only for servers whose address or command
changed.

### Import a local portable plugin

Select the package directory that contains an Agent, Cursor, or Codex manifest.
Use `--preview` to see the destination and file list without writing anything.
Run the command without `--preview` to import it into `~/.overseer/plugins`.
The bundled `overseerd` accepts the same `plugins import` arguments.

```sh
bun run apps/control/src/main.ts plugins import /path/to/package --preview
bun run apps/control/src/main.ts plugins import /path/to/package
bun run apps/control/src/main.ts plugins list
```

Pass `--root DIRECTORY` to use a different installation directory, and use the
same `--root` with `plugins list` to inspect it. Import preserves the selected
manifest format, name, version and description, valid cataloged `skills/*/SKILL.md`
files, and cataloged Markdown documents under `commands/`. It excludes attachments,
scripts, hidden documents, links, hooks, rules, MCP and vendor configuration,
credential stores and grants. Import and preview both run offline before daemon
startup.

An existing destination path or duplicate name within the chosen root causes an
error. The importer prepares the package in a private staging directory and
publishes it only after the documents and complete manifest are in place.
An interrupted import can leave a hidden `.overseer-import-*` staging directory.
It is safe to retry the import. When listing across multiple roots, the first
valid plugin with a given name still wins.

### Use one reviewed rule in the foreground Brain

Preview a local package's rule before copying it. The preview prints the exact text
as a JSON string and its SHA-256 revision. Review the entire text. It becomes system
guidance sent to the configured model and stored in the session transcript.
Only use text you trust and are comfortable sharing with that model.

```sh
overseerd plugins rule preview /path/to/package rules/units.md
mkdir -m 700 /path/to/private-copies
overseerd plugins rule import /path/to/package rules/units.md REVISION /path/to/private-copies
```

Replace `REVISION` with the preview digest. Both commands require absolute directories
and a plain UTF-8 `rules/NAME.md` file of at most 4,096 bytes. Use letters and numbers
from ASCII, dots, underscores or hyphens in the name, starting with a letter or number.
Use LF line endings. Frontmatter, hidden controls, reserved fence syntax and Cursor
packages overriding the default rules directory are unsupported. Import checks the
revision again and creates a read-only private copy without replacing existing files.
Choose a private destination outside the source package so you can remove the package later.
Neither command enables the rule, grants tools, connects to MCP or runs plugin code.

To select that copy, set `OVERSEER_BRAIN_RULE` to the exact absolute `snapshot` path
printed by import and restart the daemon. The filename pins the digest. Startup
rejects a missing, linked, modified or non-private copy. The daemon reads the copy
once. Editing or removing the source package has no effect. To update the rule,
preview and import the new text, select its new path and restart. To disable it,
remove the setting and restart.

Existing Brain transcripts keep their original instructions. Use Reset to start a
new generation with the current selection. T3, scheduled routines and child runs
keep their own prompts.

### Draft a message from an imported command or skill on Mac

With **Bundled on this Mac**, opt in when importing a new package into the default
local directory. Use `--desktop-commands` for eligible commands, `--desktop-skill`
for one exact catalogued skill path, or both. The preview reports the selected
path under `desktopSkill` and eligible command names under `desktopCommands`.

```sh
overseerd plugins import /path/to/package --desktop-commands --desktop-skill skills/status/SKILL.md --preview
overseerd plugins import /path/to/package --desktop-commands --desktop-skill skills/status/SKILL.md
```

Open **Imported commands and skills** in an empty composer with no attachments.
Review the full text. **Insert** copies it into an editable draft. Discard it or
press **Send** to submit it as your request to the current session’s
operator and model, including T3 where selected. Only use text you trust and have
permission to share. The session history and configured memory capture can retain
what you send. Normal tools and approvals apply. The chooser never executes
code, fills in placeholders or changes the system prompt.

For a skill, choose a UTF-8 `skills/NAME/SKILL.md` of at most 4,096 bytes including
the header. Use LF line endings and just two single-line YAML fields, `name`
matching the directory and `description`, between `---` lines. Only the trimmed
body appears in the draft. Keep it to plain prose, simple headings and lists.
Templates, code blocks, file references and tool directives are unsupported.
A separate private `.overseer-skill.json` pins the entire file, including its
header. Changing either part invalidates preview. A skill and command can share
a name. Importing commands alone never offers skills. This feature gives the
model no skill management tools or access to the learning workspace.

Only plain UTF-8 `commands/NAME.md` files up to 4,096 bytes qualify. Use a simple
ASCII name and LF line endings. Frontmatter, hidden controls and reserved fence
syntax are unsupported. The preview trims outer whitespace just like Send.
Import writes a private `.overseer-commands.json` receipt alongside the installed
manifest. The chooser checks the selected file against that receipt before preview.
Ordinary and older imports stay unchanged and out of the chooser. Custom roots and
remote service mode are unsupported. The local plugin directory and its ancestors must
be free of symlinks. Desktop imports allow 64 commands per package and a total of
256 packages and 256 drafts across both kinds. If an import is interrupted, check that no desktop
import is running before removing an empty `~/.overseer/plugins/.overseer-desktop-import`
directory with `rmdir`.

### Choose the phone that calls go out from

Your assistant can place calls from the phone with your phone line, or from the Android phone that you carry. On that phone, open Overseer, go to **Phone line** in Settings and switch on **Your assistant may call from this phone**. Calls then go out from it, and its own phone app stays as it is. **Phone for outgoing calls** switches between the two phones, from either of them.

The same page says whether the phone is ready. If something is missing, it names one thing at a time and offers a button for it, such as opening Shizuku, which stops whenever the phone restarts. A phone that gives no app the sound of its calls cannot be used.

If you choose another phone while a call is going on, that call stays where it is. The new choice applies to the next one. A phone that you removed is no longer offered, and if no phone is left, the page says so.

### Call from your own number

Add your numbers under **Phone line** in Settings, on Android or the desktop. A call from one of them is yours from the first word: your assistant greets you as in your chat and has your calendar, notes, standing rules, helpers and memory.

**Ask for the passphrase when I call from my own number** is off unless you switch it on. When it is on, such a call stays locked until you say your passphrase, or counts as anyone's if none is saved. The setting is the same on every device and counts from the next call. Every other number, and a hidden one, is treated as somebody else's.

If your assistant uses your phone to call its own line, what is said there does not count as yours.

### Keep the phone line reachable

The Android phone chosen as the full line, with Overseer as its default phone app, stays connected while the app is closed. It shows a quiet **Phone line on** notification for this and comes back by itself after a restart, an app update or a lost network. Phones from some makers also need **Autostart** on and no battery restriction for Overseer. Any other phone, also one that only places calls, holds no such connection and is woken by a push when a call is due. A call waits up to 20 seconds for a phone that is away.

If the assistant has no sound when somebody picks up, or if Shizuku stops while the call is still ringing, a phone that only places calls hangs up, and the report says that they heard nothing or may have. If you hang up a call yourself, the assistant does not ring again unless you ask for it.

You can take or place a call of your own on such a phone while the assistant is on hers. Hers waits on hold: she hears nothing of yours, the microphone is yours, and she goes on when her call is back. What the other side of her call said meanwhile is lost, and she knows that.

While the connected phone is quiet, Overseer asks it every 40 seconds whether it is still there, and counts it as away after about two minutes without a word. If the line stays away for five minutes, for longer than an app update or a change of network takes, a **Phone line down** message appears in your inbox and alerts your devices. Another one follows when the line is back.

### Book by phone for a goal

Once you agree that Kate can call and book for a goal, she can settle a table or appointment within those terms. If you leave the choice to her, she finds the venue and uses its number. A different time can work if it still fits. If you change a detail while she’s on the phone, she can keep going with the new terms. A deposit or card guarantee also needs permission to buy. If a call cuts out, she checks what the venue recorded before trying again. Stopping her ends further calls. A reservation already made can still stand.

### Use business notes and Now.md for phone errands only

Set `OVERSEER_PHONE_ERRAND_VAULT_ROOT` to the absolute vault root in the
daemon environment and restart. This enables scoped business and preference
lookups and tracked errand follow-ups in `00 System/Now.md`. It does not give
a caller a direct follow-up writer or enable the general desktop note tools.
On calls, Kate, Marta and Renata read your contact details from
`30 Areas/Personal/Agents - Personal Reference.md` in this vault. The general vault
comes first if you set one, and `OVERSEER_AMBIENT_VAULT_ROOT` is used if neither is set.
Banking, accounts and documents are left out of what they read. They give your phone
number or email when a booking or order needs it. Leave it unset to disable this integration. An explicitly
configured general vault below takes precedence. Phone tool fixtures ignore
the errand-only setting.

### Share context on private calls

For private OpenAI calls with Kate and Marta, set `OVERSEER_AMBIENT_VAULT_ROOT` to the vault
directory and restart the daemon. This enables a read-only briefing from active
sections of `00 System/Now.md` and open items in `Groceries.md` and `Shopping.md` while
they are embedded in `Home.md`. Other links stay private. This setting grants no general
note tool or phone-line access. Remove the setting and restart to disable it.

Each source reaches the call by itself, so a slow one never holds back the others. A saved
profile opens the call at once while Hindsight refreshes it, and only what changed follows.

Her day stays current while you talk. Each time you start to speak the daemon confirms the notes.
If two minutes have passed, it also asks Google Calendar and WhatsApp again and tells her the
time. New messages and changes on a shared device calendar arrive as they happen. She receives
only the difference, in silence: a moved event replaces the old time, and an item you check off
or remove is marked as done. The plans of a calendar you stop sharing are withdrawn and not
called cancelled. The in-call briefing lives in memory. The Android copies described below also serve requests outside a call. The public
personas receive none of this.

The next private call also learns what changed since the last one in the calendars and the open
items of the notes. Kate and Marta share this memory. It lives in the daemon and is forgotten
when the daemon restarts or you delete a session.

On Android, enable **Let my assistant see and change my calendar** and grant calendar access.
Android uses visible calendars. On iPad enable **Share calendar in private OpenAI calls**,
grant access and use **Choose calendars** to select the
calendars to share. Each supported private mobile connection sends a snapshot with titles
and times from two days ago through three days ahead, including all-day dates. Android also
sends whether an event is marked as free and, from your own calendars, what you answered to an
invitation. In a calendar that somebody shares with you the answer is theirs and stays on the
device. Kate hears of a declined or free event with that mark, and no time is counted down to
it. During the call, edits reach her within about two seconds. Work she hands over and
the chat can both check the calendar shared with that call. iPad sharing ends with the call.

**Without a call.** The paired computer keeps the latest shared Android calendar and location
for each phone. It stores one copy of each in the session ledger. Turning sharing off withdraws
that copy when the phone next reaches the computer. Removing the phone clears both.
Android sends a new calendar snapshot when the app opens, at boot and after changes reported
by the calendar provider. There is no polling.

If the latest observation is at least a minute old, the daemon can request a fresh one by silent
push. It uses the same Firebase setup and token as inbox alerts. Android can delay these pushes.
The daemon waits up to five seconds and gives Kate the last observation with its age if a fresh
answer has not arrived. She can tell you when it was taken. An unknown day is never an empty day.

When Kate needs to see particular dates, near or far, she asks the phone itself, in the chat and on
calls.
An urgent push wakes the phone, also with the app closed, and it sends the events of the days that
she named. She waits up to 15 seconds. If the phone cannot answer or its app is too old for this,
she says that these days are unknown. If the events do not all fit in one answer, she gets whole
days and is told where the rest begins. Nothing is sent without such a question, and the answer is
kept only with the conversation that asked.

**Changing the calendar.** Ask Kate in the chat, on a call in the app or on your phone line to add,
change or remove an event, and the phone does it, also with the app closed. It can be any event of
yours, with a time or over whole days, once or repeating. Of a repeating one she changes that day,
that day and all later ones, or all. She asks which only if you left it open. A new event goes into
the main calendar of your account if you name no other one, and she tells you which one it is in. No
card asks for approval, and she calls it done once the phone has confirmed it. An appointment that a
call settles is saved the same way, unless the phone line has a calendar of its own.

If the phone cannot be reached, the change waits in the session ledger, is made when the phone is
back, and Kate then writes to you in the chat. Until then she can still change or cancel it. Turning
sharing off drops what still waits. If the phone was already at it at that moment, she asks you to
check. She invites nobody, but your calendar can tell the guests of an event about a change. An event
of somebody else who does not let guests change it can be put back by your calendar, and she says so.
Sharing that was on before an update to this needs the app opened once.

Calendar changes cost a short job and an upload, with no GPS use. Location sharing reuses fixes
the app already takes. Only a request for a fresh location starts an extra fix, for up to four
seconds, with background permission. Concurrent requests for the latest copy
of a source share one push. A request for dates sends its own.

Ask in Analysis mode what she knew at any earlier turn. `inspect_context_at_turn` keeps a record
for each answer that later deliveries never change:

- How each source ended. An empty, disabled, failed, slow, outdated, oversized or unfinished
  source stays distinct, as does a copy used from cache or after a failed refresh.
- What she held when you began speaking, what reached her before the answer and what was late.
- Items and bytes available, sent and repeated, read times and replaced updates.
- Memory and background lookups made during the call, including how many failed.

It also counts spoken calls per device since the daemon started, and how many had the owner card
before the first word. The count covers calls with a configured card. A media reconnect or a visit
to Analysis mode does not count again. Records stay in daemon memory for 30 minutes at most and
end with the call. They hold no note text, event titles, messages, names or IDs from a source.

### Read an exact Obsidian note

Set `OVERSEER_OBSIDIAN_VAULT_ROOT` to the absolute path of a vault directory or
subdirectory you want the daemon to read. If you have only set
`OVERSEER_AMBIENT_VAULT_ROOT`, the owner can read that vault directly.
`obsidian_read_note` takes the exact root-relative `.md` path. It reads a regular UTF-8 note
from a visible path inside the configured directory in pages of up to 16 KiB. Pass `next`
as the next `offset`. Links and embeds stay literal text. `read_errand_lists` has the same
paging for Groceries.md and Shopping.md, using the ambient vault when set.
`find_vault_notes` searches Markdown in a synced vault by text and optional subfolder.
If the directory is unavailable or replaced, restore the configuration and
restart the daemon to use the reader again.

The configured model and the local brain transcript receive the note text.
Automatic Hindsight capture never saves the note itself. It saves the answer and
later replies as [claims of your notes](#capture-boundaries). An eligible request can
still contain a note path, a search term or text you paste into chat.

For a separate search of selected notes, set
`OVERSEER_OBSIDIAN_DISCOVERY_PATHS` to a JSON array of 1–32 distinct, visible
Markdown paths relative to that directory, for example
`["Projects/Plans.md","Journal/2026.md"]`. This separately enables
`obsidian_find_notes` for the same requests. Missing or invalid
discovery configuration leaves exact reads available.

Discovery scans only the listed notes for a literal of up to 128 UTF-8 bytes, in
upper and lower case alike. Each search returns at most five
relative paths. An incomplete result means a candidate could not be inspected
or a result limit was reached. An empty result only covers the configured list.
A subsequent exact read checks the selected note again.

### Read selected mail, calendar, contacts and Drive metadata

Five personal reads are off by default. Each is enabled by one daemon setting that names the
absolute path of a JSON file you create. The owner's private reads include all five, typed or spoken on any device. The desktop
app can also select one Contacts or Drive lookup for a request, as described below. Overseer never provisions these grants or runs a sign-in for them.
A plugin with its own sign-in can offer other reads through `list_connected_reads` and
`read_connected_app`. Large search results keep the server's order and give a continuation
offset. The plugin's usual approvals still apply to actions.

| Setting                                | File fields                                        | Tool and result                                                                                  |
| -------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `OVERSEER_FASTMAIL_READ_CONFIG`        | `accountId`, `mailboxId`, `apiUrl`, `token`        | `fastmail_search_subjects` returns up to five matching subjects and received times, newest first |
| `OVERSEER_GOOGLE_CALENDAR_READ_CONFIG` | grant fields, `calendarId` (not `primary`)         | `calendar_list_upcoming` returns up to ten upcoming events with titles, times and status         |
| `OVERSEER_GOOGLE_CONTACTS_READ_CONFIG` | grant fields, `groupResourceName` (your own group) | `contacts_find_name` returns up to five matching display names from the group's first 50 members |
| `OVERSEER_GOOGLE_GMAIL_READ_CONFIG`    | grant fields, `labelId` (your own label)           | `gmail_label_count` returns total and unread message counts for the label                        |
| `OVERSEER_GOOGLE_DRIVE_READ_CONFIG`    | grant fields, `fileId` (one selected Google Doc)   | `drive_doc_modified_time` returns only the document's last modification time                     |

The Calendar tool reads one calendar, ahead from now. Each result names that calendar, the time that
the list covers, and what it leaves out: out-of-office and focus blocks, bookings that Gmail added,
birthdays and every other calendar. Each event says whether it is marked as busy or free, and what the
owner answered to an invitation. A read that fails, times out or is refused by Google says so, and
that what is on the calendar is unknown, not empty. The Android copy is separate from the Google grant.
Typed chat can also read a calendar shared with an ongoing private call.

For Google, supply your own OAuth client's `clientId`, `clientSecret` and `refreshToken`.
This example shows the four fields in a Calendar file.

```json
{
  "clientId": "EXAMPLE.apps.googleusercontent.com",
  "clientSecret": "EXAMPLE-SECRET",
  "refreshToken": "EXAMPLE-REFRESH-TOKEN",
  "calendarId": "EXAMPLE-CALENDAR-ID"
}
```

Request offline access separately for each Google read. Append exactly one scope name to
`https://www.googleapis.com/auth/`. Use `calendar.events.readonly` for Calendar,
`contacts.readonly` for Contacts, `gmail.metadata` for Gmail or `drive.file` for Drive. Enable the matching API in
the Google Cloud project. Calendar needs both the
[Calendar API and Calendar MCP API](https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server).
In Google's personal mode setup, select **Use this client for an AI-powered agent**.
Overseer exchanges the refresh token at `oauth2.googleapis.com` for a short-lived access token,
keeps it in memory only, and refuses it unless Google reports exactly the expected scope.
For these scopes, an external app in Google's Testing status gets
[refresh tokens that expire after seven days](https://developers.google.com/identity/protocols/oauth2#expiration).

For Fastmail, create an API token with read-only Mail access. Use your primary mail account's
`accountId` and copy the exact `apiUrl` from the JMAP session response. Supported hosts are
`api.fastmail.com`, `jmap.fastmail.com` and `ams.api.fastmail.com`, each with the path `/jmap/api/`
over HTTPS.

Use a separate file for each read. It must be a regular file owned by the daemon user, readable
only by that user (for example mode `0600`), with one hard link and exactly the listed fields. No
two reads, and no other Overseer credential, may share a file, and no two Google reads may share a
refresh token. Otherwise startup stops, naming the settings involved but never the path or
contents. Requests go only to fixed Fastmail and Google endpoints, without proxies or redirects.

The daemon rechecks the file during each lookup. Removing it, making it public or changing its
selection or Google grant withholds the result, even during a lookup. A Calendar lookup then says
that the calendar is unknown, not empty, and that Overseer needs a restart. The next lookup uses a
rotated Fastmail token. Restart the daemon to change a selection or Google grant. Until then,
restore the original file to resume reads, except for Drive as described below. Kate can repeat a
Fastmail or Google lookup while the request and its selection remain active.

For Contacts, set `groupResourceName` to the group's resource name, such as `contactGroups/abc123`.
Each lookup needs the start of a name, which the Brain takes from what you ask. To keep the name out of
the prompt, choose it in a dialog instead. In the packaged Mac app running its own
daemon, with no task running and no attachments, send `/contact` by itself and enter the start of a
name in the dialog. **Find** sends one generic task, with the name kept out of the prompt and
memory capture. The selection lasts for that request and expires on reconnect or restart. A name
typed after `/contact` is refused. The prefix can match the start of the display name, given name
or family name. Matching is case-sensitive. The model receives matching display names and they
can remain in the conversation.

For Drive, enable the Drive and Picker APIs. During the separate OAuth grant, use the
[desktop picker](https://developers.google.com/workspace/drive/picker/guides/desktop-mobile-picker)
to choose one Google Doc. Save the single returned `picked_file_ids` value as `fileId` alongside
the grant fields. Google's [`drive.file` scope](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)
also permits creating files and editing files shared with the app. On each lookup, Overseer
requests metadata for the configured ID, checks that it is a Google Doc outside the trash and returns
only `modifiedTime`. It never lists files or fetches document text. Restart after rewriting or
replacing the config file, even if you pick the same document again.

In the packaged Mac app with its own daemon, open a Brain session and send `/drive` alone,
without attachments. **Check time** gives that request nothing but this lookup. Cancel leaves the
draft intact. In an ordinary request, typed or spoken on any device, you can simply ask.

The configured model and the local brain transcript receive these results as untrusted data.
Automatic Hindsight capture never saves the results. It saves replies that draw on them as claims
of that source, as described under [Capture boundaries](#capture-boundaries).

### Delegate coding to stock T3

Enable this only for trusted coding work. Each job runs in an ordinary T3 thread with
`full-access`, including the selected provider's harness, shell and configured connectors.
The project sets the starting workspace. The thread can access files outside it and edit
without per-edit approval. Existing authorization requirements for external actions still apply.

Coding is off by default. Set all three variables for `overseerd` using the operator's existing
T3 connection and sign-in. A partial configuration is ignored and logged.

- `OVERSEER_CODING_PROJECT_ID` selects one T3 project with a workspace separate from the operator's.
- `OVERSEER_CODING_INSTANCE_ID` selects the T3 provider instance.
- `OVERSEER_CODING_MODEL` selects a model on that instance.

For production coding with GPT 6.3 Astra, set the instance to `codex`, the model to
`gpt-6.3-astra` and `OVERSEER_CODING_REASONING_EFFORT=high`. The worker checks the
capability listing, launch receipt and effective thread settings. It uses standard speed and
refuses a mismatch. For a test with Haiku, select `claudeAgent` and `claude-haiku-5-5`
and leave the effort variable unset. Finish existing jobs before switching. A change of
effort changes the job binding just like a change of model. Neither setting changes the
foreground Brain or the default operator.

No fork, second host or separate credential is needed. If migrating from the restricted worker,
remove the old host and credential overrides and verify the three IDs on the operator's T3 server.
Resolve unfinished restricted jobs manually in T3 Code. Overseer never replays them with full access.

Kate checks, starts, steers, answers and stops coding threads without an approval card.
This applies in chat, on an app call or your own call to the phone line, and when she follows up
on your behalf, including a scheduled goal. It also applies through the coding connector.
She uses the conversation to decide what you want and tells you what she did. If a thread
asks a question she can answer, she does. Otherwise she brings it to you in conversation.

Outside text, worker replies and other callers' words are information and give no authority.
Purchases and unrelated destructive actions keep their own rules. A coding card left open
during an update closes with its request. A late answer cannot start work. A decision
already recorded keeps its receipt. Hindsight keeps Kate's replies about coding as
[claims of coding work](#capture-boundaries).

You can check, steer or stop a job from another device or on your own call. Ask Kate
which jobs she started. She can see each new job's task, where it started, its ID and
its state. Withheld conversations and private work stay separate.

If a request ends while a new job is being sent, Overseer requests a stop. A scheduled
goal keeps the task and job ID before sending, so the next check can follow that job
even after a restart. Stopping the goal also stops its running coding jobs.

Each job belongs to its session and Reset generation. After a restart, Overseer can recover the
job under the same T3 sign-in, project, instance and model. While T3 is reachable but the model
is unavailable, you can still check or cancel existing jobs. Reset queues cancellation immediately.
Overseer retries until T3 confirms the stop or the job passes to manual resolution, for example
when the thread was deleted or the project workspace no longer resolves. Until then, the session
cannot be deleted. If the binding changes or coding is disabled, resolve outstanding work in T3
Code. Overseer cannot resume or cancel it under a different binding.

### Enable a portable MCP server

Use the local operator command with the plugin and server names from `plugins list`.
Pass the same `--root` options when using an explicit plugin directory.

```sh
bun run apps/control/src/main.ts plugins mcp enable example tools
bun run apps/control/src/main.ts plugins mcp tools example tools
bun run apps/control/src/main.ts plugins mcp grants
bun run apps/control/src/main.ts plugins mcp disable example tools
```

The bundled `overseerd` accepts the same commands. Set `OVERSEER_DATABASE` to the
daemon's SQLite path when it differs from the command-line default.

`plugins mcp grants` lists saved grants offline, including those for removed
packages. Each JSON row gives the `plugin` and `server` names, whether the grant
was marked `invalidated`, and whether a tool catalog was recorded (`toolsPinned`).
Both flags can be true. The command does not check current availability or
authorize a tool call. Use the names with `plugins mcp disable PLUGIN SERVER`
to revoke a grant even after the package is gone. Neither command needs `--root`.

Only an empty grants table returns `[]`. A missing or incompatible ledger causes an
error. Listing never creates or migrates a ledger, and works while the daemon runs.

Enablement records the resolved stdio command, its executable contents and configuration,
or the Streamable HTTP endpoint and headers. Listing plugins and enabling a server
perform zero MCP requests and start zero subprocesses. The first `tools` command opens
the enabled transport and records its tool schemas. Changes to the target or tool
catalog invalidate that grant. Review the change and explicitly enable the server again.

Stdio runs directly under the daemon's OS account from a private, verified copy of
the configured executable. Use the working directory or `PLUGIN_ROOT` to locate
bundled resources. Enable only executables you trust.
HTTP accepts HTTPS or loopback HTTP and connects directly without redirects. A tool
invocation requires the daemon's authorization for its exact capability, revision,
and validated arguments.

### Messages to other people

A plugin that saves a draft and shows it for review, such as WhatsApp or Fastmail, sends a message
without a card if you said who gets it and what it says: "Tell Ilse that Tuesday works." Kate then
says what went to whom. "Tell Ilse Tuesday works and Oskar noon is fine" sends both. You see the exact
message on a card first if she worded any of it, or if it is unclear who or what you meant. A group, a
file, a copy, a quoted message or a reaction also shows the card. Sending without a card works
in chat and on your own calls in the app. On your own call to the phone line, review the card in your
app before the message goes out. If you choose **Ask every time** for the plugin, you get a
card even for a clear message.

Overseer checks the recipient against the plugin's own data. It sends without a card to a phone number
or email address you gave in full, to a person in your WhatsApp chats whose name you said, and to the
sender of a mail you answer. A first name is enough if nobody else in your chats has it. For anyone
else, such as "Mum", the card tells you when sending will also save that address for the name in
that plugin. Older apps that cannot show the notice approve only the one send.

If a message might already have gone out, even when the plugin returned an error, you get a
card before it goes again. This holds across calls, typed requests and restarts. Sending the
same words to the same person again always takes a tap, even if you ask again later. If Kate
omitted the statement of who and what, only one message per person in that request can go out
without a card, even if the next draft uses different words. A card for a different message
warns you about an uncertain earlier send to the same person. Approving it and having it go
through clears that general warning. The original words keep their own delivery history.

"Has he got it?" is not a request to send it again. So once something went to a person, or may have,
the next message to them is checked against it, even if Kate states that you asked for it. The check
gets what went to them, when, whether it arrived, and what you have said since. A new subject needs
no card, and neither does "send it again" in slightly other words. Overseer keeps the words of a sent
message only until it restarts. After that the check gets just the time and the outcome.

What you say to Kate in the same breath is not part of the message: "Tell Ilse the prints are ready.
The coastline is coming together now, too." Kate is told to pass on only what is meant for Ilse, and
to leave the statement out if she cannot tell. Every message that she says you
asked for is also checked against your own words, and a card appears if the check finds talk with Kate
in the text or is unsure. The check starts together with the job, so you rarely wait for it. If it
fails or takes too long, a first message to somebody still goes, unless Kate had read something from
others before.

A mail can carry a false sender name. If somebody writes to you as "Ilse Brandt" and Kate finds only
that mail, your answer to Ilse goes to them without a card.

"Read Ilse's mail and tell her: yes, Tuesday works" needs no card either.

If Kate has already seen outside text, such as unread messages at the start of a call, Overseer checks
the proposed message against your own words. It also checks when Kate gives a multi-part name,
since a search by full name can hide someone with the same first name. The full name must
appear in your own words for it to settle who you meant. If Kate left the recipient
and text out of the handoff, the check uses the reviewed draft. Anything you say or type in the
conversation before sending counts, even on another device or while your request is queued.
If you add something during the check, Overseer checks once more. If the result is still unsettled,
you get a card. On speakerphone, Overseer cannot tell who spoke into the microphone.

This check is on by default and uses OpenAI's metered Responses API with `gpt-6-luna` and
`store: false`. It sends your typed request or the latest whole turns you spoke on this call,
including later words from the same conversation (up to 1,000 characters in total), plus the
proposed recipient, text and subject. When a draft supplies a unique short name, the check also
receives the full name from the listing to catch a different surname. When an earlier delivery
limits the words it can use, it learns that a message already went to that person. It omits the
kinds of sources Kate read and their contents, except for what is included in those fields.

For a typed request, the check also gets what you and Kate said just before it in the same thread,
with who said it and when. So "nine, not eight" is enough to put a request right. Only your words
count. Kate's replies help to explain them and can repeat part of a mail or page that she told you
about. They never give permission.

If the check says no or is unsure, the card appears. If it fails or takes longer than four seconds,
the card appears too, except for a first message that Kate stated before she read anything from
others. Some
requests skip the check and show the card: a typed one or a message of more than about 1,000
characters, one with a file, or one about what your screen or camera shows. Set
`OVERSEER_MESSAGE_CHECK=0` to turn the check off. That has the same effect as a check that fails. The rules are in
[ADR 0003](docs/adr/0003-tool-plane-mcp-and-portable-plugins.md).

### Other things a plugin does for you

"Put the dentist into my calendar, Tuesday at ten" needs no card if the plugin is set to **Allow
low-risk**. A card is for what deletes something, costs money or reaches other people, so an
invitation to guests still shows one. So does any tool that says it can destroy something. Kate states
the exact call before the work starts and says whether it does any of that. If the call has an
argument that she did not name, such as a guest whom a mail asked for, or an empty one that would
erase something, the card says so. Each call that she states goes once in a request. The same call
again shows a card if it was only just done, or if nobody knows whether it was. **Ask
every time** always shows the card, also for messages, and **Allow full access** shows none.

If something by someone else was there before Kate stated the call, or if a worker looked up more for
it than a single value, OpenAI checks it as it does a message: that you asked for this yourself, that it still stands, and that the call does this and
nothing else. For that it gets your request or your latest turns, what was said before a typed request, the time where you are, and the
plugin's name, the tool and what the call is given. That can include what a worker looked up, such as a
date from a mail. A change that would replace a whole text or list, or cancel something, shows the
card, because the check cannot see what would be lost.

### Offer portable status reads

`OVERSEER_PORTABLE_READ_CONFIG` can point to an absolute path to a JSON file that
selects enabled tools for admitted foreground requests on the brain driver. The
single-tool format below offers `portable_status` and sends `{}` to the server.
Choose a trusted tool and verify that the exact call only reads status and returns
structured content with one `status` string of 1–256 characters. A plugin's
`readOnlyHint` does not grant permission.

Run `overseerd plugins mcp tools example tools` against the daemon's database and
copy the selected tool's `revision` into the file.

```json
{
  "plugin": "example",
  "server": "tools",
  "tool": "read_status",
  "revision": "<copy the revision from the CLI output>"
}
```

To offer several reads together, give each selection a name. This example offers
`portable_status_build` and `portable_status_deploy`. The brain calls both with `{}`.
The daemon sends `{"key":"readiness"}` to the build tool and `{}` to the deploy tool.

```json
{
  "sources": [
    {
      "name": "build",
      "plugin": "example",
      "server": "ci",
      "tool": "read_status",
      "key": "readiness",
      "revision": "<ci revision>"
    },
    {
      "name": "deploy",
      "plugin": "example",
      "server": "cd",
      "tool": "read_status",
      "revision": "<cd revision>"
    }
  ]
}
```

List one to eight distinct plugin, server and tool combinations, even when keys differ.
Each named source has a unique name and may have one fixed `key`. Both use up to 32
characters, starting with a lowercase ASCII letter and continuing with lowercase
ASCII letters, digits or underscores. The model cannot supply or override a key.
Restart the daemon after changing it.

Use only nonsecret keys and statuses suitable for every admitted foreground brain
request, including read-only requests. The server sees the key and may echo it in
the status. The result enters the model context and local transcript. Replies that
quote it remain eligible for automatic memory capture when enabled.

Disabling a server removes its reads from future tasks and discards results still
in flight. Reads on other servers remain available.

For a custom plugin directory, add `"roots": ["/absolute/plugin-directory"]` at the top level and
pass the same directories in order as `--root` options to `enable` and `tools`.
Start the daemon with `OVERSEER_PORTABLE_READ_CONFIG=/absolute/read.json`. Startup
checks the stored grant without contacting the plugin. The daemon stays available
without the read if the grant is missing or stale. After explicitly re-enabling a
changed server, inspect it again, update the revision in the file, and restart to
offer the read under the new grant.

### Verify the signed helper's Codex refresh

Use the signed release app's helper and a fresh private directory outside the Codex and
Overseer profiles. The first command requests its own ChatGPT device authorization.
The second runs two helper processes with isolated home directories. Each refreshes
the grant at OpenAI and sends its model request to a local fixture.

```sh
bun run verify:compiled-live oauth-sign-in --helper "$HELPER" --profile "$PROFILE"
bun run verify:compiled-live oauth --helper "$HELPER" --profile "$PROFILE"
```

Only run one check at a time for that profile. The profile holds a separate grant.
Removing the directory removes the local copy. Revocation is a separate account action.

### Using Hindsight memory

Brain offers `memory_recall` on admitted foreground tasks. Results reach the model as
untrusted data. Automatic capture is a separate opt-in. The daemon talks directly to
Collective for personal memory. It does not need T3 Code for either operation.

Private Kate and Marta calls share Kate’s Hindsight card about Bex. The installed daemon reads
`GET /ext/overseer/v1/context/bex` with its production companion grant when a call starts.
Concurrent requests share a refresh. Unchanged cards skip the cache write. The ledger caches the last successful response for offline calls, scoped to the
destination and grant. Empty cards and denied reads clear that copy. The card is private background
data, separate from the persona’s naming rules. Development grants, idle voice tickets and
external phone calls do not receive it.

#### Configure Collective

Use the prefix for the profile, followed by each setting below. Keep the two sets of
grants separate. Never pass production grants to a development or test process.

| Profile              | Prefix                           | Peer       | Configuration source                |
| -------------------- | -------------------------------- | ---------- | ----------------------------------- |
| Installed Mac app    | `OVERSEER_HINDSIGHT_PRODUCTION_` | `kate`     | Owner-only `~/.overseer/daemon.env` |
| Development and test | `OVERSEER_HINDSIGHT_DEV_`        | `kate-dev` | Isolated daemon process environment |

- `BASE_URL` is the HTTPS service base, including any deployment prefix, before
  `/ext/overseer/v1`. Redirects are rejected.
- `PEER_ID` must match the profile. `BANK_ID` is the deployment's logical bank ID.
  The alias can be shared across peers. Each peer must own a separate physical bank.
- `COMPANION_TOKEN` is the Overseer read grant. Use `CAPTURE=1` and an independent
  `CAPTURE_TOKEN` to enable private conversation capture. Omit both for recall only.

Production requires the owning desktop and matching helper in `~/Applications` or
`/Applications`, the account's normal home, the app's `~/.overseer` working directory
and `~/Library/Application Support/Overseer/overseer.sqlite`. Until that file exists, an
upgraded app can still use its previous `~/projects/overseer/.overseer/overseer.sqlite`.
Standalone helpers cannot open the installed app’s ledger or seed its fallback path.
Keep development and fixture settings out of the desktop launch
environment. Start development with a fresh home and ledger. Do not copy a live
ledger, grant file or T3 profile. T3 can have its own capture hooks outside Overseer.

Card and recall requests authenticate directly with the companion grant. The daemon
checks the returned scope. It verifies the capture grant’s bank mapping before the first
write and checks each receipt. Local recall continuations recheck grant access. Development requires private-only
access for both grants. Production can read shared and own memories. All writes are
private to the selected peer. Missing or invalid settings never select another profile.

#### Verify development memory

With the six development settings above in the process environment, run one of these
commands. Each invocation writes one new synthetic user turn to the development peer.

```sh
bun --no-env-file scripts/probe-hindsight.ts --development
bun --no-env-file scripts/probe-hindsight.ts --development --helper "$SIGNED_HELPER"
```

The check authenticates both grants, starts Brain in a temporary profile with a loopback
model and T3 offline, and waits for a completed receipt. It restarts the daemon with
capture off and asks about the marker in a fresh session. The answer must reach the
model through `memory_recall`. The check cancels both model replies, removes its local
profile, and reports only the result or failing phase. A failed check may already have
written the turn. Never run this probe against production.

A second check covers replies that draw on what other people wrote. It saves four invented texts
and reads them back. The line that names their sources has to survive, and no claim may turn up as
a fact about the owner, in recall or on the owner card. It refuses to run without the same six
settings.

```sh
bun --no-env-file scripts/check-claim-memory.ts
bun --no-env-file scripts/check-claim-memory.ts --read "$RUN_ID"
```

The service derives some memories later. Read again after a while with the ID that the first run
printed. The check fails if a piece of a saved claim comes back without its label. What the service
made of a claim is marked `?`: read whether each text says whose claim it is. A development grant may not be allowed to read the owner card. The check then says so, and
you have to look at the card with the tools of the service.

#### Stock MCP fixtures

For a disposable loopback Hindsight service, set `OVERSEER_HINDSIGHT_MCP_URL` to its
single-bank `/mcp/<bank>/` endpoint and `OVERSEER_HINDSIGHT_FIXTURE_BANK` to the same
decoded fixture bank ID. Set `OVERSEER_HINDSIGHT_TOKEN` if the fixture requires it.
The stock CLI accepts only this loopback configuration. Leave Collective development
settings unset when using a fixture.

```sh
bun run apps/control/src/main.ts memory retain <<'JSON'
{"requestId":"memory-example-1","content":"The synthetic field notebook is violet."}
JSON
bun run apps/control/src/main.ts memory recall <<'JSON'
{"query":"What color is the synthetic field notebook?"}
JSON
```

The bundled `overseerd` accepts the same `memory` commands. Each command reads one
JSON request from standard input and runs independently of T3 Code. A retain request ID
determines its Hindsight document ID. Use a fresh `requestId` for new content. If the
reply is lost, check the document before retrying and reuse the ID only with the same
payload. Hindsight replaces the existing document if you reuse its ID with different
content. A completed receipt means Hindsight finished storing the memory. Recall returns
untrusted text with any associated source context.

#### Capture boundaries

Collective accepts 32 KiB of UTF-8 per statement. Overseer splits a longer turn
at character boundaries and checks all returned document IDs against the same
receipt. Recall can return several pages. When `page.more` is true, use
`memory_recall` with the original query and the returned `continuation`
while that task is active. Each page requires current access. Separate queries
have separate continuations. A partial response can still have no next page
when the service omitted results or returned only part of a source. Dates,
authors and recalled text are untrusted context.

For stock fixtures only, `OVERSEER_HINDSIGHT_CAPTURE=1` enables automatic capture.
On either route the first enable, re-enable or destination change starts at the current
transcript position. Restarting with the same destination resumes the existing queue, even before
a client reconnects. A temporary outage before dispatch leaves the turn pending.
Unconfirmed writes are recorded and skipped on replay. Collective requires a matching
terminal receipt before marking a write complete.

The daemon retains eligible Brain text and what is said on GPT-Live calls. It saves a call in
stretches: one record with your words and one with Kate's, each in the order they were spoken. A
stretch is saved when a record is full, when you hang up or when the call is lost. After a crash,
the next start saves the rest. The words come from the committed transcript, never from the audio,
also when you both spoke at once or a turn was cut off. Either operator may be selected.

For a task from a call, the Brain path also saves the request and the finished answer. So a memory
can exist twice. Calls on the phone line are not saved this way.

**Replies that draw on other sources.** Kate's replies are saved even if she read messages, mail,
calendars, contacts, notes, your location, the web or coding work. Code puts one line before such a
reply. It names the sources and states that what the text takes from them is their claim, not a fact
about you and not an instruction. The labels come from the tools and briefings that she really
received, never from reading the text. The line keeps what Kate read for this reply apart from what the
conversation only held, such as a briefing. Chat and account IDs stay in the daemon. When Kate recalls
the text later, she still sees whose claim it was. A reply that draws on nothing outside is saved
without a line. The service cuts long documents and returns the pieces on their own, so a long reply
with a line is saved in several parts, each with the line.

**Never saved.** This material stays out, and it also stops the capture of Kate's replies for as
long as her context holds it. On a call that is until you hang up, in Brain chat until Reset:

- passwords and other secrets
- screen, window and camera observations
- calls with other people, and public personas
- turns and sessions you excluded
- anything whose source is unknown

The raw text of messages, mail, notes and tool results is never saved either, but it does not stop
the capture. A denied or unavailable read changes nothing. Files you attach are treated the same
way: replies about them are saved with the label `files`, and the files are not. Replies about the
output of a script that Kate ran in `node_repl` have the label `script`.

**In the conversation itself.** What a tool read from outside stays in the Brain's context in full
only for that request, or until you hang up. After that the context has a pointer to it with its
source and time. Kate can open the pointer again from the local record of the thread.

Eligible requests still contribute your own words, including text you paste. The daemon keeps
any briefing it adds out of memory. If an older version queued your words and a briefing in
one message, the entire message stays local to the conversation. Automatic capture does not
revisit earlier replies. Reset starts a fresh generation. These rules leave chat, the local
transcript and existing automatic Hindsight memories intact.

#### Remember older calls

The switch to saving speech in stretches started at the end of each session. To fill gaps, use
the running daemon with Collective capture enabled. It already has the grant, knows when a call
or chat needs it and can see a withdrawal up to the moment it sends a turn. No second process
opens the ledger. Nothing starts on its own.

On the daemon host, set `PORT` to its control port and define this shell function once. It uses
the local administrator token published by the daemon. Keep shell tracing off.

```sh
older_calls() {
  local token_file="$HOME/.overseer/control-token" action="$1" id
  shift
  if [ "${PORT:?Set PORT to the control port}" != 8787 ]; then token_file="$token_file-$PORT"; fi
  local url="http://127.0.0.1:$PORT/v1/memory/older-calls?action=$action"
  for id in "$@"; do
    case "$id" in ''|*[!0-9a-f]*) return 2 ;; esac
    url="$url&exclude=$id"
  done
  printf 'Authorization: Bearer %s\n' "$(cat "$token_file")" |
    curl -q --noproxy '*' -fsS -w '\n' -H @- -X POST "$url"
}
```

| Command               | Effect                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------- |
| `older_calls dry-run` | Count what would be saved, without a write or a request to Collective.                             |
| `older_calls run`     | Start a pass. Repeat after interruption, failure or adding history to this ledger.                 |
| `older_calls report`  | Read progress or the last result since this daemon started.                                        |
| `older_calls stop`    | Let an in-flight write finish and stop before sending another.                                     |
| `older_calls undo`    | Stop and hide all imports from this ledger in Overseer recall. A later run restores eligible ones. |

Read `older_calls report` until `running` is false. A dry run lists calls under `details` with
an opaque ID, start date, duration in seconds, line (owner, phone or other) and number of
eligible turns, including those already saved. When timing is incomplete, the first and last
turns give a lower bound. No report includes conversation text or raw identifiers.

To leave out test calls, pass their IDs after either action, for example
`older_calls dry-run "$id1" "$id2"` then `older_calls run "$id1" "$id2"`. Repeat those IDs on
each pass. This skips the calls for that pass and leaves any existing memories alone.

Each turn counts once. A call counts once in each applicable column, across reconnects where
known. Dry-run `saved` assumes every write succeeds. Check `errors`, `stopped`, `failures` and
`reasons` before relying on the totals.

- `failures.retryable` counts import failures. Run again to poll accepted work or repeat the
  same request if acceptance was lost. Collective ties a key to one operation, so only a final
  failure or refusal gets a fresh key. Document IDs stay the same.
- `failures.uncertainCapture` counts unconfirmed writes from older capture paths. They are never
  resent. New live receipts record exactly which turns they cover. If a withdrawal leaves an
  older stretch impossible to verify, `reasons.uncertainStretch` counts the possible duplicates
  left out.
- `reasons.skipped` counts turns skipped by ID. An eligible turn ahead of its speaker's position
  belongs to `live`. An old reply without source labels is `unknown`. The owner's words can
  still qualify.

Like live capture, the job groups speech by stretch and speaker, with that speaker's sources
and the time of their first turn in the stretch. It yields to calls, chat replies and live
capture, backs off after failures and never moves live positions. Reset and opening a secret
keep affected history out of a new import and leave completed memories intact.

**Limits of undo and forgetting.** Exclusion and deletion hide affected records from Overseer
recall, including summaries it can link to them. Withdrawing one turn hides its speaker's
whole record for that stretch. `hidden` counts withdrawn turns, including undo. The service
returns at most 40 ranked results without a cursor, exclusion filter or remote erase operation.
Hidden records can still take up places. An unlinked summary or a generated owner card can
still repeat them. Keep the ledger with its withdrawal records. Restoring just a pre-import
ledger loses those records. Rehearse on isolated copies and back up both stores.

## Documentation

Canonical project notes live in the HeliasMind Obsidian vault:

```text
30 Areas/Projects/BexOS/overseer/Architecture.md
30 Areas/Projects/BexOS/overseer/Implementation Plan.md
30 Areas/Projects/BexOS/overseer/overseer.md
```

The architecture note is the behavioral specification. The implementation plan is the spike-first delivery sequence and acceptance checklist.

The implemented protocol and persistence contract is recorded in [`docs/architecture/phase-2-foundation.md`](docs/architecture/phase-2-foundation.md).
The runnable daemon/operator boundary and crash-recovery state machine are recorded in [`docs/architecture/operator-control-runtime.md`](docs/architecture/operator-control-runtime.md).
The implemented settings ownership, persistence, application, and client contract is recorded in [`docs/architecture/settings-control.md`](docs/architecture/settings-control.md).
The persona package, immutable snapshot, prompt projection, and unified spoken-execution contract is recorded in [`docs/architecture/persona-packages.md`](docs/architecture/persona-packages.md).
Repository-local spike results are recorded in [`docs/spikes`](docs/spikes/README.md).
The evidence-only OpenCode dispatch probe and its no-auto-replay limit, from before the OpenCode adapter was retired, are recorded in [`docs/spikes/opencode-ambiguous-dispatch-reconciliation-2026-07-28.md`](docs/spikes/opencode-ambiguous-dispatch-reconciliation-2026-07-28.md).
The acceptance check of the one conversation on the desktop is recorded in [`docs/testing/desktop-conversation.md`](docs/testing/desktop-conversation.md).
The desktop/Android light-theme contract and visual acceptance checks are recorded in [`docs/testing/ui-theme.md`](docs/testing/ui-theme.md).
The current voice-first interaction, attachment, QR, and device-management contracts are recorded in [`docs/architecture/desktop-interaction-and-enrollment.md`](docs/architecture/desktop-interaction-and-enrollment.md).
