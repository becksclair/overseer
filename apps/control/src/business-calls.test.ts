import { afterEach, expect, test } from "bun:test";
import {
  BrainOperatorManager,
  BRAIN_PROVIDER,
  FOREGROUND_PROVIDER,
  type BrainUsageEvent,
} from "@overseer/brain-operator";
import { fixtureCredentials, startCodexSseFixture } from "@overseer/brain-operator/testing";
import { startCompletionsFixture } from "@overseer/brain-operator/testing/completions";
import { FIREWORKS_BRAIN_MODEL, type OperatorUnavailableReason } from "@overseer/operator-contract";
import { DEFAULT_VOICE_SETTINGS, type WorkerProfile } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteSession } from "./brain-driver-fixture.ts";
import { errandTexts } from "./errand-texts.ts";
import { BusinessCallModels, businessCallRecords } from "./business-calls.ts";
import { Ledger } from "./ledger.ts";
import { BRAIN_PROJECT_ID, DEFAULT_BRAIN_MODEL, OperatorDrivers } from "./operator-drivers.ts";
import {
  ControlSocket,
  FakePhoneRealtime,
  openCall,
  RecordingOperatorManager,
} from "./phone-runtime-fixture.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { WorkerProfileSettingsStore } from "./worker-profiles.ts";

const SHOP = "+34900111222";
const OTHER = "+34900000999";
const OWNER = "owner-chat";
const errand = {
  mandate: { action: "information" as const, requested: ["price" as const] },
  goal: "Ask for the price of a brake part",
  venueName: "Taller Ejemplo",
  phoneNumber: SHOP,
};

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** Kate's own Brain runs on DeepSeek, and the business-call profile starts as Terra, low, fast. */
async function boot(directory = mkdtempSync(join(tmpdir(), "overseer-business-calls-"))) {
  const codex = startCodexSseFixture();
  const fireworks = startCompletionsFixture();
  const keyFile = join(directory, "fireworks-key");
  writeFileSync(keyFile, "fw_synthetic\n", { mode: 0o600 });
  codex.reportTier("default", "medium", "served-model");
  const ledger = new Ledger(join(directory, "ledger.sqlite"), {
    ...DEFAULT_VOICE_SETTINGS,
    persona_id: "sky",
  });
  ledger.operatorDriver = "brain";
  const usage: BrainUsageEvent[] = [];
  const state: {
    terra: boolean;
    unavailable?: OperatorUnavailableReason;
    now: Date;
    rejected?: string;
  } = {
    terra: true,
    now: new Date("2026-12-23T10:00:00Z"),
  };
  const manager = new BrainOperatorManager({
    projectId: BRAIN_PROJECT_ID,
    systemPrompt: "Business call fixture",
    credentialsFile: await fixtureCredentials(),
    baseUrl: codex.baseUrl,
    fireworksKeyFile: keyFile,
    fireworksTestBaseUrl: fireworks.baseUrl,
    transcripts: ledger.brainTranscripts.transcripts,
    // The owner's speed for chats. A business call must not follow it.
    speed: () => "ultrafast",
    onUsage: (event) => {
      usage.push(event);
      const session = event.usageCall?.voiceSessionId;
      if (session) calls.note(session, event);
    },
  });
  const operators = new OperatorDrivers(
    new RecordingOperatorManager(),
    {
      manager,
      model: DEFAULT_BRAIN_MODEL,
      foreground: { provider: FOREGROUND_PROVIDER, model: FIREWORKS_BRAIN_MODEL },
      alternatives: () =>
        state.terra ? [{ provider: BRAIN_PROVIDER, model: DEFAULT_BRAIN_MODEL }] : [],
    },
    (id, generation) => ledger.operatorGenerationDriver(id, generation),
    (id, generation) => {
      const bound = ledger.operatorBinding(id);
      if (bound?.threadGeneration === generation) return bound.providerId;
      return calls.model(id)?.instanceId;
    },
  );
  const profiles = new WorkerProfileSettingsStore(
    ledger.database,
    { spentUsd: () => 0 },
    () => operators.brainChoices(),
    () => "priority",
  );
  const calls = new BusinessCallModels(ledger.database, profiles, async () => state.unavailable);
  const placed: string[] = [];
  const realtime = new FakePhoneRealtime();
  /** The errands that were read as single points, in turn. */
  const pointsRead: string[] = [];
  const runtime = await createOperatorRuntime({
    ledger,
    readErrandPoints: async (brief) => {
      pointsRead.push(brief);
      return ["The price of a brake part"];
    },
    operators,
    openAiRealtime: realtime,
    businessCalls: calls,
    authenticate: () => ({ kind: "admin", ownedDesktop: true }),
    outboundResearchSources: {},
    phoneCallControl: { endCall: async () => {}, sendDtmf: async () => {} },
    phoneLineControl: {
      snapshot: () => ({ connected: true, deviceId: "line", callState: null, updatedAt: null }),
      isCellularCallInProgress: () => false,
      onCallStateChange: () => () => {},
      fullLineDeviceId: () => "line",
      bindSessionDevice: () => {},
      unbindSessionDevice: () => {},
      placeCall: async (number: string) => {
        placed.push(number);
        return {
          ok: !state.rejected,
          error: state.rejected,
          commandId: `dial-${placed.length}`,
          timestamp: state.now.toISOString(),
        };
      },
    } as never,
  });
  let open = true;
  const close = async () => {
    if (!open) return;
    open = false;
    await runtime.close();
    await manager.close();
    ledger.close();
    codex.stop();
    fireworks.stop();
  };
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }), close);

  const save = (change: Partial<WorkerProfile>) => {
    const { revision, monthlyLimitUsd, profiles: saved } = structuredClone(profiles.snapshot());
    Object.assign(
      saved.find(({ id }) => id === "business-calls")!,
      change,
    );
    profiles.change({ revision, monthlyLimitUsd, profiles: saved });
  };
  /** Opens a phone session as the phone does, and returns how to give its Brain some work. */
  const connect = async (
    sessionId: string,
    extra: Parameters<typeof openCall>[3] = {},
    sessionChannel: "standard" | "phone_call" = "phone_call",
  ) => {
    const socket = await ControlSocket.open(`ws://127.0.0.1:${runtime.port!}/v1/control`);
    cleanups.push(() => socket.close());
    const { outboundBrief: _, ...line } = extra;
    let epoch: number;
    if (ledger.operatorGeneration(sessionId)) {
      // A phone that connects again resumes the session it already has.
      socket.send({
        type: "resume",
        afterSequence: 0,
        sessionId,
        provider: "openai",
        owner: "desktop",
        sessionChannel,
        ...line,
      });
      const resumed = () => socket.messages.find(({ type }) => type === "session");
      await until(resumed, `${sessionId} to resume`);
      epoch = resumed()!.connectionEpoch as number;
    } else epoch = await socket.start(sessionId, { sessionChannel, ...line });
    await openCall(runtime, sessionId, epoch, { sessionChannel, ...extra });
    return socket;
  };
  const work = async (sessionId: string, instruction: string) => {
    const before = usage.length;
    await runtime.handleOpenAiFunctionCall({
      voiceSessionId: sessionId,
      providerSessionId: `rtc_${sessionId}`,
      providerCallId: crypto.randomUUID(),
      name: "delegate_to_operator",
      instruction,
    });
    await until(() => usage.length > before, `an answer for ${instruction}`);
    await until(
      () =>
        !ledger.database
          .query("SELECT 1 FROM task_dispatches WHERE state NOT IN ('completed', 'failed')")
          .get(),
      `${instruction} to finish`,
    );
    expect(usage.at(-1)?.failed).toBe(false);
  };
  const dial = () => runtime.outboundErrands.executeOutboundErrand(OWNER, errand);
  const outbound = { callerNumber: SHOP, callDirection: "outbound" as const };
  const terra = () =>
    codex.requests.map((r) => [r.model, r.reasoningEffort, r.serviceTier] as const);
  return {
    directory,
    state,
    ledger,
    runtime,
    realtime,
    calls,
    placed,
    pointsRead,
    codex,
    fireworks,
    save,
    connect,
    work,
    dial,
    outbound,
    terra,
    close,
  };
}

test("a call runs on the model it was placed with, and a change reaches only the next one", async () => {
  const t = await boot();
  t.ledger.startSessionConnection(OWNER, "openai", "desktop");
  expect(await t.dial()).toMatchObject({ status: "dialing" });
  // Changed while it rings, so before the phone session exists.
  t.save({ effort: "high" });
  const phone = await t.connect("phone-1", t.outbound);
  // Nothing counts as reported until the provider has named it.
  expect(t.calls.record("phone-1")?.reported).toEqual({ models: [], efforts: [], tiers: [] });
  await t.work("phone-1", "first");
  t.save({ effort: "medium", fast: false });
  await t.work("phone-1", "second");
  expect(t.terra()).toEqual([
    [DEFAULT_BRAIN_MODEL, "low", "priority"],
    [DEFAULT_BRAIN_MODEL, "low", "priority"],
  ]);

  // A phone that connects again is still on the same call.
  phone.close();
  await t.connect("phone-1", t.outbound);
  await t.work("phone-1", "third");
  expect(t.terra().at(-1)).toEqual([DEFAULT_BRAIN_MODEL, "low", "priority"]);

  // What was asked for and what the provider named are kept apart.
  expect(t.calls.record("phone-1")).toEqual({
    errandId: expect.any(String),
    requested: {
      provider: BRAIN_PROVIDER,
      model: DEFAULT_BRAIN_MODEL,
      effort: "low",
      tier: "priority",
    },
    reported: { models: ["served-model"], efforts: ["medium"], tiers: ["default"] },
  });
  expect(businessCallRecords(t.ledger.database)).toHaveLength(1);

  // The next call reads the settings as they are now. "Standard" sends no tier.
  await t.connect("phone-2", { ...t.outbound, outboundBrief: "Ask for the price." });
  await t.work("phone-2", "fourth");
  expect(t.terra().at(-1)).toEqual([DEFAULT_BRAIN_MODEL, "medium", undefined]);
  expect(t.calls.record("phone-2")?.requested.tier).toBe("standard");
  expect(t.fireworks.requests).toEqual([]);
});

test("Kate's own Brain, inbound calls and calls without a task stay on their model", async () => {
  const t = await boot();
  await t.connect(OWNER, {}, "standard");
  await t.work(OWNER, "own");
  await t.connect("phone-in", { callerNumber: SHOP, callDirection: "inbound" });
  await t.work("phone-in", "inbound");
  // The owner's phone dialed by itself, so Kate placed nothing.
  await t.connect("phone-manual", t.outbound);
  await t.work("phone-manual", "manual");
  expect(t.codex.requests).toEqual([]);
  expect(t.fireworks.requests.map((r) => r.model)).toEqual(
    Array.from({ length: 3 }, () => FIREWORKS_BRAIN_MODEL),
  );
  // The callback that brings a question to the owner is no call to a business.
  await t.dial();
  const [{ attemptToken: _, ...pending }] = t.runtime.outboundErrands.pendingCalls() as [
    ReturnType<typeof t.runtime.outboundErrands.pendingCalls>[number],
  ];
  t.runtime.outboundErrands.registerPendingOutboundCall({ ...pending, kind: "owner_callback" });
  await t.connect("phone-callback", t.outbound);
  expect(businessCallRecords(t.ledger.database)).toEqual([]);

  await t.dial();
  await t.connect("phone-out", t.outbound);
  await t.work("phone-out", "outbound");
  await t.work(OWNER, "own again");
  expect(t.codex.requests).toHaveLength(1);
  expect(t.fireworks.requests).toHaveLength(4);
});

test("a call on a Fireworks model keeps the speed it was placed with", async () => {
  const t = await boot();
  t.save({ provider: FOREGROUND_PROVIDER, model: FIREWORKS_BRAIN_MODEL, fast: false });
  await t.connect(OWNER, {}, "standard");
  await t.work(OWNER, "own");
  await t.dial();
  await t.connect("phone-1", t.outbound);
  await t.work("phone-1", "call");
  // Ultrafast is the router's own speed and names no tier. The call asks for its saved one.
  const [own, ...call] = t.fireworks.requests;
  expect(own?.fields).not.toContain("service_tier");
  expect(call.length).toBeGreaterThan(0);
  expect(call.every(({ fields }) => fields.includes("service_tier"))).toBe(true);
  expect(t.calls.record("phone-1")).toMatchObject({
    requested: {
      provider: FOREGROUND_PROVIDER,
      model: FIREWORKS_BRAIN_MODEL,
      effort: "low",
      tier: "priority",
    },
    reported: { models: [expect.stringContaining("deepseek-v4p1-flash")] },
  });
});

test("what a call has to learn is known before the other end can talk", async () => {
  const t = await boot();
  t.ledger.startSessionConnection(OWNER, "openai", "desktop");
  const { errandId } = (await t.dial()) as { errandId: string };
  expect(t.pointsRead).toEqual([expect.stringContaining(errand.goal)]);

  // Nobody answers, and it is dialed again. Nothing was kept of the first time.
  const { outboundErrands } = t.runtime;
  const [pending] = outboundErrands.pendingCalls();
  await outboundErrands.handlePhoneCallEnded({ errandId, connected: false });
  outboundErrands.registerPendingOutboundCall(pending!);
  expect(t.pointsRead).toHaveLength(2);
  await t.connect("phone-1", t.outbound);
  expect(t.realtime.created.at(-1)?.errandPoints?.()).toEqual(["The price of a brake part"]);
  expect(t.pointsRead).toHaveLength(2);
});

test("a call whose model cannot run is refused before anything is dialed", async () => {
  const t = await boot();
  t.ledger.startSessionConnection(OWNER, "openai", "desktop");
  for (const [change, reason, told] of [
    [
      { terra: false },
      "no access to gpt-6.1-terra",
      "Overseer no tiene acceso a gpt-6.1-terra ahora mismo.",
    ],
    [
      { unavailable: "credential-invalid" },
      "Signing in to its provider again",
      "La credencial de gpt-6.1-terra no es válida. Se arregla volviendo a iniciar sesión en su proveedor o cambiando la clave.",
    ],
  ] as const) {
    Object.assign(t.state, { terra: true, unavailable: undefined }, change);
    const refused = await t.dial();
    expect(refused).toMatchObject({ status: "unavailable" });
    expect((refused as { reason: string }).reason).toContain(reason);
    expect((refused as { reason: string }).reason).toContain("No call was placed");
    const chosen = await t.calls.resolve();
    if (!("refused" in chosen)) throw new Error("The model can run");
    const { model, why } = chosen.because;
    expect(errandTexts("es-ES").inbox.whyNoModel[why](model)).toBe(told);
    // A call for later is refused as well, before anyone is told that it will happen.
    const closed = { timezone: "UTC", openMinuteOfDay: 0, closeMinuteOfDay: 1, daysOfWeek: [1] };
    expect(
      await t.runtime.outboundErrands.executeOutboundErrand(OWNER, {
        ...errand,
        policy: { businessHoursWindow: closed },
      }),
    ).toMatchObject({ status: "unavailable" });
    // A simulated call has only its brief and is held to the same rule.
    await expect(
      t.connect(`phone-${reason.length}`, { ...t.outbound, outboundBrief: "Ask for the price." }),
    ).rejects.toThrow("No call was placed");
  }
  expect(t.placed).toEqual([]);
  expect(t.runtime.outboundErrands.pendingCalls()).toEqual([]);
  expect(t.realtime.created).toEqual([]);
  expect([...t.codex.requests, ...t.fireworks.requests]).toEqual([]);

  // The line is free again once the model can run.
  Object.assign(t.state, { terra: true, unavailable: undefined });
  expect(await t.dial()).toMatchObject({ status: "dialing" });
  expect(t.placed).toEqual([SHOP]);
});

test("a restart keeps a started call on its model", async () => {
  const first = await boot();
  first.ledger.startSessionConnection(OWNER, "openai", "desktop");
  await first.dial();
  await first.connect("phone-1", first.outbound);
  await first.work("phone-1", "before");
  const saved = first.calls.model("phone-1");
  first.save({ effort: "high", fast: false });
  await first.close();

  const second = await boot(first.directory);
  expect(second.calls.model("phone-1")).toEqual(saved);
  await second.connect("phone-1", second.outbound);
  await second.work("phone-1", "after");
  expect(second.terra()).toEqual([[DEFAULT_BRAIN_MODEL, "low", "priority"]]);
});

test.each([SHOP, OTHER, undefined])(
  "a restart while it rings keeps the call on its model (the phone reports %s)",
  async (callerNumber) => {
    const first = await boot();
    first.ledger.startSessionConnection(OWNER, "openai", "desktop");
    expect(await first.dial()).toMatchObject({ status: "dialing" });
    first.save({ effort: "high", fast: false });
    await first.close();

    const second = await boot(first.directory);
    await second.connect("phone-1", { ...second.outbound, callerNumber });
    await second.work("phone-1", "after");
    expect(second.terra()).toEqual([[DEFAULT_BRAIN_MODEL, "low", "priority"]]);
    expect(second.fireworks.requests).toEqual([]);
    // Used up by the call it was for. Another number may still be followed by that call.
    expect(second.calls.dialed() === undefined).toBe(callerNumber !== OTHER);
  },
);

test.each(["rejected", "not answered"])(
  "a dial that was %s decides nothing for the next call",
  async (how) => {
    const t = await boot();
    // Only the next call asks a model, and not she, to tell the owner of this one.
    t.ledger.setOwnWriting(1, false);
    t.ledger.startSessionConnection(OWNER, "openai", "desktop");
    if (how === "rejected") t.state.rejected = "line refused";
    const { errandId } = (await t.dial()) as { errandId: string };
    if (how === "not answered")
      await t.runtime.outboundErrands.handlePhoneCallEnded({ errandId, connected: false });
    await t.connect("phone-manual", { ...t.outbound, callerNumber: OTHER });
    await t.work("phone-manual", "manual");
    expect(t.codex.requests).toEqual([]);
    expect(t.fireworks.requests).toHaveLength(1);
  },
);

test("deleting a conversation deletes the numbers it dialed", async () => {
  const t = await boot();
  const epoch = t.ledger.startSessionConnection(OWNER, "openai", "desktop");
  expect(await t.dial()).toMatchObject({ status: "dialing" });
  const dials = () => t.ledger.database.query("SELECT phone_number FROM business_call_dials").all();
  expect(dials()).toEqual([{ phone_number: SHOP }]);
  deleteSession(t.ledger, OWNER, epoch);
  expect(dials()).toEqual([]);
});

test("a call to a business gets its task and nothing else of the owner's", async () => {
  const t = await boot();
  await t.connect(OWNER, {}, "standard");
  await t.work(OWNER, "My private note is Nube Violeta");
  await t.dial();
  await t.connect("phone-1", t.outbound);
  await t.work("phone-1", "Check the price");
  // Until the call has its answer, work for it is still open.
  await until(() => !t.runtime.canHoldWorkerResults("phone-1"), "the call to have its answer");
  expect(t.runtime.canHoldWorkerResults(OWNER)).toBe(true);
  const [sent] = t.codex.requests;
  expect(JSON.stringify(sent)).not.toContain("Nube Violeta");
  expect(sent?.tools).not.toContain("spawn_agent");
  expect(JSON.stringify(t.realtime.created.at(-1))).not.toContain("Nube Violeta");
});
