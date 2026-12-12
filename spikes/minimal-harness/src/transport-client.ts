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
      : // Pi refreshes OAuth credentials within five minutes of expiry, which would write.
        stored.expires <= Date.now() + 5 * 60_000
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
const mockState = async () =>
  (await (await fetch(`${mockUrl}/control/state`)).json()) as {
    requests: Array<{ transport: string }>;
    openSockets: number;
  };
/** Transports the mock saw while `action` ran. */
async function wire(action: () => Promise<unknown>) {
  const before = (await mockState()).requests.length;
  await action();
  return [...new Set((await mockState()).requests.slice(before).map((r) => r.transport))];
}
async function openSocketsSettled(expected: number) {
  for (let i = 0; i < 40; i++) {
    const { openSockets } = await mockState();
    if (openSockets === expected) return openSockets;
    await Bun.sleep(25);
  }
  return (await mockState()).openSockets;
}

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
  const start = agent.state.messages.length;
  await agent.prompt(prompt);
  const last = agent.state.messages.at(-1);
  return {
    stopReason: last?.role === "assistant" ? last.stopReason : undefined,
    answered: textOf(last).includes(PHARMACY_FACT) || saysPharmacyCloses(textOf(last)),
    lookedUp: agent.state.messages
      .slice(start)
      .some(
        (m) =>
          m.role === "toolResult" &&
          m.toolName === "lookup_fact" &&
          !m.isError &&
          m.content.some((part) => part.type === "text" && part.text === PHARMACY_FACT),
      ),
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

async function reuseTurns(agent: Agent, session: CodexTransportSession) {
  const first = await turn(agent);
  const afterFirstTurn = session.counters();
  const second = await turn(agent);
  return { turns: [first, second], afterFirstTurn, afterReuse: session.counters() };
}

async function wrapper() {
  const result: Record<string, unknown> = {};
  const session = sessions.open("preflight-wrapper");
  const agent = agentFor(session.sessionId, session);
  const bystander = sessions.open("preflight-bystander");
  const bystanderAgent = agentFor(bystander.sessionId, bystander);

  // Multi-turn reuse with delta continuation.
  result.reuseWire = await wire(async () => {
    Object.assign(result, await reuseTurns(agent, session));
  });

  // Transient blip on two sessions: each falls back to SSE and pins itself there.
  await turn(bystanderAgent);
  await control("fail-requests", { count: 1 });
  await turn(bystanderAgent);
  await control("fail-requests", { count: 1 });
  const blip = await turn(agent);
  const pinnedAfterBlip = session.onSse && bystander.onSse;
  const beforeBackoffWire = await wire(() => turn(agent));
  clock += 1_000;
  let recovered;
  const recoveredWire = await wire(async () => (recovered = await turn(agent)));
  result.recovery = {
    blip,
    pinnedAfterBlip,
    beforeBackoffWire,
    recovered,
    recoveredWire,
    onSseAfterRecovery: session.onSse,
    // A reset of every session would unpin this one too.
    bystanderStillPinned: bystander.onSse,
  };

  // Bounded: an endpoint that keeps refusing upgrades exhausts the retries and stays on SSE,
  // even after upgrades work again.
  await control("fail-requests", { count: 1 });
  await control("fail-upgrades", { count: 100 });
  const bounded = [];
  for (let i = 0; i < 4; i++) {
    clock += 10_000;
    bounded.push((await turn(agent)).stopReason);
  }
  await control("fail-upgrades", { count: 0 });
  clock += 10_000;
  const exhaustedWire = await wire(() => turn(agent));
  result.bounded = { stopReasons: bounded, exhaustedWire, counters: session.counters() };

  // An aborted recovery probe is not a success, so the next pin waits for the second backoff.
  const probe = sessions.open("preflight-probe");
  const probeAgent = agentFor(probe.sessionId, probe);
  await turn(probeAgent);
  await control("fail-requests", { count: 1 });
  await turn(probeAgent);
  clock += 1_000;
  await control("slow", { ms: 40 });
  const probeAborted = await abortedTurn(probeAgent);
  await control("slow", { ms: 0 });
  await control("fail-requests", { count: 1 });
  await turn(probeAgent);
  clock += 1_000;
  result.probe = {
    aborted: probeAborted,
    wireAfterFirstBackoff: await wire(() => turn(probeAgent)),
  };

  // A probe that completes refills the retries even when the next request, reusing the probe's
  // socket, drops at once. The next retry then waits for the first backoff, not the second.
  const refill = sessions.open("preflight-refill");
  const refillAgent = agentFor(refill.sessionId, refill);
  await turn(refillAgent);
  await control("fail-requests", { count: 1 });
  await turn(refillAgent);
  clock += 1_000;
  await control("fail-requests", { count: 1, after: 1 });
  const dropAfterProbe = await turn(refillAgent);
  await turn(refillAgent);
  clock += 1_000;
  result.refill = {
    dropAfterProbe,
    pinnedAfterDrop: refill.onSse,
    wireAfterFirstBackoff: await wire(() => turn(refillAgent)),
  };
  refill.close();

  await control("slow", { ms: 40 });
  const abortSession = sessions.open("preflight-abort");
  result.abortWire = await wire(async () => {
    result.abort = await abortThenFollowUp(abortSession);
  });
  await control("slow", { ms: 0 });

  // Close one idle session directly while another keeps its pooled socket.
  const keeper = sessions.open("preflight-keeper");
  const keeperAgent = agentFor(keeper.sessionId, keeper);
  await turn(keeperAgent);
  const beforeClose = { heldTimers: timers.held(), openSockets: await openSocketsSettled(2) };
  abortSession.close();
  const afterClose = {
    heldTimers: timers.held(),
    openSockets: await openSocketsSettled(1),
    statsLeft: Boolean(getOpenAICodexWebSocketDebugStats(abortSession.sessionId)),
  };
  const reusedBefore = keeper.counters().connectionsReused;
  const keeperTurn = await turn(keeperAgent);
  result.close = {
    beforeClose,
    afterClose,
    keeperTurn,
    keeperReused: keeper.counters().connectionsReused > reusedBefore,
  };

  return { ...result, ...shutdown([session, bystander, probe, refill, abortSession, keeper]) };
}

/** Aborts the turn at its first streamed delta. */
async function abortedTurn(agent: Agent) {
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
  const outcome = await turn(agent, "Check the notebook for the pharmacy again, slowly.");
  unsubscribe();
  return { fired, ...outcome };
}

/** Abort mid-stream on a reused socket, then a follow-up on the same agent. */
async function abortThenFollowUp(session: CodexTransportSession) {
  const agent = agentFor(session.sessionId, session);
  const first = await turn(agent);
  const afterFirst = session.counters();
  const aborted = await abortedTurn(agent);
  const afterAbort = session.counters();
  const followUp = await turn(agent);
  return {
    first,
    afterFirst,
    fired: aborted.fired,
    aborted,
    afterAbort,
    followUp,
    counters: session.counters(),
  };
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
  const reuse = await reuseTurns(agent, session);
  const abortSession = sessions.open(`preflight-live-abort-${crypto.randomUUID()}`);
  const abort = await abortThenFollowUp(abortSession);
  return { ...reuse, abort, ...shutdown([session, abortSession]) };
}

const result = mode === "wrapper" ? await wrapper() : mode === "live" ? await live() : await raw();
if (mode === "unref") timers.unrefAll();
console.log(`RESULT ${JSON.stringify({ mode, ...result, heldTimersAtExit: timers.held() })}`);
console.log("SETTLED");
