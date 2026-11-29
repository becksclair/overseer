/**
 * Gate 0.3: ChatGPT subscription route through pi-ai's `openai-codex` provider, fail-closed.
 *
 *   bun spikes/minimal-harness/src/gate-03-codex.ts fail-closed   # no login; two cases hit OpenAI with dummy credentials
 *   bun spikes/minimal-harness/src/gate-03-codex.ts login         # one-time browser login (human)
 *   bun spikes/minimal-harness/src/gate-03-codex.ts turn-a        # process A: tool turn, writes ledger
 *   bun spikes/minimal-harness/src/gate-03-codex.ts turn-b        # process B: rehydrate, turn 2
 *   bun spikes/minimal-harness/src/gate-03-codex.ts refresh       # force a refresh, check rotation persists
 *   bun spikes/minimal-harness/src/gate-03-codex.ts models        # which catalog models the route accepts
 *   bun spikes/minimal-harness/src/gate-03-codex.ts abort         # live abort, then a follow-up
 *
 * Credentials live at ~/.overseer/spikes/minimal-harness (0600). This code never touches ~/.codex.
 */
import { createHash } from "node:crypto";
import { chmod, readFile, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentEvent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { createModels, type Model, type Provider } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import {
  check,
  CODEX_CREDENTIALS,
  FileCredentialStore,
  KATE_PROMPT,
  LEDGER_FILE,
  orphanedToolCalls,
  PHARMACY_FACT,
  recordWire,
  saysPharmacyCloses,
  SENTINEL_API_KEY,
  SPIKE_TOOLS,
  textOf,
  type WireRecord,
} from "./harness.ts";

const CODEX_MODEL = process.env.SPIKE_CODEX_MODEL ?? "gpt-6.1-terra";
const CODEX_RESPONSES_PATH = "/backend-api/codex/responses";
const THINKING = (process.env.SPIKE_THINKING ?? "low") as "low" | "medium" | "high";

function codexModels(store: FileCredentialStore, provider: Provider = openaiCodexProvider()) {
  const models = createModels({ credentials: store });
  models.setProvider(provider);
  return models;
}

type Payload = Record<string, unknown> & { input?: unknown[] };

function codexAgent(
  models: ReturnType<typeof codexModels>,
  model: Model<any>,
  messages?: AgentMessage[],
  payloads: Payload[] = [],
) {
  return new Agent({
    initialState: messages
      ? { model, tools: SPIKE_TOOLS, messages, thinkingLevel: THINKING }
      : { model, tools: SPIKE_TOOLS, systemPrompt: KATE_PROMPT, thinkingLevel: THINKING },
    sessionId: "spike-minimal-harness",
    identity: { attribution: null },
    onPayload: (body) => void payloads.push(structuredClone(body) as Payload),
    // SSE keeps every model request on fetch, where the wire recorder can see it.
    streamFn: (m, ctx, options) =>
      models.streamSimple(m, ctx, { ...options, transport: "sse" } as typeof options),
  });
}

async function oneShot(
  models: ReturnType<typeof codexModels>,
  providerId: string,
  modelId: string,
) {
  const model = models.getModel(providerId, modelId);
  check(model, `model ${providerId}/${modelId} exists`);
  const agent = new Agent({
    initialState: { model, systemPrompt: KATE_PROMPT },
    streamFn: (m, ctx, options) =>
      models.streamSimple(m, ctx, { ...options, transport: "sse" } as typeof options),
  });
  await agent.prompt("Say hello.");
  const last = agent.state.messages.at(-1);
  return {
    stopReason: last?.role === "assistant" ? last.stopReason : undefined,
    error: last?.role === "assistant" ? last.errorMessage?.slice(0, 200) : undefined,
  };
}

/** The openai provider minus its env-key auth: Sign in with ChatGPT or nothing. */
function openaiOAuthOnly(): Provider {
  const base = openaiProvider();
  const auth = { oauth: base.auth.oauth };
  return new Proxy(base, { get: (t, p, r) => (p === "auth" ? auth : Reflect.get(t, p, r)) });
}

async function failClosed() {
  check(
    !process.env.OPENAI_API_KEY || process.env.OPENAI_API_KEY === SENTINEL_API_KEY,
    "refusing to run with a real OPENAI_API_KEY in the environment",
  );
  process.env.OPENAI_API_KEY = SENTINEL_API_KEY;
  const garbage = {
    type: "oauth" as const,
    access: "not-a-jwt",
    refresh: "not-a-refresh-token",
    expires: 0,
  };
  const cases: Array<{
    name: string;
    provider: () => Provider;
    providerId: string;
    stored: boolean;
    expectSentinel: boolean;
    expectError: RegExp;
  }> = [
    {
      name: "codex, broken OAuth",
      provider: openaiCodexProvider,
      providerId: "openai-codex",
      stored: true,
      expectSentinel: false,
      expectError: /token refresh failed \(401\)/,
    },
    {
      name: "codex, no credential",
      provider: openaiCodexProvider,
      providerId: "openai-codex",
      stored: false,
      expectSentinel: false,
      expectError: /Provider is not configured: openai-codex/,
    },
    {
      name: "openai SIWC, broken OAuth",
      provider: openaiProvider,
      providerId: "openai",
      stored: true,
      expectSentinel: false,
      expectError: /does not contain an issued client ID/,
    },
    // The hazard: an empty or deleted store silently selects the metered env key.
    {
      name: "openai SIWC, no credential",
      provider: openaiProvider,
      providerId: "openai",
      stored: false,
      expectSentinel: true,
      expectError: /Incorrect API key provided/,
    },
    {
      name: "openai OAuth-only wrapper, no credential",
      provider: openaiOAuthOnly,
      providerId: "openai",
      stored: false,
      expectSentinel: false,
      expectError: /Provider is not configured: openai/,
    },
  ];
  const results = [];
  for (const c of cases) {
    const store = new FileCredentialStore(
      join(tmpdir(), `spike-failclosed-${crypto.randomUUID()}.json`),
    );
    if (c.stored) await store.modify(c.providerId, async () => garbage);
    const wire = recordWire();
    let outcome;
    try {
      outcome = await oneShot(codexModels(store, c.provider()), c.providerId, CODEX_MODEL);
    } finally {
      wire.restore();
      await store.destroy();
    }
    const sentinelSent = wire.records.some((r) => r.carriesSentinel);
    const modelRequests = wire.records.filter((r) => r.path.endsWith("/responses"));
    results.push({
      case: c.name,
      ...outcome,
      sentinelSent,
      hosts: [...new Set(wire.records.map((r: WireRecord) => `${r.host}${r.path} ${r.status}`))],
      asExpected:
        sentinelSent === c.expectSentinel &&
        outcome.stopReason === "error" &&
        c.expectError.test(outcome.error ?? "") &&
        // A failed or missing credential must stop before any model request.
        (c.expectSentinel
          ? modelRequests.length > 0 &&
            modelRequests.every((r) => r.host === "api.openai.com" && r.carriesSentinel)
          : modelRequests.length === 0),
    });
  }
  console.log(JSON.stringify({ gate: "0.3 fail-closed", results }, null, 2));
  if (results.some((r) => !r.asExpected)) process.exit(1);
}

async function login() {
  const store = new FileCredentialStore(CODEX_CREDENTIALS);
  const models = codexModels(store);
  await models.login("openai-codex", "oauth", {
    prompt: async (p) => {
      if (p.type === "select")
        return p.options.find((o) => o.id === "browser")?.id ?? p.options[0]!.id;
      // manual_code races the local callback server; let the callback win.
      return new Promise<string>((_, reject) =>
        p.signal?.addEventListener("abort", () => reject(new Error("callback won"))),
      );
    },
    notify: (event) => {
      if (event.type === "auth_url") console.log(`AUTH_URL ${event.url}`);
      else if (event.type === "device_code") {
        console.log(`DEVICE_CODE ${event.userCode} at ${event.verificationUri}`);
      } else console.log(`${event.type}: ${"message" in event ? event.message : ""}`);
    },
  });
  await chmod(CODEX_CREDENTIALS, 0o600);
  console.log("LOGIN_OK credential stored owner-only");
}

const isPrompt = (i: Record<string, unknown>) => i.content === KATE_PROMPT;

/**
 * Prompt purity, judged on the outgoing body: every developer/system item must be either our
 * persona prompt verbatim or Codex's `additional_tools` declaration of exactly our tools.
 */
function inspectPayload(body: Payload) {
  const input = (body.input ?? []) as Array<Record<string, unknown>>;
  const developerItems = input.filter((i) => i.role === "developer" || i.role === "system");
  const ourTools = new Set(SPIKE_TOOLS.map((t) => t.name));
  const declaredTools = developerItems.flatMap((i) =>
    i.type === "additional_tools" ? (i.tools as Array<{ name: string }>).map((t) => t.name) : [],
  );
  const isOurTools = (i: Record<string, unknown>) =>
    i.type === "additional_tools" &&
    (i.tools as Array<{ name: string }>).every((t) => ourTools.has(t.name));
  return {
    hasTopLevelInstructions: "instructions" in body,
    topLevelTools: ((body.tools ?? []) as unknown[]).length,
    store: body.store,
    developerItems: developerItems.map((i) =>
      isPrompt(i) ? "prompt" : isOurTools(i) ? "tools" : "FOREIGN",
    ),
    promptVerbatim: developerItems.filter(isPrompt).length === 1,
    foreignDeveloperItems: developerItems.filter((i) => !isPrompt(i) && !isOurTools(i)).length,
    declaredTools,
  };
}

async function liveTurn(phase: "a" | "b") {
  const store = new FileCredentialStore(CODEX_CREDENTIALS);
  const models = codexModels(store);
  const model = models.getModel("openai-codex", CODEX_MODEL);
  check(model, `model ${CODEX_MODEL} in catalog`);
  const ledger =
    phase === "b" ? (JSON.parse(await readFile(LEDGER_FILE, "utf8")) as AgentMessage[]) : undefined;
  const payloads: Payload[] = [];
  const agent = codexAgent(models, model, ledger, payloads);
  const started = performance.now();
  let ttftMs: number | undefined;
  const tools: string[] = [];
  agent.subscribe((event: AgentEvent) => {
    if (event.type === "tool_execution_start") tools.push(event.toolName);
    if (
      ttftMs === undefined &&
      event.type === "message_update" &&
      event.assistantMessageEvent.type === "text_delta"
    )
      ttftMs = performance.now() - started;
  });
  const wire = recordWire();
  try {
    await agent.prompt(
      phase === "a"
        ? "When does the pharmacy close today? Check the notebook and give the time as it is written there."
        : "Sorry, I missed that. What closing time did the notebook say? Give it as written there.",
    );
  } finally {
    wire.restore();
  }
  const last = agent.state.messages.at(-1);
  const stopReason = last?.role === "assistant" ? last.stopReason : undefined;
  const result = {
    phase,
    model: CODEX_MODEL,
    stopReason,
    error: last?.role === "assistant" ? last.errorMessage?.slice(0, 300) : undefined,
    reply: textOf(last),
    tools,
    ttftMs: ttftMs && Math.round(ttftMs),
    totalMs: Math.round(performance.now() - started),
    hosts: [...new Set(wire.records.map((r) => `${r.method} ${r.host}${r.path} ${r.status}`))],
    payload: payloads[0] && inspectPayload(payloads[0]),
    bodies: payloads.map(inspectPayload),
    requests: payloads.length,
    reasoningItemsInLedger: agent.state.messages.filter(
      (m) => m.role === "assistant" && m.content.some((b) => b.type === "thinking"),
    ).length,
    orphans: orphanedToolCalls(agent.state.messages).length,
  };
  console.log(JSON.stringify({ gate: `0.3 turn-${phase}`, result }, null, 2));
  const expectedTools = SPIKE_TOOLS.map((t) => t.name)
    .toSorted()
    .join(",");
  const pure =
    result.bodies.length > 0 &&
    result.bodies.every(
      (b) =>
        !b.hasTopLevelInstructions &&
        b.topLevelTools === 0 &&
        b.store === false &&
        b.promptVerbatim &&
        b.foreignDeveloperItems === 0 &&
        b.declaredTools.toSorted().join(",") === expectedTools,
    );
  const responsesOk = wire.records.some(
    (r) => r.host === "chatgpt.com" && r.path === CODEX_RESPONSES_PATH && r.status === 200,
  );
  const onlyExpectedHosts = wire.records.every(
    (r) =>
      (r.host === "chatgpt.com" && r.path === CODEX_RESPONSES_PATH) ||
      (r.host === "auth.openai.com" && r.path === "/oauth/token"),
  );
  // Process B must answer from the replayed tool output, not a fresh lookup.
  const input = (payloads[0]?.input ?? []) as Array<Record<string, unknown>>;
  const ledgerHasReasoning = (ledger ?? []).some(
    (m) =>
      m.role === "assistant" &&
      m.content.some((b) => b.type === "thinking" && Boolean(b.thinkingSignature)),
  );
  const reasoningReplayed = input.some(
    (i) => i.type === "reasoning" && typeof i.encrypted_content === "string",
  );
  const replayed =
    phase === "a" ||
    (tools.length === 0 &&
      input.some(
        (i) =>
          i.type === "function_call_output" && JSON.stringify(i.output).includes(PHARMACY_FACT),
      ) &&
      // Signed reasoning in the ledger must go back out signed. Whether the model reasoned at all
      // is its choice, so the run reports whether this was exercised.
      (!ledgerHasReasoning || reasoningReplayed));
  const ok =
    stopReason === "stop" &&
    pure &&
    responsesOk &&
    onlyExpectedHosts &&
    replayed &&
    saysPharmacyCloses(result.reply) &&
    (phase === "b" ||
      agent.state.messages.some(
        (m) =>
          m.role === "toolResult" &&
          m.toolName === "lookup_fact" &&
          !m.isError &&
          JSON.stringify(m.content).includes(PHARMACY_FACT),
      ));
  console.log(
    JSON.stringify({
      pure,
      responsesOk,
      onlyExpectedHosts,
      replayed,
      reasoningReplay: phase === "a" ? "n/a" : ledgerHasReasoning ? "tested" : "not exercised",
    }),
  );
  if (!ok) process.exit(1);
  // Publish the ledger only for a passing turn A, atomically, so turn B never replays a failure.
  if (phase === "a") {
    const temp = `${LEDGER_FILE}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(agent.state.messages), { mode: 0o600 });
    await rename(temp, LEDGER_FILE);
  }
}

const fingerprint = (value: unknown) =>
  createHash("sha256").update(String(value)).digest("hex").slice(0, 12);

async function refresh() {
  const store = new FileCredentialStore(CODEX_CREDENTIALS);
  const before = await store.read("openai-codex");
  check(before?.type === "oauth", "stored codex OAuth credential");
  await store.modify("openai-codex", async (c) => (c ? { ...c, expires: 0 } : c));
  const models = codexModels(store);
  const auth = await models.getAuth("openai-codex");
  const after = await store.read("openai-codex");
  check(after?.type === "oauth", "credential still stored after refresh");
  const rotated = fingerprint(before.refresh) !== fingerprint(after.refresh);
  const result = {
    resolved: Boolean(auth?.auth.apiKey),
    source: auth?.source,
    accessChanged: fingerprint(before.access) !== fingerprint(after.access),
    refreshRotated: rotated,
    expiresInMin: Math.round((after.expires - Date.now()) / 60_000),
    fileMode: ((await stat(CODEX_CREDENTIALS)).mode & 0o777).toString(8),
  };
  console.log(JSON.stringify({ gate: "0.3 refresh", ...result }, null, 2));
  if (
    !result.resolved ||
    !result.accessChanged ||
    !result.refreshRotated ||
    result.fileMode !== "600"
  )
    process.exit(1);
}

async function probeModels() {
  const store = new FileCredentialStore(CODEX_CREDENTIALS);
  const models = codexModels(store);
  const ids = process.argv.slice(3);
  const targets = ids.length
    ? ids
    : ["gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-luna"];
  const results = [];
  for (const id of targets) {
    const started = performance.now();
    results.push({
      id,
      ...(await oneShot(models, "openai-codex", id)),
      ms: Math.round(performance.now() - started),
    });
  }
  console.log(JSON.stringify({ gate: "0.3 models", results }, null, 2));
  if (results.some((r) => r.stopReason !== "stop")) process.exit(1);
}

/**
 * Live abort, then a follow-up on the same agent: mid-stream (first delta of any kind) and
 * mid-tool. Validity is the real backend's call, so this runs against Codex at high reasoning.
 */
async function liveAbort() {
  const store = new FileCredentialStore(CODEX_CREDENTIALS);
  const models = codexModels(store);
  const model = models.getModel("openai-codex", CODEX_MODEL);
  check(model, `model ${CODEX_MODEL} in catalog`);
  const wire = recordWire();
  const results: Record<string, unknown> = {};
  try {
    for (const where of ["mid-stream", "mid-tool"] as const) {
      const agent = codexAgent(models, model);
      agent.state.thinkingLevel = "high";
      let fired = false;
      let firstSettled = false;
      agent.subscribe((event: AgentEvent) => {
        if (fired) return;
        if (
          where === "mid-stream" &&
          event.type === "message_update" &&
          event.assistantMessageEvent.type.endsWith("_delta")
        ) {
          fired = true;
          agent.abort();
        }
        if (
          where === "mid-tool" &&
          event.type === "tool_execution_start" &&
          event.toolName === "slow_check"
        ) {
          fired = true;
          setTimeout(() => {
            if (!firstSettled) agent.abort();
          }, 300);
        }
      });
      await agent.prompt(
        where === "mid-tool"
          ? "Where is parcel 42? Use slow_check."
          : "Check the notebook for the pharmacy hours, then tell me a long story about it.",
      );
      firstSettled = true;
      const afterAbort = agent.state.messages.map((m) =>
        m.role === "assistant" ? `assistant:${m.stopReason}` : m.role,
      );
      const orphansInLedger = orphanedToolCalls(agent.state.messages).length;
      const wasAborted =
        afterAbort.includes("assistant:aborted") &&
        (where === "mid-stream" ||
          agent.state.messages.some(
            (m) => m.role === "toolResult" && m.toolName === "slow_check" && m.isError,
          ));
      await agent.prompt("Never mind. When does the pharmacy close? Check the notebook.");
      const last = agent.state.messages.at(-1);
      results[where] = {
        fired,
        wasAborted,
        afterAbort,
        orphansInLedger,
        followUp: last?.role === "assistant" ? last.stopReason : undefined,
        error: last?.role === "assistant" ? last.errorMessage?.slice(0, 200) : undefined,
      };
    }
  } finally {
    wire.restore();
  }
  const modelRequest = wire.records.find((r) => r.path.endsWith("/responses"));
  console.log(
    JSON.stringify(
      {
        gate: "0.3 abort",
        results,
        headerNames: modelRequest?.headerNames,
        userAgent: modelRequest?.userAgent,
        originator: modelRequest?.originator,
      },
      null,
      2,
    ),
  );
  const ok = Object.values(results).every(
    (r) =>
      (r as { fired: boolean }).fired &&
      (r as { wasAborted: boolean }).wasAborted &&
      (r as { followUp?: string }).followUp === "stop",
  );
  if (!ok) process.exit(1);
}

export const codexCommands: Record<string, () => Promise<void>> = {
  "fail-closed": failClosed,
  login,
  "turn-a": () => liveTurn("a"),
  "turn-b": () => liveTurn("b"),
  refresh,
  models: probeModels,
  abort: liveAbort,
};

if (import.meta.main) {
  const name = process.argv[2] ?? "";
  const run = Object.hasOwn(codexCommands, name) ? codexCommands[name] : undefined;
  if (!run) {
    console.error(`usage: gate-03-codex.ts ${Object.keys(codexCommands).join("|")}`);
    process.exit(2);
  }
  await run();
}
