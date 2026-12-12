# Pi transport preflight — 2026-12-11

Goal: settle the three Pi `1.6.0` WebSocket gotchas from [ADR 0001](../adr/0001-owned-brain-on-pi-and-bun.md) before `@overseer/brain-operator` builds on them. The roadmap calls this the [Stage 3 pre-flight gate](../architecture/harness-migration-roadmap.md#stage-3-pre-flight-gate--pi-websocket-foundation-hardening). First, observe each defect on the pinned version. Patch Pi only when a wrapper cannot fix it.

**No Pi patch is needed.** The compiled wrapper passed the local lifecycle and recovery checks on December 11. The grant had expired then. The [live check on December 12](#live-check-on-december-12) confirmed WebSocket reuse, tool calls, cancellation and cleanup. Production Brain still uses SSE.

## Environment

- Bun 1.4.5, macOS arm64. Pi `@earendil-works/pi-agent-core@1.6.0` and `@earendil-works/pi-ai@1.6.0`, from the spike's own frozen lockfile.
- The client is compiled with `scripts/build-mac-app.ts`'s `overseerd` flags. It runs from an empty temp directory with only `PATH`, `HOME` and the mock URL set.
- `src/codex-ws-mock.ts` serves `/backend-api/codex/responses` over WebSocket and SSE (with zstd request bodies). It can refuse upgrades, close a socket on `response.create` before sending any event, and pace events. It records the `openai-beta` value from each handshake and the transport of each request. It never reads the bearer token.
- Credentials: the mock modes use a fake JWT in a read-only in-memory store. The live mode reads the spike store read-only and never refreshes it.

## Run it

```sh
bun install --frozen-lockfile --cwd spikes/minimal-harness
bun run spike:pi-transport                                     # deterministic, CI runs this on Linux
bun spikes/minimal-harness/src/gate-05-transport.ts --live     # opt-in, five real Codex prompts
```

`--live` exits non-zero with `LIVE_AUTH_EXPIRED` or `LIVE_AUTH_MISSING` before any request when the spike credential is missing or within five minutes of expiry, the window in which Pi would refresh and rewrite it. To refresh it, run `gate-03-codex.ts refresh` (or `login`) first.

## What pinned Pi does on its own

The `raw` and `unref` runs use Pi exactly as pi-agent-core drives it. The gate reports them without asserting them, so a Pi bump that changes this behavior shows up in its output.

| Question                                              | Observed on 1.6.0                                                                                          | Consequence                                                                                                                                                                                            |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Does the WebSocket handshake carry the beta header?   | Yes. `openai-beta: responses_websockets=2026-02-06` was sent on every handshake.                           | `connectWebSocket` runs `delete wsHeaders["OpenAI-Beta"]` after `Headers.entries()` has lowercased the keys, so the delete does nothing. "Fixing" its casing would strip the header. **Do not patch.** |
| Reuse and delta continuation on `transport: "auto"`?  | Yes. One socket served every turn, and each follow-up was a `previous_response_id` delta.                  | Works without changes.                                                                                                                                                                                 |
| Does an idle session let the process exit?            | No. One ref'd 5-minute idle timer was still pending, and the process did not exit within the 3 s deadline. | Shutdown hangs unless something calls `cleanupSessionResources`. pi-agent-core never does.                                                                                                             |
| Is unref'ing that timer enough?                       | **No.** With every pending timer unref'd, the idle pooled socket still kept the process alive.             | A timer-unref patch would fix nothing. The wrapper must close the session.                                                                                                                             |
| Can a session recover after one dropped request?      | No. The session stayed on SSE for every later request, even though the server was healthy.                 | Recovery needs the wrapper.                                                                                                                                                                            |
| Does `cleanupSessionResources` clear the debug stats? | No. The per-session stats entry outlives the session.                                                      | The wrapper must also reset stats on close, or the map grows with every session.                                                                                                                       |

The compiled build also confirmed ADR 0001's bundled-OAuth invariant again. Without `registerBunOAuthFlows()`, every turn failed with `Cannot find module '/$bunfs/root/openai-codex.ts'`.

## Wrapper (`src/codex-transport.ts`)

`CodexTransportSessions` and `CodexTransportSession` carry the logic that `@overseer/brain-operator` will adopt:

- **`beforeRequest()`** runs before each model request, inside the agent's `streamFn`. It sets no timers. When Pi has pinned the session to SSE, the first call records a retry time from the backoff list. The first request after that time folds the counters and calls `resetOpenAICodexWebSocketDebugStats(sessionId)`, always for that session only, so the next request tries WebSocket again. Reusing a pooled socket clears the retry count, even when the request that reused it then fails, because Pi pools a socket again only after a request on it completed. Pi's `requests` counter cannot prove success: it counts a request before it finishes and does not count an abort as a failure. Once every retry has been used, the session stays on SSE until it closes. The default backoff is 30 s, 2 min and 10 min.
- **`close()`** folds the counters, then calls `cleanupSessionResources(sessionId)` to close the pooled sockets and clear their idle timers, then resets that session's stats. Abort the in-flight turn first. Closing a socket under a request that has not started streaming makes Pi retry that request over SSE.
- **`shutdown()`** closes every open session, then calls `closeOpenAICodexWebSocketSessions()` for sockets left by any session the wrapper never opened.
- **`counters()`** returns cumulative numeric counters only. Pi's `lastWebSocketError` and response ids are left out.

## Gate result (compiled, local mock)

Every assertion passed five times in a row. Each wrapper assertion below was also checked against the bug it guards: reintroducing a reset of every session, dropping `cleanupSessionResources` from `close()`, letting an aborted probe clear the retry count, or ignoring reuse once the session pinned again each turned its row red. Excerpt from the `wrapper` run:

| Check                                                          | Result                                                                                                                      |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `openai-beta` value on every handshake                         | `responses_websockets=2026-02-06`                                                                                           |
| Multi-turn reuse                                               | `connectionsReused` 3, `deltaRequests` 3 after two tool turns                                                               |
| Transient blip (socket closed before any event)                | That request completed over SSE and the session pinned to SSE                                                               |
| Before backoff elapses                                         | Still SSE on the wire                                                                                                       |
| After backoff                                                  | Back on WebSocket, starting a new socket with full context, then deltas. A second pinned session stayed pinned              |
| Aborted recovery probe, then another blip                      | The next retry waited for the second backoff. SSE on the wire after the first one                                           |
| Recovery probe completes, the next request on its socket drops | The retries refilled. The next retry waited only for the first backoff                                                      |
| Endpoint keeps refusing upgrades                               | Every turn still answered over SSE. 3 recoveries in total, then `recoveryExhausted`, and still SSE once upgrades work again |
| Abort mid-stream on a reused socket                            | `aborted`. The follow-up on the same agent answered over a new socket                                                       |
| `close()` on one idle session                                  | Held timers 2 to 1, open sockets 2 to 1, its stats gone. The other session reused its socket                                |
| Shutdown                                                       | 0 held ref timers, no Pi stats left, 0 open sockets on the server                                                           |
| Natural exit after the work settled                            | 1–3 ms (deadline 3 s)                                                                                                       |

Compile time was about 150 ms.

## Live check on December 12

The compiled client ran once on macOS arm64 with Bun 1.4.5, Pi 1.6.0 and `gpt-6.1-terra`. It used the existing Overseer grant read-only, two fresh session IDs and a synthetic notebook. The five prompts produced nine WebSocket requests. All ten live checks passed.

| Session and checkpoint       | Requests | Connections created | Reuses | Delta requests | Result                                        |
| ---------------------------- | -------: | ------------------: | -----: | -------------: | --------------------------------------------- |
| First, initial turn          |        2 |                   1 |      1 |              1 | Notebook lookup and correct answer            |
| First, second turn           |        4 |                   1 |      3 |              3 | Another lookup and correct answer             |
| Second, warm-up              |        2 |                   1 |      1 |              1 | Lookup and correct answer                     |
| Second, first streamed delta |        3 |                   1 |      2 |              2 | Aborted on the reused connection              |
| Second, follow-up            |        5 |                   2 |      3 |              3 | Lookup and correct answer on a new connection |

Counters are cumulative within each session. The first turn must return the expected fact from a successful `lookup_fact` call and make at least two WebSocket requests. A correct answer alone used to pass. The second turn must increase requests, reuses and deltas beyond that first snapshot, even when it can answer from context.

Pi recorded zero WebSocket failures and zero SSE fallbacks. After shutdown the client reported zero referenced timers and zero remaining session stats. It exited naturally 118 ms after settling, within the three-second deadline. The live evidence comes from Pi's counters and the compiled process. The local mock separately observed the upgrade header, socket closure and forced fallback recovery. Its updated gate passed all 23 checks.

## Not covered

- **Production routing and comparative latency.** The [first opt-in Brain trial](../architecture/harness-migration-roadmap.md#first-opt-in-trial) used SSE. This separate transport run did not switch the daemon or compare either route's performance.
- **macOS packaging:** run locally on this Mac. CI runs only the Linux deterministic gate.
- **Proxies:** Pi subclasses `WebSocket` to pass a `proxy` option. This gate does not set a proxy.
