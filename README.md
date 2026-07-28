# overseer

`overseer` is the persona-agnostic realtime voice runtime for BexOS. It gives a selected persona a manually started, full-duplex voice presence while a dedicated OpenCode operator thread remains authoritative for consequential reasoning, tools, permissions, and task outcomes.

> **Status:** the durable operator/control spine and first KDE desktop product shell are green. The desktop now combines the Codex-inspired voice orb, real OpenAI WebRTC media, authenticated task control, client-mediated operator delegation, and codex-voice caller/listener acceptance. Read-only delegation, synthetic-utterance barge-in, explicit correlated backend cancellation, one-time approval for a harmless mutation, and structured operator questions are proven end to end; consult-assisted behavior remains before the KDE/OpenAI vertical is complete.

## First workable slice

The first release checkpoint is deliberately narrow:

- KDE desktop and foreground Android clients; iOS and background voice are deferred.
- OpenAI Realtime and Gemini Live, selected when a session starts with no mid-call failover.
- Provider-native direct media: OpenAI uses client WebRTC plus a daemon sideband; Gemini uses a client WebSocket and forwards normalized tool events through `overseerd`.
- One stable OpenCode operator thread rooted in this project.
- A deterministic `overseerd` control service for authentication, ordering, replay, persistence, approvals, and task correlation.
- Durable finalized dialogue and normalized task history until explicit per-session or delete-all removal.
- Tailnet access and one-time QR enrollment for Android, with revocable credentials stored in Android Keystore.

The first slice does not include coding-thread coordination, consult workers, CUA, generated presentation surfaces, distributed orchestration, wake words, push-to-talk, offline action queues, or automatic provider failover.

## Architecture

```mermaid
flowchart LR
    U["User"]
    D["KDE desktop"]
    A["Foreground Android"]
    OA["OpenAI Realtime<br/>WebRTC"]
    GL["Gemini Live<br/>WebSocket"]
    OVR["overseerd<br/>control and history"]
    OC["OpenCode 1.18.7<br/>dedicated operator thread"]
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
| Consequential task interpretation and planning                | OpenCode operator                        |
| Tools, mutations, artifacts, approvals, and completion status | OpenCode operator                        |
| Identity, ordering, replay, correlation, pairing, and history | `overseerd`                              |
| Durable autobiographical memory                               | Honcho through explicit promotion policy |

`overseerd` is not another reasoning agent. It transports and normalizes decisions; it does not interpret intent, choose tools, approve actions, or rewrite outcomes. OpenCode approval requests are mirrored verbatim in Overseer, and voice alone never constitutes approval.

## Operator configuration

Development and acceptance testing use the normal tier to conserve priority capacity:

```yaml
operator:
  backend: opencode
  model: openai/gpt-5.6-terra
  variant: low
  service_tier: normal
```

The release profile remains `openai/gpt-5.6-terra-fast`, variant `medium`, on the priority tier. Switching profiles is explicit and requires the pinned operator thread identity to match; Overseer never silently substitutes a model or tier.

`overseerd` selects `development` by default. A release launch must set `OVERSEER_OPERATOR_PROFILE=release` and use a pinned thread whose recorded model identity matches that profile.

The thread is verified by configured identity at startup, never inferred from title, recency, or current UI focus. `overseerd` reuses the existing OpenCode `1.18.7` service on the machine's tailnet address at port `9595`; Overseer clients never receive or call that endpoint directly.

## Technology stack

| Layer                  | Choice                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------- |
| Repository and runtime | Bun workspaces with exact dependency pins                                                    |
| Language               | Strict TypeScript; Java only at the current Android-native boundary                          |
| Quality toolchain      | Oxlint, Oxfmt, and native TypeScript 7; TypeScript 6 API only for Capacitor tooling          |
| Shared UI              | React and Vite                                                                               |
| Desktop                | Electron                                                                                     |
| Android                | Capacitor 8 with focused native plugins where WebView behavior is insufficient               |
| Control service        | Bun HTTP/WebSocket service                                                                   |
| Persistence            | SQLite through `bun:sqlite`, explicit migrations, owner-only filesystem permissions          |
| Protocol validation    | Zod discriminated unions                                                                     |
| OpenCode integration   | Exact-pinned `@opencode-ai/sdk` `1.18.7` behind an adapter                                   |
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
  client-ui/           # shared React DOM interface
  platform/            # typed media, lifecycle, and secure-storage ports
  provider-openai/     # WebRTC client and daemon-side sideband adapter
  provider-gemini/     # WebSocket client, event forwarding, and turn assembly
  opencode-operator/   # pinned-thread adapter and approval/event normalization
```

The protocol, session reducer, Gemini turn assembler, Android shell, and control ledger now exist. The remaining directories are introduced only when their delivery phase starts.

## Core invariants

- Exactly one client owns the active voice session; other enrolled clients may inspect history and task state.
- Sessions are manual and full-duplex, ending explicitly or by defined timeout.
- OpenCode remains the sole execution and approval-policy authority.
- Normalized events are persisted before publication; state-changing commands are idempotent and retry-safe.
- Barge-in stops speech, not backend execution. Cancellation is a separate acknowledged command.
- Finalized user/assistant dialogue and task events persist until explicit deletion; raw audio, interim deltas, hidden reasoning, and consult transcripts do not.
- Future consult agents receive read-only memory tools, and their transcripts are structurally excluded from Honcho ingestion.
- Enrollment credentials, provider tokens, OpenCode credentials, and pairing secrets never enter logs or conversation history.

## Delivery order

1. ~~Freeze the observed environment and prove the OpenCode server/thread/approval contract.~~
2. ~~Implement the versioned protocol, deterministic reducer, SQLite event ledger, replay, and deletion semantics.~~
3. Complete the KDE desktop OpenAI vertical. The product UI, media path, control integration, manual operator task, automatic read-only and approval-gated mutating delegation, deterministic barge-in, explicit backend cancellation, and structured operator questions are implemented and proven; the consult-assisted voice scenario remains.
4. Prove and integrate the KDE desktop Gemini adapter, including deliberately reordered transcript events.
5. Add history, QR enrollment, revocation, and verbatim approval UX.
6. Complete both providers on a physical foreground Android device.
7. Run failure, security, reconnect, cancellation, deletion, and full acceptance scenarios.

Acceptance is staged: KDE/OpenAI first, foreground Android/OpenAI second, then Gemini on the established clients. Each vertical gets one bounded end-to-end task loop; platform-specific routing and interruption checks run when the corresponding live feature and hardware exist.

The current checkpoint passes the full workspace check, every package build, and the live Kate-in-the-middle delegation, barge-in, backend-cancellation, approval, and operator-question scenarios. The approval gate uses a disposable OpenCode session and ignored marker: it requires one verbatim provider approval, no mutation before the explicit desktop response, one correlated `ApprovalRespond`, mutation afterward, one durable completion, and transcribed spoken delivery. Voice has no approval tool or approval authority. The question gate uses a disposable Terra/low OpenCode session and requires one structured provider question, no answer before explicit form submission, one task- and question-correlated `QuestionRespond`, exact ordered `string[][]` answers, resumed completion, and transcribed spoken delivery. Voice has no question-response tool.

## Spike commands

The workspace pins Bun `1.3.14`, Java `21.0.2`, OpenCode SDK `1.18.7`, and Capacitor `8.4.2`.

```bash
bun install
bun run check
bun run spike:environment
bun run spike:opencode
bun run spike:opencode-control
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
bun run android:build
bun run android:install
```

`spike:opencode-control` must run against an OpenCode server that loaded this repository's `opencode.json`. A long-running server needs a restart after that file is first added. The spike harness never prints provider credentials or ephemeral tokens.

Live spike commands are strict gates: missing required provider access or a failed live assertion exits non-zero. The OpenCode contract spike is bounded by a 30-second deadline. Workspace package scripts invoke the pinned native TypeScript 7 compiler explicitly; TypeScript 6 remains installed only for Capacitor's compiler-API compatibility boundary.

`spike:control-opencode` expects a running `overseerd` plus `OVERSEER_CONTROL_TOKEN`. It sends one bounded no-tool task through the authenticated WebSocket and requires ordered `TaskAccepted`, finalized assistant text, and `TaskCompleted` events.

## Documentation

Canonical project notes live in the HeliasMind Obsidian vault:

```text
30 Areas/Projects/BexOS/overseer/Architecture.md
30 Areas/Projects/BexOS/overseer/Implementation Plan.md
30 Areas/Projects/BexOS/overseer/overseer.md
```

The architecture note is the behavioral specification. The implementation plan is the spike-first delivery sequence and acceptance checklist. Product development and packaging commands will be added as those applications are implemented.

Repository-local spike results are recorded in [`docs/spikes`](docs/spikes/README.md).
The implemented protocol and persistence contract is recorded in [`docs/architecture/phase-2-foundation.md`](docs/architecture/phase-2-foundation.md).
The runnable daemon/operator boundary and crash-recovery state machine are recorded in [`docs/architecture/operator-control-runtime.md`](docs/architecture/operator-control-runtime.md).
The codex-voice synthetic caller/listener harness is recorded in [`docs/testing/desktop-voice-loopback.md`](docs/testing/desktop-voice-loopback.md).
