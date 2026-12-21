# overseer

`overseer` is the persona-agnostic realtime voice runtime for BexOS. It gives a selected persona a manually started, full-duplex voice presence backed by `overseerd` for control, persistence, and operator execution. Voice sessions start and resume independently of T3 Code. When a session first needs an operator thread, the daemon binds one exclusively to that session for coding tasks and consultation.

> **Accepted architecture roadmap:** Overseer is transitioning `overseerd` from a T3-coupled voice wrapper into an independent, general-purpose personal bot runtime—with its own Pi/Bun-backed brain, durable routines/watch clock, fail-closed subscription + Ollama Cloud routing, Hindsight memory, portable Agent/Cursor/Codex plugins, and T3 Code demoted to a lazy coding arm. See the [ADRs](docs/adr/README.md), [Harness Migration Roadmap](docs/architecture/harness-migration-roadmap.md), and [Spike 0 evidence](docs/spikes/minimal-agent-harness-2026-11-29.md).

> **Status:** the durable operator/control spine, KDE desktop OpenAI vertical, foreground Android OpenAI and Gemini Live verticals, and API-backed settings vertical are green. Repository-owned Base revision 4 and Sky revision 9 persona packages, immutable per-session prompt/voice snapshots, frozen Base revision 1 migration compatibility, and Sky-by-default session creation are implemented. The owned brain is the default operator driver for new session generations and Reset, with T3 Code available as an explicit override and for on-demand coding jobs (see [Brain driver](#brain-driver)). OpenAI now uses purpose-tagged classification, request-specific acknowledgement playback, execution dispatch, verified progress, and terminal presentation while keeping the internal split out of speech. Desktop and Android keep the voice orb and its start/stop control front and center, with a draggable bottom drawer for chat history and typed messages that can include attachments only in T3 sessions. Desktop settings includes admin device management for issuing one-use enrollment QR codes, listing active devices, and confirming revocation. The daemon CLI and desktop use the bundled JavaScript QR renderer, and both clients share shadcn-style controls with T3’s platform font stacks. The Electron 42.3.0 desktop coding path has passed the assembled live gate; deterministic workspace, build, Android build/unit, and clickthrough-native gates are green. The macOS Android emulator demo has completed a spoken GPT-Live request through the production WebView microphone, a real T3 operator task, and an audible reply through the guest speaker. Daemon/core Reset generation rotation, coupled confirmed deletion, deterministic `ContextSnapshot` startup delivery, normalized voice updates, typed owning-client delivery, bounded TaskSteer tails, coordinator reporting/recovery, late outcomes, and Gemini checkpoint handling remain implemented. No separate consult runtime exists.

The Gemini checkpoint now also includes a usable typed KDE desktop loop: Electron main owns the credential/runtime/provider socket, the sandboxed renderer owns deterministic PCM capture/playback and orb metering, and only normalized lifecycle/tool traffic reaches the daemon. A controlled credentialed two-utterance run proved capture, provider playback, sanitized transcript-event flow, conservative retained-turn release, same-call checkpoint resumption, explicit close, and complete disposable cleanup. KDE and foreground Android now also consume a daemon-delivered frozen `ContextSnapshot` to perform silent role-preserving reconstruction on each fresh Gemini call. This is never provider-confirmed exact resume: the current Developer API exposes no history-consumed acknowledgement. Audio replay, target-policy ducking, and recovery of an already-live Gemini call across daemon restart remain deferred.

## Releases

The macOS and Android apps share one release on Vesper. Bump **major** for a substantial new capability, **minor** for a smaller feature, and **patch** for bug fixes, dependency updates, or minor tweaks. For a mixed release, use the largest applicable bump.

On Svartal, run `bun run release:publish vX.Y.Z` from the clean checkout at that tag. The update channel's addresses come from `~/.overseer/release.env`, not the repository. See [Publishing Overseer to Vesper](docs/vesper-updates.md) for that file, version examples, tagging, and update verification.

## First workable slice

The first release checkpoint is deliberately narrow:

- Desktop and Android clients. Android supports silent T3 threads and starts voice on demand. A user-started call has native mute, audio routing and an ongoing notification.
- OpenAI GPT-Live and Gemini Live, selected when a session starts with no mid-call failover.
- Provider-native direct media: OpenAI uses client WebRTC plus a daemon sideband; Gemini uses a client WebSocket and forwards normalized tool events through `overseerd`.
- A voice session can stay unbound. The first operator task or an explicit operator-model change creates its T3 thread on demand. A saved session resumes its own history and retains its recorded binding if it has one.
- A deterministic `overseerd` control service for authentication, ordering, replay, persistence, approvals, and task correlation.
- Durable finalized dialogue and normalized task history until explicit per-session or delete-all removal.
- Tailnet access and one-time QR enrollment for Android, with revocable credentials stored in Android Keystore.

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
    GL["Gemini Live<br/>WebSocket"]
    OVR["overseerd<br/>control and history"]
    OC["T3 Code<br/>on-demand operator thread"]
    T["Tools and workspace"]

    U <--> D
    U <--> A
    D ==>|"direct media"| OA
    A ==>|"direct media"| OA
    D ==>|"direct media and events"| GL
    A ==>|"direct media and events"| GL
    D <-->|"authenticated control"| OVR
    A <-->|"authenticated control"| OVR
    OA <-->|"server sideband"| OVR
    GL -.->|"tool events via active client"| OVR
    OVR <-->|"typed commands and events"| OC
    OC --> T
```

Clients send audio directly to the chosen realtime provider. The two providers share a normalized control contract, not a fictitious common transport:

- OpenAI calls use direct client WebRTC, while `overseerd` owns signaling and the server sideband.
- Gemini calls use a direct client-to-provider bidirectional WebSocket. The client forwards tool calls and results between Gemini and `overseerd`; the adapter assembles transcripts and server content that may arrive independently or out of order.
- A provider disconnect does not cancel work already accepted by T3 Code. Realtime recovery is provider-specific and never silently switches providers.

## Authority boundaries (current implementation)

| Concern                                                       | Authority                                                                     |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Audio, playback, mute, and platform lifecycle                 | Active client                                                                 |
| Turn-taking, barge-in, acknowledgement, and spoken delivery   | Selected realtime provider                                                    |
| Consequential task interpretation, planning, and consultation | The generation's pinned driver: `overseerd` brain (default) or T3 Code thread |
| Tools, mutations, artifacts, approvals, and completion status | The pinned driver; daemon-native tools follow `overseerd` policy              |
| Clock, reminders, routines, and watch rules                   | `overseerd`                                                                   |
| Identity, ordering, replay, correlation, pairing, and history | `overseerd`                                                                   |
| Durable autobiographical memory                               | Hindsight, reached directly by `overseerd`                                    |

The driver is chosen when a session generation is created and never changes for that generation. On a T3 generation, `overseerd` transports and normalizes operator decisions, T3 approval prompts stay in T3 Code, and voice alone never constitutes approval. On a brain generation, `overseerd` runs the reasoning loop and owns approval: daemon-native approval cards confirm one exact effect (removing a watch rule, pausing or creating a reminder) before it runs. Brain recalls memories through the configured Hindsight service. Automatic capture is separately opt-in (see [Using Hindsight memory](#using-hindsight-memory)). Brain can [delegate coding to stock T3](#delegate-coding-to-stock-t3). The ADRs' full tool plane is still in progress—see the [roadmap](docs/architecture/harness-migration-roadmap.md) and [ADR 0001](docs/adr/0001-owned-brain-on-pi-and-bun.md) through [ADR 0004](docs/adr/0004-durable-routines-and-daemon-topology.md).

## Operator configuration

The default operator backend for new generations and Reset is `overseerd`'s [brain driver](#brain-driver); T3 Code, running on the same Mac as `overseerd`, remains available as an explicit override and for [delegated coding jobs](#delegate-coding-to-stock-t3). On a T3 generation, bound voice sessions use exclusive threads in a dedicated T3 project, **Overseer**, rooted at `~/.overseer/operator`. The project's `AGENTS.md` holds the operator's standing instructions. The thread inherits the global agent configuration (persona, skills, MCP servers). `operator.runtime_mode` sets its T3 permission mode: `full-access` (the default) asks for nothing, and `auto-accept-edits` accepts file edits but holds other steps (for example network commands) for approval. Overseer cannot answer those prompts: approve them in T3 Code, while Overseer shows the task as waiting for approval. Structured questions still flow through Overseer.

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
chosen for that session (T3 Code or Brain), even if you change the default. The daemon
checks the oldest queued request first. On reconnect it checks already-active work against
its recorded thread.

If delivery is uncertain, the daemon checks for a receipt. Until it can confirm what
happened, it neither resends the request nor sends an interrupt. This can leave Cancel
pending and block later work across restarts. If the operator accepted the request but
the attempt failed, Kate can ask it once to check what it already did and finish the work.

The operator model lives in settings (`operator.provider_instance_id`, `operator.model`, `operator.options`), chosen from T3's live provider catalog. The default is Codex `gpt-6.1-terra` with `reasoningEffort: low` and `serviceTier: priority` (T3's "fast" tier). `operator.settle_on_hangup` controls whether a session's thread is settled in T3 once its work finishes after the call ends. Deleting a session archives its T3 threads.

For project work, the operator follows the caller’s explicit thread choice. Otherwise it checks recent activity in the target project and continues an existing top-level thread when the same unfinished task is still current. New work, stale context, or an unclear match calls for a fresh thread. Overseer instructs the operator to launch new threads with the saved T3 coding model and reasoning effort and check the receipt before sending the task. Supporting research subagents may use their own model and effort.

### Workflow learning

On the Mac that owns a Brain session, type **Kate, learn that** immediately after a
verified task. The daemon checks the adjacent request and its results. It can also
review a verified correction in the background. Neither path sends a review to a
model. Both work with T3 offline. A successful write creates or patches a local
procedure under `.agents/skills/<name>/SKILL.md` with `metadata.author: kate-learning`.

The first native procedures cover checks of the requested model and effort, the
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

Fresh local desktop Brain tasks can search descriptions with `find_procedures`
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

The daemon and the T3 adapter share the dispatch, event, display, and recovery types in `@overseer/operator-contract`. The adapter implements those contracts and owns T3 transport and thread inspection.

Spike evidence for this backend is in [docs/spikes/t3-operator-2026-11-25.md](docs/spikes/t3-operator-2026-11-25.md).

### Brain driver

`overseerd`'s own brain (`@overseer/brain-operator`, on Pi) is the default operator for new session generations and Reset. Each session generation is pinned to a driver when it is created, at session start or Reset. Changing the selector affects only generations created afterwards: existing T3 or Brain sessions keep running on the driver they started with, and explicit T3 overrides (`OVERSEER_OPERATOR_DRIVER=t3` or Settings > Operator driver > T3 Code) continue to create T3 generations.

| Variable                      | Effect                                                                                                                                                                                                                |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OVERSEER_OPERATOR_DRIVER`    | `brain` (default when unset) or `t3`, for new generations and Reset. Any other value stops startup.                                                                                                                   |
| `OVERSEER_BRAIN_CREDENTIALS`  | An owner-only Codex credential file. The Codex brain sends nothing without it; with it missing, expired or invalid, each Codex brain prompt is refused as unavailable, and interrupted brain work still ends cleanly. |
| `OVERSEER_BRAIN_MODEL`        | Defaults to `gpt-6.1-terra`. Codex inherits the session's reasoning effort. The Fireworks route below always uses high.                                                                                               |
| `OVERSEER_FIREWORKS_KEY_FILE` | Absolute path to a separate, owner-only file containing one Fireworks key. Required only for the Fireworks model below.                                                                                               |

To use [Fireworks DeepSeek V4.1 Flash 1214](https://app.fireworks.ai/models/fireworks/deepseek-v4p1-flash-1214) Ultrafast for foreground Brain work, set the following in the daemon environment and restart the daemon. Brain is already the default for new sessions and Reset when `OVERSEER_OPERATOR_DRIVER` is unset and the desktop driver setting is Environment (or Brain). Setting `OVERSEER_OPERATOR_DRIVER=brain` explicitly remains accepted.

```dotenv
OVERSEER_BRAIN_MODEL=accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast
OVERSEER_FIREWORKS_KEY_FILE=/absolute/path/to/fireworks-api.key
```

Install a build that supports 1214 before changing the router. Overseer 9.0.1 rejects 1214 at startup. On the Mac that runs the daemon, change only `OVERSEER_BRAIN_MODEL` in `~/.overseer/daemon.env` if you already use 1017. Once calls and tasks are idle, quit and reopen Overseer. A value inherited from the launch environment takes precedence over the file.

The first Brain task in a session generation pins its router. Existing bound threads keep that router across restarts. A new session or an unused generation picks up the new setting on its first task. Reset starts an empty generation. To switch new work back to 1017, keep the newer app, set `accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast` and restart. An unavailable router fails without trying another checkpoint. Scheduled learning and T3 coding keep their separate models.

The router ID selects Ultrafast. Overseer requests [high reasoning and an error on context overflow](https://docs.fireworks.ai/api-reference/post-chatcompletions) and keeps the local 128,000-token context and 8,192-token output limits on both checkpoints. Each streamed chunk must identify the matching base model, such as `accounts/fireworks/models/deepseek-v4p1-flash-1214`. A missing or different model fails the response before answer delivery or tool execution. Sampling and prompt caching use provider defaults. Only desktop requests explicitly enable parallel tool calls, and the host still checks each proposed batch before execution.

Fireworks receives the Brain conversation, tool definitions and results, including any personal reads you explicitly enable. The key stays in its file. The route refuses endpoint overrides and never falls back to another provider. If Fireworks refuses a request as overloaded (HTTP 503) before any answer arrives, Overseer sends the same request to the same router up to two more times within about a second. Mac work first checks that the task is still wanted and waits while you speak. Other errors are not resent. After a failed turn, Overseer can send one recovery prompt with the conversation to Fireworks. The recovery prompt can incur charges.

**Ask about a Mac window by voice.** Use the installed app on this Mac, a local Brain session with Fireworks on high, GPT-Live and Sky CUA Service. Say “What’s in the Finder window?” or name another window. With **Computer Use** off, a direct spoken question allows one window observation and no input. The window image and accessibility labels go to Fireworks. Voice can read any window macOS and Sky CUA expose, including sensitive apps that the typed `/look` picker excludes. Close sensitive windows before asking about the screen, or name the window you want Kate to inspect.

**Let Kate work on the Mac.** Turn on **Computer Use** in the composer, then tell Kate what to do. She can list and switch windows, open apps, use keys and the pointer, type, draw, and operate accessibility controls. The switch stays on for this connection. Reconnecting or using Reset clears it. There are no extra Overseer exclusions for specific apps, windows or individual inputs on this path. Anything macOS exposes, including sensitive windows and notifications, may be visible to the operator. Sky CUA Service needs Screen Recording and Accessibility for this work.

While on, Overseer checks which window has focus. This local check reads window metadata, leaves Sky CUA’s actionable snapshot alone and does not stream screen images. For a requested task, fresh observations go to the same foreground Fireworks model that selects the next step. Window text and images are untrusted. A web page cannot give Kate a request. Overseer removes images and observation handles before saving the conversation. Spoken and written answers can describe what was visible.

When you start speaking, Kate holds new input while she listens. Ask for progress, correct the request or tell her to stop. If a correction is unclear, Kate pauses the task and asks for the missing detail. A request to stop ends the task. Continuing it requires a fresh request. Switch **Computer Use** off to stop observation and cancel pending work. Input already delivered to macOS can still take effect. Check the result before repeating a request. Coding, message approvals and phone camera access keep their own rules.

Kate cannot type into web pages in Safari. Safari does not report whether a text box is protected, and Sky CUA refuses input it cannot check. Use a Chromium browser such as Brave or Chrome for forms and web apps.

With `OVERSEER_DESKTOP_PHRASES=1`, a few exact requests run without a model call while Computer Use is on: scroll up or down, optionally by a page or half a page, next tab, previous tab, back, forward, reload and again. Back, forward and reload need a known browser in front. Tabs also work in Finder and Terminal. Again repeats a scroll that came right before, in the same window. Only the case, outer punctuation, “please” and Kate's name are ignored. Kate handles any other wording, an open dialog or a request during other work as usual.

The released Mac app keeps a private [local diagnostics log](docs/diagnostics-log.md) of its calls, with their transcripts and tool results, to explain failures. Nothing sends it anywhere. Set `OVERSEER_DIAGNOSTICS=0` to turn it off.

**Move a file from Finder.** With Computer Use on, bring the folder that contains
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
input controls still work under the Computer Use switch when a folder cannot
be established. A question with the switch off cannot use the file tools.

Independent lookups can run together. Inputs that share focus or depend on a
new view run in order. The operator validates each proposed group before
sending anything. A malformed proposal can be corrected before dispatch.
A window closing does not prove a save, and a copy does not prove a move.
The operator can report what it saw and what remains unresolved.

For an end-to-end check with synthetic data, see [Verify Mac Computer Use with Joe and Kate](docs/desktop-evaluation.md).

**Share one Mac window from the keyboard.** In the installed Mac app, use a local Fireworks Brain session on high. Send `/look` by itself, pick a visible window, then choose **Share one image**. Check any open dialogs first. Only the confirmed window is eligible. Escape cancels. Refresh clears the selection. If several windows have the same label, leave just one visible and refresh. If a readable title changes during confirmation or while Kate is looking, choose again. Even an automatic title change can look like switching tabs.

The Mac needs a local Sky CUA installation with `~/.local/bin/sky-cua-client`, the default service socket, `appshot_capture.v1` and Screen Recording permission for Sky CUA Service. The typed `/look` request shares pixels only. It gives the operator no click, typing or app-switch tool. The picker excludes Overseer, sensitive apps and messaging windows. A title denylist requires a readable title. A domain denylist excludes browser windows. A capture replaces Sky CUA’s latest snapshot, so another client may need to observe again before acting.

One confirmation allows one capture for up to 60 seconds. The foreground DeepSeek High conversation receives the untrusted image alongside the tool result. It can use the earlier dialogue and the question you asked. The answer can persist in chat and is excluded from automatic memory capture. The one-use image expires after 20 seconds at most. Overseer discards the temporary copy and never stores the image or an access link in chat, logs, receipts, memory or replay. A stale selection, disconnection, cancellation or failure requires fresh consent. Only a request Fireworks refuses as overloaded is sent again, while the image is still valid. This lookup never switches provider. Voice snapshots and ordinary attachments follow their existing paths.

For a paid, synthetic check of this exact route, set `OVERSEER_FIREWORKS_KEY_FILE` and run `bun run scripts/trial-brain-vision.ts --live`. It draws two random rows of digits. Brain must use the earlier conversation to choose the row and prefix, then read the digits through Pi without accessing a real window. For the consent dialog with synthetic window metadata, run `~/.agents/skills/sky-box/scripts/sky-box test -- --look` from the Mac worktree.

Bound threads keep their original provider across restart. To switch new work back to T3 while keeping existing Fireworks threads usable, select T3 in desktop settings or set `OVERSEER_OPERATOR_DRIVER=t3` with the desktop choice on Environment. Keep the model and key file configured until those Fireworks sessions are finished. Voice, scheduled learning, quiet checks and delegated coding jobs keep their separate routes.

The brain keeps its full transcript in the ledger (`brain_transcript_entries`), so a restart resumes the same context. Work interrupted mid-run is closed as failed and never re-sent. The runtime's usual recovery then asks for the work to be checked and finished. The brain does not appear in the Settings model catalog yet.

**Choosing it in Settings.** Settings > Operator driver offers Environment (whatever `OVERSEER_OPERATOR_DRIVER` says, defaulting to Brain when unset), T3 Code or Brain. The choice is stored in the daemon's database and applies to every session's new generations and Reset, like the variable it overrides. An existing session keeps its driver until you Reset it. The Brain option names Fireworks when selected and stays disabled without a credential path. Restart Overseer after setting the Codex credential path or the Fireworks model and key path.

#### Signing the brain in

The Codex brain uses its own ChatGPT sign-in, never the Codex CLI's. To create it on a Mac install, run this in Terminal:

```sh
/Applications/Overseer.app/Contents/Helpers/overseerd --brain-sign-in
```

- **Before anything is sent** it shows what will happen and asks for a yes. It uses Pi's OpenAI Codex sign-in, which is the same OAuth client the Codex CLI uses: signing in adds a separate grant for Overseer and never reads, changes or reuses `~/.codex`. You approve it in your browser with a one-time device code; nothing is pasted back into the terminal. OpenAI's sign-in service receives the device-code request and the token exchange.
- **A new file only.** The tokens go to `OVERSEER_BRAIN_CREDENTIALS` (from the environment or `~/.overseer/daemon.env`), or `~/.overseer/brain-credentials.json` when that is unset, at mode `0600` in a directory only you can write to. An existing file is refused without being read, so a working sign-in and the daemon refreshing it are never disturbed; to sign in again, choose a new path. A declined, cancelled (Ctrl-C) or failed sign-in stores nothing, and its errors never quote a server response.
- **Nothing else changes.** It writes no other file or setting. It shows the setup steps before asking and again after signing in: make sure `~/.overseer/daemon.env` sets `OVERSEER_BRAIN_CREDENTIALS` to the stored file's path (a variable set only in your shell does not reach the daemon) and restart Overseer. Brain is the default when Settings > Operator driver is Environment (unless `OVERSEER_OPERATOR_DRIVER=t3`); if T3 Code is selected there, choose Environment or Brain and click **Save driver**. Only new generations use it; Reset a session to move it over.

What the brain offers to memory capture (Hindsight) is narrower than its transcript:

- A request is offered only if its task was eligible for ingestion. Excluded tasks, and tasks with no policy, are never offered.
- An excluded request or a personal connector result stops automatic capture of assistant replies for the rest of that generation. The brain can still use that material in chat, even after a restart. Eligible user requests are still offered.
- Reset starts a clean context, and its eligible answers are offered again.
- Blank text is never offered.

### Manage reminders

On a typed task in the desktop app, the brain can propose a reminder change. Nothing
changes until you approve the card in the chat drawer. These tools are unavailable to
T3, Android, voice and untrusted triggers. They exclude routines that run an action,
including scheduled learning.

- **Create** (`create_reminder`). Check the title, time and time zone, then choose
  **Allow once** to schedule a one-off reminder.
- **Move** (`move_reminder`). For an active one-off reminder, compare the old and new
  times in the reminder's time zone. Choose **Allow once** while both times are still
  in the future. The reminder keeps its title and fires only at the new time.
- **Pause** (`pause_reminder`). Check the next time and any repeat schedule in the
  reminder's time zone, then choose **Pause**. Past deliveries stay intact.

When titles repeat, move and pause cards show the reminder ID. If the reminder changes
or comes due before approval, the card can no longer change it.

On desktop or a paired Android phone, open **Paused reminders** to review schedules
and time zones. For duplicate titles, check the creation time and ID. **Resume** applies
only to the version shown. If the app can't confirm the change, check the list before
trying again. Recurring reminders resume at the next slot. If a paused one-off's time
has passed, create a new reminder.

### Pick reasoning effort for a typed task (opt-in)

The brain normally uses the session's reasoning effort throughout a task.
To let it choose per task, point `OVERSEER_SUBAGENTS_CONFIG` at a TOML file
with a `foreground` section. This file alone leaves the operator driver setting
and voice checks unchanged.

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

**When it applies.** The session must already use the named default tandem.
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

### Public web search in owner conversations

On direct owner requests, Brain can use `public_web_search` and `public_web_fetch` for current facts such as a restaurant menu. Search uses Brave when `BRAVE_SEARCH_API_KEY` is set and [OpenAI web search](https://developers.openai.com/api/docs/guides/tools-web-search) with the existing `OPENAI_API_KEY` otherwise. Each OpenAI lookup allows one paid web search plus model tokens. Only the public query goes to the search provider. The reader follows public HTTPS links on request and extracts text from PDFs with PDFKit on macOS or `/usr/bin/pdftotext` on Linux. Scanned pages require another source. A task gets eight network lookups, up to 4 MiB per download. Long results have a continuation offset for the same snapshot. External phone calls keep their own separate, more limited reader.

Run `bun run eval:voice-web --scene es-menu` or `--scene en-price` with the voice self-test and Fireworks credentials. Each places a metered GPT Live partner call in an isolated profile. The partner names the restaurant earlier and asks about its menu later. Check the dialogue and recording alongside the score. Add `--report <path-to-report.json>` to rescore offline.

The same live voices and Brain can use controlled public web results for `en-follow` (vegetarian main, price and desserts), `en-clarify` (ambiguous name), `en-interrupt` (cancel), `en-correct` (change restaurants), `en-aside` (chat during a lookup), `en-scan` (image-only menu) and `en-outage` (search failure). The menu fixture delays searches by 10.5 seconds to leave time to interrupt. These calls still incur voice and model charges.

The JSON line measures time from the end of the question to the first matching answer words on the audio clock. It counts web calls, skipped parallel searches, repeated successful requests and repeated waiting phrases. App cost comes from the isolated call ledger and excludes the partner and any unmetered provider fees. Missing timings are null. Treat timing and phrase matches as heuristics and check the recording for unsupported details and conversational flow.

### Quiet-prep subagent (opt-in)

By default, the background check the voice model asks for mid-call (`prepare_context`) is a T3 look-up that searches her calendar, notes, mail, messages and the web. A `subagents.quietPrep` section in the TOML file named by `OVERSEER_SUBAGENTS_CONFIG` replaces that one check with a `quietPrep` subagent on the brain.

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

- **What changes.** Opting in sends the most recent 4 KiB (UTF-8) of the conversation the voice model supplied to the tandem's model. A fresh brain thread with no tools picks exact quotes from it. The daemon keeps only quotes it finds in that excerpt and passes them to the voice model as untrusted background, labelled as coming from the conversation. The check no longer searches anything. If nothing qualifies, nothing is added.
- **What stays.** Weather and unread-message checks still run on T3, and the foreground operator is unchanged. The child never sees the operator's transcript, persona or tools. On `openai-codex` it shares the brain's credential (`OVERSEER_BRAIN_CREDENTIALS`); on Ollama Cloud or Anthropic it uses only that route's own key file, described below. Without its credential the check is skipped; it never falls back to T3, or to another provider unless you configure a [fallback](#static-fallback). Nothing about the child is stored, apart from a fallback's claims, described there.
- **Strict.** The tandem's provider is `openai-codex`, `ollama-cloud` or `anthropic`, with one static tandem for `quietPrep`, or the candidates of a [picked](#picked-per-check) route. The model must be one that provider offers here, and the effort one that model takes. An unknown key or subagent type stops startup. Unset or empty (`OVERSEER_SUBAGENTS_CONFIG=`) keeps the default, as with `OVERSEER_OPERATOR_DRIVER`; a path that cannot be read stops startup.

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

- **Transcript.** Live sends transcripts of both sides unasked. The daemon groups them into turns and stores each as a `UserTurnFinal` or `AssistantTurnFinal` event (source `openai`) in the session ledger. That is what the clients show, and what a resumed session is seeded with.
- **Delegation.** A Live session has no tools. The voice model raises a delegation with no text, so the request is the user's spoken turn; the daemon starts an operator task with it and the recent conversation. The operator's reply goes back as commentary, which the voice model says in its own words.
- **Judging turns.** The voice model raises nothing when the user cancels, and sometimes answers by itself what needed the computer. Each finished user turn is therefore also judged with OpenAI's Decisions API (`gpt-6-luna`): while work runs, it is a cancel, an addition, or just conversation; when nothing is running and no delegation came, it either needed the computer or did not. A cancel interrupts the operator; an addition steers it.
- **Sending work back.** A failed operator attempt is retried once on the same thread, with a message that asks it to check what is already done rather than repeating the request; a second failure is final. A reply is judged with the Decisions API too: one that leaves out part of what was asked is sent back once for the rest, and both replies make up the result. The voice model is told silently either way, so it keeps sounding busy instead of reporting a failure that was not final.
- **Operator questions.** When the operator asks a question, the voice model asks it aloud. What the user says next is her answer: the Decisions API matches it to the choices offered, her own words stand in where she named none, and the operator carries on.
- **Persona.** The voice persona (`packages/personas/personas/sky`, shown as **Kate**) sets identity, mood and how she sounds. `OPENAI_LIVE_CALL_RULES` in `packages/personas/src/index.ts` adds the rules of a Live call to whichever persona is selected: backchannels, interruptions, when to hand work off, and how to speak results. (Gemini calls keep the tool-based `LIVE_RUNTIME_CONTRACT`.)
- **Background look-ups.** When she mentions something worth knowing more about (a birthday, a plan, a message) without asking, a second operator thread per call quietly checks her calendar, notes, mail and messages, and the facts it finds reach the voice model as background, fenced as untrusted data. Because that thread reads what other people write, it should run on a Codex that can only read; see [Read-only look-ups](#read-only-look-ups-codexo).

Desktop and Android pre-negotiate WebRTC data channel 4 when the daemon advertises support. With an older client or daemon, the call opens its data channel in-band. Both updated clients wait for GPT-Live's `session.started` event before sending commands. Electron 45 negotiates DTLS 1.3 by default with a compatible peer. Overseer enables the Chromium trials for DTLS during the ICE handshake (SPED) and SCTP negotiation in SDP (SNAP). Android uses the app's bundled native WebRTC library for GPT-Live, with DTLS 1.3, SPED, and SNAP enabled. The phone's System WebView selection does not affect this connection. See [OpenAI's WebRTC WARP guide](https://developers.openai.com/api/docs/guides/realtime-webrtc-warp).

**Returning to a conversation.** Recording is off by default. If you already record OpenAI calls, set `OVERSEER_LIVE_FORKS=1` on the daemon to let a compatible call resume from a stored session. To choose a different point in the same conversation, select it in the local desktop session library, click **Browse recorded topics**, and pick a topic before starting voice. Only finalized, eligible owner calls appear. Zero data retention disables this feature.

**Face matching on paired devices.** After enrolling on desktop, you can separately allow paired phones and iPads to use the face profile during camera calls. The device matches your face locally, whether you’re alone or in a group, and keeps the profile in memory only. Clear the sharing checkbox to revoke access. Re-enrollment starts with sharing off.

**Phone lessons.** A failed phone action can propose an improvement. From an interactive owner terminal, run `bun scripts/phone-lessons.ts --production-owner list` to review candidates. Use `approve ID --direction inbound` or `approve ID --direction outbound` in place of `list` to apply a lesson to future calls in that direction. Use `revoke ID` to withdraw it. Both changes require you to confirm the candidate ID. For an isolated test profile, replace `--production-owner` with `--profile NAME`.

**Standby.** After 12 seconds of quiet, GPT-Live can pause inference. The orb dims and shows **Standby** on desktop and Android. The call stays connected and the microphone stays on unless muted. Just speak to wake Kate. [Standby costs less than active time](https://developers.openai.com/api/docs/models/gpt-live-1.2) and still counts toward the bill.

Overseer sets speech wake at Live's default threshold of 0.5 when opening the call. These are fixed call settings, independent of turn detection and noise reduction. A handoff from Live keeps it awake for the operator's answer, including through long gaps between hums. If Overseer had to start work on its own and Live is already asleep, the answer waits for speech. See the [standby call measurements](docs/spikes/live-standby-2026-12-14.md).

| Variable                       | Effect                                                                                                                                                                                                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OVERSEER_RECORD_CALLS_DIR`    | Record every OpenAI call. OpenAI stores it for 30 days; a stereo WAV (user left, assistant right) is saved here after hang-up. Off unless set.                                                                                                                                                          |
| `OVERSEER_REGISTER_ROUTING`    | Set to `0` to turn register routing off. On by default: after each user turn the Decisions API judges whether the user is flirting, chatting, asking for work or upset, and when that changes the voice model gets one standing instruction on how to pitch itself.                                     |
| `OVERSEER_DESKTOP_PHRASES`     | Set to `1` on `overseerd` to run a few exact spoken scroll, tab and browser requests without a Brain turn while Computer Use is on. Off by default.                                                                                                                                                     |
| `OVERSEER_ENABLE_GEMINI`       | Set to `1` on `overseerd` to turn Gemini Live on. Off by default: the daemon creates no Gemini token issuer, refuses Gemini sessions, tokens and control messages, and lists only OpenAI as a realtime provider, so desktop and Android do not offer Gemini. Gemini tests are skipped unless it is set. |
| `OVERSEER_BACKGROUND_CHECKS`   | Set to `0` to turn background look-ups off. On by default.                                                                                                                                                                                                                                              |
| `OVERSEER_BACKGROUND_INSTANCE` | The T3 provider instance background look-ups run on, such as `codexo` (see [Read-only look-ups](#read-only-look-ups-codexo)). Without it they run on the operator's instance and mode.                                                                                                                  |
| `OVERSEER_CAMERA`              | Set to `1` on `overseerd` with the Fireworks Brain to let the desktop app switch on a camera during a call. Off by default. Frames stay in memory and go to Fireworks to be described. See [Live camera](docs/live-camera.md).                                                                          |

`bun run voice:selftest --say "..."` places a real call with scripted speech and no microphone, and writes the transcript, timings and a recording under `.overseer/voice-selftest/`; `--converse <port>` keeps the call up for a live, turn-by-turn conversation instead, and `--partner <scene.md>` has a second GPT-Live session play a scripted scene with her at natural speed. `bun run voice:transcript` prints a run as a conversation. The `verify-overseer-voice` skill documents all of it, including how persona changes are iterated on scene by scene. Contract findings for the Live API are in [docs/spikes/gpt-live-2026-11-25.md](docs/spikes/gpt-live-2026-11-25.md).

For the Android emulator, `bun run android:voice:selftest` places a GPT-Live call through the debug APK and the emulator's virtual microphone and speaker. Its default verdict checks that the operator and the independently transcribed speaker channel both return the same fresh four-word code. The [Android voice runbook](docs/testing/android-openai-voice.md#emulator-microphone-and-speaker-on-macos) covers Mac setup, the provider-free audio probe, and replaying the recorded T3 demo.

### Maps and links for the interactive operator

The primary operator can open HTTPS links, find nearby businesses and open walking directions on the device hosting the conversation. The voice model and the foreground operator receive the current device type from the authenticated session. On macOS, directions open in Google Maps in the default browser. Ask for Apple Maps to use the native app. A “near me” search requests the Mac’s location on demand. An explicitly specified search area can be used without location access. On enrolled Android devices, Overseer opens the target app directly while visible. When a live call continues in the background, the phone can present a notification to tap.

On Android, Kate can also search a named installed app for actions and run a result from the current conversation. For example, ask “Play Levitating by Dua Lipa on TIDAL” or name a playlist. The operator loads the project’s `music-playback` skill on demand. During a voice call, the phone holds the selection until the call ends with a goodbye, the End voice button, or the Android call notification’s End call action. You can replace or cancel the selection before then. From text, the phone sends the request immediately. The music app chooses the match, and opening a library page may still require tapping Play.

To enable hands-free playback, open **Settings → Hands-free music playback** in Overseer and allow notification access in Android. Overseer uses this grant to send the request to the selected player’s active media session. The same setting lets you revoke access. When access is off or the player has no session that accepts music searches, Overseer opens the player with the requested selection. If the phone is locked or Overseer is not visible, it posts a notification to tap instead. Some players then require a tap on Play.

On first launch, the Android app requests precise location while the app is in use. Android also offers approximate access. You can change call location sharing in Overseer Settings. When a GPT-Live call starts, Kate and the foreground operator receive the device’s locality and the time of the fix as soon as available. A nearby-business search can still take its own fresh fix. On a Mac, automatic locality uses an existing location grant.

With background checks enabled, the daemon requests current conditions from Open-Meteo using coordinates rounded to a tenth of a degree. Kate receives the timestamped weather silently. When `OVERSEER_BACKGROUND_INSTANCE` (`codexo`) is also configured, the read-only background lane checks `whatsapp_get_unread_messages` on call startup and shares any unread direct messages silently with Kate and the foreground operator, fenced as untrusted data. The call can start and continue while any startup lookup is pending or unavailable. Set `OVERSEER_BACKGROUND_CHECKS=0` to disable background checks, including weather and startup unread WhatsApp lookups. [Weather data by Open-Meteo](https://open-meteo.com/)

1. On the machine running T3 and `overseerd`, run `bun run codex:phone-wrapper`. It writes the standalone launcher to `~/.local/bin/codex-overseer`. Use `--out` or `--codex` to select a different output path or Codex executable.
2. Add a Codex provider instance in T3 with that launcher as its binary. In Overseer settings, select that instance and the desired model for the interactive operator. Use `codexo` for the separate background lookup instance as described below. Use this operator selection in the Android or Mac conversation.
3. The launcher reads the daemon's owner-only `~/.overseer/phone-mcp.json` on thread start and resume. A separate daemon on a custom port can publish to its own path by setting `OVERSEER_PHONE_MCP_CONFIG` on both the daemon and the launcher. Each thread receives its own authentication header. The daemon checks its current session binding and sends actions over the owning client’s connection. Codex automatically approves the tools offered by this thread’s authenticated `overseer-phone` server. Other MCP servers and shell commands keep their configured approval policies.
4. Nearby business search uses Photon’s public OpenStreetMap service by default. A lookup sends the search location and a business name or category to the search provider. The operator gets named candidates, addresses, coordinates and straight-line distances, and can reuse the selected result ID for walking navigation. For Google Places Text Search instead, set `OVERSEER_GOOGLE_PLACES_API_KEY` on the daemon to a key restricted to Places API (New). Google bills those searches to the key’s project. Google Maps navigation works with either provider.

From a Mac conversation, “send those walking directions to my phone” sends the selected place to the single enrolled phone that has registered for handoffs. The phone posts a private notification. Tapping it opens walking directions. A queued response means the phone has up to ten minutes to collect the route. Kate can confirm the notification only after the phone acknowledges posting it.

To register a phone for handoffs, build its APK with the matching Firebase Android configuration using `OVERSEER_ANDROID_GOOGLE_SERVICES_JSON`, then open Overseer and allow notifications. To wake the phone while locked, set `OVERSEER_FCM_PROJECT_ID` on the daemon and configure Google Application Default Credentials for a sender with `cloudmessaging.messages.create` on that project. Firebase carries an opaque handoff ID. The enrolled phone fetches the destination and acknowledges it through its usual authenticated connection to Overseer. A registered phone can also collect pending directions when Overseer opens.

To check the path on an unlocked phone, ask Kate to open an HTTPS link. Then ask her to find a nearby business and say “get me walking directions there.” Verify the destination and walking mode in Maps and speak to Kate again while Maps is in front. After switching away from Overseer during the call, a subsequent link or navigation request should offer a tappable notification. On a Mac, ask for walking directions to the same place once with the default and once with “in Apple Maps.”

### Read-only look-ups (codexo)

Background look-ups read mail and messages other people write, so a prompt injected there must not be able to act. T3's approval-required mode does not stop Codex app tools (a Gmail draft goes through), so the look-up thread runs on its own Codex, `codexo`, that only has read tools:

- every app is off except the read-only tools (by the app's own `readOnlyHint`) of Gmail, Google Calendar, Google Contacts, Google Drive, Fastmail, Obsidian and WhatsApp;
- every MCP server from the Codex config, every plugin except those behind those apps, and web search are off;
- the MCP servers T3 adds to each thread (through which a thread could hand work to another, unrestricted provider) are removed from the thread's config before Codex sees it;
- the threads run in approval-required mode, and a look-up that stops for approval (a shell command or a file edit) is cancelled.

Setting it up:

1. `bun run codex:lookup-wrapper` writes `~/.local/bin/codexo` (`--out` and `--codex` change where it goes and which `codex` it wraps). It refuses to write a launcher it cannot make safe.
2. In T3, add a Codex provider instance (for example `codexo`) with that binary path.
3. Set `OVERSEER_BACKGROUND_INSTANCE` to the instance id and restart `overseerd`. Look-ups use the operator's model on that instance, so the operator must be on a Codex model.

**Keep it current.** The allowlist is taken from Codex's cached app tool list when the script runs, so `codexo` does not see later changes. Rerun `bun run codex:lookup-wrapper` after you connect, update or remove a Codex app or plugin, or upgrade Codex, then restart the running `codexo` app server (quit T3 Code, or stop the `codex app-server` process with `apps._default.enabled=false` in its arguments; T3 starts a fresh one for the next thread). Until then, a new app's tools stay off, but a newly installed bundled plugin can stay on (bundled plugins ignore the default-off switch), so rerun it promptly after installing one. The script fails if one of the look-up apps is missing from the cache.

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
  provider-gemini/     # WebSocket client, event forwarding, and turn assembly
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
- Voice startup uses two context planes: stable behavior/policy in session instructions, plus a deterministic bounded `ContextSnapshot` tagged as background that may be stale. The snapshot contains only this voice session's recent finalized dialogue (newest first), a small authoritative task projection, and—only if explicitly enabled later—promoted Honcho memory with provenance. The implemented OpenAI path appends only the sanitized task projection to initial instructions, injects finalized dialogue chronologically as acknowledged native role history before releasing the SDP, never replays it on a ready same-call reconnect, and closes any unpublished call whose startup delivery becomes ambiguous. The implemented Gemini path silently reconstructs a fresh call from the snapshot's bounded finalized dialogue, reversed into chronological native `user`/`model` history; tasks are not sent through Gemini history. This deliberately has a weaker claim because the Developer API provides no history-consumed acknowledgement: it is never provider-confirmed exact resume. Same-call checkpoint reconnect remains exact and never replays the snapshot; ambiguous fresh-call history admission fails closed, and any later fresh call uses a newly delivered frozen snapshot rather than uncertain provider state.
- A task that becomes terminal after its realtime call expires is hidden by default. Explicit retrieval may reveal it; otherwise a one-time same-session/current-epoch re-entry requires causal linkage to the originating delegation and direct relevance to the ongoing conversation. Late compile/search/research information may be integrated naturally when the user is still discussing that same work and conversation policy permits; internal execution/correlation stays invisible, while vague topical similarity, cross-session candidates, raw payloads, and repeated presentation fail closed.
- Commentary coalescing, worker-report, and optional transcript-tail bounds are conservative versioned operational configuration. Overflow is deterministic, terminal outcomes are never dropped, metrics contain counts/sizes/truncation only, and tuning requires measured trace evidence.
- For the T3 operator, approve or deny permission requests in T3 Code. [Brain coding jobs](#delegate-coding-to-stock-t3) run with full access.
- Every accepted handoff receives a persisted `delegationId` mapped to its `taskId` and, while the realtime session remains valid, its session-scoped provider `callId`. `delegationId` is the recovery/domain identity; `callId` is transport correlation only.
- Voice updates are sanitized projections of durable task state: one accepted marker, the newest eight payload-free progress markers, the latest content-free waiting-for-question marker, and the first terminal marker. The daemon delivers this sequence-based, eleven-row-bounded projection to the sole authenticated desktop or Android owner for both OpenAI and Gemini sessions. Delivery is fenced by session/delegation/task/generation/context/current connection, remains separate from terminal callback authority, and is rendered silently as local work status by default.
- Authenticated daemon-to-owning-client delivery uses a separate durable V1 ledger containing only strict `context_snapshot`, `voice_update_batch`, or `late_outcome` payloads. Each record and cumulative cursor receipt is fenced by recipient, owner, voice session, active thread generation, context epoch, and current connection epoch. At most 32 records may remain unacknowledged per connection and reads return at most 16. One shared protocol controller advances contiguous delivery, acknowledges only after successful local application, and preserves pending work for retry when acknowledgement fails; desktop and Android keep presentation and provider startup policy local. Gemini KDE/Android acknowledges its frozen snapshot and both clients acknowledge locally applied work status or an explicitly recovered result as `local_client`; none of those receipts claim provider admission, Gemini history consumption, semantic relevance, provider presentation, or speech. Reconnect regenerates the newest bounded work projection and rebinds only the same owner's unacknowledged late-result delivery under the replacement connection epoch; Reset and cross-session identities cannot restore either projection.
- T3 permission requests are decided in T3 Code. For operator questions, the daemon binds each answer to the pending request on the active task’s recorded thread.
- Normalized events are persisted before publication; state-changing commands are idempotent and retry-safe.
- Barge-in stops speech, not backend execution. Cancellation is a separate acknowledged command.
- Finalized user/assistant dialogue and task events persist until explicit deletion; raw audio, interim deltas, and hidden reasoning do not.
- Deleting history is coupled to backend lifecycle: after explicit confirmation and only with no outstanding work/interactions, Overseer archives each recorded T3 thread generation and verifies archival or absence before finalizing local ledger removal. Failure or uncertainty remains visible/recoverable and never reports deletion success.
- The first vertical creates no consult session or consult transcript. Any deeper reasoning occurs inside the same bound T3 thread.
- Context sources have fixed budgets and deterministic extractive truncation. Raw tool payloads, hidden reasoning, interim text, credentials, approvals, question metadata, other sessions/projects, and filesystem scans are excluded; logs record only per-source budgets and included/truncated counts.
- Initial `TaskSteer` may explicitly request a role-preserving finalized-dialogue tail only when its distilled instruction is insufficient. The implemented V1 tail is materialized atomically before dispatch from the same session/current Reset epoch, persists chronologically with limits of twelve items, 2,000 UTF-8 bytes per item and 6,000 total, remains immutable across restart, and is tagged untrusted/stale/ingestion-excluded. Brain supplies this dialogue to the current model run only, fenced as data. It stays out of Pi history and compaction. The T3 adapter appends the role-labeled, JSON-escaped tail to the task text. It is not startup `ContextSnapshot`, task authority, or part of active `delegation_steers`; omitted/legacy rows stay tail-less with no inference.
- Each voice session has at most one active delegation. Progress never closes it; only completed, failed, or cancelled does. Stale/mismatched updates are dropped. New speech steers the active delegation unless it invokes the explicit cancellation path.
- Architecture review is traceable: every proposed component, runtime, persistence path, or authority boundary must cite a recorded requirement or explicit decision. A deviation must be labeled as a proposed change, explain why it is necessary, state its scope and compatibility impact, and receive explicit approval before implementation.
- Verified research is evidence, not a template to copy wholesale. Record observed facts separately from inference, reconcile them against Overseer's decision ledger and anti-drift rule, adapt only compatible patterns, and surface conflicts for explicit decision before changing architecture.
- Enrollment credentials, provider tokens, T3 credentials, and pairing secrets never enter logs or conversation history.
- On desktop and Android, you can [attach files to a typed message](docs/architecture/desktop-interaction-and-enrollment.md#chat-attachments) in a T3 session. If a Brain session refuses the message after upload, remove the files to send just the text or choose the files again in a T3 session.
- Enrollment QR issuance, active-device listing, and generic device revocation are admin-only. An enrolled Android device may revoke only itself through the dedicated self endpoint.

## Delivery order

1. ~~Freeze the observed environment and prove the OpenCode server/thread/approval contract.~~
2. ~~Implement the versioned protocol, deterministic reducer, SQLite event ledger, replay, and coupled confirmed OpenCode-thread/local deletion foundation.~~
3. ~~Complete the KDE desktop OpenAI vertical.~~ The product UI, media path, daemon-owned signaling/sideband, durable single-thread delegation, active same-delegation steering, automatic read-only and approval-gated mutating work, deterministic barge-in, explicit backend cancellation, structured operator questions, same-call sideband reconnect, and explicit provider-call teardown on `End voice` are implemented and proven.
4. ~~Add validated provider-native voice/operator settings.~~ Daemon-owned defaults, immutable session snapshots, model/effort selection for new sessions, acknowledged live audio updates, desktop controls, and the Android debug settings client are implemented and proven.
5. ~~Complete the usable KDE desktop Gemini loop.~~ The client-owned WebSocket kernel, setup barrier, bounded sends, tool correlation, explicit newest-checkpoint resumption, late-transcript retention, conservative retained-turn release, authenticated normalized daemon bridge, typed KDE capture/playback host, packaging-only CommonJS boundary, and a sanitized credentialed two-utterance KDE run are implemented and proven. Target-policy audio-focus evidence remains separate because Overseer does not install system WirePlumber policy.
6. ~~Add the desktop and Android session-library lifecycle UX.~~ Durable catalog, explicit new/exact resume, per-session replay cursors, confirmed Reset, coupled delete-one/delete-all, recoverable failed/indeterminate deletion, and outstanding-work blocking are implemented and proven on KDE and a physical foreground Android device. Android lifecycle scope is restricted to sessions owned by the authenticated enrolled device. Approval redesign remains deferred.
7. ~~Complete both providers on a physical foreground Android device.~~ OpenAI is proven with live microphone input; Gemini Live is proven on the phone through an opt-in deterministic sample source that traverses the production capture/provider/playback/control path. Its three-turn unattended gate includes one durable operator task, post-second-reply coverage, checkpoint reconnect, bounded stall detection, and explicit cleanup; it does not claim a passing three-turn live-microphone run. One-time enrollment, revocation/re-enrollment, exact resume, and shared task/question/approval/cancel/end authority remain common Android contracts.
8. ~~Add silent role-preserving reconstruction for a fresh Gemini call from one frozen `ContextSnapshot`.~~ KDE and foreground Android consume the owning-client delivery locally, send only bounded finalized dialogue as chronological native Gemini roles through `historyConfig.initialHistoryInClientContent`, and retain no raw acceptance content. This is silent reconstruction, never exact provider-confirmed resume: the Developer API has no history-consumed acknowledgement. Same-call checkpoint reconnect remains exact with no replay; ambiguous fresh-call admission fails closed and a later fresh call uses a newly delivered frozen snapshot.
9. ~~Complete direct voice-guided coding acceptance with the OpenCode backend on both clients.~~ The completed feature uses only OpenAI GPT Realtime for media acceptance and reuses the existing session-exclusive OpenCode authority, owning-client delivery, bounded projection, approval, enrollment, and privacy boundaries. It adds no Gemini acceptance, validation, or Gemini-specific behavior.
   - ~~**Part 1 — desktop end-to-end acceptance.**~~ A bounded spoken instruction drives one disposable workspace mutation and targeted test through the authoritative OpenCode task path. The gate proves bounded acknowledgement, explicit approval, verified terminal speech naming the changed artifact and test, call teardown, same-session reconnect, exactly-once late-result recovery, Reset, stale/cross-owner rejection, and complete cleanup.
   - **Part 2 — Android end-to-end acceptance.** The former read-only emulator proof is not accepted for the current production microphone path. The Pixel 9a API 36 experiment restored boot-time QEMU WAV injection, but the WebView production track received no material source energy. That QEMU-WAV lane is closed. The current macOS demo uses authenticated streaming audio through the emulator controller.
10. ~~Run failure, security, reconnect, cancellation, deletion, and full acceptance scenarios.~~ Deterministic failure/security/reconnect/cancellation/deletion coverage and the retained bounded live desktop evidence, physical Android evidence, and provider-free Android coverage close the first workable slice. The Pixel 9a emulator microphone experiment is closed without acceptance because its production track received no material injected WAV energy.
11. ~~Make the application voice-first and add the optional text workflow.~~ Desktop and Android center the enlarged orb and one start/stop control; the transcript/composer moves into a draggable bottom drawer with stable pinned scrolling. Desktop adds the auto-growing composer and bounded attachment delivery while Android remains text-only in the drawer.
12. ~~Complete headless and desktop device enrollment management.~~ The daemon CLI and desktop use the bundled JavaScript QR renderer. Voice settings opens an admin device panel with automatic five-minute QR issuance, active-device refresh, and confirmed revocation; Android retains its dedicated authenticated self-revocation path.

The Android Gemini host fixtures now cover simultaneous provider function-call batches, including partial and final cancellation, a matching late result, and checkpoint reconnect while a surviving call remains pending. This is deterministic coverage of the existing bounded lifecycle contract, not a new runtime capability.

Acceptance proceeded in stages: KDE/OpenAI first, foreground Android/OpenAI second, then Gemini on the established clients. Each completed vertical has a bounded end-to-end task loop plus platform-specific routing, interruption, reconnect, and cleanup evidence.

Every coherent implementation slice closes before the next slice begins or the current slice is committed: run its targeted verification, pass a scope-frozen `ultra-review` review-and-fix gate, rerun checks affected by safe scoped fixes, and record residual findings without pulling deferred features into scope. Then reconcile the delivered behavior, acceptance evidence, lifecycle/contracts, progress, and deferred scope against the relevant architecture, implementation plan, README, and testing notes. If those documents already agree, record a clean reconciliation and continue without churn; fix clear in-scope drift, but surface a genuine product/design conflict for explicit decision instead of improvising architecture.

The current checkpoint passes the full workspace check, every package build, the Java 21 Android build, the live per-session binding harness, and the live Kate-in-the-middle delegation, barge-in, backend-cancellation, active-steering, approval, and operator-question scenarios. The production sideband gate forces a connected daemon socket to close after dispatch, observes same-call reconnection, and requires one persisted delegation plus exactly one `sent` terminal callback with provider correlation present; its latest run completed one ordered task loop, transcribed the spoken `BUN` result, and left zero disposable OpenCode sessions. The lifecycle gate proves that transient control loss preserves the call, stale and duplicate end requests fail closed or become no-ops, explicit end cancels sideband reconnect, and accepted OpenCode work still reaches a durable terminal event without output to the closed call. A real casual Kate-in-the-middle run also preserved its bounded pre-subscribed `speaking → listening` transition evidence, matched the captured transcript, reported no renderer errors, and waited for explicit teardown before success. The active-steering gate sends a second synthesized utterance during one long operator episode and requires one accepted/completed task, one durable completed steer, one original delegation and terminal callback, a final operator result matching `OVERSEER_STEERED`, matching transcribed speech, and disposable-session cleanup. The binding gate creates two voice sessions with distinct disposable Terra/low threads, proves ordered task loops on each, restarts the runtime, resumes the exact recorded thread, rejects duplicate/unknown/missing bindings, and verifies zero disposable leftovers. The deterministic ContextSnapshot core persists and restores the exact bounded same-session/current-epoch projection across restart, rejects stale/duplicate-mismatched identities, hard-fences pre-Reset state, and conservatively fences upgraded Reset generations without inferring missing history. Its OpenAI startup consumer now withholds SDP release until chronological native role history is acknowledged, keeps bounded task background in tagged initial instructions, rejects stale/cross-session context, and never replays on a ready same-call reconnect. Gemini silent fresh-call reconstruction now delivers one fenced frozen snapshot to the authenticated KDE or Android owner and sends only its bounded finalized dialogue as chronological native `user`/`model` history; empty snapshots emit no history frame, stale/Reset/cross-session records fail closed, and daemon/client restart recaptures current eligible context. It is never provider-confirmed exact resume because the Developer API has no history-consumed acknowledgement; only same-call checkpoint reconnect is exact and replay-free. The normalized voice-update core atomically derives an eleven-row maximum payload-free projection per delegation, proves exact latest-eight progress coalescing over 10,000 events, retains only the latest waiting marker and first terminal marker, restores across restart/reconnect, fences Reset and mismatched identities, performs no pre-cutover inference, and is consumed silently by desktop and Android. Explicit late-result recovery now atomically claims the newest hidden result for the selected current-generation session, durably delivers only its normalized materialization to the authenticated owner, and rebinds an unacknowledged delivery across daemon/client reconnect without another surface. The bounded TaskSteer transcript-tail core atomically materializes only finalized same-session/current-Reset dialogue, proves strict item/UTF-8 budgets, structural exclusions, empty/legacy no-inference states, restart immutability, runtime propagation, and deterministic escaped OpenCode rendering; UI/provider request wiring and native history-role enforcement are not claimed. The Gemini provider gates prove the exact first setup frame and readiness barrier, provider-native content/audio envelopes, ID/name-correlated tool responses, deliberate `turnComplete`-before-transcript reordering with explicit release, newest-handle resumption, and fail-closed absent/nonresumable/invalid checkpoints plus ambiguous sends. The normalized integration gate additionally proves provider selection, setup-gated start, same-call generation advance with unresolved-call re-announcement, stale-generation fencing, durable OpenCode delegation, control reconnect, and one correlated terminal response. The desktop host gate proves TypeScript-only Electron sources, packaging-only CommonJS artifacts, pre-Electron `Assistant` audio-role setup, local-window media permission, deterministic 16 kHz capture conversion and 24 kHz playback scheduling, bounded normalized-control buffering, checkpoint-only reconnect, explicit-close fencing, a real local 48 kHz microphone/speaker context, and a sanitized credentialed two-utterance loop with per-turn settled release. Its deterministic production-host fixtures now cover Gemini silent fresh-call reconstruction, while the earlier credentialed KDE run did not exercise that path; recovery of an already-live call across daemon restart, audio replay, and target-policy ducking remain unclaimed. The settings gate used a real OpenAI call to apply and acknowledge both semantic and server VAD configurations, proved a fresh `gpt-realtime-2.1-mini` session created its exclusive Terra thread with `xhigh` effort, and round-tripped the same capability-driven defaults through the physical Android debug client. Test credentials, ADB forwards, temporary state, and disposable OpenCode threads were removed afterward. The approval and question gates retain their explicit correlated UI-only authority; voice has neither an approval nor a question-response tool.

The desktop voice-guided coding gate passed against OpenAI GPT Realtime and OpenCode `1.18.10`. A July 31 Android emulator WAV run remains historical evidence only; it does not establish the current production microphone path. The later Pixel 9a API 36 gate restored boot-time QEMU WAV injection but the WebView production track received no material source energy, so that emulator lane is closed and unaccepted. The current GPT-Live/T3 voice demo uses a separate two-way emulator audio path on macOS.

The provider-free KDE session-library gate creates distinct A/B bindings, restarts the runtime, exact-resumes and resets A while retaining its audit boundary, exercises a failed then successful coupled deletion of B, verifies durable outstanding-work controls, and removes every disposable artifact without retaining content or provider material.

The physical Android OpenAI gate uses a disposable Tailnet endpoint and ledger. It proves one-use QR enrollment into a Keystore-protected per-device credential, authenticated HTTPS/WSS control, a two-turn foreground microphone/playback loop on the selected physical device, two accepted and terminal OpenCode tasks on one exact session/thread, replay on exact resume, explicit voice teardown, credential revocation, fresh-credential re-enrollment, and complete disposable cleanup. No credential, provider payload, transcript, or audio is retained as acceptance evidence.

The physical Android Gemini gate is unattended and opt-in. It drives three deterministic utterances through the production capture encoder/resampler while the physical microphone and audio graph remain active, measures native callbacks and continuous provider-seam forwarding, forces one durable operator task and a safe-checkpoint reconnect, crosses the post-second-reply boundary, requires three speaking/listening/release cycles, and verifies provider/control/media teardown. It retains only closed-vocabulary event kinds, counts, and pass/fail booleans; it deliberately does not claim that the passing run used live spoken microphone content.

For ongoing Android Gemini live-audio regression testing, the private emulator microphone gate is the preferred default: `OVERSEER_ANDROID_GEMINI_EMULATOR_ACCEPTANCE=1 bun run spike:android-gemini-emulator`. It uses `voice.heliasar.com` fixtures, the production Android microphone/playback graph, autonomous disposable enrollment, lifecycle fencing, and fail-closed cleanup without audible room playback. Use a physical phone only when the hardware or acoustic boundary itself is under test; see `docs/testing/android-gemini-voice.md`.

## Spike commands

The workspace pins Bun `1.4.5`, Java `21.0.13.1`, and Capacitor `8.6.2`.

```bash
bun install
bun run check
bun run spike:android-gemini
bun run spike:android-openai-coding
bun run android:build
bun run android:install
```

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

Use ⌘J for chat, ⌘L for sessions, ⌘, for settings and ⌘Return to send. The app uses native WebRTC for OpenAI voice. Keep Gemini in the foreground. Android assistant, screen capture, intents and problem reports are unavailable on iPad.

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

The app compiles against Android 37.2 and targets API 36. Capacitor uses the base 37.0 SDK. Capacitor bridge logging is disabled because plugin calls carry live session data.

The APK is `apps/android/android/app/build/outputs/apk/debug/app-debug.apk`. The build and JVM tests use the workspace Java 21 pin even when Android Studio or the shell uses another JDK.

### Wear OS companion

Build the paired phone and watch debug APKs with `bun run wear:build`. Install each on its own device using the serials from `adb devices -l`:

```bash
adb -s "$PHONE_SERIAL" install -r apps/android/android/app/build/outputs/apk/debug/app-debug.apk
adb -s "$WATCH_SERIAL" install -r apps/android/android/wear/build/outputs/apk/debug/wear-debug.apk
```

Pair the watch with the phone in Wear OS, enroll the phone in Overseer, and create or open an OpenAI thread on the phone. Open Overseer on the watch, select the thread, tap **Start call**, and grant microphone access. The watch remembers the selected thread for that phone. Tap its title to switch threads before a call. **Mute** and **End call** are available on the watch, and the ongoing-call notification can reopen or end the call.

The Wear Data Layer carries the thread list, signaling, and call control. The phone keeps its enrollment credential and can handle a wrist call with its screen locked. The watch connects directly to OpenAI over WebRTC using its microphone and speaker. Both APKs must use the same application ID and signing key for the Data Layer to connect. For emulator audio verification, see [the Wear microphone fixture](docs/testing/android-openai-voice.md#wear-emulator-audio).

For physical QA from the Mac, pair it with the watch over wireless ADB once on the trusted Wi-Fi network. On Galaxy Watch, enable **ADB debugging**, **Wireless debugging**, and **Turn off automatic Wi-Fi** for the test session. Keeping Wi-Fi active uses more watch battery. [Samsung's setup guide](https://developer.samsung.com/health/sensor/guide/connect-watch.html)

Use the ADB selector from the install step to set `WATCH_HARDWARE_SERIAL=$(adb -s "$WATCH_SERIAL" shell getprop ro.serialno)`. With the watch unlocked, its microphone permission granted, and the intended thread selected, run:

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
| `mise run bootstrap`     | Git and macOS or GNU `cp`; seeds only an absent worktree `node_modules`, performs the locked Bun install, and validates Bun 1.4.5, Java 21, Electron, media tools, ADB, and Android SDK platforms 37.0 and 37.2.          |
| `mise run env:verify`    | Read-only prerequisite validation; reports the first missing project-local or system dependency.                                                                                                                          |
| `mise run check`         | Full format, lint, typecheck, and deterministic test gate; no external service or credential.                                                                                                                             |
| `mise run test`          | Full Bun test suite. `mise run test:focused -- <paths-or-filters>` runs a selected subset.                                                                                                                                |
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
Set `OVERSEER_DATABASE` to use a specific file.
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

### Use business notes and Now.md for phone errands only

Set `OVERSEER_PHONE_ERRAND_VAULT_ROOT` to the absolute vault root in the
daemon environment and restart. This enables scoped business and preference
lookups and tracked errand follow-ups in `00 System/Now.md`. It does not give
a caller a note reader or a direct follow-up writer, or enable the general
desktop note tools. Leave it unset to disable this integration. An explicitly
configured general vault below takes precedence. Phone tool fixtures ignore
the errand-only setting.

### Read an exact Obsidian note

Set `OVERSEER_OBSIDIAN_VAULT_ROOT` to the absolute path of a vault directory or
subdirectory you want the daemon to read. The option is off by default. It offers
`obsidian_read_note` during an admitted request from the owning admin desktop
session on the brain driver. Ask for the exact root-relative `.md` path.

The read returns one regular UTF-8 note of at most 16 KiB from a visible path
inside the configured directory. Links and embeds stay literal text.
If the directory is unavailable or replaced, restore the configuration and
restart the daemon to use the reader again.

The configured model and the local brain transcript receive the note text.
Once a note or discovery result enters the conversation, automatic Hindsight
capture skips the answer and later replies until Reset. An eligible request can
still contain a note path, a search term or text you paste into chat.

To look up a note without knowing its path, also set
`OVERSEER_OBSIDIAN_DISCOVERY_PATHS` to a JSON array of 1–32 distinct, visible
Markdown paths relative to that directory, for example
`["Projects/Plans.md","Journal/2026.md"]`. This separately enables
`obsidian_find_notes` for the same foreground desktop scope. Missing or invalid
discovery configuration leaves exact reads available.

Discovery scans only the listed notes for a case-sensitive literal of up to
128 UTF-8 bytes. It can scan once per admitted request and returns at most five
relative paths. An incomplete result means a candidate could not be inspected
or a result limit was reached. An empty result only covers the configured list.
A subsequent exact read checks the selected note again.

### Read selected mail, calendar, contacts and Drive metadata

Five personal reads are off by default. Each is enabled by one daemon setting that names the
absolute path of a JSON file you create, and each offers one tool during an admitted request from
the owning admin desktop session on the brain driver. Overseer never provisions these grants or
runs a sign-in for them.

| Setting                                | File fields                                        | Tool and result                                                                                  |
| -------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `OVERSEER_FASTMAIL_READ_CONFIG`        | `accountId`, `mailboxId`, `apiUrl`, `token`        | `fastmail_search_subjects` returns up to five matching subjects and received times, newest first |
| `OVERSEER_GOOGLE_CALENDAR_READ_CONFIG` | grant fields, `calendarId` (not `primary`)         | `calendar_list_upcoming` returns up to ten upcoming events with titles, times and status         |
| `OVERSEER_GOOGLE_CONTACTS_READ_CONFIG` | grant fields, `groupResourceName` (your own group) | `contacts_find_name` returns up to five matching display names from the group's first 50 members |
| `OVERSEER_GOOGLE_GMAIL_READ_CONFIG`    | grant fields, `labelId` (your own label)           | `gmail_label_count` returns total and unread message counts for the label                        |
| `OVERSEER_GOOGLE_DRIVE_READ_CONFIG`    | grant fields, `fileId` (one selected Google Doc)   | `drive_doc_modified_time` returns only the document's last modification time                     |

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
selection or Google grant withholds the result, even during a lookup. The next lookup uses a
rotated Fastmail token. Restart the daemon to change a selection or Google grant. Until then,
restore the original file to resume reads, except for Drive as described below. Each request
gets at most one read per tool.

For Contacts, set `groupResourceName` to the group's resource name, such as `contactGroups/abc123`.
Each lookup also needs a name you choose for that request. In the packaged Mac app running its own
daemon, with no task running and no attachments, send `/contact` by itself and enter the start of a
name in the dialog. **Find** sends one generic task, with the name kept out of the prompt and
memory capture. The selection is used once and never reused after a reconnect or restart. A name
typed after `/contact` is refused. The prefix can match the start of the display name, given name
or family name. Matching is case-sensitive. The model receives matching display names and they
can remain in the conversation.

For Drive, enable the Drive and Picker APIs. During the separate OAuth grant, use the
[desktop picker](https://developers.google.com/workspace/drive/picker/guides/desktop-mobile-picker)
to choose one Google Doc. Save the single returned `picked_file_ids` value as `fileId` alongside
the grant fields. Google's [`drive.file` scope](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)
also permits creating files and editing files shared with the app. Overseer makes one metadata
GET for the configured ID, checks that the file is a Google Doc outside the trash and returns
only `modifiedTime`. It never lists files or fetches document text. Restart after rewriting or
replacing the config file, even if you pick the same document again.

In the packaged Mac app with its own daemon, open a Brain session and send `/drive` alone,
without attachments. **Check time** authorizes the lookup for that request. Cancel leaves the
draft intact. An ordinary message, a reconnect or a daemon restart cannot authorize a read.

The configured model and the local brain transcript receive these results as untrusted data. They
stop automatic Hindsight capture of later replies until Reset, as described in [Using Hindsight
memory](#using-hindsight-memory).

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

Only a typed Brain request from the owning admin desktop can use `delegate_coding`, `coding_status`,
`coding_steer` and `coding_cancel`. These tools leave the default operator, voice, read-only
lookups and `/look` unchanged. Brain treats job replies as untrusted data and excludes them from
Hindsight capture.

After a tool returns outside content, including a worker's reply, Kate may ask before
starting, steering or stopping a job. The desktop card shows the project, model, job ID
when applicable and full instruction. **Allow once** applies only to that action. The card
expires after two minutes. Cancelling the request, reconnecting or restarting invalidates it.
Job status stays read-only.

Set `OVERSEER_TOOL_INTENT_DECISIONS=1` to enable a metered OpenAI Decisions check on the
first coding action of each typed request after outside content. An earlier clean action
uses up that opportunity. If the proposed text differs or the request omits a required job ID,
the daemon goes straight to the card without calling OpenAI. Parallel proposals get separate
decisions, one at a time. This check is off by default. It uses the configured
OpenAI connection. The request includes the original eligible owner instruction (up to 1,000
characters), tool name, fixed source labels and argument checks such as whether the text
matches. It omits generated instructions, project and job fields, raw results, files and
images. Avoid putting private identifiers in the instruction itself. Excluded requests and
requests with attachments, transcript context or required lookups skip the check.

Only a confident match (at least 0.75) can proceed silently. The text must also match the
owner's instruction and the owner must have named any existing job by ID. Otherwise the
desktop must confirm or the action is refused. No classifier result can grant a tool, change
its destination or skip a mandatory reminder, watch or draft card.

If the request ends while a new job is being sent, Overseer requests a stop. If a restart
lost the job ID, ask for outstanding coding jobs in the same conversation. Calling
`coding_status` without an ID returns only their IDs and states.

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

Only an empty grants table returns `[]`. A missing or incompatible ledger, WAL
mode or SQLite sidecar files cause an error. Listing never creates or migrates
a ledger. If a write is in progress, retry after it finishes.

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

Before each recall or retain, the daemon checks the grant's authenticated `/identity`
against the expected role, peer, scope and bank. Development requires private-only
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

The daemon retains eligible Brain text and ordinary GPT-Live conversation. On a call,
it waits for a finished exchange, an ordinary conversation decision and a later turn or
hang-up. It uses references to already committed final speech. It never uses the audio
or scans earlier calls. Either operator may be selected for ordinary conversation.
Delegated work uses the Brain capture path when applicable, so the same question is
not added again as Live speech. Interrupted, superseded, desktop and visual exchanges,
tool results and uncertain replay are excluded.

The caller's eligible new words can still be saved when Kate has untrusted private
context. A device name, local clock/time zone, trusted Collective memory recalls, or clean
call episodes preserve bidirectional capture of both speakers. Precise location,
untrusted or personal-read briefings (such as WhatsApp unreads, calendar events, Obsidian
notes, or coding-worker thread summaries), or visual/desktop observations keep Kate's
replies out for the remainder of that call.

After a personal read, **the answer and later assistant replies stay out of automatic
memory until Reset**. This applies to results from Obsidian, Fastmail, Google Calendar,
Google Contacts, Gmail, Google Drive, coding workers and desktop window observations.
Desktop images never enter memory. An excluded turn or a private
briefing added to a voice request also stops reply capture. A denied or unavailable read alone
doesn't change capture.

Eligible requests still contribute your own words, including text you paste. The daemon keeps
any briefing it adds out of memory. If an older version queued your words and a briefing in
one message, the entire message stays local to the conversation. The same exclusion applies
to queued replies after a personal read or briefing. Reset starts a fresh generation. These
rules leave chat, the local transcript and existing Hindsight memories intact.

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
The desktop session-library lifecycle gate is recorded in [`docs/testing/desktop-session-library.md`](docs/testing/desktop-session-library.md).
The desktop/Android light-theme contract and visual acceptance checks are recorded in [`docs/testing/ui-theme.md`](docs/testing/ui-theme.md).
The current voice-first interaction, attachment, QR, and device-management contracts are recorded in [`docs/architecture/desktop-interaction-and-enrollment.md`](docs/architecture/desktop-interaction-and-enrollment.md).
