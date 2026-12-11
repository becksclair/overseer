/**
 * Compiled client for the Pi transport preflight (gate 0.5). The mock modes run against the local
 * Codex mock at CODEX_MOCK_URL with a fake token and never read real credentials.
 *
 *   transport-client raw      # pinned Pi as-is: no cleanup, no recovery
 *   transport-client unref    # as raw, but every pending timer is unref'd before exit
 *   transport-client wrapper  # through CodexTransportSessions: recovery, abort, shutdown
 *   transport-client live     # opt-in: real Codex over WebSocket with the spike credential
 *
 * `live` reads ~/.overseer/spikes/minimal-harness read-only. It exits 3 without any request when
 * that credential is missing or expired, because refreshing would rewrite the store.
 *
 * Prints one `RESULT {json}` line, then `SETTLED`, and returns without process.exit() so the
 * parent can time how long the event loop stays alive.
 */
import { Agent, type AgentEvent } from "@earendil-works/pi-agent-core";
import {
  createModels,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type Model,
} from "@earendil-works/pi-ai";
import { getOpenAICodexWebSocketDebugStats } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { CodexTransportSessions, type CodexTransportSession } from "./codex-transport.ts";
import { fakeCodexToken } from "./codex-ws-mock.ts";
import {
  check,
  CODEX_CREDENTIALS,
  FileCredentialStore,
  KATE_PROMPT,
  PHARMACY_FACT,
  saysPharmacyCloses,
  SPIKE_TOOLS,
  textOf,
} from "./harness.ts";

/** Tracks every timer so the gate can count the ones still holding the event loop. */
function installTimerLedger() {
  const pending = new Set<ReturnType<typeof setTimeout>>();
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const timer = realSet(
      (...a: unknown[]) => {
        pending.delete(timer);
        fn(...a);
      },
      ms,
      ...args,
    );
    pending.add(timer);
    return timer;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((timer?: ReturnType<typeof setTimeout>) => {
    if (timer) pending.delete(timer);
    realClear(timer);
  }) as typeof clearTimeout;
  return {
    held: () => [...pending].filter((t) => t.hasRef()).length,
    unrefAll: () => pending.forEach((t) => t.unref()),
  };
}

/** Read-only store: Pi can read the credential but can never refresh or write it. */
class ReadOnlyStore implements CredentialStore {
  constructor(private readonly credential: Credential) {}
  async read(providerId: string) {
    return providerId === "openai-codex" ? this.credential : undefined;
  }
  async list(): Promise<readonly CredentialInfo[]> {
    return [{ providerId: "openai-codex", type: this.credential.type }];
  }
  async modify(): Promise<Credential | undefined> {
    throw new Error("read-only credential store");
  }
  async delete(): Promise<void> {
    throw new Error("read-only credential store");
  }
}

const mode = process.argv[2] ?? "";
check(
  ["raw", "unref", "wrapper", "live"].includes(mode),
  "usage: transport-client raw|unref|wrapper|live",
);
const mockUrl = process.env.CODEX_MOCK_URL;
check(mode === "live" || mockUrl, "CODEX_MOCK_URL is required");

async function liveCredential(): Promise<Credential> {
  const stored = await new FileCredentialStore(CODEX_CREDENTIALS).read("openai-codex");
  const problem =
    stored?.type !== "oauth"
      ? "missing"
      : stored.expires <= Date.now() + 60_000
        ? "expired"
        : undefined;
  if (problem) {
    console.error(
      `LIVE_AUTH_${problem.toUpperCase()}: the spike Codex credential is ${problem}. ` +
        "Run `bun spikes/minimal-harness/src/gate-03-codex.ts refresh` (or `login`) first.",
    );
    process.exit(3);
  }
  return stored!;
}

// ADR 0001: a compiled binary cannot resolve Pi's lazy OAuth import without this.
registerBunOAuthFlows();
const timers = installTimerLedger();
const control = (path: string, body: unknown) =>
  fetch(`${mockUrl}/control/${path}`, { method: "POST", body: JSON.stringify(body) });

const models = createModels({
  credentials: new ReadOnlyStore(
    mode === "live"
      ? await liveCredential()
      : {
          type: "oauth",
          access: fakeCodexToken(),
          refresh: "mock-refresh-never-used",
          expires: Date.now() + 3_600_000,
        },
  ),
});
models.setProvider(openaiCodexProvider());
const catalog =
  mode === "live"
    ? models.getModel("openai-codex", process.env.SPIKE_CODEX_MODEL ?? "gpt-6.1-terra")
    : models.getModels("openai-codex")[0];
check(catalog, "openai-codex catalog has the model");
const model: Model<any> =
  mode === "live" ? catalog : { ...catalog, baseUrl: `${mockUrl}/backend-api` };

// The fake clock lets the wrapper's backoff elapse without sleeping.
let clock = 0;
const sessions = new CodexTransportSessions({ backoffMs: [1_000, 5_000] }, () => clock);

function agentFor(sessionId: string, session?: CodexTransportSession) {
  return new Agent({
    initialState: { model, tools: SPIKE_TOOLS, systemPrompt: KATE_PROMPT },
    sessionId,
    identity: { attribution: null },
    streamFn: (m, ctx, options) => {
      session?.beforeRequest();
      return models.streamSimple(m, ctx, { ...options, transport: "auto" } as typeof options);
    },
  });
}

async function turn(agent: Agent, prompt = "When does the pharmacy close? Check the notebook.") {
  await agent.prompt(prompt);
  const last = agent.state.messages.at(-1);
  return {
    stopReason: last?.role === "assistant" ? last.stopReason : undefined,
    answered: textOf(last).includes(PHARMACY_FACT) || saysPharmacyCloses(textOf(last)),
    error: last?.role === "assistant" ? last.errorMessage?.slice(0, 160) : undefined,
  };
}

const sanitized = (sessionId: string) => {
  const s = getOpenAICodexWebSocketDebugStats(sessionId);
  return (
    s && {
      requests: s.requests,
      connectionsCreated: s.connectionsCreated,
      connectionsReused: s.connectionsReused,
      deltaRequests: s.deltaRequests,
      fullContextRequests: s.fullContextRequests,
      websocketFailures: s.websocketFailures,
      sseFallbacks: s.sseFallbacks,
      websocketFallbackActive: Boolean(s.websocketFallbackActive),
    }
  );
};

async function raw() {
  // Blip first on its own session: a failed request evicts that session's pooled socket.
  const blipId = "preflight-raw-blip";
  const blipAgent = agentFor(blipId);
  await turn(blipAgent);
  await control("fail-requests", { count: 1 });
  const blipTurns = [await turn(blipAgent), await turn(blipAgent)];
  // Then a healthy session whose pooled socket is left idle, as after a finished turn.
  const id = "preflight-raw";
  const agent = agentFor(id);
  const turns = [await turn(agent), await turn(agent)];
  return {
    turns,
    afterReuse: sanitized(id),
    blipTurns,
    afterBlip: sanitized(blipId),
  };
}

async function wrapper() {
  const result: Record<string, unknown> = {};
  const session = sessions.open("preflight-wrapper");
  const agent = agentFor(session.sessionId, session);

  // Multi-turn reuse with delta continuation.
  result.turns = [await turn(agent), await turn(agent)];
  result.afterReuse = session.counters();

  // Transient blip: one dropped request falls back to SSE and pins the session there.
  await control("fail-requests", { count: 1 });
  const blip = await turn(agent);
  const pinnedAfterBlip = session.onSse;
  const beforeBackoff = await turn(agent); // backoff not elapsed: still SSE
  const stillPinned = session.onSse;
  clock += 1_000;
  const recovered = await turn(agent); // backoff elapsed: back on WebSocket
  result.recovery = {
    blip,
    pinnedAfterBlip,
    beforeBackoff,
    stillPinned,
    recovered,
    onSseAfterRecovery: session.onSse,
  };

  // Bounded: an endpoint that keeps refusing upgrades exhausts the retries and stays on SSE.
  await control("fail-requests", { count: 1 });
  await control("fail-upgrades", { count: 100 });
  const bounded = [];
  for (let i = 0; i < 4; i++) {
    clock += 10_000;
    bounded.push((await turn(agent)).stopReason);
  }
  await control("fail-upgrades", { count: 0 });
  result.bounded = { stopReasons: bounded, counters: session.counters() };

  await control("slow", { ms: 40 });
  const abortSession = sessions.open("preflight-abort");
  result.abort = await abortThenFollowUp(abortSession);
  await control("slow", { ms: 0 });
  return { ...result, ...shutdown([session, abortSession]) };
}

/** Abort mid-stream on a reused socket, then a follow-up on the same agent. */
async function abortThenFollowUp(session: CodexTransportSession) {
  const agent = agentFor(session.sessionId, session);
  const first = await turn(agent);
  let fired = false;
  const unsubscribe = agent.subscribe((event: AgentEvent) => {
    if (
      !fired &&
      event.type === "message_update" &&
      event.assistantMessageEvent.type.endsWith("_delta")
    ) {
      fired = true;
      agent.abort();
    }
  });
  const aborted = await turn(agent, "Check the notebook for the pharmacy again, slowly.");
  unsubscribe();
  const followUp = await turn(agent);
  return { first, fired, aborted, followUp, counters: session.counters() };
}

/** Daemon shutdown with an idle pooled socket on each session. */
function shutdown(closing: CodexTransportSession[]) {
  const heldTimersBeforeShutdown = timers.held();
  sessions.shutdown();
  return {
    heldTimersBeforeShutdown,
    heldTimersAfterShutdown: timers.held(),
    statsLeftAfterShutdown: closing.filter((s) => getOpenAICodexWebSocketDebugStats(s.sessionId))
      .length,
  };
}

/** Real Codex: reuse and deltas on one session, then abort and follow-up on a second. */
async function live() {
  const session = sessions.open(`preflight-live-${crypto.randomUUID()}`);
  const agent = agentFor(session.sessionId, session);
  const turns = [await turn(agent), await turn(agent)];
  const afterReuse = session.counters();
  const abortSession = sessions.open(`preflight-live-abort-${crypto.randomUUID()}`);
  const abort = await abortThenFollowUp(abortSession);
  return { turns, afterReuse, abort, ...shutdown([session, abortSession]) };
}

const result = mode === "wrapper" ? await wrapper() : mode === "live" ? await live() : await raw();
if (mode === "unref") timers.unrefAll();
console.log(`RESULT ${JSON.stringify({ mode, ...result, heldTimersAtExit: timers.held() })}`);
console.log("SETTLED");
