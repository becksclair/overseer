# Overseer Harness Migration Roadmap

This roadmap defines the phased transition of `overseerd` from a T3-coupled voice wrapper into an independent, general-purpose personal bot runtime—while preserving T3 Code as Overseer's coding arm and keeping every stage independently shippable and verifiable.

## Release order

Confirmed on 2026-12-01. ADRs 0001 through 0004 were accepted on 2026-12-01. The stage exit checks below track implementation readiness.

1. Establish deterministic cloud CI, then make voice and control available while T3 is offline. Add the offline startup assertion when the decoupling lands.
2. Ship a local one-shot reminder. The daemon owns the clock, the reminder and its acknowledgement. Remote desktop mode and the learning routine ship independently after their prerequisites.
3. Open an opt-in trial for new session generations once a real lookup, a one-use approved effect, memory recall and a final voice callback pass. Continue the larger tool and provider work during the trial.
4. Default new generations and Reset to Brain. Preserve explicit choices and the original driver when resuming an existing generation.

## Migration progress

**Brain runs all voice and typed sessions.** Version 14.3 retires the T3 driver and its background lookup and phone wrappers. Existing Brain bindings retain their model. A legacy T3 session starts a fresh Brain context while keeping the old thread reference for history and deletion. The daemon refuses to replay unresolved legacy work. T3 remains available for coding, reporting and thread inspection. See [Brain configuration](../../README.md#brain-driver).

### Stages 1 and 2 passed their exit checks

Stage 1 includes the [live reconnect cases](#stage-1--pure-decoupling-zero-pi-dependency). Stage 2 delivered the one-shot reminder (`f6d8467e`), persistent watch rules (`c9bbd294`), desktop and Android reminder clients (`670139ab`) and the remote daemon setting (`b704d8ad`).

- On `a5ee8762` with T3 offline, both the source daemon and an extracted macOS helper restarted after a reminder was due. Each showed one overdue item with its original due time. Acknowledging it on either authenticated client cleared it on the other. A later restart produced no repeat reminder or duplicate watch alert.
- On 2026-12-12, the ad hoc macOS build of `de0fda9e` kept the bundled daemon running with the window closed. The ledger first showed one reminder 177 ms after its due time, 26 seconds before reopening from the Dock. The same single item remained after reopen and after **Quit Overseer**. One Quit stopped both processes within a second.
- Desktop owners can approve a pause or create a one-off reminder. They can also approve moving an active one-off reminder to a different future time (`51811615`). Desktop and Android share the **Paused reminders** list and **Resume** control (`541da9b0`). Android host and JVM tests passed. The UI remains unverified on a device or emulator.
- Admin senders can [retry watch events](operator-control-runtime.md#retrying-a-watch-event) with a stable ID. A retry after interrupted classification can recover an unread badge without a second Decisions request while the pending claim is retained.
- The daemon reviews verified Brain procedures without inference. Only eligible legacy T3 work needs a model-backed review. The daemon can pin an `openai-codex` model and effort at claim time (`2cccb0d8`). Later configuration changes affect future claims only. Desktop Settings shows the schedule, any open run and the last settled outcome when available (`93108212`). Startup creates no routine. The [administrator handoff](../../README.md#moving-the-schedule-into-the-daemon) from T3 completed at the existing 08:30 Europe/Madrid slot. The next scheduled run will provide the first live execution receipt.

### Stage 3 delivery and verification

7.6.2 shipped same-context Fireworks High images for `/look`. 8.2.0 added direct Collective memory with separate production and development grants. 8.3.0 made Brain the default for new generations and Reset. 8.4.0 added native skill learning. The signed app ran an isolated test against a loopback model. After a wrong diagnostic lookup, Overseer saved one procedure. The next session found it by description after a full restart and went directly to the requested lookup. The diagnostic reads fell from two to one. The daily review moved to the daemon at the original 08:30 Europe/Madrid slot. The existing skill files and all 33 acknowledgements were unchanged. Brain passed the voice accuracy gate. The first automatic Brain retention check also passed. Ordinary GPT-Live retention rollout remains a separate check.

#### Native desktop delivery order

1. **Foreground images.** Extend the original Pi tool result with a single short-lived, explicitly untrusted image for the immediately following request. Preserve prior dialogue, original tool ID and stable prompt prefix. Measure wire calls, cache reads when available, first-token and answer latency against 7.6.0. No second vision completion or automatic retry. Keep pixels and usable links out of durable state, logs, receipts, memory, compaction and replay.
2. **Desktop authority.** One local Mac composer toggle starts a session-scoped grant. On enables ambient awareness and native Sky CUA actions without a picker or further prompts for each window or action. Off revokes pending work and clears ambient state. A direct spoken look can still request one read. Respect macOS availability. Passive updates must never replace a snapshot that an action depends on. Keep coding, message approvals and phone flows separate.
3. **One live conversation.** GPT-Live carries the owner’s words, progress, corrections and checked outcomes. The foreground operator interprets images and chooses actions. Hold further dispatch locally on speech onset. Check the target again after interruption and verify the effect or cancellation before reporting it.
4. **Real guest proof.** Joe uses the Vesper voice in a disposable Mac. Record both voices and the guest video. Compare the move, untouched files, drawing, exported file and reopened artifact to independent expectations. Include status, correction, stop and unrelated speech. Align tool events with the recorded audio. Keep the synthetic evaluation recording separate from production data.

On December 16, one signed call in a disposable Mac completed the whole guest scene on application code `afb05a09`, with Sky CUA 0.12.14 and Fireworks model 1214. A scripted caller spoke every request.

| Check                             | Result                                                                                             |
| --------------------------------- | -------------------------------------------------------------------------------------------------- |
| Spoken correction before the move | Took effect 1.2 s after dispatch, before any file change. Only the corrected move ran              |
| Spoken stop                       | Took effect 1.24 s after dispatch. The file stayed in place                                        |
| Drawing and export                | Editable file and whole PNG saved under the requested names, then reopened and described correctly |
| Other files                       | Unchanged                                                                                          |
| Captured images                   | None found in the call's report, trace or logs                                                     |

Two earlier calls that day failed because the scripted caller spoke too late or left out a hyphen in a file name. The passing call is a single run. Its video missed the recorder's quality bar, with 47 of 12,659 frame slots lost and a longest gap of 486 ms. Its caller audio is missing up to 34 ms. Nobody has listened to the mix.

Later that day a second signed call completed the same scene in Brave on application code `bb06c47e`, with Sky CUA 0.12.15. The correction and the stop each took effect 1.0 s after dispatch, before any file change. Asked about the drawing while it was under way, Kate said she was still working on it. No Mac input was refused. The call used 66 model requests, down from 97. From the end of a spoken request, the median was 2.5 s to Kate's first sound, 6.3 s to the first Mac input and 6.9 s to the first verified effect. Those medians cover six requests, three with input and two with a verified effect. Its video also missed the quality bar, with 33 of 13,201 frame slots lost and a longest gap of 415 ms. Nobody has listened to the mix.

The call before it failed because the scene was set up in Safari. Sky CUA refused to type into Safari's text boxes at the time, so the drawing was never labelled or saved. Sky CUA 0.12.21 and later type into them.

On December 17, three signed calls tested a faster start to Mac requests. The gateway now ends a Computer Use request sooner once the caller has clearly finished. The host reads the screen and the open folder while the request is still being judged. The table compares medians from the end of a spoken request with the passing call above.

| Median from the end of the request | Before (1 call) | Now (3 calls) | Passing call |
| ---------------------------------- | --------------: | ------------: | -----------: |
| Request accepted                   |           3.1 s |         2.7 s |        2.7 s |
| Request sent to the Brain          |           3.4 s |         2.9 s |        2.9 s |
| First Mac input                    |           6.3 s |         4.8 s |        4.0 s |
| First verified effect              |           6.9 s |         5.3 s |        4.7 s |
| Kate's first sound                 |           2.5 s |         2.5 s |        2.6 s |

Each call has six requests. Three or four of them reach an input and two or three a verified effect, so the last steps rest on few samples. Her first sound did not get faster.

The first two calls ran on `9a8e6391` and failed. The third passed on `92ca0d33`. In that call, the correction and the stop both took effect before any file change. In the first, the file reached the wrong folder 0.3 s into the caller's correction. Kate moved it to the right one and said so. In the second, the caller said Stop 0.8 s after the move had finished and Kate stayed silent. She now says that the Stop came too late and what changed. Unit tests cover that answer, but no signed call has exercised it since. The second call also ended on a misheard goodbye. All three videos missed the quality bar. The passing call's lost 22 of 12,669 frame slots, with a longest gap of 423 ms. Nobody has listened to the mixes.

On December 15, ten matched synthetic challenges on the exact Fireworks High router used two rows of digits. Only the earlier conversation identified the row and answer prefix. Alternating the order across pairs, both versions answered all ten correctly. A separate preliminary 7.6.0 run did not include the requested number in its description. Each run checked the request shape, transcript and replay.

| Per challenge unless marked total            |           7.6.0 | Foreground image |
| -------------------------------------------- | --------------: | ---------------: |
| Provider requests                            |               3 |                2 |
| Median first provider token                  |          361 ms |           346 ms |
| Median first final-answer text from dispatch |        1,361 ms |           870 ms |
| Median dispatch to completion                |        1,362 ms |           879 ms |
| Reported cache reads, total tokens           | 1,660 of 17,486 |    772 of 14,740 |

The continuation preserved its prompt prefix. The provider reported fewer cached tokens on these small prompts. These timings exclude native capture and audio playback. They do not measure performance on real windows.

Earlier on December 15 the [synthetic trial](../../scripts/trial-brain-vision.ts) read a random six-digit image through Brain and the live Fireworks router. A separate disposable Mac test verified denial without Screen Recording, then captured one synthetic window with Screen Recording alone. The installed Sky CUA service produced WebP. The adapter removed the temporary file, converted the image to PNG and verified the same PNG reached Pi’s outgoing request at a local fixture. No guest screenshot went to a live provider.

- Brain tools include weather, daemon health, routine and reminder reads, the reminder cards above, watch-rule listing and approved removal, and `memory_recall`. Automatic memory capture is a separate opt-in.
- On typed tasks from the desktop owner, `get_current_model` reports the requested model and effort (`a9d0f7a2`). `get_session_voice` reports the conversation's saved provider and voice, even outside a call (`d66195ea`).
- Foreground DeepSeek gets a reference to each owner upload and can hand it to a plugin worker. Opening an upload to read it takes the turn's tools away. Files stay in session history and out of Brain transcript replay. Desktop keeps the draft and blocks sending until every attachment is ready. After losing a connection, remove failed attachments and select any files you still want to send (`68e2995c`).
- Portable plugin discovery is inert. Brain can use one reviewed rule. On a Mac using the bundled daemon, imported commands and one explicitly selected skill per package can produce editable drafts.
- Brain can use `portable_status` or up to eight named reads, each pinned to a tool revision on an enabled MCP server (`2e77344e`). Each named source can have an owner-defined key (`03dc22e1`). Disabling a server discards its pending results. Owners can [inspect saved grants offline](../../README.md#enable-a-portable-mcp-server) even after removing a plugin (`06e85abc`).
- The daemon validates the configured routes before creating or migrating the ledger (`51e3422e`). Typed-task effort selection is durable and opt-in (`a5ee8762`).
- Adaptive `quietPrep` selects within one configured provider and sends the excerpt to the metered Decisions API (`2565f234`). Only a static route can fail over, and only for a missing or expired credential before sending. An incomplete or tool-bearing child answer ends the check without a second send (`5cfa1cf3`).

| Evidence                                                                                                                                                                                     | What it establishes                                                                                                   | What remains open                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| [First opt-in trial](#first-opt-in-trial)                                                                                                                                                    | One live SSE session with a read, approved effect, memory recall and voice callback                                   | See the subsequent checks below.                                                                |
| [Earlier experiments](../spikes/brain-and-t3-2026-12-13.md) and [matched trials](https://github.com/becksclair/overseer/blob/fe7a766be64cd133fe160d22064dc3d07600e524/scripts/comparison.md) | Historical driver measurements, routing and lazy coding                                                               | All four recorded follow-ups gave the correct count. Two earlier clips were unavailable.        |
| [Text timing](../../scripts/trial-text-timing.ts) and [voice timing](../../scripts/trial-voice-timing.ts)                                                                                    | Client time to a matching final text answer and daemon time to mark a callback sent                                   | These intervals alone cannot establish first-token latency, audible playout or spoken accuracy. |
| [Signed helper](../../scripts/verify-compiled-live.ts) and [private restart probe](../../scripts/probe-hindsight.ts)                                                                         | Offline start, actual OAuth refresh, stock MCP and isolated Collective retention and recall                           | First production Brain receipts confirmed.                                                      |
| [Compiled routine fixture](../../apps/control/src/ollama-routine-compiled.test.ts) and [quiet-prep comparison](../../scripts/trial-ollama-quiet-prep.ts)                                     | A separate test executable exercises run recovery. The comparison measures completion of a fixed quote at low effort. | Optional integration. A live Ollama routine is outside the Stage 3 exit checks.                 |
| [Compiled Pi preflight](../spikes/pi-transport-preflight-2026-12-11.md#live-check-on-december-12)                                                                                            | Live WebSocket tool turns, reuse, continuation, cancellation and teardown passed                                      | Production WebSocket routing is a separate choice.                                              |

The [desktop Brain coding tools](../../README.md#delegate-coding-to-stock-t3) use the operator's existing stock T3 connection. Only typed requests from the owning admin desktop can delegate trusted work to the configured project, instance and model. The December 13 experiment used a separate restricted host and does not establish behavior on stock T3.

**Brain trials, 2026-12-15.** Two runs each of arithmetic, session context and a watch count produced six correct text answers. Brain's median first provider token arrived at 290 ms and the median final answer at 479 ms. All six Brain voice runs used the intended route, read once and returned the right callback. In the repeated single-count protocol the decoded answer audio for one began 6.93 s and 7.70 s after the end of the question. The two zero-count samples did not match in independent speech recognition. Those two replies were never recorded. These measurements used received WebRTC audio and exclude speaker delay.

**Voice accuracy passed on 2026-12-15.** Each of the four recorded Brain follow-ups read the empty watch list once, returned the correct callback and closed. Independent recognition of the saved audio found “zero” on all four. The two nonzero checks above also matched the tool result. Natural acknowledgments such as “mm-hmm” and wait cues are intentional. A wrong, contradictory or repeated count still fails the accuracy check.

**Separate one-word diagnostic.** All four recordings included speech before “zero”, so 0/4 followed the synthetic one-word prompt. This does not block release. The diagnostic onsets of “zero” were 5.37, 6.87, 7.20 and 9.58 seconds after the question. The last required manual separation from the preceding sounds. Keep the original recordings and the stricter score for timing analysis.

**Stock T3 check, 2026-12-15.** A compiled helper with a loopback Brain delegated a disposable file edit to Claude Haiku 5.5 on stock T3. The live thread reported `full-access`. After the helper restarted, the same job returned the file's random stamp as untrusted text with one run on record. A follow-up ran in the same thread. Cancellation ended it, and the ledger had no pending send. The separate watch trial launched no coding thread before the explicit request. That request launched one Haiku job and the disposable file matched the expected edit.

**Permissions and injection check, 2026-12-15.** The [19 sandbox cases](../../apps/control/src/permission-gate.test.ts) exercise Brain fencing, daemon policy, immutable approvals and bounded Decisions checks using synthetic content and local sinks. The [coding tests](../../apps/control/src/coding-approvals.test.ts) cover one-use decisions, parallel actions, changing targets and unavailable judges. Run `bun run test:permissions` locally. The Mac guest exercised approved start, denied follow-up, approved cancellation and an edited draft in both themes. The live Decisions sample returned a low-confidence match on the exact request and requested confirmation on an unrelated one. Both required a card. The daemon now handles that mismatch locally. Silent approval was tested with a fixture.

Brain does not offer `codex_lookup`, since no enforced read-only connector boundary exists yet. Other gaps include display assets, phone tools, broader portable MCP support, skill and command support beyond drafts and executable hooks. Production draft delivery has no transport yet. Voice approval remains blocked on the [correlated readback and consent evidence](../adr/0003-tool-plane-mcp-and-portable-plugins.md).

### Stage 4 is underway

**Scope updated December 15.** The owner moved native Mac control, interruption and live voice verification into Stage 3. Bind the call owner, session and epoch separately from the Mac grant, process, window, observation revision and expiry. A watch or phone cannot grant Mac access. A transcript guess or a passive preview cannot authorize an action. Cross-device control and wider personal automation remain separate.

`overseerd plugins import` copies packages into `~/.overseer/plugins`. The OpenCode operator adapter is retired. Legacy snapshot compatibility remains.

The Brain can read configured Obsidian notes for what the owner types, on the desktop or an enrolled phone or tablet. Owners can also opt in to [five scoped reads](../../README.md#read-selected-mail-calendar-contacts-and-drive-metadata). They cover Fastmail subjects in one mailbox, upcoming events in one Google calendar, names in one Google Contacts group, one Gmail label's message counts and one Google Doc's last modification time. The calendar is read for a phone or tablet too, the others only for the desktop. The desktop asks for a fresh selection with `/contact` or confirmation with `/drive` for each corresponding lookup. Each read uses its own owner-provided grant (one scope per Google grant), and a result stops automatic memory capture of later replies until Reset. Picking a Doc happens during external setup. In-app grant setup, OS automation, Google App verification and the wider personal connector migration remain open.

## Governing ADRs and Evidence

- [ADR 0001: Owned Brain Substrate on Pi, Bun Native Primitives, and Zod](../adr/0001-owned-brain-on-pi-and-bun.md)
- [ADR 0002: Provider-Agnostic Model Routing, Tandems, and Fail-Closed Auth](../adr/0002-model-routing-and-fail-closed-auth.md)
- [ADR 0003: Unified Tool Plane, Approvals, Fencing, Hooks, and Portable Plugins](../adr/0003-tool-plane-mcp-and-portable-plugins.md)
- [ADR 0004: Durable Bot Clock, Routines, Watch Rules, and Desktop/Remote Topology](../adr/0004-durable-routines-and-daemon-topology.md)
- [Minimal Agent Harness, Spike 0](../spikes/minimal-agent-harness-2026-11-29.md) (merged in PR `#65`)

## Target Architecture at a Glance

```mermaid
flowchart LR
    U["User"]
    D["macOS Desktop<br/>(close-to-tray / remote toggle)"]
    A["Android / Wear<br/>(Tailnet)"]
    V["GPT-Live<br/>(direct media, API key)"]

    subgraph OVR["overseerd (Bun 1.4.5+ compiled binary)"]
        C["Control, Auth, Ledger<br/>(Zod-validated boundaries)"]
        S["Bot Clock & Watch Rules<br/>(bun:sqlite + Bun.cron)"]
        B["Owned Brain & Typed Subagents<br/>(@overseer/brain-operator on Pi)"]
        R["Decisions Router &<br/>Taint Auto-Approve Gate"]
        TP["Tool, Hook & Plugin Plane<br/>(lazy MCP + ~/.agents & ~/.overseer)"]
    end

    OAI["OpenAI Subscription<br/>(openai-codex, SSE/WS)"]
    OL["Ollama Cloud<br/>(direct HTTPS endpoint)"]
    CL["Claude<br/>(API credits / claude -p)"]
    HM["Hindsight Memory<br/>(MCP + daemon capture)"]
    OS["OS & Personal Tools<br/>(sky-cua, browser MCP, Google App)"]
    T3["T3 Code<br/>(lazy WorkerLane for coding)"]

    U <--> D
    U <--> A
    D ==> V
    A ==> V
    D <--> C
    A <--> C
    V <--> C
    C <--> B
    S --> B
    B <--> R
    B --> OAI
    B --> OL
    B --> CL
    B <--> TP
    TP <--> HM
    TP <--> OS
    TP -.->|"lazy, optional"| T3
```

---

## Completed Foundation & Short Pre-Stage-3 Investigations

### Spike 0 — Substrate & Packaging Gate (Complete, PR `#65`)

- Proved `@earendil-works/pi-agent-core@1.6.0` + `@earendil-works/pi-ai@1.6.0` under Bun `1.4.5`, TypeScript `7.0.2`, and `scripts/build-mac-app.ts`'s `bun build --compile` flags (+1.5 MiB binary delta, 0.2 s compile).
- Caught and resolved the compiled-binary OAuth failure (`registerBunOAuthFlows()` required at startup).
- Proved `openai-codex` prompt purity (`store: false`, zero injected instructions), signed reasoning replay across restarts, abort-then-continue, fail-closed auth, and 10/10 tool-calling reliability on Ollama `:cloud` models (`gpt-oss:120b-cloud` at 0.72 s median TTFT, `glm-5.3:cloud` at 0.74 s).

### Pre-Stage-3 Technical Findings (Verified) & Remaining Live Checks

1. **Responses WebSocket transport (Verified in Pi `1.6.0`):** `openai-codex` already ships full WebSocket support (`wss://chatgpt.com/backend-api/codex/responses`), connection pooling (5 min idle / 45 min max age), and `previous_response_id` delta continuation on `transport: "auto"` with zero extra deps (plain `openai` `/v1/responses` is SSE-only). The compiled live client completed two tool turns on one connection with three reuses and three delta requests.
2. **Claude & Direct Ollama Cloud HTTPS (Verified in Pi `1.6.0` & live `/v1/models`):**
   - Direct Ollama Cloud lives at `https://ollama.com/v1` with Bearer `OLLAMA_API_KEY` and bare model slugs (`glm-5.3`, `deepseek-v4.1-flash`, `gpt-oss:120b` — no `:cloud` suffix). Remaining live check: latency/tool benchmark comparing `glm-5.3` (`low`) vs. `deepseek-v4.1-flash` (`none`/`low`) for `quietPrep`/routines.
   - Claude has two candidate routes. Validate direct API credentials and prove the CLI worker's tool, hook and credential boundaries before enabling either route. See ADR 0002.
3. **T3 scheduled task runner study (Complete):** Extracted `forkParked` startup recovery, CAS edit/run-state separation, `DueHint` idle cache, dual overlap locking, stable `created_at DESC, id ASC` ordering, `clientRequestId` idempotency, and bucketed retention + coalescing windows into ADR 0004.

---

## Stage 1 — Pure Decoupling (Zero Pi Dependency)

**Objective:** Remove T3 Code as a startup and architectural dependency of `overseerd` without changing the active operator behavior yet.

### Deliverables

1. **Set up Cloud CI (`.github/workflows/ci.yml`):** Stand up GitHub Actions CI pinned to Bun `1.4.5` running on every PR and push to `main`—with Java available for the verifier’s checksum-pinned TLC jar, executing `bun run check` (`format:check`, `lint`, `typecheck`, tests), `bun run verify:task-dispatch`, and a Linux compiled-binary (`bun build --compile`) offline-startup smoke test so every stage of the migration is continuously verified in the cloud.
2. **Operator contract (implemented):** `@overseer/operator-contract` defines the operator and manager interfaces, actions, results, events, display assets, and backend targets. Zod validates persisted targets, model selections from T3, and the availability state served by `/health`. T3 implements the interfaces in `@overseer/t3-operator`. Its read-only thread inspector is wired separately for the watch service.
3. **Eliminate the T3 boot gate (implemented):** `overseerd` serves control and voice when T3 or its credential is unavailable. Operator availability is exposed in `/health`. The daemon binds a thread on demand and queues an offline voice request only after the caller accepts the offer.
4. **Align repository documentation:** Keep `README.md` and `docs/architecture/` synchronized with the accepted ADRs.

### Exit Gate (Proof Bar)

- GitHub Actions CI (`.github/workflows/ci.yml`) is green on PR and `main`, including the Linux compiled-binary offline-startup smoke test.
- Stop T3 Code (or remove/expire `~/.overseer/t3-mcp-client.json`), start `overseerd` in both dev and compiled-binary modes, and verify `/health`, control WebSocket, and voice startup succeed with T3 reported unavailable.
- Restore T3 Code without restarting `overseerd` and verify a delegated task connects lazily and completes.
- Repeat recovery with an existing active or settling task. When T3 returns, reconcile the original handoff and verify the worker received the task at most once.
- Existing `bun run check` and `bun run verify:task-dispatch` remain green.

**Live reconnect evidence, 2026-12-11.** A disposable runtime used a loopback relay to interrupt its connection to real T3. The OpenAI call used a media stub and the production tool handler. Each prompt carried a distinct marker so the worker’s message history and run count could be checked against the SQLite ledger.

| Case           | What happened during the outage                                                                                | What reconnect proved                                                                                                                                    |
| -------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New request    | The caller accepted the hold. The task was queued with no bound thread.                                        | The same running daemon bound a thread and completed the request. T3 recorded one matching user message and one run. The ledger recorded one completion. |
| Active request | T3 finished while the daemon was disconnected. The ledger still held the task as active when reopened offline. | The recovered daemon reattached to the same thread and run, recorded the original reply and one completion, and started zero additional runs.            |

---

## Stage 2 — Durable Bot Clock, Routines, Watch Rules & Daemon Topology

**Objective:** Give `overseerd` its own reliable clock, persistent event-watch state, and desktop tray / remote daemon topology—completely independent of T3 Code.

### Deliverables

1. **Dedicated SQLite scheduler & watch-rule modules (same DB file, outside `ledger.ts`):**
   - Implement `routines`, `routine_runs`, `watch_rules`, and `watch_events` using `bun:sqlite`, `Bun.cron.parse`, and Zod-validated routine schemas in separate modules—do not expand `apps/control/src/ledger.ts`.
   - Enforce atomic claim + `next_due_at` advance with unique `(routine_id, occurrence_key)` keys, IANA timezones, and explicit `missed_run_policy` (`coalesce`, `skip`, `run_once`).
   - Persist `WatchRulesBroker` rules, `seenEventIds` deduplication, and unread queues across restarts.
2. **Ship a daemon-native reminder first.** Prove that the clock can deliver a reminder across restart with T3 offline. Move the daily `kate-learn` routine after its evidence reader and skill writer can run independently. Keep one scheduler active for that routine at cutover.
3. **Separate follow-up for remote desktop control:**
   - The desktop already hides its window on close. Verify the bundled daemon keeps delivering reminders while hidden and stops on full Quit.
   - After the local reminder gate, add a **Local bundled vs. Remote `overseerd` URL + token** setting in desktop preferences so the same compact app can drive a headless always-on `overseerd` host.

### Exit Gate (Proof Bar)

- **Cutover test:** Shut T3 Code down completely, start Overseer, create a one-shot reminder by voice or API, stop the daemon before it is due, and restart it after the due time. Verify one shared overdue item with its original due time. Reconnecting a client must show the same item. Acknowledging it on one client must clear it on the others.
- Confirm `WatchRulesBroker` rules and dedup state survive a daemon restart without re-emitting delivered alerts.

---

## Stage 3 — Owned Brain + Parallel Tool/Plugin Plane + A/B Switch

**Objective.** Run the foreground operator in Overseer. Prove Brain's own responsiveness, accuracy, tool routing, durable memory, permissions and safe recovery. Keep stock T3 available by explicit choice and for delegated coding.

### Stage 3 Pre-Flight Gate — Pi WebSocket Foundation Hardening

Before building `@overseer/brain-operator` on top of Pi `1.6.0`, resolve all three Pi WebSocket gotchas cleanly upfront (via Bun `patchedDependencies` / upstream PR plus wrapper lifecycle enforcement) so the new brain starts on a solid foundation:

1. **Session teardown & idle timer hygiene:** Enforce `cleanupSessionResources(sessionId)` on session close/shutdown and unref/clean pooled idle timers so shutdown never hangs.
2. **Recoverable SSE fallback:** Replace Pi's permanent per-session `websocketSseFallbackSessions` pin with bounded backoff/reset + debug stats telemetry.
3. **Upgrade header and compiled WebSocket check:** Capture the expected upgrade header and verify its value on the wire before changing Pi. Prove live + CI-mocked compiled-binary WebSocket turns (`connectionsReused >= 1`, `deltaRequests >= 1`, clean abort).

The first opt-in trial used SSE. Switching the daemon to WebSocket remains a separate decision.

**Status (2026-12-12)** — Both compiled checks passed. The local mock verified the upgrade header, socket closure and bounded SSE recovery. The [live WebSocket check](../spikes/pi-transport-preflight-2026-12-11.md#live-check-on-december-12) verified reuse, delta continuation, cancellation, a successful follow-up and natural exit. CI runs the deterministic `bun run spike:pi-transport` on Linux. The wrapper handles teardown and recovery without a Pi patch.

### Parallel Track A — Brain Runtime & Routing (`@overseer/brain-operator`)

1. Wrap pinned `@earendil-works/pi-agent-core` + `@earendil-works/pi-ai` inside `@overseer/brain-operator` implementing `@overseer/operator-contract`.
2. **Base prompt & typed subagents:** Adapt `grok-bot.md` alongside Kate's persona; implement typed subagents (`executor`, `quietPrep`, `coding`/T3) backed by one Zod-validated config file mapping subagent types and `(provider, model, effort)` tandems.
3. **Provider-agnostic routing & failover:**
   - Wire `Decisions`-based adaptive tandem selection (once per task/subagent dispatch).
   - Support OpenAI (`openai-codex`, SSE or verified WebSocket) and Claude (API credits / `claude -p`). Direct Ollama Cloud remains optional.
   - Enforce fail-closed auth by default (`Models.getAuth()` pre-flight, `registerBunOAuthFlows()` at startup, owner-only `0600` credential store) with optional configurable `fallbackTandem` under ADR 0002. With no fallback configured, report the failure. With a configured fallback, resume only before an effect or from a reconciled receipt. An uncertain effect pauses the run.
4. **Durable transcript & A/B switch:**
   - Dedicated `brain_transcripts` SQLite module (same DB file, outside `ledger.ts`) persisting `agent.state.messages` + `thinkingSignature` + `responseId`.
   - Mid-tool cancellation mapped to abort + re-prompt; queued `steer()` for post-tool-batch updates.
   - Wire `OVERSEER_OPERATOR_DRIVER=brain|t3` (and runtime setting) for new session generations. Persist the selected driver and its opaque target. Resume active generations on their original driver.
   - Fold a compiled-binary OAuth + brain smoke gate into the macOS build/release verification path.

### Parallel Track B — Tool Plane, Approvals, Fencing, Hooks & Portable Plugins

1. **Direct Hindsight memory.** The installed app uses authenticated Collective grants for Kate. Development and tests use a private-only Kate development peer. The daemon captures eligible new Brain turns after opt-in. What is said on GPT-Live calls is saved from the committed transcript, with its own position. Desktop and visual content stay out, and private context such as a device name limits Live capture to the caller's own eligible words. The stock MCP adapter remains available for isolated loopback checks. See [memory configuration and verification](../../README.md#using-hindsight-memory).
2. **Native & self-control tools:** Expose existing daemon capabilities (display assets, phone actions/bookmarks, weather) plus internal self-control/introspection tools (routines, skills, config, daemon health).
3. **Lazy T3 `WorkerLane`:** Run coding jobs in ordinary `full-access` threads with the provider's harness, shell and configured connectors. Keep recovery and cancellation tied to the original sign-in, target, session and generation. Never replay restricted jobs with wider access. Keep the proposed read-only `codex_lookup` bridge separate.
4. **Portable Plugin & Hook Loader:** Discover plugins from `~/.agents/plugins` and `~/.overseer/plugins` (`plugin.json`, `.cursor-plugin/plugin.json`, `.codex-plugin/plugin.json`) using `Bun.Glob` / `Bun.YAML` / Zod; wire `skills/*/SKILL.md`, lazy-connected `mcp.json`/`.mcp.json` (stdio + Streamable HTTP), `commands/`, opt-in `rules/`, and configurable lifecycle hooks (user scripts + opt-in plugin hooks).
5. **Two-Card Approval UX & 3-Layer Injection Defense:**
   - Implement native **Draft Card** (outbound comms) and **Action Approval Card** (`os-control` / destructive ops) across Desktop and Android. The first release supports one-use confirmation of the exact displayed action or draft.
   - Apply daemon policy before classification. A classifier may require confirmation for an eligible action. It cannot grant a denied action or waive one-use consent. On voice-only calls, use the exact-draft readback and fresh confirmation in ADR 0003.
   - Ship the automated **sandboxed prompt-injection test suite** (~15 realistic attacks).

### Exit Gate (Proof Bar)

- **First opt-in gate passed on 2026-12-12** with the [isolated SSE trial](#first-opt-in-trial).
- **Brain voice accuracy passed on 2026-12-15.** The audible count agreed with a single matching read on four recorded zero checks and both nonzero checks. Natural acknowledgments are allowed. The one-word diagnostic is nonblocking.
- **Brain responsiveness and routing.** Measure first provider token and time to the audible answer separately. Verify routing, fresh-session recall of an eligible retained turn after restart and one lazy stock T3 coding handoff. The completed comparison is historical evidence. There is no T3 timing requirement.
- **Native learning passed in the signed guest on 2026-12-15.** With T3 offline, the packaged app recovered from a wrong diagnostic read. A new session found the learned procedure and avoided the detour after a full restart. The operator model used a loopback fixture. The daemon owns the original daily review slot.
- **Native Mac Computer Use.** Complete the [guest proof](#native-desktop-delivery-order) on a disposable Mac. The focused `/look` proof does not cover voice, actions, interruption or the recorded result.
- **Permissions and injection gate passed on 2026-12-15** for the current tool set. Keep the synthetic suite and extend its coverage as new capabilities become available.
- **Compiled binary gate passed on 2026-12-15.** The signed 7.6.2 `Helpers/overseerd` started with T3 offline and rotated a separate real Codex OAuth grant twice across restarts in a clean profile. It also retained a synthetic fact over authenticated MCP to stock Hindsight 1.3.1 with temporary Postgres storage. A fresh process recalled the fact and Brain received it inside the untrusted-data fence. The Codex model, embeddings and memory inference used local fixtures. No live routine provider is required. The signed 8.2.0 helper repeated offline startup and two real refreshes. The signed release candidate retained one synthetic private turn in the separate development peer and recalled it through Brain after restart. Production was enabled at its existing transcript boundary. The first real session produced four completed automatic Brain receipts at one production destination. No receipts were reserved, failed or unconfirmed, and no eligible rows were waiting. Only aggregate counts were checked. No synthetic data was written to production.

### First opt-in trial

On `8b79a861`, the macOS desktop used a fresh profile and a separate `overseerd` process running from source. Only that process selected `brain`. T3 was unavailable. Overseer refreshed its own OAuth grant before the trial. The trial observed SSE data frames on both Codex responses for the voice task.

| Required behavior   | Evidence from the same Brain session                                                                                                                                                                                                            |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local read          | `list_watch_rules` returned the one disposable rule created for the trial.                                                                                                                                                                      |
| One approved effect | The rule remained present while the desktop card was pending. Selecting **Allow once** produced one successful approval receipt and one removal.                                                                                                |
| Memory recall       | Two `memory_recall` calls returned the expected synthetic fact from an isolated Hindsight bank, including after a restart. Automatic capture was off.                                                                                           |
| Live voice callback | During one 35-second GPT-Live call, synthetic speech requested a fresh count. The Brain ran `list_watch_rules` again. One delegation produced one terminal callback and one commentary event. The recording confirmed the spoken count of zero. |

All five tasks completed on generation 1 across two restarts. Two early attempts stopped before voice because the transport observer assumed a response content type and an uncompressed request. The desktop needed cleanup on both attempts. The final desktop and daemon exited normally.

The callback arrived 8.48 seconds after the test question ended. The voice transcript included a brief “No” before the callback and the explicit count afterward. Treat this as one observed result. The trial disabled metered Decisions for typed turns and left it enabled for voice. The later checks are recorded above.

---

## Stage 4 — Full Personal Bot Surface & Connector Independence

**Objective:** Make Overseer a full personal operating assistant and retire the temporary Codex lookup bridge where owned MCP connectors beat it.

### Deliverables

1. **OS & personal automation tools:** Build on Stage 3 native Sky CUA with browser MCP and macOS services/Shortcuts behind explicit `os-control` risk tiers, Draft/Approval cards, and trigger scoping.
2. **Verified Google App & personal connector migration:** Submit a proper Google App for Google MCP servers (eliminating preview reauth churn) and migrate personal connectors (Calendar, Gmail, Contacts, Drive, Fastmail, Obsidian, WhatsApp) into `overseerd`-owned MCP servers or portable plugins.
3. **Plugin import helpers:** Add import flows for plugins from other harnesses into `~/.overseer/plugins`.
4. **Retire legacy OpenCode compatibility** once no active references remain.

---

## Guardrails & Anti-Patterns to Reject

- **Two sources of truth:** Never treat Pi session files or external harness thread history as authoritative over Overseer's SQLite ledger.
- **Silent billing failover:** Never silently fall back to an unconfigured metered API key; automatic failover requires an explicit `fallbackTandem` and a safe resume point under ADR 0002.
- **Expanding `ledger.ts`:** Keep new brain, scheduler, watch, and plugin tables in dedicated modules sharing the SQLite DB file.
- **Coding tools in the general brain:** Give the brain personal/OS tools (`sky-cua`, browser MCP, macOS services), not raw repo-editing shell/file tools; coding work goes to T3.
- **Coding authority:** The project selects a workspace. It provides no sandbox or per-edit approval. Job output cannot authorize further actions, and external effects still require the applicable grants.
- **Runaway routines:** Routines cannot create/modify routines, untrusted triggers default read-only, and every run carries explicit tool-call and token budgets.
- **Commitments only in prose:** Open loops, reminders, approvals, and side-effect receipts live in structured SQLite records so compaction cannot erase them.
