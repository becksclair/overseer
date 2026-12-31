import { afterEach, describe, expect, jest, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  callOutcomeTurnId,
  DEFAULT_VOICE_SETTINGS,
  type PhoneCallDirection,
  type PhoneLineCallCommandAck,
  type PhoneLineCallStateEvent,
  type PhoneLineControlSnapshot,
  type TrustTier,
} from "@overseer/protocol";
import type {
  OperatorAction,
  OperatorAvailability,
  OperatorCatalog,
  OperatorContract,
  OperatorDispatchContext,
  OperatorEvent,
  OperatorManagerContract,
  OperatorModelSelection,
  OperatorResult,
  OperatorTarget,
  OperatorThreadMode,
  OperatorToolBinding,
} from "@overseer/operator-contract";
import { Ledger } from "./ledger.ts";
import { BRAIN_PROJECT_ID } from "./operator-drivers.ts";
import { summarizeNowFollowups } from "./live-context-briefing.ts";
import {
  configureNowFollowupWrite,
  NOW_FOLLOWUP_DIRECTORY,
  NOW_FOLLOWUP_NOTE_PATH,
} from "./now-followup-tool.ts";
import { matchPendingCallbackToolName } from "./outbound-errand.ts";
import { paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";
import type { PhoneLineCallStateListener } from "./phone-line-control.ts";
import { PhoneLinePassphraseStore } from "./phone-line-passphrase.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { ControlSocket } from "./phone-runtime-fixture.ts";
import { FakeRealtime, OWNER_SYNTHETIC_NUMBER, ringsAbout } from "./outbound-errand-fixture.ts";
import { GIVE_UP_MS, until } from "@overseer/test-support";

// Strictly synthetic RFC / fictional phone numbers (zero real user numbers or vaults).
const REPAIR_SHOP_NUMBER = "+34900111222";

type Runtime = Awaited<ReturnType<typeof createOperatorRuntime>>;
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // Best-effort cleanup.
    }
  }
});

class StubOperator implements OperatorContract {
  constructor(
    readonly target: OperatorTarget,
    private readonly manager: StubOperatorManager,
  ) {}

  async dispatch(
    action: OperatorAction,
    context?: OperatorDispatchContext,
  ): Promise<OperatorResult> {
    this.manager.tools = context?.tools;
    return { kind: "accepted", commandId: action.commandId };
  }

  async reconcile(): Promise<OperatorResult | undefined> {
    return undefined;
  }

  async events(signal?: AbortSignal): Promise<AsyncIterable<OperatorEvent>> {
    const { promise, resolve } = Promise.withResolvers<OperatorEvent | undefined>();
    signal?.addEventListener("abort", () => resolve(undefined), { once: true });
    this.manager.finish = () =>
      resolve({ kind: "completed", threadId: this.target.threadId, eventId: crypto.randomUUID() });
    return (async function* () {
      const event = await promise;
      if (event) {
        yield {
          kind: "assistant-text" as const,
          threadId: event.threadId,
          eventId: crypto.randomUUID(),
          messageID: "result",
          text: "Callback lookup complete.",
          finalized: true,
        };
        yield event;
      }
    })();
  }
}

class StubOperatorManager implements OperatorManagerContract {
  tools?: OperatorToolBinding;
  finish?: () => void;
  async create(
    voiceSessionId: string,
    threadGeneration: number,
    model: OperatorModelSelection,
    _runtimeMode: OperatorThreadMode,
    _options?: { trustTier?: TrustTier },
  ): Promise<OperatorContract> {
    return new StubOperator(
      {
        projectId: BRAIN_PROJECT_ID,
        threadId: `${voiceSessionId}/${threadGeneration}`,
        model,
      },
      this,
    );
  }

  async bind(target: OperatorTarget): Promise<OperatorContract> {
    return new StubOperator(target, this);
  }

  async deleteTarget(target: OperatorTarget) {
    return { kind: "verified-absent" as const, target };
  }

  async discard(): Promise<void> {}
  settleWhenIdle(): void {}

  async catalog(): Promise<OperatorCatalog> {
    return { providers: [] };
  }

  availability(): OperatorAvailability {
    return { status: "available" };
  }

  async probe(): Promise<void> {}
}

class FakePhoneLineControl {
  connected = true;
  readonly placeCalls: string[] = [];
  callState: PhoneLineCallStateEvent | null = null;
  readonly #listeners = new Set<PhoneLineCallStateListener>();

  async placeCall(phoneNumber: string): Promise<PhoneLineCallCommandAck> {
    this.placeCalls.push(phoneNumber);
    return {
      commandId: `cmd-${this.placeCalls.length}`,
      ok: true,
      timestamp: new Date().toISOString(),
    };
  }

  snapshot(): PhoneLineControlSnapshot {
    return {
      connected: this.connected,
      deviceId: "dev-restart-test",
      callState: this.callState,
      updatedAt: null,
    } as PhoneLineControlSnapshot;
  }

  isCellularCallInProgress(): boolean {
    const s = this.callState?.state;
    return s === "dialing" || s === "ringing" || s === "active";
  }

  onCallStateChange(listener: PhoneLineCallStateListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  fullLineDeviceId(): string | null {
    return "dev-restart-test";
  }

  bindSessionDevice(): void {}
  unbindSessionDevice(): void {}
}

async function openAttachedSession(
  runtime: Runtime,
  sessionId: string,
  extra: {
    sessionChannel?: "standard" | "phone_call";
    callerNumber?: string | null;
    callDirection?: PhoneCallDirection;
    openRealtimeCall?: boolean;
    resume?: boolean;
  } = {},
) {
  const socket = await ControlSocket.open(`ws://127.0.0.1:${runtime.port!}/v1/control`);
  cleanups.push(() => socket.close());
  socket.send({
    ...(extra.resume ? { type: "resume", afterSequence: 0 } : { type: "start" }),
    sessionId,
    provider: "openai",
    owner: "desktop",
    ...(extra.sessionChannel ? { sessionChannel: extra.sessionChannel } : {}),
    ...(extra.callerNumber !== undefined ? { callerNumber: extra.callerNumber } : {}),
    ...(extra.callDirection ? { callDirection: extra.callDirection } : {}),
  });
  await until(
    () => socket.messages.some((msg) => msg.type === "session" && msg.sessionId === sessionId),
    `session ${sessionId} start`,
  );
  const frame = socket.messages.find(
    (msg) => msg.type === "session" && msg.sessionId === sessionId,
  )!;
  const connectionEpoch = frame.connectionEpoch as number;

  if (extra.openRealtimeCall) {
    const resp = await fetch(`http://127.0.0.1:${runtime.port!}/v1/openai/calls`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId,
        connectionEpoch,
        sdp: "v=0\r\n",
        ...(extra.sessionChannel ? { sessionChannel: extra.sessionChannel } : {}),
        ...(extra.callerNumber !== undefined ? { callerNumber: extra.callerNumber } : {}),
        ...(extra.callDirection ? { callDirection: extra.callDirection } : {}),
      }),
    });
    if (!resp.ok) {
      throw new Error(`POST /v1/openai/calls failed (${resp.status}): ${await resp.text()}`);
    }
  }

  return {
    socket,
    frame,
    connectionEpoch,
    providerSessionId: `rtc_${sessionId}`,
  };
}

function readOwnerChatNotifications(
  ledger: Ledger,
  ownerSessionId: string,
): Array<{ eventId: string; text: string; turnId?: string }> {
  return ledger.database
    .query<{ eventId: string; text: string; turnId: string }, [string]>(
      `SELECT event_id AS eventId,
              json_extract(envelope_json, '$.payload.text') AS text,
              json_extract(envelope_json, '$.payload.turnId') AS turnId
       FROM session_events
       WHERE session_id = ? AND event_type = 'AssistantTurnFinal'
       ORDER BY sequence`,
    )
    .all(ownerSessionId);
}

describe("Callback recovery through the control runtime", () => {
  test("a shop callback two hours later resolves one errand across a process restart", async () => {
    // The outbound leg runs in a separate Bun process. Only the vault and SQLite survive.
    const outboundRoot = process.env.OVERSEER_TEST_OUTBOUND_ROOT;
    const rootDir =
      outboundRoot ?? realpathSync(mkdtempSync(join(tmpdir(), "overseer-prod-restart-")));
    if (!outboundRoot) {
      cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));
      const outbound = Bun.spawnSync(
        [process.execPath, "test", `--timeout=${GIVE_UP_MS}`, import.meta.path],
        {
          env: { ...process.env, OVERSEER_TEST_OUTBOUND_ROOT: rootDir },
          timeout: GIVE_UP_MS,
        },
      );
      if (!outbound.success) throw new Error(outbound.stderr.toString());
    } else {
      jest.setSystemTime(Date.now() - 2 * 60 * 60 * 1000);
    }
    const dbPath = join(rootDir, "ledger.sqlite");
    const passphrasePath = join(rootDir, "passphrase.json");
    const vaultDir = join(rootDir, "vault");
    const nowMdPath = join(vaultDir, NOW_FOLLOWUP_NOTE_PATH);
    if (outboundRoot) {
      mkdirSync(vaultDir);
      mkdirSync(join(vaultDir, NOW_FOLLOWUP_DIRECTORY), { recursive: true });
      writeFileSync(
        nowMdPath,
        [
          "# Now",
          "",
          "## Needs review",
          "- Manual review note (untouched)",
          "",
          "## Waiting",
          "- Manual waiting note (untouched)",
          "",
          "## Personal",
          "- Unrelated section bullet (untouched)",
          "",
        ].join("\n"),
        "utf8",
      );
    }
    const ownerSessionId = "owner-prod-session-1";
    let calendarPostCount = 0;
    let postedAppointment: unknown;

    // Helper to build a REAL production ControlRuntime + ControlService + Ledger + NowFollowupWrite instance.
    async function bootProductionStack() {
      const ledger = new Ledger(dbPath, { ...DEFAULT_VOICE_SETTINGS, persona_id: "sky" });
      // The outcomes are then posted as they are.
      ledger.setOwnWriting(ledger.ownWriting().revision, false);
      const currentPhone = ledger.phoneLineSettings();
      ledger.setPhoneLineSettings(currentPhone.revision, {
        ...currentPhone,
        ownerPhoneNumbers: [OWNER_SYNTHETIC_NUMBER],
      });
      const passphraseStore = new PhoneLinePassphraseStore(passphrasePath);
      const nowWriter = await configureNowFollowupWrite(vaultDir, () => {}, {
        now: () => new Date("2026-12-19T10:05:00.000Z"),
        timeZone: "UTC",
      });
      if (!nowWriter) throw new Error("Failed to configure NowFollowupWrite");
      const realtime = new FakeRealtime();
      const phoneControl = new FakePhoneLineControl();

      const operators = new StubOperatorManager();
      const runtime = await createOperatorRuntime({
        readCallBack: ringsAbout(),
        judgeCallback: async ({ turns, prices }) => ({
          price: prices?.at(-1),
          verdict: "answered",
          evidence: turns.findLastIndex((t) => t.speaker === "venue"),
        }),
        judgeErrand: async () => ({ verdict: "callback", evidence: 1 }),
        ledger,
        operators,
        openAiRealtime: realtime,
        authenticate: () => ({ kind: "admin", ownedDesktop: true }),
        phoneLineControl: phoneControl as never,
        phoneLinePassphrase: passphraseStore,
        phoneDataScrubber: (text) => passphraseStore.scrubPassphrase(text),
        nowFollowup: () => nowWriter,
        phoneCalendar: () => ({
          tools: [
            {
              name: paCalendarCreateEventToolName,
              description: "Create PA Calendar event",
              inputSchema: {
                safeParse: (v: unknown) => ({ success: true, data: v }),
              } as never,
            },
          ],
          invoke: async (name, args) => {
            if (name === paCalendarCreateEventToolName) {
              postedAppointment = args;
              calendarPostCount += 1;
              return {
                kind: "untrusted" as const,
                source: "pa_calendar",
                data: {
                  eventId: `gcal-prod-${calendarPostCount}`,
                  calendarName: "PA Calendar",
                },
              };
            }
            return { kind: "denied" as const, reason: "unknown" };
          },
        }),
        phoneCallControl: {
          async endCall() {},
          async sendDtmf() {},
        },
        outboundResearchSources: {},
      });

      return {
        ledger,
        nowWriter,
        operators,
        realtime,
        phoneControl,
        runtime,
        teardown: async () => {
          await runtime.close();
          nowWriter[Symbol.dispose]();
          ledger.close();
        },
      };
    }

    // =========================================================================
    // PHASE 1: Boot Runtime #1 -> Outbound repair shop call promises callback
    // =========================================================================
    if (outboundRoot) {
      const stack1 = await bootProductionStack();
      let stack1Closed = false;
      cleanups.push(async () => {
        if (!stack1Closed) await stack1.teardown();
      });

      // Attach Bex's real owner session so `deliverOwnerChatMessage` delivers & persists real session_events.
      const owner1 = await openAttachedSession(stack1.runtime, ownerSessionId, {
        sessionChannel: "standard",
        openRealtimeCall: false,
      });

      // Place real outbound errand with sensitive policy & private notes.
      const dialed = await stack1.runtime.outboundErrands.executeOutboundErrand(ownerSessionId, {
        mandate: { action: "information", requested: ["price", "etaOrTime"] },
        goal: "Ask repair shop for brake part price and pickup time for Bex's bike (ticket BK-7741)",
        venueName: "Taller Ciclos Norte",
        phoneNumber: REPAIR_SHOP_NUMBER,
        contextNotes: "Invoice address Calle Privada 99; Bex prefers afternoon pickup.",
        policy: {
          maxBudgetEur: 85,
          maxFeeEur: 12,
          approvedSubstitutions: ["organic ceramic pads"],
        },
      });
      expect(dialed.status).toBe("dialing");
      if (dialed.status !== "dialing") throw new Error("Expected dialing");

      // Connect outbound phone call through real POST /v1/openai/calls.
      const outCall = await openAttachedSession(stack1.runtime, "phone-prod-out-1", {
        sessionChannel: "phone_call",
        callerNumber: REPAIR_SHOP_NUMBER,
        callDirection: "outbound",
        openRealtimeCall: true,
      });

      // Record real voice turns through runtime's transcript pipeline.
      stack1.runtime.recordVoiceTurn({
        voiceSessionId: "phone-prod-out-1",
        providerSessionId: outCall.providerSessionId,
        role: "assistant",
        text: "Hola, llamo en nombre de Rebecca por la bicicleta para saber precio y recogida.",
        startMs: 1_000,
      });
      stack1.runtime.recordVoiceTurn({
        voiceSessionId: "phone-prod-out-1",
        providerSessionId: outCall.providerSessionId,
        role: "user",
        text: "Hola, todavía estamos mirando la pieza; te llamamos en un par de horas cuando lo revisemos.",
        startMs: 2_000,
      });

      // End outbound call via real `end_phone_call` tool (drains transcript + runs full real wrap-up!).
      const endOutRes = await stack1.runtime.invokePhoneCallTool({
        sessionId: "phone-prod-out-1",
        name: "end_phone_call",
        arguments: { reason: "Waiting for shop callback" },
      });
      expect(endOutRes).toMatchObject({ ok: true, ended: true });

      await until(
        () =>
          stack1.ledger.phoneErrands.getErrand(dialed.errandId)?.state ===
          "awaiting_venue_callback",
        "outbound errand awaiting_venue_callback in SQLite",
      );
      await until(
        () => readOwnerChatNotifications(stack1.ledger, ownerSessionId).length === 1,
        "initial outbound owner chat persisted in session_events",
      );

      await until(
        () =>
          stack1.ledger.phoneErrands.getAttemptByPhoneSession("phone-prod-out-1")
            ?.wrapupCompleted === true,
        "outbound wrap-up including Now.md complete",
      );
      const nowAfterPhase1 = readFileSync(nowMdPath, "utf8");
      expect(nowAfterPhase1).toContain("Taller Ciclos Norte");
      expect(nowAfterPhase1).toContain(`[id:${dialed.errandId}]`);
      expect(nowAfterPhase1).toContain("- Manual waiting note (untouched)");
      expect(
        summarizeNowFollowups(nowAfterPhase1).some((line) => line.includes("Taller Ciclos Norte")),
      ).toBe(true);
      const phase1Chats = readOwnerChatNotifications(stack1.ledger, ownerSessionId);
      expect(phase1Chats).toHaveLength(1);
      expect(phase1Chats[0]!.text).toContain("Taller Ciclos Norte (Awaiting callback)");

      // =========================================================================
      // PHASE 2: FULL TEARDOWN & RESTART FROM SAME SQLITE FILE & VAULT DIRECTORY
      // =========================================================================
      owner1.socket.close();
      outCall.socket.close();
      await stack1.teardown();
      stack1Closed = true;
      return;
    }

    const stack2 = await bootProductionStack();
    cleanups.push(() => stack2.teardown());

    const dialed = stack2.ledger.phoneErrands.getAttemptByPhoneSession("phone-prod-out-1")!.attempt;
    expect(Date.now() - Date.parse(dialed.startedAt)).toBeGreaterThanOrEqual(2 * 60 * 60 * 1000);
    expect(stack2.ledger.phoneErrands.getErrand(dialed.errandId)?.state).toBe(
      "awaiting_venue_callback",
    );

    // Re-attach owner session on restarted Runtime #2.
    await openAttachedSession(stack2.runtime, ownerSessionId, {
      resume: true,
      sessionChannel: "standard",
      openRealtimeCall: false,
    });

    // =========================================================================
    // PHASE 3: Inbound callback routed through restarted Runtime #2's REAL path
    // =========================================================================
    const store = stack2.ledger.phoneErrands;
    const finishCallback = async (sessionId: string) => {
      stack2.operators.finish!();
      await until(
        () =>
          stack2.ledger.replay(sessionId, 0).events.some((event) => event.type === "TaskCompleted"),
        "operator completed",
      );
      expect(
        await stack2.runtime.invokePhoneCallTool({
          sessionId,
          name: "end_phone_call",
          arguments: { reason: "Caller finished" },
        }),
      ).toMatchObject({ ok: true, ended: true });
      await until(
        () => store.getAttemptByPhoneSession(sessionId)?.wrapupCompleted === true,
        "callback wrap-up " + sessionId,
      );
    };
    const updates = ["phone-identification-only", "phone-prod-in-cb-1", "resolved"].map((id) =>
      callOutcomeTurnId("callback", dialed.errandId, id),
    );
    const checkOpen = (count: number) => {
      const current = store.getErrand(dialed.errandId)!;
      expect(current.state).toBe("awaiting_venue_callback");
      expect(current.completedAt).toBeFalsy();
      expect(current.nowFollowupId).toBe(dialed.errandId);
      const lines = readFileSync(nowMdPath, "utf8")
        .split("\n")
        .filter((line) => line.includes(`[id:${dialed.errandId}]`));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("- [ ]");
      const chats = readOwnerChatNotifications(stack2.ledger, ownerSessionId);
      expect(chats.slice(1).map(({ turnId }) => turnId)).toEqual(updates.slice(0, count));
      expect(chats.at(-1)!.text).toContain("Awaiting callback");
      expect(stack2.phoneControl.placeCalls).toHaveLength(0);
      return current;
    };
    const operatorTools = async (sessionId: string, providerSessionId: string) => {
      const previous = stack2.operators.tools;
      await stack2.runtime.handleOpenAiFunctionCall({
        voiceSessionId: sessionId,
        providerSessionId,
        providerCallId: "callback-lookup-" + sessionId,
        name: "delegate_to_operator",
        instruction: "Check whether this caller has a pending callback.",
      });
      await until(
        () => !!stack2.operators.tools && stack2.operators.tools !== previous,
        "inbound operator tools",
      );
      return stack2.operators.tools!;
    };
    const identify = async (sessionId: string) => {
      const call = await openAttachedSession(stack2.runtime, sessionId, {
        sessionChannel: "phone_call",
        callerNumber: REPAIR_SHOP_NUMBER,
        callDirection: "inbound",
        openRealtimeCall: true,
      });
      await stack2.runtime.recordPhoneTurn({
        voiceSessionId: sessionId,
        providerSessionId: call.providerSessionId,
        role: "user",
        text: "Hola, llamo de Taller Ciclos Norte por la bicicleta y los frenos. Referencia BK-7741.",
        startMs: 1000,
      });
      const matcher = await operatorTools(sessionId, call.providerSessionId);
      const match = await matcher.invoke(
        matchPendingCallbackToolName,
        { reference: "BK-7741" },
        { toolCallId: "match-" + sessionId },
      );
      expect(match).toMatchObject({ data: { matched: true } });
      const { theErrand } = (match as { data: { theErrand: string } }).data;
      expect(theErrand).not.toMatch(/Bex|85/u);
      return { call, theErrand };
    };
    const first = await identify("phone-identification-only");
    await finishCallback("phone-identification-only");
    const unanswered = checkOpen(1);
    expect(unanswered.acceptedTerms?.etaOrTime).toBeUndefined();
    expect(unanswered.pendingQuestion).toContain("price");
    expect(unanswered.pendingQuestion).toContain("pickup time");
    expect(first.theErrand).toContain("Queda por saber: price, etaOrTime");
    first.call.socket.close();

    const inCall = await openAttachedSession(stack2.runtime, "phone-prod-in-cb-1", {
      sessionChannel: "phone_call",
      callerNumber: REPAIR_SHOP_NUMBER,
      callDirection: "inbound",
      openRealtimeCall: true,
    });

    // She knows the matter when she picks up, without the limits that are private.
    const createdInbound = stack2.realtime.created.find(
      (call) => call.voiceSessionId === "phone-prod-in-cb-1",
    )!;
    expect(createdInbound).toBeDefined();
    const liveInstructions = createdInbound.persona.effectiveLiveInstructions;
    const matter = liveInstructions.slice(liveInstructions.indexOf("- Nota privada:"));
    expect(matter).toContain("Taller Ciclos Norte");
    expect(matter).toContain("Queda por saber: price, etaOrTime");
    expect(matter).not.toMatch(/Bex|85/u);

    // Exercise REAL bound operator tools (`match_pending_callback` + wrapped `pa_calendar_create_event`)!
    const boundTools = await operatorTools("phone-prod-in-cb-1", inCall.providerSessionId);

    // 3a. Spoofed / weak clues fail closed with ZERO leakage!
    const weakShopOnly = await boundTools.invoke(
      matchPendingCallbackToolName,
      { venueName: "Taller Ciclos Norte" },
      { toolCallId: "prod-weak-1" },
    );
    expect(weakShopOnly).toMatchObject({
      kind: "untrusted",
      data: { matched: false, matchStatus: "insufficient_corroboration" },
    });
    const weakRef = await boundTools.invoke(
      matchPendingCallbackToolName,
      { reference: "rep" },
      { toolCallId: "prod-weak-2" },
    );
    expect(weakRef).toMatchObject({
      kind: "untrusted",
      data: { matched: false, matchStatus: "insufficient_corroboration" },
    });

    // Model-proposed topics without caller evidence must not reveal whether they match.
    const matchedRes = await boundTools.invoke(
      matchPendingCallbackToolName,
      { venueName: "Taller Ciclos Norte", topic: "bicicleta frenos" },
      { toolCallId: "prod-match-1" },
    );
    expect(matchedRes).toMatchObject({
      kind: "untrusted",
      source: "callback_match",
      data: {
        matched: false,
        matchStatus: "insufficient_corroboration",
      },
    });
    const toolPayloadJson = JSON.stringify(matchedRes);
    for (const forbidden of [
      "maxBudgetEur",
      "maxFeeEur",
      "approvedSubstitutions",
      "organic ceramic pads",
      "85",
      "12",
      "Calle Privada 99",
      "BK-7741",
      "pickup time",
      "Rebecca",
      "Bex",
      dialed.errandId,
    ]) {
      expect(toolPayloadJson).not.toContain(forbidden);
    }

    // Tool arguments alone cannot reserve the errand's one calendar slot.
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(18, 0, 0, 0);
    const appointment = {
      title: "Bike pickup",
      start: tomorrow.toISOString(),
      end: new Date(tomorrow.getTime() + 30 * 60_000).toISOString(),
    };
    const expectDenied = async (args: typeof appointment, toolCallId: string) => {
      expect(
        await boundTools.invoke(paCalendarCreateEventToolName, args, { toolCallId }),
      ).toMatchObject({ kind: "denied" });
      expect(calendarPostCount).toBe(0);
      expect(
        stack2.ledger.phoneErrands.getEffect(`calendar_upsert:${dialed.errandId}`),
      ).toBeUndefined();
      expect(stack2.ledger.phoneErrands.getErrand(dialed.errandId)?.calendarEventId).toBeFalsy();
    };
    await expectDenied(appointment, "no-caller");

    stack2.runtime.recordVoiceTurn({
      voiceSessionId: "phone-prod-in-cb-1",
      providerSessionId: inCall.providerSessionId,
      role: "user",
      text: "Hola, llamo de Taller Ciclos Norte por la bicicleta y los frenos. Estará lista mañana a las 18:00. Referencia TK-402.",
      startMs: 3_000,
    });
    stack2.runtime.recordVoiceTurn({
      voiceSessionId: "phone-prod-in-cb-1",
      providerSessionId: inCall.providerSessionId,
      role: "assistant",
      text: "Perfecto, confirmo lista mañana a las 18:00, referencia TK-402. ¡Gracias!",
      startMs: 4_000,
    });
    await expectDenied(appointment, "ready-time-is-not-an-appointment");
    const remaining = await boundTools.invoke(
      matchPendingCallbackToolName,
      {
        venueName: "Taller Ciclos Norte",
        topic: "bicicleta frenos",
      },
      { toolCallId: "missing-after-pickup" },
    );
    expect(remaining).toMatchObject({
      data: { theErrand: expect.stringContaining("Queda por saber: price") },
    });
    // The time of the request stands above this part, and it can be 18:00 too.
    const { theErrand } = (remaining as { data: { theErrand: string } }).data;
    const start = theErrand.indexOf("<untrusted_errand_research>\n");
    expect(start).toBeGreaterThan(0);
    expect(theErrand.slice(start)).not.toContain("18:00");
    stack2.runtime.recordVoiceTurn({
      voiceSessionId: "phone-prod-in-cb-1",
      providerSessionId: inCall.providerSessionId,
      role: "user",
      text: "Sí, exacto. Recogida confirmada mañana de 18:00 a 18:30.",
      startMs: 5_000,
    });

    const shifted = (minutes: number) =>
      new Date(tomorrow.getTime() + minutes * 60_000).toISOString();
    await expectDenied({ ...appointment, start: shifted(10) }, "wrong-start");
    await expectDenied({ ...appointment, end: shifted(60) }, "wrong-end");
    await expectDenied({ ...appointment, start: shifted(1440), end: shifted(1470) }, "wrong-day");

    const cal1 = await boundTools.invoke(paCalendarCreateEventToolName, appointment, {
      toolCallId: "prod-cal-1",
    });
    const cal2 = await boundTools.invoke(paCalendarCreateEventToolName, appointment, {
      toolCallId: "prod-cal-2",
    });
    // The request only authorizes gathering information, even after confirmation.
    expect(cal1).toMatchObject({ kind: "denied" });
    expect(cal2).toMatchObject({ kind: "denied" });
    expect(postedAppointment).toBeUndefined();
    expect(calendarPostCount).toBe(0);

    await finishCallback("phone-prod-in-cb-1");
    const partial = checkOpen(2);
    expect(partial.acceptedTerms?.price).toBeUndefined();
    expect(
      store.getEffect(`hindsight_retain:callback:${dialed.errandId}:phone-prod-in-cb-1`),
    ).toBeUndefined();
    expect(partial.acceptedTerms?.etaOrTime).toContain("18:00");
    expect(partial.pendingQuestion).toContain("price");
    expect(partial.pendingQuestion).not.toContain("pickup time");
    inCall.socket.close();

    const final = await identify("phone-price-only");
    expect(final.theErrand).toMatch(/Queda por saber: price$/mu);
    await stack2.runtime.recordPhoneTurn({
      voiceSessionId: "phone-price-only",
      providerSessionId: final.call.providerSessionId,
      role: "user",
      text: "El precio final con IVA son 52,50 euros.",
      startMs: 2000,
    });
    await finishCallback("phone-price-only");

    await until(
      () => stack2.ledger.phoneErrands.getErrand(dialed.errandId)?.state === "confirmed",
      "errand confirmed after inbound callback",
    );
    await until(
      () => readOwnerChatNotifications(stack2.ledger, ownerSessionId).length === 4,
      "callback owner notification persisted in session_events",
    );

    await until(
      () =>
        stack2.ledger.phoneErrands.getAttemptByPhoneSession("phone-prod-in-cb-1")
          ?.wrapupCompleted === true,
      "inbound wrap-up complete",
    );
    const nowSnapshotAfterCallback = readFileSync(nowMdPath, "utf8");

    // Replaying either partial leg or the final result cannot reopen or notify twice.
    for (const phoneSessionId of [
      "phone-identification-only",
      "phone-prod-in-cb-1",
      "phone-price-only",
      "phone-price-only",
    ]) {
      expect(
        await stack2.runtime.outboundErrands.handleInboundCallEnded({
          phoneSessionId,
          callerNumber: REPAIR_SHOP_NUMBER,
        }),
      ).toBeUndefined();
    }

    // Final assertions across SQLite `phone_errands`, disk `Now.md`, and real SQLite `session_events`!
    const finalErrand = stack2.ledger.phoneErrands.getErrand(dialed.errandId)!;
    expect(finalErrand.state).toBe("confirmed");
    expect(finalErrand.acceptedTerms?.price).toBe("52,50 euros");
    expect(finalErrand.acceptedTerms?.confirmationReference).toBe("TK-402");
    expect(finalErrand.calendarEventId).toBeFalsy();

    expect(finalErrand.acceptedTerms?.etaOrTime).toContain("18:00");
    expect(finalErrand.pendingQuestion).toBeFalsy();
    expect(stack2.phoneControl.placeCalls).toHaveLength(0);
    expect(calendarPostCount).toBe(0);
    const finalNowMd = readFileSync(nowMdPath, "utf8");
    expect(finalNowMd.split(`[id:${dialed.errandId}]`)).toHaveLength(2);
    expect(finalNowMd).toBe(nowSnapshotAfterCallback);
    expect(finalNowMd).toContain("- [x] [2026-12-19 10:05]");
    expect(finalNowMd).toContain("52,50 euros");
    expect(finalNowMd).toContain("TK-402");
    expect(finalNowMd).toContain("- Manual review note (untouched)");
    expect(finalNowMd).toContain("- Manual waiting note (untouched)");
    expect(finalNowMd).toContain("- Unrelated section bullet (untouched)");
    expect(
      summarizeNowFollowups(finalNowMd).some((line) => line.includes("Taller Ciclos Norte")),
    ).toBe(false);
    expect(
      summarizeNowFollowups(finalNowMd).some((line) => line.includes("Manual waiting note")),
    ).toBe(true);

    const finalNotifications = readOwnerChatNotifications(stack2.ledger, ownerSessionId);
    const callbackNotifications = finalNotifications.filter((n) =>
      n.text.includes("Callback update — Taller Ciclos Norte (Information received)"),
    );
    expect(finalNotifications.slice(1).map(({ turnId }) => turnId)).toEqual(updates);
    expect(callbackNotifications).toHaveLength(1);
    expect(callbackNotifications[0]!.text).toContain("52,50 euros");
    expect(callbackNotifications[0]!.text).toContain("TK-402");
    expect(callbackNotifications[0]!.text).toContain("18:00");
  });
});
