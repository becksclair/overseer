# Minimal agent harness, Spike 0 — 2026-11-29

Goal: decide whether `@earendil-works/pi-agent-core` + `@earendil-works/pi-ai` can back an overseerd-owned agent loop. It has to run under Bun, inside the compiled `overseerd` binary, on the ChatGPT subscription (fail-closed) and on Ollama cloud models, before any change to `apps/control` or `packages/`.

**Verdict: Go for Stage 1 on Pi 1.6.0**, with the seven conditions under [Conditions](#conditions) and the one open risk under [Open risk](#open-risk). Every gate passed. Two of them passed only after fixes that Stage 1 must carry over.

## Environment

- Bun 1.4.5, TypeScript 7.0.2, macOS (arm64).
- `@earendil-works/pi-agent-core@1.6.0` and `@earendil-works/pi-ai@1.6.0`, pinned exactly in an isolated package at `spikes/minimal-harness/`. Root `package.json` and `bun.lock` are unchanged.
- The plan named 1.7.0 (2026-11-27), but Bun's `minimumReleaseAge` guard (7 days) blocked it. 1.6.0 (2026-11-20) was the newest eligible version. Pi shipped 1.6.0, 1.6.1 and 1.7.0 within nine days.
- **The release-age guard has a gap.** When a script outside any `node_modules` tree imports a bare package, Bun auto-installs the latest version into its global cache and ignores `minimumReleaseAge`. This happened during the spike: a scratch script pulled `pi-ai@1.7.0`. Every result below was rerun from the pinned 1.6.0 tree, and the `User-Agent` captured in Gate 0.3 confirms the version.
- Install pulls 87 packages, including the Anthropic, Google GenAI and AWS Bedrock SDKs, even though only two providers are used. Bun blocked two lifecycle scripts: `@google/genai` (a no-op `preinstall`) and `protobufjs` (`postinstall`). The spike runs without either.
- ChatGPT route: pi-ai's `openai-codex` provider (`chatgpt.com/backend-api/codex/responses`), with its own OAuth login. Its credential file is owner-only and lives outside the repository. The spike's code never reads or writes `~/.codex`. Its auth file was only fingerprinted, to check coexistence.
- Cheap lane: the local Ollama daemon (`127.0.0.1:11434/v1`), signed in to ollama.com, serving `-cloud` / `:cloud` models without a pull.

## Gates

Each gate is a script under `spikes/minimal-harness/src/` that exits non-zero on failure. The spike is not a workspace, so a root install skips it. Run `bun install --frozen-lockfile` in `spikes/minimal-harness/` first.

| Gate                           | Script                                                                        | Result                                    |
| ------------------------------ | ----------------------------------------------------------------------------- | ----------------------------------------- |
| 0.1 Packaging survival         | `gate-01-compile.ts [--with-codex-turn]`                                      | Pass, after the bundled-OAuth fix (below) |
| 0.2 Loop semantics             | `gate-02-loop.ts`                                                             | Pass                                      |
| 0.3 ChatGPT route, fail-closed | `gate-03-codex.ts fail-closed\|login\|turn-a\|turn-b\|refresh\|models\|abort` | Pass                                      |
| 0.4 Cheap lane                 | `gate-04-ollama.ts [runs] [model ...]`                                        | Pass                                      |

### 0.1 Packaging survival

The gate compiles `src/main.ts` with the flags `scripts/build-mac-app.ts` uses for `overseerd`: `--no-env-file build --compile --env=disable --no-compile-autoload-dotenv --no-compile-autoload-bunfig`. It copies the binary into an empty temp directory with no `node_modules` above it, then runs it there with only `PATH` and `HOME` set.

| Command in the compiled binary | Code path it forces                                        | Result                 |
| ------------------------------ | ---------------------------------------------------------- | ---------------------- |
| `faux`                         | Every Gate 0.2 check                                       | Pass, 2.2 s            |
| `ollama gpt-oss:120b-cloud`    | Lazy `openai-completions` chunk and `openai` SDK, live     | Pass, 0.8–1.1 s        |
| `codex-lazy`                   | Lazy codex OAuth module, refresh against `auth.openai.com` | Pass (401 as intended) |
| `codex-turn`                   | Codex Responses API over SSE, live tool turn               | Pass, 4.0 s            |

- **Defect found and fixed.** pi-ai loads OAuth flows through a variable `import()` so bundlers cannot follow it. In a compiled binary this fails with `Cannot find module '/$bunfs/root/openai-codex.js'`, so a subscription credential can never refresh. The fix is to call `registerBunOAuthFlows()` from `@earendil-works/pi-ai/bun-oauth` once at startup, which embeds the flows statically. The README never mentions this. `SPIKE_SKIP_BUN_OAUTH=1` reproduces the failure.
- Size: Pi adds 1.5 MiB to an 85.0 MiB trivial Bun binary (86.5 MiB total). Compile time is 0.2 s.
- Typecheck: clean under TypeScript 7.0.2 with the repository's `skipLibCheck: true`. With `skipLibCheck` off, Pi's own declarations are clean. The single error is in the transitive `gaxios` (Google auth), whose `fetch` does not satisfy `@types/bun`'s `typeof fetch`.

### 0.2 Loop semantics

These checks run on pi-ai's scripted `faux` provider. A response factory acts as a strict provider: it fails any request that carries a tool call without a matching result. Whether a real backend accepts the result is tested live in Gate 0.3.

| Behavior                    | Evidence                                                                                                                                                                                                                                                        |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Streaming and tool events   | Pi events project onto Overseer's `progress`, `assistant-text` and `completed` kinds in order: tool start, tool end (a thrown error reports `failed`), text deltas, completion. A failing tool reaches the model as an `isError` result, and the run continues. |
| Steer (`delivery: "steer"`) | A steer sent 200 ms into a 1.5 s tool **does not interrupt the tool**: it ran its full 1505 ms. The steer lands after the tool result and before the next model step (`… assistant, toolResult, user`) in the same run, with no extra turn.                     |
| Abort mid-stream            | The tail is marked `stopReason: "aborted"`. The next prompt on the same agent succeeds.                                                                                                                                                                         |
| Abort mid-tool              | The tool is cut at 203 ms through its abort signal. Pi synthesizes an `isError` tool result, so the transcript has no orphaned tool calls, and the strict provider accepts the next turn.                                                                       |
| Ledger rehydration          | `agent.state.messages` makes a JSON round trip (2.6 KB) into a new `Agent` that gets only the messages and the tools. The replayed system prompt and tool declarations are byte-identical, with no extra system message. Turn 2 sees turn 1's tool output.      |
| Hygiene                     | Zero unhandled rejections across all scenarios.                                                                                                                                                                                                                 |

The transcript owns the system prompt: it is the leading `system` message, so a ledger that stores messages also stores the prompt. A new agent must not be given a `systemPrompt` as well.

### 0.3 ChatGPT subscription route

**Prompt purity, verified on the outgoing body** through the `onPayload` hook, and identical after rehydration:

- No top-level `instructions`, and `store: false` on every request. Both are hardcoded in `api/openai-codex-responses.js`.
- Exactly two developer items: Kate's prompt verbatim, and an `additional_tools` item declaring exactly our three tools. Nothing else is injected.
- Identity headers, captured on the wire: `user-agent: pi/1.6.0 (darwin; bun/1.4.5; arm64)` and `originator: pi`. The full header set is `accept`, `authorization`, `chatgpt-account-id`, `content-encoding`, `content-type`, `openai-beta`, `originator`, `session-id`, `user-agent` and `x-client-request-id`. Provider attribution was off (`identity: { attribution: null }`). Stage 1 can override the `User-Agent` through `identity.userAgent`.

**Live turns** (`gpt-6.1-terra`, SSE transport):

| Run                                         | Result                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Process A, `low`                            | Called `lookup_fact`, answered "8:30 p.m. on weekdays". Two requests, both `chatgpt.com/backend-api/codex/responses` 200. First text at 3.0–3.4 s, total 3.4–4.1 s, including the tool round trip.                                                                                                                                                                                                           |
| Process B, new process from the JSON ledger | Answered from turn A's tool output without calling the tool again. 1.1–1.4 s.                                                                                                                                                                                                                                                                                                                                |
| A then B at `high`                          | The ledger holds a `thinking` block with `thinkingSignature`. Process B sends it back as a signed `reasoning` item, the backend accepts it (200), and B answers in 1.2 s. Whether the model reasons is its own choice: `low` runs, and one `high` run, produced no reasoning. So turn B checks the signed replay whenever the ledger has reasoning and reports `reasoningReplay: tested` or `not exercised`. |
| Abort, then follow-up, at `high`            | Mid-tool: Pi synthesizes the tool result, and the follow-up ends in `stop`. Mid-stream (first delta): the aborted assistant message keeps a half-streamed tool call with no result, so the raw ledger has one orphan. The follow-up still ends in `stop`, because Pi drops aborted and errored assistant messages on replay (`api/transform-messages.js`).                                                   |
| Forced refresh                              | Access and refresh tokens both rotated and persisted atomically at `0600`. A new process ran a turn on the rotated credential. The new access token is valid for about 10 days.                                                                                                                                                                                                                              |
| Catalog probe                               | `gpt-6.1-terra`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-sol` and `gpt-6-luna` all answered, in 0.9–2.1 s.                                                                                                                                                                                                                                                                                                  |

**Fail-closed matrix.** A sentinel string stood in for `OPENAI_API_KEY`; the real key was never used. A wire recorder on `fetch` checked whether the sentinel ever left the process.

| Case                                                           | Outcome                                                                                                                                     | Sentinel sent |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `openai-codex`, broken stored OAuth                            | `OAuth refresh failed … (401)` from `auth.openai.com`                                                                                       | No            |
| `openai-codex`, no credential                                  | `Provider is not configured`                                                                                                                | No            |
| `openai` (Sign in with ChatGPT), broken stored OAuth           | Rejected before any token request, because the stored credential has no issued client id. A failed refresh on this route was not exercised. | No            |
| `openai` (Sign in with ChatGPT), **no credential**             | **Sent the env key to `api.openai.com/v1/responses`** (metered)                                                                             | **Yes**       |
| `openai` with env-key auth removed (OAuth only), no credential | `Provider is not configured`                                                                                                                | No            |

`openai-codex` is fail-closed by construction because it declares OAuth auth only. The plain `openai` provider, which Pi's README calls the successor to `openai-codex`, fails closed only while a credential is stored. An empty or deleted store silently falls back to metered billing.

Error typing: `Models.getAuth()` throws `ModelsError` with `code: "oauth"` when a refresh fails. On the Agent path, the same failure arrives as an assistant message with `stopReason: "error"` and a string `errorMessage`. Stage 1 should check auth with `getAuth()` before a turn, and not parse `errorMessage`.

**Codex CLI coexistence, as observed.** Pi's codex OAuth uses the Codex CLI's client id, so its login is a second grant on the same client. After Pi's login and Pi's own refresh rotation, a live `codex exec` still authenticated. The CLI's access token predates Pi's grant and was still valid, so that check does not cover the CLI's refresh token. See [Open risk](#open-risk).

### 0.4 Cheap lane

The loop, tools and prompt are Gate 0.2's; only the model and provider change. Each run must get the successful `lookup_fact` pharmacy entry, answer with 20:30 or an evening 8:30, end with `stop`, and leave no orphaned tool calls. The gate fails unless every selected model passes every run. Latency varies between runs. An earlier 10-run matrix had `glm-5.3` at a 1.77 s median and `kimi-k2.6` at 1.49 s.

| Model                | Pass rate | Tool called | Median first text | Median total |
| -------------------- | --------- | ----------- | ----------------- | ------------ |
| `gpt-oss:120b-cloud` | 10/10     | 10/10       | 0.72 s            | 0.83 s       |
| `glm-5.3:cloud`      | 10/10     | 10/10       | 0.74 s            | 0.88 s       |
| `kimi-k2.6:cloud`    | 10/10     | 10/10       | 2.04 s            | 2.16 s       |

- An earlier 8-run matrix scored 4 runs as failures. Every failed run had called the tool and ended cleanly, and those runs did not record their replies. The grader accepted "20:30" and "8:30 p.m." but not other spellings of the same time. It was widened to equivalent spellings, and replies are now recorded. Review then showed the widened grader accepted "8:30 a.m.", so it now requires 20:30 or an 8:30 marked as evening. Under that grader, `kimi-k2.6` scored 8/10: one reply said "8:30 today", which is genuinely ambiguous, and one said "8:30 this evening", which the pattern missed. The pattern now accepts "this evening", and the prompt asks for the time as the notebook writes it. The rerun above is the result of record.
- pi-ai 1.6.0's README shows a keyless local provider (`resolve: () => ({ auth: {} })`), but the `openai-completions` adapter rejects that with `No API key for provider: ollama`. A placeholder key works; the daemon ignores it.

## Conditions

1. **Pin exact Pi versions and expect to run a week behind.** The release-age guard and Pi's release pace (three releases in nine days) mean upgrades are deliberate, gated changes. Rerun these gates on every bump, from the pinned tree. Never run them through Bun auto-install.
2. **Call `registerBunOAuthFlows()` at `overseerd` startup.** Without it, the shipped binary cannot refresh a subscription credential. Keep `gate-01-compile.ts` (or an equivalent release check) so the build proves this every time.
3. **Ride the subscription through `openai-codex`, not the plain `openai` provider.** If the `openai` provider is ever used, strip its env-key auth so it is OAuth-only. `gate-03-codex.ts fail-closed` shows the hazard and the fix.
4. **Overseer owns its credential store.** Use an owner-only file, atomic writes, and serialized `modify`. Never read or write `~/.codex/auth.json`.
5. **The ledger is the source of truth.** Store `agent.state.messages` as JSON, including `thinking` blocks with signatures, `responseId`, and aborted messages as they are; Pi drops the aborted ones on replay. Rehydrate with messages and tools only.
6. **Steer waits for the running tool batch.** For a mid-tool change of course, abort and re-prompt. The codex backend accepts the transcript after an abort.
7. **Pin `transport: "sse"` for Codex until WebSocket is gated.** Pi's `auto` default prefers WebSocket, which neither the compiled binary nor the wire recorder exercised.

## Open risk

**The two refresh-token families on one OAuth client.** Pi and the Codex CLI hold separate grants on the same client id. Pi's refresh rotated only Pi's tokens, and the CLI kept working on its existing access token. Neither run showed whether the CLI's next refresh still succeeds after Pi's grant. The risk closes when the CLI next refreshes on its own and keeps working. If it fails, `codex login` restores it, and Overseer should then get a dedicated sign-in path instead of sharing the client.

## Not covered

- The `openai` provider's Sign in with ChatGPT route live, and its refresh-failure path. Only its fail-closed behavior without a credential was tested.
- WebSocket transport (see condition 7).
- Abort-then-continue on the Ollama lane; it was tested live only on Codex.
- `claude -p` workers, MCP and Hindsight clients, OS tools, and any `apps/control` integration. These are Stage 1 and Stage 2.
- Two processes writing one credential file at once. The spike store serializes writes within one process only.
