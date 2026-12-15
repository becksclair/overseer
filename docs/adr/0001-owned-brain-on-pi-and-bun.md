# ADR 0001: Owned Brain Substrate on Pi, Bun Native Primitives, and Zod

- **Status:** Accepted
- **Proposed:** 2026-11-29
- **Accepted:** 2026-12-01
- **Evidence:** [Minimal Agent Harness, Spike 0](../spikes/minimal-agent-harness-2026-11-29.md)

## Context

Today, `overseerd` is strictly a transport and persistence daemon whose operator reasoning is delegated to a T3 Code thread rooted at `~/.overseer/operator`. That creates two structural failures for a general-purpose personal bot:

1. **Boot fragility:** `overseerd` refuses to start if T3 Code is offline or its 30-day MCP token expires (`apps/control/src/main.ts`, `apps/control/src/t3-operator-manager.ts`).
2. **Coding-harness mismatch:** Coding harnesses impose workspace-oriented system prompts, opaque compaction, and coding safety models that fight general-purpose personal assistant turns, routines, and OS-level tools.

At the same time, rewriting `overseerd` in Rust would discard the existing TypeScript control plane (`apps/control`, `@overseer/protocol`, desktop main, Android contract) and leave TypeScript's first-class provider/OAuth/MCP ecosystem for negligible runtime savings on an I/O-bound daemon.

Spike 0 proved `@earendil-works/pi-agent-core@1.6.0` and `@earendil-works/pi-ai@1.6.0` under Bun `1.4.5`, TypeScript `7.0.2`, and `scripts/build-mac-app.ts`'s `bun build --compile` pipeline (adding 1.5 MiB and 0.2 s compile time).

## Decision

1. **Reverse the "no reasoning in `overseerd`" invariant.** `overseerd` owns its general-purpose agent brain loop, prompt assembly, typed subagent orchestration, tool policy, compaction boundary, and durable transcript ledger. T3 Code is demoted to a lazy coding worker lane (ADR 0003).
   - The daemon creates the session and its generation before an operator attaches. Persist the driver per generation and attach its opaque backend target lazily. Recovery reconciles an existing handoff on its original driver. The driver setting applies to new generations.
   - Keep T3 inspection and settlement inside the T3 adapter. Give child and routine runs their own records so background work can run while the foreground task is active.
2. **Stay on TypeScript + Bun `1.4.5+` for the daemon; reserve Rust for native edges.** Native performance or OS-integration edges (`sky-cua`, macOS Accessibility/input helpers, audio/network bridges, standalone native MCP servers) may be written in Rust or Swift and orchestrated by `overseerd`.
3. **Adopt `@earendil-works/pi-agent-core` + `@earendil-works/pi-ai` behind a strict quarantine boundary:**
   - Wrap Pi inside a single dedicated workspace package (`@overseer/brain-operator`) implementing a neutral `@overseer/operator-contract`.
   - Pi types, message shapes, and provider internals must never leak into `apps/control`, `@overseer/protocol`, desktop, or Android.
   - Pin exact Pi versions (no `^` / `~`). Because Pi ships frequently (three releases in nine days during Spike 0) and pulls ~87 transitive packages (including unused vendor SDKs), every Pi bump is an explicit, gated change that reruns the compiled-binary packaging check.
4. **Use a typed subagent architecture + adapted base bot prompt:**
   - Compose the brain's system prompt from an Overseer-adapted base operational prompt (modeled on `grok-bot.md`'s delegation, safety, and tool discipline) layered with Kate's persona and Hindsight memory context.
   - Keep `executor`, `quietPrep` and stock T3 `coding` separate from the main interactive transcript. As of 2026-12-15 the same foreground DeepSeek High operator handles desktop images and targeting. Each image is transient input to the matching Pi continuation. No vision subagent or model switch is involved.
   - Map each subagent type to its default `(model, effort)` tandem and tool policy in a single user-editable config file (ADR 0002).
5. **Carry Spike 0 and pre-Stage-3 operational conditions as hard invariants:**
   - **Bundled OAuth registration:** Call `registerBunOAuthFlows()` from `@earendil-works/pi-ai/bun-oauth` once at `overseerd` startup so `bun build --compile` embeds OAuth flows statically (preventing runtime `Cannot find module '/$bunfs/root/openai-codex.js'` failures).
   - **Pre-turn auth check:** Require a credential from `Models.getAuth()` before dispatch. Treat an absent credential or a typed refresh error as unavailable under ADR 0002.
   - **WebSocket transport & upfront Pi hardening (`openai-codex`):** Pi `1.6.0` already implements `wss://chatgpt.com/backend-api/codex/responses` with Bun proxy subclassing, per-session connection pooling (5 min idle / 45 min max age), and connection-scoped `previous_response_id` delta continuation on `transport: "auto"` / `"websocket-cached"` with zero extra dependencies (`ws` is not used). Before building `@overseer/brain-operator` on top of Pi in Stage 3, **fix all three Pi `1.6.0` WebSocket gotchas cleanly upfront** (via `@overseer/brain-operator` lifecycle enforcement plus Bun `patchedDependencies` / upstream PR where Pi itself is defective) so we do not build on a shaky foundation:
     - **Resource teardown & timer hygiene:** `pi-agent-core` never calls `cleanupSessionResources(sessionId)`, and pooled WebSockets hold ref'd 5-minute idle timers. Enforce `cleanupSessionResources(sessionId)` on every session close and daemon shutdown inside `@overseer/brain-operator`, and patch/unref idle pool timers so idle sockets can never hang shutdown.
     - **Recoverable SSE fallback:** Any single WebSocket transport failure permanently pins that `sessionId` to SSE in Pi's `websocketSseFallbackSessions` map. Patch or wrap fallback handling so transient blips recover cleanly (with backoff/reset via `resetOpenAICodexWebSocketDebugStats` and telemetry via `getOpenAICodexWebSocketDebugStats`) instead of silently downgrading long-lived sessions forever.
     - **Upgrade header and compiled WebSocket check:** Verify the expected upgrade header on the wire before patching its casing. Use SSE for the first opt-in trial. Gate `transport: "auto"` in `bun build --compile` (verifying Bun `1.4.5`'s `class extends WebSocket` + `{ headers }` handshake, `connectionsReused >= 1`, `deltaRequests >= 1`, and clean abort/teardown) in CI on every Pi bump. Keep `transport: "sse"` as the explicit fallback.
   - **Exclude Pi's Anthropic OAuth stealth mode:** Pi's `sk-ant-oat` OAuth path injects a `"You are Claude Code..."` system prompt and rewrites tool names, violating Overseer's prompt purity invariant. Never register `auth.oauth` on Pi's `anthropicProvider()` (ADR 0002).
   - **Steer vs. abort semantics:** Pi's `steer()` queues input to run after the current tool batch finishes; it does not preempt a running tool. When voice or the user redirects a slow in-flight tool, abort via `AbortController`. Reconcile any effect already in flight under ADR 0002 before re-prompting (Spike 0 verified Codex accepts the post-abort transcript because Pi strips aborted assistant messages on replay; on WebSocket, Pi also evicts the aborted socket cleanly).
   - **Shared SQLite database, separate store modules:** Persist `agent.state.messages` (including `thinking` blocks with `thinkingSignature`, `responseId`, and aborted messages) in a dedicated `brain_transcripts` store/migration module sharing Overseer's SQLite database file—never inside the 7.1k-line `apps/control/src/ledger.ts`. Rehydrate each `Agent` from persisted messages and tool declarations only; never pass a duplicate `systemPrompt` on rehydration, because the leading `system` message already owns it.
6. **Standardize on Zod for boundary validation:**
   - Use **Zod** for tight schema validation of all new configuration files (model/subagent config, routine definitions, hook configs), plugin manifests, internal service interfaces, and tool input/output contracts.
7. **Prefer Bun native built-ins over external npm dependencies.** New daemon modules (scheduler, routine/plugin loaders, transcript store, watch-rule persistence, MCP transports) default to Bun `1.4.5+` built-in primitives before introducing third-party packages:
   - `bun:sqlite` for dedicated brain, scheduler, and watch-rule stores.
   - `Bun.cron.parse` for next-run evaluation in the routine’s stored time zone. The daemon owns the timer and occurrence claim.
   - `Bun.YAML` and `Bun.TOML` for Markdown frontmatter (`SKILL.md`, routine definitions) and config/plugin manifests.
   - `Bun.markdown` for structured Markdown parsing where needed.
   - `Bun.JSONL` for streaming NDJSON/JSONL traces or external worker streams (e.g., `claude -p --output-format stream-json`).
   - `Bun.Glob` for discovering skills, routines, and plugins on disk.
   - `Bun.file` / `Bun.write` (with temp-file + rename for atomic persistence), `Bun.serve`, `Bun.spawn`, and `Bun.CryptoHasher`.
8. **Enforce continuous verification in Cloud CI (GitHub Actions):**
   - Stand up `.github/workflows/ci.yml` at the start of Stage 1 (pinned to Bun `1.4.5`) running on every PR and push to `main`: `bun run check` (`format:check`, `lint`, `typecheck`, full deterministic test suite), `bun run verify:task-dispatch`, and a macOS compiled-binary (`bun build --compile`) packaging & offline-startup smoke job.
   - Expand CI with each stage: Stage 2 adds deterministic scheduler/missed-wake and `WatchRulesBroker` persistence tests; Stage 3 adds the compiled-binary OAuth/WebSocket/brain smoke gate (mocked/local transport in CI, live smoke on release) and the ~15-attack sandboxed prompt-injection test suite.

**Stage 1 implementation update (2026-12-11).** The compiled offline-startup smoke runs on Linux in GitHub Actions. macOS packaging is verified locally. See the [CI workflow](../../.github/workflows/ci.yml) and [Stage 1 exit checks](../architecture/harness-migration-roadmap.md#stage-1--pure-decoupling-zero-pi-dependency).

**Stage 3 preflight update (2026-12-11).** Evidence from pinned Pi `1.6.0` replaces the planned patches. The `openai-beta: responses_websockets=2026-02-06` header already reaches the wire, so leave its casing alone. An idle pooled socket holds the process open even when its timer is unref'd, so the fix is `cleanupSessionResources` on close and shutdown, not a timer patch. Bounded SSE recovery resets only the affected session through `resetOpenAICodexWebSocketDebugStats(sessionId)`. No `patchedDependencies` are needed. See the [Pi transport preflight](../spikes/pi-transport-preflight-2026-12-11.md).

**Stage 3 default switch update (2026-12-15).** Brain (`brain`) is now the global default operator driver for new session generations and Reset (`OVERSEER_OPERATOR_DRIVER` defaults to `brain` when unset, and `Ledger.operatorDriver` matches). Existing pinned generations and stored history remain untouched on their recorded driver, and explicit `t3` overrides via `OVERSEER_OPERATOR_DRIVER=t3` or Settings > Operator driver remain honored. Fireworks DeepSeek High foreground configuration and stock T3 coding delegation (production Astra High) are preserved unchanged. Reusable desktop QA (`scripts/desktop-qa`) uses the same Brain default, pinning `t3` explicitly only for `--attachments`.

## Consequences

- **Positive:** Complete ownership of persona, prompt purity, subagent isolation, memory injection, compaction, and multi-model routing inside one compiled binary (`Helpers/overseerd`). Zero coding-harness prompt bleed. Strict Zod-validated boundaries with minimal external dependency sprawl beyond Pi and Zod.
- **Negative / Risks:** Pi's fast release cadence and large transitive dependency tree require disciplined version pinning and a permanent compiled-binary gate in build/release verification. `skipLibCheck: true` remains required in TypeScript due to a transitive `gaxios`/`@types/bun` `fetch` mismatch.
- **Reversibility:** Because Pi is isolated inside `@overseer/brain-operator` behind `@overseer/operator-contract` and the SQLite ledger owns transcript state, swapping `pi-agent-core` for a thin custom loop over `pi-ai` (or another driver) does not require rewriting `apps/control` or migrating the UI/protocol.
