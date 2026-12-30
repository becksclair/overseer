# ADR 0002: Provider-Agnostic Model Routing, Tandems, and Fail-Closed Auth

- **Status:** Accepted
- **Proposed:** 2026-11-29
- **Accepted:** 2026-12-01
- **Evidence:** [Minimal Agent Harness, Spike 0](../spikes/minimal-agent-harness-2026-11-29.md)

## Context

Overseer runs several distinct classes of LLM work with very different latency, reasoning, and cost profiles:

1. **Realtime voice (`GPT-Live-1.1`) and fast classification (`Decisions`):** Run on metered `OPENAI_API_KEY`.
2. **Everyday Operator brain turns and subagents:** Range from trivial file sorting and quiet background prep to deep web research or drafting complex documents.
3. **Background routines and watch triage:** Frequent, latency-sensitive runs where fast, inexpensive cloud models avoid burning primary subscription or API quota.

Because we are building a custom harness inside `overseerd`, the routing layer should be **completely provider-agnostic**—capable of dispatching any task or subagent to OpenAI, Ollama Cloud, or Claude via whichever auth mechanism is configured, without hardcoding assumptions about one vendor.

Spike 0 proved Pi's `openai-codex` subscription route (`chatgpt.com/backend-api/codex/responses`, 5 GPT-6 models, prompt purity, signed reasoning replay, fail-closed by construction) and Ollama `:cloud` models (`gpt-oss:120b-cloud` at 0.72 s TTFT, `glm-5.3:cloud` at 0.74 s TTFT, 10/10 tool calls).

## Decision

1. **Provider-agnostic model & tandem catalog (Zod-validated config).**
   - Define a curated catalog of **`(provider, model, effort)` tandems** in a Zod-validated configuration file, each with a concise description of what it excels at (e.g., fast/cheap sorting & triage, everyday assistant, deep research, legal/long-form drafting).
   - Pairing `model` + `effort` as an indivisible tandem prevents a router from accidentally combining a strong model with an inappropriate reasoning effort for a given task.
   - Validate each tandem's `effort` against the target model's supported reasoning levels in Zod (e.g., Claude 5.x models cannot disable thinking `off: null`, and Ollama Cloud `glm-5.3` rejects `none`/`medium`).
   - Map each typed subagent (`executor`, `quietPrep`, `coding`) and routine to a default tandem or to adaptive routing in the same config file.
2. **Adaptive per-task routing via the `Decisions` API:**
   - When adaptive routing is enabled for an Operator task or subagent dispatch, call `Decisions` **once per task/subagent dispatch** to pick the best tandem from the curated catalog.
   - Routing once per dispatch (rather than per turn) preserves prompt-cache locality while matching model intelligence and cost to the task.
3. **Supported provider backends (all first-class behind Pi / `TurnDriver`):**
   - **OpenAI subscription (`openai-codex`):** Primary OpenAI subscription route (proven in Spike 0; no dedicated SIWC OAuth client registration required right now). Note that in Pi `1.6.0`, **only `openai-codex` supports WebSocket transport** (`wss://chatgpt.com/backend-api/codex/responses` with `previous_response_id` delta continuation on `transport: "auto"`), whereas plain `openai` (`/v1/responses` / SIWC) is SSE-only. Enable `transport: "auto"` once the quick compiled-binary WebSocket smoke gate passes (ADR 0001).
   - **Optional Ollama Cloud (direct HTTPS endpoint `https://ollama.com/v1`):** Register a custom `ollama-cloud` provider via `createProvider({ baseUrl: "https://ollama.com/v1", api: openAICompletionsApi() })` authenticated with `Authorization: Bearer <OLLAMA_API_KEY>` from Overseer's `0600` store (fail-closed when unset).
     - **Direct HTTPS model slugs drop the local-daemon `:cloud`/`-cloud` suffix:** Verified live via `GET https://ollama.com/v1/models`: `glm-5.3` (1M ctx, default effort `max`, supports `low`/`high`/`max`), `deepseek-v4.1-flash` (1M ctx, text+image, default `high`, supports `none`/`low`/`high`/`max`), and `gpt-oss:120b` (131k ctx, default `medium`, supports `low`/`medium`/`high`).
     - Configure explicit per-model `thinkingLevelMap` and low/none tandem efforts for fast `quietPrep`/routines (otherwise `glm-5.3` defaults to `max` reasoning), and benchmark `glm-5.3` vs. `deepseek-v4.1-flash` on `https://ollama.com/v1/chat/completions`.
   - **Claude (first-class, two clean paths):**
     - **Direct Anthropic API credits in Pi:** Register `anthropicProvider()` with `auth.oauth` omitted (excluding Pi's `sk-ant-oat` Claude Code stealth mode, which breaks prompt purity) and a custom `auth.apiKey.resolve` reading strictly from Overseer's `0600` store (no `process.env.ANTHROPIC_API_KEY` fallback). Runs natively in Pi `Agent` with prompt caching (`short`/`long`), adaptive thinking, and mid-conversation effort (Opus/Sonnet/Haiku/Fable 5.x).
     - **`claude -p` at the `TurnDriver` / subagent-runner seam:** Because `claude -p` owns its own agent loop, wire it as a `TurnDriver`/subagent runner (not a fake Pi `streamFn`), spawning `claude -p --output-format stream-json --verbose --include-partial-messages --no-session-persistence --safe-mode --strict-mcp-config --tools "" --permission-prompts none --model <m> --effort <e>` with an explicit system prompt and a restricted credential environment. Parse stdout with `Bun.JSONL.parseChunk` and map `AbortSignal` to `SIGTERM`. Verify effective tools and managed hooks before enabling this route.
   - **Voice (`GPT-Live-1.1`) and `Decisions`:** Continue on metered `OPENAI_API_KEY`.
4. **Fail-closed by default, with configurable automatic failover:**
   - No route may silently fall back to an unconfigured metered API key (e.g., leaking `OPENAI_API_KEY` when an OAuth store is empty).
   - Each configured route or subagent may specify an optional **`fallbackTandem`** in config:
     - When **`fallbackTandem` is empty/unset** (default): fail closed on missing/expired auth or quota exhaustion and surface a typed error to the user.
     - When **`fallbackTandem` is explicitly configured**: automatically fail over to that backup tandem (e.g., an Ollama Cloud tandem or a configured API-key tandem) and record the failover in the run ledger. The runtime alone owns retries. Resume only before the first effect or from a reconciled receipt. If reconciliation cannot determine the outcome, pause the run, tell the user which action is uncertain and leave it available for inspection.
5. **Overseer owns its credential store:**
   - Store Overseer OAuth and provider credentials in an owner-only (`0600`) store outside the repo using atomic temp-file + rename writes and serialized updates.
   - Treat a missing credential and an auth lookup error as unavailable. Reject Anthropic OAuth tokens on the direct API-key route at store validation.
   - Never read or mutate `~/.codex/auth.json`.

## Consequences

- **Positive:** One clean, Zod-validated configuration surface controls every model, subagent, adaptive routing choice, and failover rule without vendor lock-in. Pairing `(model, effort)` tandems prevents bad routing combinations, and empty-by-default `fallbackTandem` prevents surprise API bills while still supporting automatic failover when desired.
- **Enablement checks:** Start the opt-in trial on SSE. Enable WebSocket after the compiled transport checks in ADR 0001. Choose the direct Ollama quiet-prep default after comparing tool correctness and latency on that endpoint. Enable the Claude routes after their credential and tool-boundary checks pass. `openai-codex` retains the Codex CLI refresh-token coexistence risk until/unless we later adopt a dedicated SIWC client.
- **Stage 3 default switch update (2026-12-15):** Brain is now the global default driver for new generations and Reset while remaining strictly fail-closed on missing or invalid credentials (no silent fallback to T3 or metered `OPENAI_API_KEY`). Explicit T3 overrides remain available in environment and desktop settings; Fireworks DeepSeek High foreground routing (`OVERSEER_BRAIN_MODEL` + `OVERSEER_FIREWORKS_KEY_FILE`) and stock T3 coding (`gpt-6.3-astra` at `high`) remain independent and unchanged.
- **Claude foreground update (2026-12-23, experimental):** `OVERSEER_BRAIN_MODEL` can name `claude-sonnet-5-6` or `claude-opus-5-6`, billed to the Anthropic key in `OVERSEER_ANTHROPIC_CREDENTIALS`. It follows the Fireworks route's rules: its own key file and pinned endpoint, a pinned model for each bound thread, a served-model check and no fallback to another model or provider. The toolless `quietPrep` route keeps its narrower request.
- **Chat model (2026-12-26):** what the owner types outside a call gets a model of its own ([A lane of her own](../kate-in-text.md)), Claude Sonnet 5.6 at medium effort unless `OVERSEER_CHAT_MODEL` and `OVERSEER_CHAT_EFFORT` name another. It takes the Claude route and its rules unchanged, with the key in `OVERSEER_ANTHROPIC_CREDENTIALS`. The chat lane is on when these settings can be run and the key can be read, and `OVERSEER_CHAT_LANE=0` switches it off. Startup reads all of this before the ledger opens: a value that cannot be run or a key that cannot be read leaves only that lane off, with the reason in the log, and typed chat stays in the work thread. The owner's typed request is not left unanswered for a fault of the account. When Anthropic refuses the key, the billing, the spend limit, the model or the request, or the key has gone missing, the session's usual model answers in Claude's place. This is the owner's decision and the one exception to failing closed here. Only the refused request goes to that model, so nothing the run has done is repeated. The chat says why once that model has begun to answer, and not again until Claude answers. If that model fails too, Claude's reason stands. The daemon log counts every request that it answered. Neither a refused account nor a limit that passes costs a chat its history: that model condenses it, and while no model can, the messages stay as they are. A rate limit or an overload is waited out, and the chat says so, for up to ten seconds in all. A longer wait is not the owner's: the usual model answers that request, and only the log says so. With no other model to use, a wait that Anthropic asks for is kept while the waits of the request stay within a minute. Past that the request ends at once, with the plain reason and when to try again. A declined request fails with its plain reason and stays in the chat, and so does everything else when no other model can be used. Calls and their work keep their own models.
- **Chat model in Settings (2026-12-29):** the owner picks the chat's model and effort beside the Brain's: Claude Sonnet 5.6, Claude Opus 5.6, GPT-6.2 Sol or GPT-6.3 Astra. The environment gives the starting value, and a choice in Settings wins. The ChatGPT models take the `openai-codex` route and its rules unchanged, at its standard speed. The usual model stands in only for Claude, so a refusal by ChatGPT fails with its plain reason. Where the starting model cannot run, the owner can still pick one that does, and until then the Brain's model answers. The checks on goals and the decision whether to tell the owner of an incoming message follow the chat's model, as before.

## Update, 2026-12-30

The conversation quote route (`quietPrep`) is retired. It selected words from the last six dialogue entries and returned them as background facts. A transcription error could then survive as a standing instruction even after the speaker corrected it. The call still uses owner context, memory and independent read-only sources. Reconnects use dialogue history. Compaction restores work and recent results, with no guarantee that every casual detail survives.
