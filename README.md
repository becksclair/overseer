# overseer

`overseer` is the persona-agnostic realtime voice runtime for BexOS. It gives a selected persona a manually started, full-duplex voice presence while each voice session owns an exclusive durable OpenCode thread for consequential reasoning, consultation, tools, permissions, and task outcomes. OpenCode threads are never shared across voice sessions.

> **Status:** the durable operator/control spine, KDE desktop OpenAI vertical, foreground Android OpenAI and Gemini Live verticals, and API-backed settings vertical are green. Repository-owned Base/Sky revision 3 persona packages, immutable per-session prompt/voice snapshots, frozen Base revision 1 migration compatibility, and Sky-by-default session creation are implemented. OpenAI now uses purpose-tagged classification, request-specific acknowledgement playback, execution dispatch, verified progress, and terminal presentation while keeping the internal split out of speech. The desktop is voice-first: its orb and single start/stop action remain primary, while text history, typed delegation, and desktop-only attachments live in a draggable bottom drawer; Android uses the same hierarchy without attachments. Desktop settings includes admin device management for issuing one-use enrollment QR codes, listing active devices, and confirming revocation. The daemon CLI and desktop use the bundled JavaScript QR renderer, and both clients bundle Inter Variable plus shared shadcn-style controls. The Electron 42.3.0 desktop coding path has passed the assembled live gate; deterministic workspace, build, Android build/unit, and clickthrough-native gates are green. The Android OpenAI emulator gate has restored its boot-time QEMU WAV microphone source and retains the current production capture and acknowledgement/recovery oracles, but its current live gate is blocked and not accepted because the Pixel 9a production microphone track still receives no material WAV-source energy. Daemon/core Reset generation rotation, coupled confirmed deletion, deterministic `ContextSnapshot` startup delivery, normalized voice updates, typed owning-client delivery, bounded TaskSteer tails, coordinator reporting/recovery, late outcomes, and Gemini checkpoint handling remain implemented. No separate consult runtime exists.

The Gemini checkpoint now also includes a usable typed KDE desktop loop: Electron main owns the credential/runtime/provider socket, the sandboxed renderer owns deterministic PCM capture/playback and orb metering, and only normalized lifecycle/tool traffic reaches the daemon. A controlled credentialed two-utterance run proved capture, provider playback, sanitized transcript-event flow, conservative retained-turn release, same-call checkpoint resumption, explicit close, and complete disposable cleanup. KDE and foreground Android now also consume a daemon-delivered frozen `ContextSnapshot` to perform silent role-preserving reconstruction on each fresh Gemini call. This is never provider-confirmed exact resume: the current Developer API exposes no history-consumed acknowledgement. Audio replay, target-policy ducking, and recovery of an already-live Gemini call across daemon restart remain deferred.

## First workable slice

The first release checkpoint is deliberately narrow:

- KDE desktop and foreground Android clients; iOS and background voice are deferred.
- OpenAI Realtime and Gemini Live, selected when a session starts with no mid-call failover.
- Provider-native direct media: OpenAI uses client WebRTC plus a daemon sideband; Gemini uses a client WebSocket and forwards normalized tool events through `overseerd`.
- Every newly created voice session receives a brand-new durable OpenCode thread rooted in this project; that thread provides both authoritative task execution and any deeper consultation needed for delegated work. Selecting a listed prior session resumes only that session and its recorded thread/history.
- A deterministic `overseerd` control service for authentication, ordering, replay, persistence, approvals, and task correlation.
- Durable finalized dialogue and normalized task history until explicit per-session or delete-all removal.
- Tailnet access and one-time QR enrollment for Android, with revocable credentials stored in Android Keystore.

The first slice does not include additional consult sessions, generic worker swarms, CUA, generated presentation surfaces, distributed orchestration, wake words, push-to-talk, offline action queues, or automatic provider failover. Possible future delegation to OpenClaw Hermes is explicitly deferred and does not shape this vertical.

The KDE desktop now includes a transparent foreground voice bubble backed by the reviewed private Electron Wayland input-regions snapshot. Only its explicit Hide and End rectangles accept pointer input; transparent gaps remain click-through. Release staging requires the exact dependency commit, a clean dependency checkout, compatible native inspection metadata, and a byte-bound artifact hash. Overseer retains app-specific DOM hit-region discovery, while broader compositor support and KWin policy hardening remain separate concerns.

The runtime now admits one bounded coordinator-originated child coding/project task at a time. Every child is joined to its parent delegation and coordinator thread generation/context, and may return only semantically sanitized, capability- and principal-authorized status, completion, blocker, and decision reports. Durable report admission/recovery feeds the bounded projection back to the same OpenCode coordinator thread; only that coordinator can emit user-facing progress, structured questions, or the parent terminal result. This introduces neither a consult runtime nor a generic worker swarm.

## Architecture

```mermaid
flowchart LR
    U["User"]
    D["KDE desktop"]
    A["Foreground Android"]
    OA["OpenAI Realtime<br/>WebRTC"]
    GL["Gemini Live<br/>WebSocket"]
    OVR["overseerd<br/>control and history"]
    OC["OpenCode 1.18.10<br/>dedicated operator thread"]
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

Raw audio never traverses `overseerd` or OpenCode. The two providers share a normalized control contract, not a fictitious common transport:

- OpenAI calls use direct client WebRTC, while `overseerd` owns signaling and the server sideband.
- Gemini calls use a direct client-to-provider bidirectional WebSocket. The client forwards tool calls and results between Gemini and `overseerd`; the adapter assembles transcripts and server content that may arrive independently or out of order.
- A provider disconnect does not cancel work already accepted by OpenCode. Realtime recovery is provider-specific and never silently switches providers.

## Authority boundaries

| Concern                                                       | Authority                                |
| ------------------------------------------------------------- | ---------------------------------------- |
| Audio, playback, mute, and platform lifecycle                 | Active client                            |
| Turn-taking, barge-in, acknowledgement, and spoken delivery   | Selected realtime provider               |
| Consequential task interpretation, planning, and consultation | Single OpenCode thread                   |
| Tools, mutations, artifacts, approvals, and completion status | Single OpenCode thread                   |
| Identity, ordering, replay, correlation, pairing, and history | `overseerd`                              |
| Durable autobiographical memory                               | Honcho through explicit promotion policy |

`overseerd` is not another reasoning agent. It transports and normalizes decisions; it does not interpret intent, choose tools, approve actions, or rewrite outcomes. OpenCode approval requests are mirrored verbatim in Overseer, and voice alone never constitutes approval.

## Operator configuration

Development and acceptance testing use the low operator variant:

```yaml
operator:
  backend: opencode
  model: opencode/deepseek-v4-flash-free
  variant: low
```

The release profile uses the same `opencode/deepseek-v4-flash-free` model with variant `medium`. Switching profiles is explicit and requires the pinned operator thread identity to match; Overseer never silently substitutes a model or variant.

`overseerd` selects `development` by default. A release launch must set `OVERSEER_OPERATOR_PROFILE=release` and use a pinned thread whose recorded model identity matches that profile.

The active thread for a voice session is created or verified from that session's durable exclusive binding; it is never inferred from title, recency, current UI focus, or global configuration. `overseerd` reuses the existing OpenCode `1.18.10` service on the machine's tailnet address at port `9595`; Overseer clients never receive or call that endpoint directly.

## Technology stack

| Layer                  | Choice                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------- |
| Repository and runtime | Bun workspaces with exact dependency pins                                                    |
| Language               | Strict TypeScript; Java only at the current Android-native boundary                          |
| Quality toolchain      | Oxlint, Oxfmt, and native TypeScript 7; TypeScript 6 API only for Capacitor tooling          |
| Client UI              | Typed DOM application surfaces with shared React/shadcn-style primitives and DOM bridges     |
| Desktop                | Electron                                                                                     |
| Android                | Capacitor 8 with focused native plugins where WebView behavior is insufficient               |
| Control service        | Bun HTTP/WebSocket service                                                                   |
| Persistence            | SQLite through `bun:sqlite`, explicit migrations, owner-only filesystem permissions          |
| Protocol validation    | Zod discriminated unions                                                                     |
| OpenCode integration   | Exact-pinned `@opencode-ai/sdk` `1.18.10` behind an adapter                                  |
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
  opencode-operator/   # pinned-thread adapter and approval/event normalization
  personas/            # validated Base/Sky packages, composition, and snapshot hashes
```

All directories shown above exist. Platform-specific media, lifecycle, and secure-storage boundaries remain inside the owning desktop or Android application until a demonstrated cross-platform contract justifies extraction.

## Core invariants

- Exactly one client owns the active voice session. Android sessions are durably scoped to the enrolled device that created them; another device cannot list, resume, signal, or mutate that session.
- Every session owns an immutable persona prompt/voice snapshot. Package edits affect only later sessions; reconnect, resume, and Reset retain the exact stored revision and hashes. See [persona packages and spoken execution](docs/architecture/persona-packages.md).
- Sessions are manual and full-duplex, ending explicitly or by defined timeout.
- Each newly created voice session owns one brand-new OpenCode thread, exclusively. “Persistent” means that thread remains bound to that session and can be resumed only by explicitly selecting the same listed session; it never means global or cross-session reuse. Thread selection is never heuristic.
- **Reset session** rotates the selected session to a brand-new empty OpenCode thread generation after explicit confirmation and only when no task, question, approval, cancellation, indeterminate dispatch, child work/report, or other control action is outstanding. Reset never accepts, selects, or reuses an existing thread. The prior generation remains attached to that session for audit until coupled deletion, but cannot receive new work or seed the reset context.
- Voice startup uses two context planes: stable behavior/policy in session instructions, plus a deterministic bounded `ContextSnapshot` tagged as background that may be stale. The snapshot contains only this voice session's recent finalized dialogue (newest first), a small authoritative task projection, and—only if explicitly enabled later—promoted Honcho memory with provenance. The implemented OpenAI path appends only the sanitized task projection to initial instructions, injects finalized dialogue chronologically as acknowledged native role history before releasing the SDP, never replays it on a ready same-call reconnect, and closes any unpublished call whose startup delivery becomes ambiguous. The implemented Gemini path silently reconstructs a fresh call from the snapshot's bounded finalized dialogue, reversed into chronological native `user`/`model` history; tasks are not sent through Gemini history. This deliberately has a weaker claim because the Developer API provides no history-consumed acknowledgement: it is never provider-confirmed exact resume. Same-call checkpoint reconnect remains exact and never replays the snapshot; ambiguous fresh-call history admission fails closed, and any later fresh call uses a newly delivered frozen snapshot rather than uncertain provider state.
- A task that becomes terminal after its realtime call expires is hidden by default. Explicit retrieval may reveal it; otherwise a one-time same-session/current-epoch re-entry requires causal linkage to the originating delegation and direct relevance to the ongoing conversation. Late compile/search/research information may be integrated naturally when the user is still discussing that same work and conversation policy permits; internal execution/correlation stays invisible, while vague topical similarity, cross-session candidates, raw payloads, and repeated presentation fail closed.
- Commentary coalescing, worker-report, and optional transcript-tail bounds are conservative versioned operational configuration. Overflow is deterministic, terminal outcomes are never dropped, metrics contain counts/sizes/truncation only, and tuning requires measured trace evidence.
- OpenCode remains the sole execution and approval-policy authority.
- Every accepted handoff receives a persisted `delegationId` mapped to its `taskId` and, while the realtime session remains valid, its session-scoped provider `callId`. `delegationId` is the recovery/domain identity; `callId` is transport correlation only.
- Voice updates are sanitized projections of durable task state: one accepted marker, the newest eight payload-free progress markers, the latest content-free waiting-for-question marker, and the first terminal marker. The daemon delivers this sequence-based, eleven-row-bounded projection to the sole authenticated desktop or Android owner for both OpenAI and Gemini sessions. Delivery is fenced by session/delegation/task/generation/context/current connection, remains separate from terminal callback authority, and is rendered silently as local work status by default.
- Authenticated daemon-to-owning-client delivery uses a separate durable V1 ledger containing only strict `context_snapshot`, `voice_update_batch`, or `late_outcome` payloads. Each record and cumulative cursor receipt is fenced by recipient, owner, voice session, active thread generation, context epoch, and current connection epoch. At most 32 records may remain unacknowledged per connection and reads return at most 16. One shared protocol controller advances contiguous delivery, acknowledges only after successful local application, and preserves pending work for retry when acknowledgement fails; desktop and Android keep presentation and provider startup policy local. Gemini KDE/Android acknowledges its frozen snapshot and both clients acknowledge locally applied work status or an explicitly recovered result as `local_client`; none of those receipts claim provider admission, Gemini history consumption, semantic relevance, provider presentation, or speech. Reconnect regenerates the newest bounded work projection and rebinds only the same owner's unacknowledged late-result delivery under the replacement connection epoch; Reset and cross-session identities cannot restore either projection.
- Approvals and questions remain daemon-authoritative structured events and commands. Voice providers may submit only a typed, non-authoritative draft for the exact pending request; the owning desktop/Android client renders the original request and draft, speaks the draft, and accepts only literal `confirm answer`, `confirm approval`, `change answer`, or `cancel` after playback and a fresh speech epoch. Confirmation is fenced by request/task/session/connection/provider-generation/thread/context/owner and maps to the existing `QuestionRespond`/`ApprovalRespond` commands; no provider tool can mutate work directly.
- Normalized events are persisted before publication; state-changing commands are idempotent and retry-safe.
- Barge-in stops speech, not backend execution. Cancellation is a separate acknowledged command.
- Finalized user/assistant dialogue and task events persist until explicit deletion; raw audio, interim deltas, and hidden reasoning do not.
- Deleting history is coupled to backend lifecycle: after explicit confirmation and only with no outstanding work/interactions, Overseer deletes and verifies every current/prior Reset OpenCode thread generation owned by the session before finalizing local ledger removal. Failure or uncertainty remains visible/recoverable and never reports deletion success.
- The first vertical creates no consult session or consult transcript. Any deeper reasoning occurs inside the same pinned OpenCode thread.
- Context sources have fixed budgets and deterministic extractive truncation. Raw tool payloads, hidden reasoning, interim text, credentials, approvals, question metadata, other sessions/projects, and filesystem scans are excluded; logs record only per-source budgets and included/truncated counts.
- Initial `TaskSteer` may explicitly request a role-preserving finalized-dialogue tail only when its distilled instruction is insufficient. The implemented V1 tail is materialized atomically before dispatch from the same session/current Reset epoch, persists chronologically with limits of six items, 2,000 UTF-8 bytes per item and 6,000 total, remains immutable across restart, and is tagged untrusted/stale/ingestion-excluded. The OpenCode adapter renders it as a separate JSON-escaped context part because the pinned SDK has no native history-role surface. It is not startup `ContextSnapshot`, task authority, or part of active `delegation_steers`; omitted/legacy rows stay tail-less with no inference.
- Each voice session has at most one active delegation. Progress never closes it; only completed, failed, or cancelled does. Stale/mismatched updates are dropped. New speech steers the active delegation unless it invokes the explicit cancellation path.
- Architecture review is traceable: every proposed component, runtime, persistence path, or authority boundary must cite a recorded requirement or explicit decision. A deviation must be labeled as a proposed change, explain why it is necessary, state its scope and compatibility impact, and receive explicit approval before implementation.
- Verified research is evidence, not a template to copy wholesale. Record observed facts separately from inference, reconcile them against Overseer's decision ledger and anti-drift rule, adapt only compatible patterns, and surface conflicts for explicit decision before changing architecture.
- Enrollment credentials, provider tokens, OpenCode credentials, and pairing secrets never enter logs or conversation history.
- Desktop attachments are optional ordered inputs to a non-empty typed instruction. The renderer receives opaque upload state, never host paths; task admission atomically binds ready uploads to the authoritative submission event before OpenCode receives verified file parts.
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
   - ~~**Part 2 — Android end-to-end acceptance.**~~ The private read-only emulator gate proves the same flow through an authenticated enrolled foreground Android client. A controlled GPT Realtime speech turn causes exactly one task, the existing approval UI authorizes one mutation/test action, background teardown fences the original call, exact resume uses a new connection epoch, explicit recovery speaks the verified result once, and Reset publishes an empty generation 2. Stale/cross-device/cross-owner rejection remains covered deterministically, and all owned credentials, routes, media, ledger state, emulator data, and OpenCode threads are removed.
10. ~~Run failure, security, reconnect, cancellation, deletion, and full acceptance scenarios.~~ Deterministic failure/security/reconnect/cancellation/deletion coverage and the retained bounded live desktop/Android acceptance evidence close the first workable slice. Release-specific hardware and packaged-runtime checks remain a separate phase.
11. ~~Make the application voice-first and add the optional text workflow.~~ Desktop and Android center the enlarged orb and one start/stop control; the transcript/composer moves into a draggable bottom drawer with stable pinned scrolling. Desktop adds the auto-growing composer and bounded attachment delivery while Android remains text-only in the drawer.
12. ~~Complete headless and desktop device enrollment management.~~ The daemon CLI and desktop use the bundled JavaScript QR renderer. Voice settings opens an admin device panel with automatic five-minute QR issuance, active-device refresh, and confirmed revocation; Android retains its dedicated authenticated self-revocation path.

The Android Gemini host fixtures now cover simultaneous provider function-call batches, including partial and final cancellation, a matching late result, and checkpoint reconnect while a surviving call remains pending. This is deterministic coverage of the existing bounded lifecycle contract, not a new runtime capability.

Acceptance proceeded in stages: KDE/OpenAI first, foreground Android/OpenAI second, then Gemini on the established clients. Each completed vertical has a bounded end-to-end task loop plus platform-specific routing, interruption, reconnect, and cleanup evidence.

Every coherent implementation slice closes before the next slice begins or the current slice is committed: run its targeted verification, pass a scope-frozen `ultra-review` review-and-fix gate, rerun checks affected by safe scoped fixes, and record residual findings without pulling deferred features into scope. Then reconcile the delivered behavior, acceptance evidence, lifecycle/contracts, progress, and deferred scope against the relevant architecture, implementation plan, README, and testing notes. If those documents already agree, record a clean reconciliation and continue without churn; fix clear in-scope drift, but surface a genuine product/design conflict for explicit decision instead of improvising architecture.

The current checkpoint passes the full workspace check, every package build, the Java 21 Android build, the live per-session binding harness, and the live Kate-in-the-middle delegation, barge-in, backend-cancellation, active-steering, approval, and operator-question scenarios. The production sideband gate forces a connected daemon socket to close after dispatch, observes same-call reconnection, and requires one persisted delegation plus exactly one `sent` terminal callback with provider correlation present; its latest run completed one ordered task loop, transcribed the spoken `BUN` result, and left zero disposable OpenCode sessions. The lifecycle gate proves that transient control loss preserves the call, stale and duplicate end requests fail closed or become no-ops, explicit end cancels sideband reconnect, and accepted OpenCode work still reaches a durable terminal event without output to the closed call. A real casual Kate-in-the-middle run also preserved its bounded pre-subscribed `speaking → listening` transition evidence, matched the captured transcript, reported no renderer errors, and waited for explicit teardown before success. The active-steering gate sends a second synthesized utterance during one long operator episode and requires one accepted/completed task, one durable completed steer, one original delegation and terminal callback, a final operator result matching `OVERSEER_STEERED`, matching transcribed speech, and disposable-session cleanup. The binding gate creates two voice sessions with distinct disposable Terra/low threads, proves ordered task loops on each, restarts the runtime, resumes the exact recorded thread, rejects duplicate/unknown/missing bindings, and verifies zero disposable leftovers. The deterministic ContextSnapshot core persists and restores the exact bounded same-session/current-epoch projection across restart, rejects stale/duplicate-mismatched identities, hard-fences pre-Reset state, and conservatively fences upgraded Reset generations without inferring missing history. Its OpenAI startup consumer now withholds SDP release until chronological native role history is acknowledged, keeps bounded task background in tagged initial instructions, rejects stale/cross-session context, and never replays on a ready same-call reconnect. Gemini silent fresh-call reconstruction now delivers one fenced frozen snapshot to the authenticated KDE or Android owner and sends only its bounded finalized dialogue as chronological native `user`/`model` history; empty snapshots emit no history frame, stale/Reset/cross-session records fail closed, and daemon/client restart recaptures current eligible context. It is never provider-confirmed exact resume because the Developer API has no history-consumed acknowledgement; only same-call checkpoint reconnect is exact and replay-free. The normalized voice-update core atomically derives an eleven-row maximum payload-free projection per delegation, proves exact latest-eight progress coalescing over 10,000 events, retains only the latest waiting marker and first terminal marker, restores across restart/reconnect, fences Reset and mismatched identities, performs no pre-cutover inference, and is consumed silently by desktop and Android. Explicit late-result recovery now atomically claims the newest hidden result for the selected current-generation session, durably delivers only its normalized materialization to the authenticated owner, and rebinds an unacknowledged delivery across daemon/client reconnect without another surface. The bounded TaskSteer transcript-tail core atomically materializes only finalized same-session/current-Reset dialogue, proves strict item/UTF-8 budgets, structural exclusions, empty/legacy no-inference states, restart immutability, runtime propagation, and deterministic escaped OpenCode rendering; UI/provider request wiring and native history-role enforcement are not claimed. The Gemini provider gates prove the exact first setup frame and readiness barrier, provider-native content/audio envelopes, ID/name-correlated tool responses, deliberate `turnComplete`-before-transcript reordering with explicit release, newest-handle resumption, and fail-closed absent/nonresumable/invalid checkpoints plus ambiguous sends. The normalized integration gate additionally proves provider selection, setup-gated start, same-call generation advance with unresolved-call re-announcement, stale-generation fencing, durable OpenCode delegation, control reconnect, and one correlated terminal response. The desktop host gate proves TypeScript-only Electron sources, packaging-only CommonJS artifacts, pre-Electron `Assistant` audio-role setup, local-window media permission, deterministic 16 kHz capture conversion and 24 kHz playback scheduling, bounded normalized-control buffering, checkpoint-only reconnect, explicit-close fencing, a real local 48 kHz microphone/speaker context, and a sanitized credentialed two-utterance loop with per-turn settled release. Its deterministic production-host fixtures now cover Gemini silent fresh-call reconstruction, while the earlier credentialed KDE run did not exercise that path; recovery of an already-live call across daemon restart, audio replay, and target-policy ducking remain unclaimed. The settings gate used a real OpenAI call to apply and acknowledge both semantic and server VAD configurations, proved a fresh `gpt-realtime-2.1-mini` session created its exclusive Terra thread with `xhigh` effort, and round-tripped the same capability-driven defaults through the physical Android debug client. Test credentials, ADB forwards, temporary state, and disposable OpenCode threads were removed afterward. The approval and question gates retain their explicit correlated UI-only authority; voice has neither an approval nor a question-response tool.

The desktop and Android voice-guided coding gates are now both accepted against OpenAI GPT Realtime and OpenCode `1.18.10`. The Android gate's final 2026-07-31 run used only a harness-owned emulator microphone WAV, observed a new Realtime speech turn followed by one authoritative task, exercised the existing approval path, changed `acceptance-target.ts`, ran only `acceptance-target.test.ts`, recovered and spoke the verified result exactly once after foreground interruption and exact-session reconnect, verified an empty Reset generation 2, and completed with no retained audio or owned resources. The full workspace check passed 374 tests after that run.

The provider-free KDE session-library gate creates distinct A/B bindings, restarts the runtime, exact-resumes and resets A while retaining its audit boundary, exercises a failed then successful coupled deletion of B, verifies durable outstanding-work controls, and removes every disposable artifact without retaining content or provider material.

The physical Android OpenAI gate uses a disposable Tailnet endpoint and ledger. It proves one-use QR enrollment into a Keystore-protected per-device credential, authenticated HTTPS/WSS control, a two-turn foreground microphone/playback loop on the selected physical device, two accepted and terminal OpenCode tasks on one exact session/thread, replay on exact resume, explicit voice teardown, credential revocation, fresh-credential re-enrollment, and complete disposable cleanup. No credential, provider payload, transcript, or audio is retained as acceptance evidence.

The physical Android Gemini gate is unattended and opt-in. It drives three deterministic utterances through the production capture encoder/resampler while the physical microphone and audio graph remain active, measures native callbacks and continuous provider-seam forwarding, forces one durable operator task and a safe-checkpoint reconnect, crosses the post-second-reply boundary, requires three speaking/listening/release cycles, and verifies provider/control/media teardown. It retains only closed-vocabulary event kinds, counts, and pass/fail booleans; it deliberately does not claim that the passing run used live spoken microphone content.

For ongoing Android Gemini live-audio regression testing, the private emulator microphone gate is the preferred default: `OVERSEER_ANDROID_GEMINI_EMULATOR_ACCEPTANCE=1 bun run spike:android-gemini-emulator`. It uses `voice.heliasar.com` fixtures, the production Android microphone/playback graph, autonomous disposable enrollment, lifecycle fencing, and fail-closed cleanup without audible room playback. Use a physical phone only when the hardware or acoustic boundary itself is under test; see `docs/testing/android-gemini-voice.md`.

## Spike commands

The workspace pins Bun `1.3.14`, Java `21.0.2`, OpenCode SDK `1.18.10`, and Capacitor `8.4.2`.

```bash
bun install
bun run check
bun run spike:environment
bun run spike:opencode
bun run spike:opencode-control
bun run spike:opencode-binding
bun run spike:opencode-question
bun run spike:realtime
bun run spike:openai-webrtc
bun run spike:control-opencode
bun run spike:desktop-openai
bun run spike:desktop-voice-loopback
bun run spike:desktop-delegation
bun run spike:desktop-barge-in
bun run spike:desktop-cancellation
bun run spike:desktop-approval
bun run spike:desktop-question
bun run spike:desktop-steering
bun run spike:desktop-settings
bun run spike:desktop-gemini
bun run spike:desktop-session-library
bun run spike:android-gemini
bun run spike:android-openai-coding
bun run spike:android-openai-coding-emulator
bun run android:build
bun run android:install
```

`spike:opencode-control` must run against an OpenCode server that loaded this repository's `opencode.json`. A long-running server needs a restart after that file is first added. The spike harness never prints provider credentials or ephemeral tokens.

Live spike commands are strict gates: missing required provider access or a failed live assertion exits non-zero. The OpenCode contract spike is bounded by a 30-second deadline. Workspace package scripts invoke the pinned native TypeScript 7 compiler explicitly; TypeScript 6 remains installed only for Capacitor's compiler-API compatibility boundary.

`spike:control-opencode` expects a running `overseerd` plus `OVERSEER_CONTROL_TOKEN`. It sends one bounded no-tool task through the authenticated WebSocket and requires ordered `TaskAccepted`, finalized assistant text, and `TaskCompleted` events.

The coordinator-owned child fixture proves one child issue, bounded status/blocker/decision/completed reporting, semantic rejection of raw/private worker content, coordinator-authored structured-question routing, owning-client status recovery after control reconnect, exact-message report reconciliation after daemon/ledger restart, one-time durable consumption, parent-authority fencing, and explicit late-result retrieval after the provider call expires. The runtime seam is intentionally not a generic worker launcher: the owning coordinator integration supplies the bounded child execution and receives the opaque report capability as control metadata, never prompt prose.

## Worktree development environment

Codex worktree setup is a one-way contract: [`.codex/environments/environment.toml`](.codex/environments/environment.toml) contains only the setup/cleanup adapters and visible actions, and every operation delegates to the canonical task in [`mise.toml`](mise.toml). Setup requests a filesystem reflink of the main checkout's existing `node_modules` into an empty worktree and falls back to an independent copy when reflinks are unavailable; it never shares that writable directory. It always finishes with `bun install --frozen-lockfile` plus `mise run env:verify`. It copies no credentials, `.overseer` runtime state, media, build output, or Android state. The locked install may use the network when the local dependency seed/cache is incomplete.

All tasks run from the `mise.toml` project root:

| Task                                                   | Prerequisites and effect                                                                                                                                                                                                   |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mise run bootstrap`                                   | Git and GNU `cp`; seeds only an absent worktree `node_modules`, performs the locked Bun install, and validates Bun 1.3.14, Java 21, Electron, media tools, ADB, and Android SDK 36.                                        |
| `mise run env:verify`                                  | Read-only prerequisite validation; reports the first missing project-local or system dependency.                                                                                                                           |
| `mise run check`                                       | Full format, lint, typecheck, and deterministic test gate; no external service or credential.                                                                                                                              |
| `mise run test`                                        | Full Bun test suite. `mise run test:focused -- <paths-or-filters>` runs a selected subset.                                                                                                                                 |
| `mise run format:check`                                | Read-only oxfmt check. `lint` and `typecheck` expose the corresponding repository gates separately.                                                                                                                        |
| `mise run build`                                       | Builds the unpackaged production bundles into ignored worktree-local output; it does not build, install, sign, or publish a desktop package.                                                                               |
| `mise run release:build -- --version <SemVer>`         | Stages the unsigned Linux package-root payload below `dist/release/`; it never installs, enables services, signs, or publishes. See the [desktop packaging foundation](docs/architecture/desktop-packaging-foundation.md). |
| `mise run release:native:validate -- <identity args>`  | Validates the native payload layout, modes, inactive-daemon contract, immutable identity, and payload digest. See [native Linux packages](docs/native-linux-packages.md).                                                  |
| `mise run package:arch:build -- <package args>`        | Builds an unsigned Arch package and directly installs/validates it inside a disposable Arch container; local execution does not publish it.                                                                                |
| `mise run package:debian:build -- <package args>`      | Builds the deterministic standalone Debian package below `dist/native/debian/`; local execution does not install, sign, or publish it.                                                                                     |
| `bun run release:saga:build`                           | Builds and validates the deterministic `linux/amd64` native-service archive for the root `package.json` version. Output is local only; publication is tag-workflow owned.                                                  |
| `bun run release:saga:validate -- <archive> --smoke`   | Verifies the immutable archive layout, manifest, personas, ELF target, daemon version, loopback health, and authenticated control boundary.                                                                                |
| `mise run package:flatpak:build -- --version <SemVer>` | Builds the private installable production Flatpak below `dist/flatpak/`; packaged clients target the canonical Saga service and require a control token at launch. It does not install, sign, or publish.                  |
| `mise run daemon:dev`                                  | Requires `OPENAI_API_KEY`; derives matching checkout-specific port, token, URL, and `.overseer` database defaults, then restarts the local daemon on source changes. Remote URL overrides are rejected.                    |
| `mise run desktop:dev`                                 | Runs a checkout-specific Vite renderer with CSS/module reload and watched main/preload builds that restart Electron automatically. The profile and development ports remain worktree-local; explicit overrides still win.  |
| `bun run test:integration:saga`                        | Explicit read-only local-app/Saga lane. It fails unless the exact opt-in flag, WSS endpoint, and separate control token below are present; the normal test gate skips it.                                                  |
| `bun run test:integration:saga-production`             | Explicit live packaged-app/Saga lane. It stages and launches the standalone production artifact, verifies sanitized renderer health/session access and no local fallback, then removes its test-owned process and output.  |
| `mise run android:build`                               | Syncs Capacitor and assembles the debug APK with Java 21; mutates ignored worktree build output only.                                                                                                                      |
| `mise run android:test`                                | Syncs assets and runs host-side debug JVM tests, including the native encrypted-credential envelope contract. `android:test:device` additionally requires one unlocked ADB device.                                         |
| `mise run android:run`                                 | Requires at least one authorized online ADB device; builds, installs, and launches the Debug app on every connected device. Any device failure makes the task fail.                                                        |
| `mise run cleanup`                                     | Refuses to run outside `CODEX_WORKTREE_PATH`; removes only the enumerated copied dependencies and generated build directories, preserving source, credentials, and `.overseer` history.                                    |

Android Debug installs side by side as `com.heliasar.overseer.dev` with the launcher label
**Overseer Dev**. Release remains `com.heliasar.overseer` / **Overseer** and retains its immutable
versioning and protected signing gates.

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

Use a distinct loopback daemon port and control URL per checkout. Ordinary development and tests
reject remote control URLs. Packaged desktop clients always select
`wss://overseer.heliasar.com/v1/control`; they do not start or fall back to a local daemon, and
`OVERSEER_CONTROL_URL` overrides are rejected. `OVERSEER_CONTROL_TOKEN` remains Electron-main-only
and must be supplied by the production launch environment. Both package launchers set the explicit
internal `OVERSEER_RUNTIME_ENVIRONMENT=production` marker before Electron starts. Android retains its explicit,
Keystore-protected enrollment origin; production enrollment must use the Saga-issued QR.

The only local-app/Saga test lane is read-only: it calls `/health` and authenticated
`GET /v1/sessions`, and never creates, updates, or deletes Saga state. It is disabled in the normal
test suite. Run it only with all three explicit inputs (values intentionally omitted):

```sh
OVERSEER_SAGA_INTEGRATION_READ_ONLY=I_UNDERSTAND_THIS_TARGETS_SAGA_READ_ONLY \
OVERSEER_SAGA_INTEGRATION_CONTROL_URL=wss://overseer.heliasar.com/v1/control \
OVERSEER_SAGA_INTEGRATION_CONTROL_TOKEN=... \
bun run test:integration:saga
```

Missing or malformed opt-in, endpoint, or authentication configuration fails before any network
request. The live voice scenarios additionally require healthy OpenCode and `codex-voice` services
plus their explicitly supplied credentials. Native package recipes, signing, publishing,
private-remote updates, and public distribution remain absent.

The stronger packaged-app lane exercises the actual staged renderer, preload, Electron main
process, and canonical production route. It never discovers or copies a Saga credential: the
caller must provide the protected production token and the inspected native EWC artifact. It also
fails before launch if a local `overseerd` process or port 8787 listener already exists, checks the
same invariant while the artifact is connected and after exact process-group cleanup, and emits
only booleans, fixed keys, counts, and cleanup state. The normal test suite never runs this lane.

```sh
OVERSEER_SAGA_PRODUCTION_ARTIFACT_READ_ONLY=I_UNDERSTAND_THIS_LAUNCHES_THE_PRODUCTION_APP_AGAINST_SAGA_READ_ONLY \
OVERSEER_CONTROL_TOKEN=... \
EWC_NATIVE_ARTIFACT=/absolute/path/to/electron-wayland-clickthrough.linux-x64-gnu.node \
bun run test:integration:saga-production
```

`EWC_NATIVE_ARTIFACT` must belong to the clean dependency checkout at the exact commit pinned by
Overseer; the existing release builder verifies its metadata, commit, bytes, and Electron 42.3
contract. `OVERSEER_CONTROL_URL` must remain unset because packaged production always selects the
canonical Saga endpoint. Missing confirmation, token, artifact, or a supplied URL override fails
before any network request.

### Android release identity and signing configuration

Android Debug remains `versionCode=1`, `versionName=1.0`, and uses the normal Android debug
signing behavior. An explicit Release build instead requires the repository's immutable producer
identity: a strict `vX.Y.Z` tag matching `package.json` and the exact clean 40-character source
commit resolved by that tag. The release-only Gradle contract derives `versionName=X.Y.Z` and a
monotonic, collision-free Android `versionCode`; callers cannot supply either value independently.
It also records the full tag and source commit in generated release `BuildConfig` metadata.

Release signing is read only from the owner-protected properties file named by
`OVERSEER_ANDROID_SIGNING_PROPERTIES`. Both that file and its PKCS12 keystore must be outside the
repository with owner-only permissions, and the fixed key alias is `heliasar-overseer-release`.
No password or keystore is accepted from source or normal build output. The identity and signing
configuration can be checked without producing an APK or AAB:

```sh
OVERSEER_ANDROID_SIGNING_PROPERTIES=/protected/path/signing.properties \
./apps/android/android/gradlew -p apps/android/android \
  :app:validateAndroidReleaseIdentity :app:validateAndroidReleaseSigning \
  -PoverseerReleaseTag=vX.Y.Z \
  -PoverseerReleaseSourceCommit=<40-lowercase-hex-commit> \
  --console=plain
```

Missing or malformed inputs fail closed. Signing files inside the repository or with permissive
access are rejected, as are dirty or mismatched source identities and a release tag reused for a
different commit. Release artifact production, installation, publication, and store integration
remain separate work.

## Saga native-service canary

Overseer owns its Saga artifact and installed-acceptance contracts. A strict `vX.Y.Z` tag whose
version matches the root package and whose commit is on `main` builds the archive twice, requires
identical SHA-256 digests, publishes it once to the generic package registry, reads the bytes and
sidecar back, and dispatches the digest-bound scoped deployment workflow. The workflow accepts no
mutable branch or package alias.

The scoped path validates the downloaded artifact again, invokes the central locked installer, runs
the producer-owned installed acceptance, and then invokes the separately guarded central activation
controller. Activation rechecks the installed identities and process before proving loopback health;
without both explicit Saga approval gates it stops before any systemd mutation. Planned public ingress is
`https://overseer.heliasar.com` to loopback origin `http://127.0.0.1:8787`, but ingress convergence is
separately authorized only after installed acceptance and an exact plan digest exist.

## Documentation

Canonical project notes live in the HeliasMind Obsidian vault:

```text
30 Areas/Projects/BexOS/overseer/Architecture.md
30 Areas/Projects/BexOS/overseer/Implementation Plan.md
30 Areas/Projects/BexOS/overseer/overseer.md
```

The architecture note is the behavioral specification. The implementation plan is the spike-first delivery sequence and acceptance checklist. Native packaging, installation, and publication commands will be added only in the dedicated packaging slice.

The implemented protocol and persistence contract is recorded in [`docs/architecture/phase-2-foundation.md`](docs/architecture/phase-2-foundation.md).
The runnable daemon/operator boundary and crash-recovery state machine are recorded in [`docs/architecture/operator-control-runtime.md`](docs/architecture/operator-control-runtime.md).
The implemented settings ownership, persistence, application, and client contract is recorded in [`docs/architecture/settings-control.md`](docs/architecture/settings-control.md).
The persona package, immutable snapshot, prompt projection, and unified spoken-execution contract is recorded in [`docs/architecture/persona-packages.md`](docs/architecture/persona-packages.md).
The unsigned Linux package-root contract is recorded in [`docs/architecture/desktop-packaging-foundation.md`](docs/architecture/desktop-packaging-foundation.md).
Repository-local spike results are recorded in [`docs/spikes`](docs/spikes/README.md).
The evidence-only OpenCode dispatch probe and its no-auto-replay limit are recorded in [`docs/spikes/opencode-ambiguous-dispatch-reconciliation-2026-07-28.md`](docs/spikes/opencode-ambiguous-dispatch-reconciliation-2026-07-28.md).
The codex-voice synthetic caller/listener harness is recorded in [`docs/testing/desktop-voice-loopback.md`](docs/testing/desktop-voice-loopback.md).
The desktop session-library lifecycle gate is recorded in [`docs/testing/desktop-session-library.md`](docs/testing/desktop-session-library.md).
The desktop/Android light-theme contract and visual acceptance checks are recorded in [`docs/testing/ui-theme.md`](docs/testing/ui-theme.md).
The current voice-first interaction, attachment, QR, and device-management contracts are recorded in [`docs/architecture/desktop-interaction-and-enrollment.md`](docs/architecture/desktop-interaction-and-enrollment.md).
