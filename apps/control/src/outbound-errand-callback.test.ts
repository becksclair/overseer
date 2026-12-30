import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIVE_UP_MS } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import {
  DEFAULT_VOICE_SETTINGS,
  REDACTED_PASSPHRASE_MARKER,
  type EventEnvelope,
  type PhoneErrandState,
  type PhoneLineCallCommandAck,
  type PhoneLineCallStateEvent,
  voiceTurnId,
} from "@overseer/protocol";
import { createErrandJudge, type ErrandJudge } from "@overseer/provider-openai";
import type { AppointmentReader, BookingReading } from "./booking-reader.ts";
import type { CallBack, CallBackReader } from "./callback-reader.ts";
import { paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";
import { renderPointerIndex } from "./context-pointers.ts";
import { errandTexts } from "./errand-texts.ts";
import { remainingFacts } from "./phone-errand-plan.ts";
import { Ledger } from "./ledger.ts";
import { summarizeNowFollowups } from "./live-context-briefing.ts";
import {
  configureNowFollowupWrite,
  NOW_FOLLOWUP_DIRECTORY,
  NOW_FOLLOWUP_NOTE_PATH,
} from "./now-followup-tool.ts";
import {
  matchPendingCallbackToolName,
  OutboundErrandOrchestrator,
  type OwnerChatDeliveryInput,
  type OwnerChatDeliveryResult,
  type OutboundErrandOrchestratorOptions,
  type OwnerHindsightRetainInput,
} from "./outbound-errand.ts";
import type { CallSummarizer } from "./call-summary.ts";
import { PhoneLinePassphraseStore } from "./phone-line-passphrase.ts";
import { createOperatorRuntime } from "./runtime.ts";
import {
  makeSettings,
  OWNER_SYNTHETIC_NUMBER,
  ringsAbout,
  settlesOn,
} from "./outbound-errand-fixture.ts";
import type { BusinessCallChoice } from "./worker-profiles.ts";

// Strictly synthetic RFC / fictional numbers (zero real phone numbers).
const REPAIR_SHOP_NUMBER = "+34900111222";
const REPAIR_SHOP_ALT_LINE = "+34900999777";
const SWITCHBOARD_NUMBER = "+34900111333";
const ALT_VENUE_NUMBER = "+34900111444";
const UNRELATED_CALLER_NUMBER = "+34900555666";
const OFFICE_HOURS = { timezone: "UTC", openMinuteOfDay: 9 * 60, closeMinuteOfDay: 18 * 60 };

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

let eventSeq = 0;
function makeTurnEvent(
  type: "UserTurnFinal" | "AssistantTurnFinal",
  text: string,
  createdAt = "2026-12-19T10:00:00.000Z",
): EventEnvelope {
  eventSeq += 1;
  return {
    protocolVersion: 1,
    sessionId: "phone-test-session",
    provider: "openai",
    connectionEpoch: 1,
    sequence: eventSeq,
    eventId: `evt-cb-${eventSeq}`,
    source: type === "UserTurnFinal" ? "user" : "openai",
    ingestionPolicy: "exclude",
    createdAt,
    type,
    payload: {
      turnId: voiceTurnId("line", type === "UserTurnFinal" ? "user" : "assistant", eventSeq),
      text,
      ...(type === "AssistantTurnFinal" ? { displayed: true } : {}),
    },
  } as EventEnvelope;
}

class FakePhoneLineControl {
  connected = true;
  inProgress = false;
  placeCalls: string[] = [];
  readonly #listeners = new Set<
    (event: PhoneLineCallStateEvent, previous: PhoneLineCallStateEvent | null) => void
  >();

  async placeCall(phoneNumber: string): Promise<PhoneLineCallCommandAck> {
    this.placeCalls.push(phoneNumber);
    return {
      commandId: `cmd-${this.placeCalls.length}`,
      ok: true,
      timestamp: "2026-12-19T10:00:00.000Z",
    };
  }

  snapshot() {
    return {
      connected: this.connected,
      deviceId: this.connected ? "dev-test" : null,
      callState: null,
      updatedAt: null,
    };
  }

  isCellularCallInProgress() {
    return this.inProgress;
  }

  onCallStateChange(
    listener: (event: PhoneLineCallStateEvent, previous: PhoneLineCallStateEvent | null) => void,
  ) {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  emitCallState(
    state: PhoneLineCallStateEvent["state"],
    previousState: PhoneLineCallStateEvent["state"] | null = null,
    direction: PhoneLineCallStateEvent["direction"] = "outbound",
    callerNumber: string | null = null,
  ): void {
    this.inProgress = state === "dialing" || state === "ringing" || state === "active";
    const prev: PhoneLineCallStateEvent | null = previousState
      ? {
          callId: "call-1",
          state: previousState,
          direction,
          callerNumber,
          hasDialerRole: true,
          usbHeadsetConnected: true,
          timestamp: "2026-12-19T10:00:00.000Z",
        }
      : null;
    const next: PhoneLineCallStateEvent = {
      callId: "call-1",
      state,
      direction,
      callerNumber,
      hasDialerRole: true,
      usbHeadsetConnected: true,
      timestamp: "2026-12-19T10:01:00.000Z",
    };
    for (const listener of this.#listeners) {
      listener(next, prev);
    }
  }
}

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function createIsolatedVault(initialNowMd: string) {
  const root = makeTempDir("overseer-vault-cb-");
  mkdirSync(join(root, NOW_FOLLOWUP_DIRECTORY), { recursive: true });
  writeFileSync(join(root, NOW_FOLLOWUP_NOTE_PATH), initialNowMd, "utf8");
  const writer = await configureNowFollowupWrite(root, () => {}, {
    now: () => new Date("2026-12-19T10:05:00.000Z"),
    timeZone: "UTC",
  });
  if (!writer) throw new Error("Failed to configure isolated Now.md writer");
  cleanups.push(() => writer[Symbol.dispose]());
  return {
    root,
    writer,
    readNow: () => readFileSync(join(root, NOW_FOLLOWUP_NOTE_PATH), "utf8"),
  };
}

function deliveredChat(overrides: Partial<OwnerChatDeliveryResult> = {}): OwnerChatDeliveryResult {
  return {
    delivered: true,
    persisted: true,
    sessionId: "owner-session-1",
    liveClients: 1,
    pushSent: false,
    ...overrides,
  };
}

const tie: CallBackReader = async () => "several";
const noCallBack: CallBackReader = async () => null;

describe("First Acceptance Slice E2E: Repair shop outbound -> callback across simulated daemon restart", () => {
  test("persists awaiting_venue_callback across SQLite restart, tells Marta at pick-up which errand it is, closes exact Now.md bullet, and notifies Bex once even on replay", async () => {
    const dbDir = makeTempDir("overseer-cb-e2e-db-");
    const dbPath = join(dbDir, "ledger.sqlite");
    const vault = await createIsolatedVault(
      [
        "# Now",
        "",
        "## Needs review",
        "- Manual review bullet (keep untouched)",
        "",
        "## Waiting",
        "- Manual waiting bullet (keep untouched)",
        "",
        "## Notes",
        "- Manual note outside follow-up sections",
        "",
      ].join("\n"),
    );

    const chats: OwnerChatDeliveryInput[] = [];
    const retainedMemories: OwnerHindsightRetainInput[] = [];
    let currentTime = new Date("2026-12-19T10:00:00.000Z");

    // --- Phase 1: Outbound call to repair shop before daemon restart ---
    const ledger1 = new Ledger(dbPath);
    const control1 = new FakePhoneLineControl();
    const orch1 = new OutboundErrandOrchestrator({
      judgeErrand: async ({ turns }) => ({
        verdict: "callback",
        callbackWithin: 120,
        evidence: turns.findLastIndex((t) => t.speaker === "venue"),
      }),
      store: ledger1.phoneErrands,
      readSessionThreadGeneration: () => 3,
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control1,
      nowFollowup: () => vault.writer,
      deliverOwnerChat: async (input) => {
        chats.push(input);
        return deliveredChat({ sessionId: input.sessionId ?? "owner-session-1" });
      },
      retainHindsight: async (input) => {
        retainedMemories.push(input);
        return true;
      },
      now: () => currentTime,
    });

    const dialed = await orch1.executeOutboundErrand("owner-session-1", {
      goal: "Ask repair shop for brake part price and pickup time for Bex's bike",
      venueName: "Taller Ciclos Norte",
      phoneNumber: REPAIR_SHOP_NUMBER,
      contextNotes: "Deliver invoice to Calle Privada 99 if needed; Bex prefers afternoon pickup.",
    });
    expect(dialed.status).toBe("dialing");
    if (dialed.status !== "dialing") throw new Error("Expected dialing");

    orch1.claimPendingOutboundCall({
      phoneSessionId: "phone-out-repair-1",
      dialedNumber: REPAIR_SHOP_NUMBER,
      callDirection: "outbound",
    });

    const initialWrapUp = await orch1.handlePhoneCallEnded({
      phoneSessionId: "phone-out-repair-1",
      connected: true,
      events: [
        makeTurnEvent(
          "AssistantTurnFinal",
          "Hola, llamo en nombre de Rebecca por la bicicleta para saber precio y hora de recogida.",
          "2026-12-19T10:01:00.000Z",
        ),
        makeTurnEvent(
          "UserTurnFinal",
          "Hola, todavía estamos mirando la pieza; te llamamos en un par de horas cuando lo revisemos.",
          "2026-12-19T10:01:20.000Z",
        ),
      ],
    });

    expect(initialWrapUp).toBeDefined();
    expect(initialWrapUp!.outcome.classification).toBe("pending_callback");
    expect(initialWrapUp!.outcome.errandState).toBe("awaiting_venue_callback");
    expect(initialWrapUp!.ownerChatPosted).toBe(true);
    expect(chats[0]?.text).toContain(
      "Callback window: Hola, todavía estamos mirando la pieza; te llamamos en un par de horas cuando lo revisemos.",
    );
    expect(initialWrapUp!.nowFollowupAppended).toBe(true);
    expect(initialWrapUp!.nowFollowupSection).toBe("Waiting");
    expect(initialWrapUp!.hindsightRetained).toBe(false);
    expect(chats).toHaveLength(1);
    expect(retainedMemories).toHaveLength(0);

    const nowAfterOutbound = vault.readNow();
    expect(nowAfterOutbound).toContain("Taller Ciclos Norte");
    expect(nowAfterOutbound).toContain(`[id:${dialed.errandId}]`);
    expect(nowAfterOutbound).toContain("- Manual waiting bullet (keep untouched)");
    expect(
      summarizeNowFollowups(nowAfterOutbound).some((l) => l.includes("Taller Ciclos Norte")),
    ).toBe(true);

    // --- Phase 2: Simulated daemon restart (close orchestrator AND SQLite DB, reopen both!) ---
    orch1.close();
    ledger1.close();

    currentTime = new Date("2026-12-19T11:45:00.000Z");
    const ledger2 = new Ledger(dbPath);
    cleanups.push(() => ledger2.close());
    const control2 = new FakePhoneLineControl();
    const wrapUps: { summary: string; originatingGeneration?: number }[] = [];
    const orch2 = new OutboundErrandOrchestrator({
      onWrapUpComplete: (_result, origin) => void wrapUps.push(origin),
      readCallBack: ringsAbout(),
      judgeCallback: reviewUpdate,
      store: ledger2.phoneErrands,
      readSessionThreadGeneration: () => 4,
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control2,
      readSessionEvents: () => [
        makeTurnEvent("UserTurnFinal", "Taller Ciclos Norte, bicicleta frenos"),
      ],
      nowFollowup: () => vault.writer,
      deliverOwnerChat: async (input) => {
        chats.push(input);
        return deliveredChat({ sessionId: input.sessionId ?? "owner-session-1" });
      },
      retainHindsight: async (input) => {
        retainedMemories.push(input);
        return true;
      },
      now: () => currentTime,
    });
    cleanups.push(() => orch2.close());

    // Verify errand survived restart intact in awaiting_venue_callback!
    const persisted = orch2.getErrand(dialed.errandId);
    expect(persisted?.state).toBe("awaiting_venue_callback");
    expect(persisted?.nowFollowupId).toBe(dialed.errandId);

    // --- Phase 3: Hours later, repair shop calls back inbound ---
    const inboundHint = orch2.matchInboundCallbackContext({
      callerNumber: REPAIR_SHOP_NUMBER,
      phoneSessionId: "phone-in-callback-1",
      locale: "es-ES",
    });
    expect(inboundHint).toBeDefined();
    expect(inboundHint!.matchMode).toBe("single_exact");
    expect(inboundHint!.candidateErrandIds).toEqual([dialed.errandId]);

    // She knows the matter before anybody has said a word, in the terms that she may use there.
    const promptHint = await inboundHint!.promptHint();
    expect(promptHint).toContain("Taller Ciclos Norte");
    expect(promptHint).toContain(persisted!.goal);
    expect(promptHint).toContain("Lo que diga lo aclara");
    expect(promptHint).not.toMatch(/\bBex\b/iu);

    // Shop identifies itself -> Marta corroborates via match_pending_callback tool.
    const matchTool = orch2.bindPendingCallbackTool({
      sessionId: "phone-in-callback-1",
      isCurrent: () => true,
    });
    expect(matchTool).toBeDefined();
    const matchRes = await matchTool!.invoke(
      matchPendingCallbackToolName,
      { venueName: "Taller Ciclos Norte", topic: "bicicleta frenos" },
      { toolCallId: "cb-match-1" },
    );
    expect(matchRes).toMatchObject({
      kind: "untrusted",
      source: "callback_match",
      data: {
        matched: true,
        matchStatus: "corroborated",
      },
    });
    const matchJson = JSON.stringify(matchRes);
    // From here on she knows the errand as on a call that she places.
    expect(matchJson).toContain("Calle Privada 99");
    expect(matchJson).not.toMatch(/\bBex\b/iu);
    expect(matchJson).not.toContain(dialed.errandId);
    expect(matchJson).not.toContain("maxBudgetEur");
    expect(matchJson).not.toContain("approvedSubstitutions");

    const callbackEvents: EventEnvelope[] = [
      makeTurnEvent(
        "UserTurnFinal",
        "Hola, llamo de Taller Ciclos Norte por la bicicleta de Rebecca. La pieza ya está revisada: son 45 euros... perdón, con IVA incluido son 52,50 euros y estará lista hoy a las 18:00. Referencia TK-402.",
        "2026-12-19T11:46:00.000Z",
      ),
      makeTurnEvent(
        "AssistantTurnFinal",
        "Genial, confirmo entonces 52,50 euros con IVA incluido, lista hoy a las 18:00, referencia TK-402. ¡Muchas gracias!",
        "2026-12-19T11:46:15.000Z",
      ),
      makeTurnEvent(
        "UserTurnFinal",
        "Sí, exacto, confirmado. Hasta luego.",
        "2026-12-19T11:46:25.000Z",
      ),
    ];

    const callbackResult = await orch2.handleInboundCallEnded({
      phoneSessionId: "phone-in-callback-1",
      callerNumber: REPAIR_SHOP_NUMBER,
      events: callbackEvents,
    });

    expect(callbackResult).toBeDefined();
    expect(callbackResult!.errandId).toBe(dialed.errandId);
    expect(callbackResult!.matchConfidence).toBe("corroborated_tool");
    expect(callbackResult!.outcome.classification).toBe("confirmed");
    expect(callbackResult!.outcome.price).toBe("52,50 euros");
    expect(callbackResult!.outcome.etaOrTime).toContain("18:00");
    expect(callbackResult!.outcome.confirmationReference).toBe("TK-402");
    expect(callbackResult!.nowFollowupClosed).toBe(true);
    expect(callbackResult!.inboxUpserted).toBe(true);
    expect(callbackResult!.ownerChatPosted).toBe(true);
    expect(callbackResult!.hindsightRetained).toBe(true);

    // Exact errand updated in SQLite with latest venue-confirmed values!
    const finalErrand = orch2.getErrand(dialed.errandId)!;
    expect(finalErrand.state).toBe("confirmed");
    expect(finalErrand.acceptedTerms?.price).toBe("52,50 euros");
    expect(finalErrand.acceptedTerms?.confirmationReference).toBe("TK-402");
    expect(finalErrand.completedAt).toBeTruthy();

    // Exact `Now.md` bullet checked off, hidden from open followups, manual bullets untouched!
    const nowAfterCallback = vault.readNow();
    expect(nowAfterCallback).toContain("- [x] [2026-12-19 10:05]");
    expect(nowAfterCallback).toContain("52,50 euros");
    expect(nowAfterCallback).toContain("TK-402");
    expect(nowAfterCallback).toContain("- Manual review bullet (keep untouched)");
    expect(nowAfterCallback).toContain("- Manual waiting bullet (keep untouched)");
    expect(nowAfterCallback).toContain("- Manual note outside follow-up sections");
    expect(
      summarizeNowFollowups(nowAfterCallback).some((l) => l.includes("Taller Ciclos Norte")),
    ).toBe(false);
    expect(
      summarizeNowFollowups(nowAfterCallback).some((l) => l.includes("Manual waiting bullet")),
    ).toBe(true);

    // Phone Inbox snapshot has clean redacted item and `recordCalls: false`.
    const inbox = ledger2.phoneErrands.getInboxSnapshot("2026-12-19T11:50:00.000Z");
    expect(inbox.recordCalls).toBe(false);
    expect(
      inbox.items.some(
        (item) => item.kind === "callback_update" && item.errandId === dialed.errandId,
      ),
    ).toBe(true);
    const cbInboxItem = inbox.items.find((item) => item.kind === "callback_update")!;
    expect(cbInboxItem.lockScreenSummary).not.toContain(REPAIR_SHOP_NUMBER);
    expect(cbInboxItem.lockScreenSummary).not.toContain("Calle Privada");

    // Bex notified once for initial outbound + once for callback = 2 total messages.
    expect(chats).toHaveLength(2);
    expect(chats[1]!.text).toContain(
      "Callback update — Taller Ciclos Norte (Information received)",
    );
    expect(chats[1]!.text).toContain("52,50 euros");
    expect(chats[1]!.text).toContain("TK-402");
    expect(cbInboxItem.summary).toContain("52,50 euros");
    expect(cbInboxItem.summary).toContain("TK-402");
    expect(wrapUps).toMatchObject([
      {
        summary: chats[1]!.text,
        originatingGeneration: 3,
      },
    ]);
    const shown = wrapUps[0]!.summary.slice(0, 180);
    expect(shown).toContain("52,50 euros");
    expect(shown).toContain("TK-402");
    expect(shown).toContain("18:00");
    expect(retainedMemories).toHaveLength(1);
    expect(retainedMemories[0]?.scope.threadGeneration).toBe(3);

    // --- Phase 4: Replay `handleInboundCallEnded` twice (zero duplicate side effects!) ---
    const nowSnapshotBeforeReplay = vault.readNow();
    expect(
      await orch2.handleInboundCallEnded({
        phoneSessionId: "phone-in-callback-1",
        callerNumber: REPAIR_SHOP_NUMBER,
        events: callbackEvents,
      }),
    ).toBeUndefined();
    expect(
      await orch2.handleInboundCallEnded({
        phoneSessionId: "phone-in-callback-1",
        callerNumber: REPAIR_SHOP_NUMBER,
        events: callbackEvents,
      }),
    ).toBeUndefined();

    expect(chats).toHaveLength(2);
    expect(retainedMemories).toHaveLength(1);
    expect(vault.readNow()).toBe(nowSnapshotBeforeReplay);
  });
});

describe("Inbound callback edge cases: ambiguous switchboard, unrelated caller, transfer line, missed deadline", () => {
  test("ambiguous switchboard number never leaks either errand and resolves only the corroborated one", async () => {
    const vault = await createIsolatedVault("# Now\n\n## Waiting\n- keep manual\n");
    const chats: OwnerChatDeliveryInput[] = [];
    let spoken = "Clínica Centro";
    const orch = new OutboundErrandOrchestrator({
      readCallBack: async (call, id) =>
        call.turns[0]?.text === "Clínica Centro" ? "several" : ringsAbout("Fisio")(call, id),
      judgeCallback: reviewUpdate,
      readSessionEvents: () => [makeTurnEvent("UserTurnFinal", spoken)],
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: new FakePhoneLineControl(),
      nowFollowup: () => vault.writer,
      deliverOwnerChat: async (input) => {
        chats.push(input);
        return deliveredChat();
      },
      now: () => new Date("2026-12-19T10:00:00.000Z"),
    });
    cleanups.push(() => orch.close());

    // Two distinct open errands sharing the same switchboard number.
    orch.store.createErrand({
      errandId: "errand_dental",
      originatingSessionId: "owner-1",
      venueName: "Clínica Dental Centro",
      normalizedPhone: SWITCHBOARD_NUMBER,
      goal: "Confirmar cita de limpieza dental",
      state: "awaiting_venue_callback",
      nowFollowupId: "errand_dental",
      createdAt: "2026-12-19T09:00:00.000Z",
    });
    orch.store.createErrand({
      errandId: "errand_physio",
      originatingSessionId: "owner-1",
      venueName: "Clínica Fisio Centro",
      normalizedPhone: SWITCHBOARD_NUMBER,
      goal: "Confirmar sesión de fisioterapia de hombro",
      state: "awaiting_venue_callback",
      nowFollowupId: "errand_physio",
      createdAt: "2026-12-19T09:10:00.000Z",
    });

    const hint = orch.matchInboundCallbackContext({
      callerNumber: SWITCHBOARD_NUMBER,
      phoneSessionId: "phone-ambig-1",
      locale: "es-ES",
    });
    expect(hint?.matchMode).toBe("ambiguous_multiple");
    const promptHint = await hint!.promptHint();
    expect(promptHint).toContain("Dental");
    expect(promptHint).toContain("Fisio");
    expect(promptHint).toContain("aclara de cuál se trata");

    const tool = orch.bindPendingCallbackTool({
      sessionId: "phone-ambig-1",
      isCurrent: () => true,
    })!;

    // Vague clue ("Clínica Centro") ties both -> returns ambiguous without leaking either!
    const vague = await tool.invoke(
      matchPendingCallbackToolName,
      { venueName: "Clínica Centro" },
      { toolCallId: "ambig-1" },
    );
    expect(vague).toMatchObject({
      kind: "untrusted",
      data: { matched: false, matchStatus: "ambiguous" },
    });
    expect(JSON.stringify(vague)).not.toContain("Dental");
    expect(JSON.stringify(vague)).not.toContain("Fisio");

    // Specific clue matches ONLY physio server-side and never leaks dental OR internal errandId!
    spoken = "sesión de fisioterapia de hombro";
    const specific = await tool.invoke(
      matchPendingCallbackToolName,
      { topic: "sesión de fisioterapia de hombro" },
      { toolCallId: "ambig-2" },
    );
    expect(specific).toMatchObject({
      kind: "untrusted",
      data: { matched: true, matchStatus: "corroborated" },
    });
    expect(JSON.stringify(specific)).not.toContain("Dental");
    expect(JSON.stringify(specific)).not.toContain("errand_physio");

    await orch.handleInboundCallEnded({
      phoneSessionId: "phone-ambig-1",
      callerNumber: SWITCHBOARD_NUMBER,
      events: [
        makeTurnEvent(
          "UserTurnFinal",
          "Llamamos de fisioterapia, la sesión de hombro queda confirmada mañana a las 16:00.",
        ),
      ],
    });

    expect(orch.getErrand("errand_physio")?.state).toBe("confirmed");
    expect(orch.getErrand("errand_dental")?.state).toBe("awaiting_venue_callback");
  });

  test("caller ID cannot break a tie and operator guesses cannot replace caller evidence", async () => {
    const transcript: EventEnvelope[] = [];
    let read = tie;
    const slot = {
      start: new Date(2026, 11, 20, 18).toISOString(),
      end: new Date(2026, 11, 20, 18, 30).toISOString(),
    };
    let readAppointment: AppointmentReader = settlesOn(slot);
    const orch = new OutboundErrandOrchestrator({
      readCallBack: (...call) => read(...call),
      readAppointment: (...call) => readAppointment(...call),
      readSessionEvents: () => transcript,
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: new FakePhoneLineControl(),
      schedulerIntervalMs: 0,
      now: () => new Date("2026-12-19T11:00:00.000Z"),
    });
    cleanups.push(() => orch.close());
    for (const [index, normalizedPhone] of [REPAIR_SHOP_NUMBER, SWITCHBOARD_NUMBER].entries()) {
      orch.store.createErrand({
        errandId: "errand_tie_" + index,
        originatingSessionId: "owner-1",
        venueName: "Taller Ciclos Norte",
        normalizedPhone,
        goal: "Replace brake pads on bike ticket BK-482" + index,
        state: "awaiting_venue_callback",
        createdAt: "2026-12-19T09:00:00.000Z",
      });
    }
    const call = { callerNumber: REPAIR_SHOP_NUMBER, phoneSessionId: "phone-tie" };
    orch.matchInboundCallbackContext({ ...call, locale: "es-ES" });
    const tools = orch.bindPendingCallbackTool({
      sessionId: call.phoneSessionId,
      isCurrent: () => true,
    })!;
    transcript.push(makeTurnEvent("UserTurnFinal", "Taller Ciclos Norte, bike brake pads"));
    const check = (args: unknown) =>
      tools.invoke(matchPendingCallbackToolName, args, { toolCallId: "check" });
    expect(
      await check({ venueName: "Taller Ciclos Norte", topic: "bike brake pads" }),
    ).toMatchObject({
      data: { matched: false, matchStatus: "ambiguous" },
    });
    expect(
      await orch.handleInboundCallEnded({
        ...call,
        events: [
          makeTurnEvent(
            "UserTurnFinal",
            "Taller Ciclos Norte, bike brake pads confirmed for 55 euros.",
          ),
        ],
      }),
    ).toBeUndefined();
    transcript.length = 0;
    read = ringsAbout("BK-4820");
    const second = { ...call, phoneSessionId: "phone-guessed" };
    orch.matchInboundCallbackContext({ ...second, locale: "es-ES" });
    const guessed = orch.bindPendingCallbackTool({
      sessionId: second.phoneSessionId,
      isCurrent: () => true,
    })!;
    expect(
      await guessed.invoke(
        matchPendingCallbackToolName,
        { reference: "BK-4821" },
        { toolCallId: "guess" },
      ),
    ).toMatchObject({ data: { matched: false } });
    let writes = 0;
    const calendar = {
      tools: [],
      invoke: async () => {
        writes++;
        return { kind: "untrusted" as const, source: "pa_calendar", data: { eventId: "ordinary" } };
      },
    };
    const wrapped = orch.wrapPhoneCalendarBinding(second.phoneSessionId, calendar);
    const args = { title: "Pickup", ...slot };
    const create = () =>
      wrapped.invoke(paCalendarCreateEventToolName, args, { toolCallId: "wrong-ticket" });
    transcript.push(
      makeTurnEvent(
        "AssistantTurnFinal",
        "Ticket BK-4821. Pickup confirmed tomorrow from 18:00 to 18:30.",
      ),
    );
    transcript.push(
      makeTurnEvent(
        "UserTurnFinal",
        "Ticket BK-4820. Pickup confirmed tomorrow from 18:00 to 18:30.",
      ),
    );
    expect(await create()).toMatchObject({ kind: "denied" });
    transcript.splice(
      0,
      transcript.length,
      makeTurnEvent(
        "UserTurnFinal",
        "Ticket BK-4821. Pickup confirmed tomorrow from 18:00 to 18:30.",
      ),
      makeTurnEvent("UserTurnFinal", "No, cancel that."),
    );
    read = noCallBack;
    readAppointment = async () => ({ appointment: "none" });
    expect(await create()).toMatchObject({ data: { saved: false } });
    readAppointment = settlesOn(slot);
    expect(
      await orch.handleInboundCallEnded({
        ...second,
        events: [makeTurnEvent("UserTurnFinal", "This is a different shop. Wrong number.")],
      }),
    ).toBeUndefined();
    expect(await create()).toMatchObject({ kind: "denied" });
    expect(writes).toBe(0);
    await orch
      .wrapPhoneCalendarBinding("ordinary", calendar)
      .invoke(paCalendarCreateEventToolName, args, { toolCallId: "ordinary" });
    expect(writes).toBe(1);
    for (const id of ["errand_tie_0", "errand_tie_1"]) {
      expect(orch.store.getEffect("calendar_upsert:" + id)).toBeUndefined();
      expect(orch.getErrand(id)?.calendarEventId).toBeFalsy();
      expect(orch.getErrand(id)?.state).toBe("awaiting_venue_callback");
    }
  });

  test("what an earlier caller said does not keep a later caller's appointment out of the calendar", async () => {
    const earlier = makeTurnEvent("UserTurnFinal", "Taller Ciclos Norte, ticket BK-4820.");
    const own = makeTurnEvent("UserTurnFinal", "Can I see the flat tomorrow at six?");
    let isSameCall = true;
    const orch = new OutboundErrandOrchestrator({
      readCallBack: ringsAbout("", "BK-4820"),
      readAppointment: settlesOn({
        start: "2026-12-20T17:00:00.000Z",
        end: "2026-12-20T17:30:00.000Z",
      }),
      readSessionEvents: (_, call) => (call === "current" && !isSameCall ? [own] : [earlier, own]),
      getPhoneLineSettings: () => makeSettings(),
      schedulerIntervalMs: 0,
      now: () => new Date("2026-12-19T11:00:00.000Z"),
    });
    cleanups.push(() => orch.close());
    orch.store.createErrand({
      errandId: "bike",
      originatingSessionId: "owner-1",
      venueName: "Taller Ciclos Norte",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Replace brake pads on bike ticket BK-4820",
      state: "awaiting_venue_callback",
      createdAt: "2026-12-19T09:00:00.000Z",
    });
    const phoneSessionId = "phone-line";
    orch.matchInboundCallbackContext({
      phoneSessionId,
      callerNumber: UNRELATED_CALLER_NUMBER,
      locale: "en",
    });
    const saved = { kind: "untrusted" as const, source: "pa_calendar", data: { eventId: "flat" } };
    const calendar = orch.wrapPhoneCalendarBinding(phoneSessionId, {
      tools: [],
      invoke: async () => saved,
    });
    const slot = {
      title: "Viewing",
      start: "2026-12-20T17:00:00.000Z",
      end: "2026-12-20T17:30:00.000Z",
    };
    const save = () =>
      calendar.invoke(paCalendarCreateEventToolName, slot, { toolCallId: "viewing" });
    // The errand that they name gives no leave to book.
    expect(await save()).toMatchObject({ kind: "denied" });
    isSameCall = false;
    expect(await save()).toEqual(saved);
    expect(orch.getErrand("bike")?.calendarEventId).toBeFalsy();
  });

  test("unrelated caller leaves ALL open errands untouched with zero notifications or Now.md edits", async () => {
    const vault = await createIsolatedVault("# Now\n\n## Waiting\n- keep manual\n");
    const chats: OwnerChatDeliveryInput[] = [];
    const orch = new OutboundErrandOrchestrator({
      readCallBack: async () => null,
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: new FakePhoneLineControl(),
      nowFollowup: () => vault.writer,
      deliverOwnerChat: async (input) => {
        chats.push(input);
        return deliveredChat();
      },
      now: () => new Date("2026-12-19T10:00:00.000Z"),
    });
    cleanups.push(() => orch.close());

    orch.store.createErrand({
      errandId: "errand_open_1",
      originatingSessionId: "owner-1",
      venueName: "Taller Ciclos Norte",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Bike brake repair quote",
      state: "awaiting_venue_callback",
      createdAt: "2026-12-19T09:00:00.000Z",
    });

    const beforeNow = vault.readNow();
    const res = await orch.handleInboundCallEnded({
      phoneSessionId: "phone-spam-1",
      callerNumber: UNRELATED_CALLER_NUMBER,
      events: [
        makeTurnEvent(
          "UserTurnFinal",
          "Hola, llamamos de una compañía eléctrica para ofrecerle placas solares.",
        ),
      ],
    });

    expect(res).toBeUndefined();
    expect(orch.getErrand("errand_open_1")?.state).toBe("awaiting_venue_callback");
    expect(chats).toHaveLength(0);
    expect(vault.readNow()).toBe(beforeNow);
  });

  test("transfer / different caller number still matches corroborated pending callback and closes exact Now.md bullet", async () => {
    const vault = await createIsolatedVault("# Now\n\n## Waiting\n- manual item\n");
    const chats: OwnerChatDeliveryInput[] = [];
    const orch = new OutboundErrandOrchestrator({
      readCallBack: ringsAbout(),
      judgeCallback: reviewUpdate,
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: new FakePhoneLineControl(),
      nowFollowup: () => vault.writer,
      deliverOwnerChat: async (input) => {
        chats.push(input);
        return deliveredChat();
      },
      now: () => new Date("2026-12-19T10:00:00.000Z"),
    });
    cleanups.push(() => orch.close());

    orch.store.createErrand({
      errandId: "errand_transfer_1",
      originatingSessionId: "owner-1",
      venueName: "Taller Ciclos Norte",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Brake pads replacement quote",
      state: "awaiting_venue_callback",
      nowFollowupId: "errand_transfer_1",
      createdAt: "2026-12-19T09:00:00.000Z",
    });
    await vault.writer.upsertFollowup({
      section: "Waiting",
      entry: "Taller Ciclos Norte · awaiting quote callback",
      caller: "Taller Ciclos Norte",
      phoneNumber: REPAIR_SHOP_NUMBER,
      trackingId: "errand_transfer_1",
    });

    const hint = orch.matchInboundCallbackContext({
      callerNumber: REPAIR_SHOP_ALT_LINE,
      phoneSessionId: "phone-transfer-1",
      locale: "es-ES",
    });
    expect(hint?.matchMode).toBe("no_number_match");
    // From here only the caller's words can tell, and she gets nothing of it before.
    const promptHint = await hint!.promptHint();
    expect(promptHint).toContain("match_pending_callback");
    expect(promptHint).not.toContain("Taller Ciclos Norte");

    const res = await orch.handleInboundCallEnded({
      phoneSessionId: "phone-transfer-1",
      callerNumber: REPAIR_SHOP_ALT_LINE,
      events: [
        makeTurnEvent(
          "UserTurnFinal",
          "Hola, llamo desde otra línea de Taller Ciclos Norte por el presupuesto de los frenos. Son 38 € y está listo a las 17:30, confirmado.",
        ),
      ],
    });
    expect(res).toBeDefined();
    expect(res!.errandId).toBe("errand_transfer_1");
    expect(res!.matchConfidence).toBe("corroborated_transcript");
    expect(res!.outcome.price).toBe("38 €");
    expect(res!.nowFollowupClosed).toBe(true);
    expect(orch.getErrand("errand_transfer_1")?.alternatePhones).toContain(REPAIR_SHOP_ALT_LINE);
    expect(vault.readNow()).toContain("- [x]");
    expect(vault.readNow()).toContain("- manual item");
  });

  test("missed callback deadline watchdog dials bounded check-back in hours, or escalates once to Needs review when retries exhausted", async () => {
    const vault = await createIsolatedVault("# Now\n\n## Needs review\n\n## Waiting\n");
    const chats: OwnerChatDeliveryInput[] = [];
    const control = new FakePhoneLineControl();
    let now = new Date("2026-12-19T14:00:00.000Z"); // Saturday 14:00 UTC

    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      nowFollowup: () => vault.writer,
      deliverOwnerChat: async (input) => {
        chats.push(input);
        return deliveredChat();
      },
      now: () => now,
    });
    cleanups.push(() => orch.close());

    // Errand 1: overdue callback, retries available (0 < 1) -> places bounded check-back call!
    orch.store.createErrand({
      errandId: "errand_overdue_retry",
      originatingSessionId: "owner-1",
      venueName: "Taller Norte",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Brake quote",
      state: "awaiting_venue_callback",
      callbackExpectedUntil: "2026-12-19T12:00:00.000Z",
      retryCount: 0,
      policy: { maxRetryAttempts: 1 },
      createdAt: "2026-12-19T10:00:00.000Z",
    });

    // Errand 2: overdue callback, retries ALREADY exhausted (1 >= 1) -> escalates cleanly ONCE!
    orch.store.createErrand({
      errandId: "errand_overdue_exhausted",
      originatingSessionId: "owner-1",
      venueName: "Óptica Sur",
      normalizedPhone: ALT_VENUE_NUMBER,
      goal: "Lens order status",
      state: "awaiting_venue_callback",
      callbackExpectedUntil: "2026-12-19T12:00:00.000Z",
      nowFollowupId: "errand_overdue_exhausted",
      retryCount: 1,
      policy: { maxRetryAttempts: 1 },
      createdAt: "2026-12-19T10:00:00.000Z",
    });
    await vault.writer.upsertFollowup({
      section: "Waiting",
      entry: "Óptica Sur · awaiting callback",
      caller: "Óptica Sur",
      phoneNumber: ALT_VENUE_NUMBER,
      trackingId: "errand_overdue_exhausted",
    });

    const tick1 = await orch.processScheduledWork(now);
    expect(tick1.retriedErrandIds).toEqual(["errand_overdue_retry"]);
    expect(tick1.escalatedErrandIds).toEqual(["errand_overdue_exhausted"]);
    expect(control.placeCalls).toEqual([REPAIR_SHOP_NUMBER]);

    // Check check-status-first guard is embedded on the check-back call brief!
    const pendingCheckback = orch
      .pendingCalls()
      .find((c) => c.errandId === "errand_overdue_retry")!;
    expect(pendingCheckback.brief.renderedPrompt).toContain("COMPRUEBA EL ESTADO PRIMERO");

    // Exhausted errand moved to Needs review in Now.md without duplicating the Waiting bullet!
    const nowText = vault.readNow();
    expect(
      nowText.split("\n").filter((l) => l.includes("[id:errand_overdue_exhausted]")),
    ).toHaveLength(1);
    expect(
      nowText.slice(nowText.indexOf("## Needs review"), nowText.indexOf("## Waiting")),
    ).toContain("Óptica Sur");
    expect(chats).toHaveLength(1);
    expect(chats[0]!.text).toContain("No confirmed answer — Óptica Sur");

    // Second watchdog tick is strictly idempotent (zero duplicate dials or chats).
    const tick2 = await orch.processScheduledWork(now);
    expect(tick2.escalatedErrandIds).toEqual([]);
    expect(chats).toHaveLength(1);
  });
});

test.each([
  {
    language: "en",
    scheduled: "scheduled for business hours (Tue, 22 Dec 2026, 09:00 (UTC))",
    overdue: "Óptica Sur: No confirmed answer by the deadline — goal: Lens order status",
    retried: "Clínica Este: Retry limit reached — goal: Book a visit",
    cancelled: "— Resolved: Cancelled by owner [id:",
    declined: "— Resolved: Declined on callback (",
  },
  {
    language: "es-ES",
    scheduled:
      "llamada programada para el horario de apertura (martes, 22 de diciembre de 2026, 9:00 (UTC))",
    overdue:
      "Óptica Sur: Sin respuesta confirmada en el plazo esperado — objetivo: Lens order status",
    retried: "Clínica Este: No quedan más reintentos — objetivo: Book a visit",
    cancelled: "— Cerrado: Cancelado como pediste [id:",
    declined: "— Cerrado: Dijeron que no cuando llamaron (",
  },
] as const)("Now.md is kept in $language for its owner", async ({ language, ...told }) => {
  const vault = await createIsolatedVault("# Now\n\n## Needs review\n\n## Waiting\n");
  const now = new Date("2026-12-21T20:00:00.000Z");
  const orch = new OutboundErrandOrchestrator({
    getPhoneLineSettings: () => makeSettings(),
    phoneLineControl: new FakePhoneLineControl(),
    schedulerIntervalMs: 0,
    nowFollowup: () => vault.writer,
    ownerLocale: () => language,
    ownerTimeZone: () => "UTC",
    readCallBack: ringsAbout("Ciclos Norte"),
    judgeCallback: async () => ({ verdict: "declined", evidence: 0 }),
    now: () => now,
  });
  cleanups.push(() => orch.close());

  const planned = await orch.executeOutboundErrand("owner-1", {
    goal: "Order bike tube",
    venueName: "Taller Norte",
    phoneNumber: REPAIR_SHOP_NUMBER,
    policy: { businessHoursWindow: OFFICE_HOURS },
  });
  expect(vault.readNow()).toContain(`Taller Norte · Order bike tube · ${told.scheduled}`);

  const earlier = {
    originatingSessionId: "owner-1",
    retryCount: 1,
    policy: { maxRetryAttempts: 1 },
    createdAt: "2026-12-21T10:00:00.000Z",
  };
  orch.store.createErrand({
    ...earlier,
    errandId: "overdue",
    venueName: "Óptica Sur",
    normalizedPhone: ALT_VENUE_NUMBER,
    goal: "Lens order status",
    state: "awaiting_venue_callback",
    callbackExpectedUntil: "2026-12-21T12:00:00.000Z",
  });
  orch.store.createErrand({
    ...earlier,
    errandId: "retried",
    venueName: "Clínica Este",
    normalizedPhone: ALT_VENUE_NUMBER,
    goal: "Book a visit",
    state: "scheduled_retry",
    nextRetryAt: "2026-12-21T12:00:00.000Z",
  });
  await orch.processScheduledWork(now);
  expect(vault.readNow()).toContain(told.overdue);
  expect(vault.readNow()).toContain(told.retried);

  const card = orch.store.createDecisionCard({
    errandId: planned.errandId,
    sessionId: "owner-1",
    title: "Order",
    question: "Proceed?",
    lockScreenPrompt: "Review",
    urgency: "normal",
    options: [{ id: "no", label: "No", kind: "no" }],
    allowFreeText: false,
    createdAt: now.toISOString(),
  });
  await orch.answerDecisionCard({
    cardId: card.cardId,
    revision: card.revision,
    singleUseNonce: card.singleUseNonce,
    selectedOptionId: "no",
    clientRequestId: "cancel",
  });
  expect(vault.readNow()).toContain(told.cancelled);

  orch.store.createErrand({
    ...earlier,
    errandId: "declined",
    venueName: "Taller Ciclos Norte",
    normalizedPhone: REPAIR_SHOP_ALT_LINE,
    goal: "Bike brake repair quote",
    state: "awaiting_venue_callback",
    callbackExpectedUntil: "2026-12-22T12:00:00.000Z",
    nowFollowupId: "declined",
  });
  await vault.writer.upsertFollowup({
    section: "Waiting",
    entry: "Taller Ciclos Norte",
    trackingId: "declined",
  });
  await orch.handleInboundCallEnded({
    phoneSessionId: "calls-back",
    callerNumber: REPAIR_SHOP_ALT_LINE,
    events: [
      makeTurnEvent(
        "UserTurnFinal",
        "Hola, soy de Taller Ciclos Norte, por los frenos de la bicicleta. No podemos repararlos.",
      ),
    ],
  });
  expect(vault.readNow()).toContain(told.declined);
});

describe("Owner mid-call & post-disconnect resume (chat, decision card, owner phone callback)", () => {
  test("a pending card cannot cancel or restart a completed errand", async () => {
    const control = new FakePhoneLineControl();
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      schedulerIntervalMs: 0,
    });
    cleanups.push(() => orch.close());
    const errandId = "already-done";
    orch.store.createErrand({
      errandId,
      originatingSessionId: "owner",
      venueName: "Repair shop",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Repair bike",
      state: "confirmed",
      createdAt: new Date().toISOString(),
    });
    const card = orch.store.createDecisionCard({
      errandId,
      sessionId: "owner",
      title: "Quote",
      question: "Proceed?",
      lockScreenPrompt: "Review",
      urgency: "normal",
      options: [{ id: "no", label: "No", kind: "no" }],
      allowFreeText: false,
    });
    expect(
      (
        await orch.answerDecisionCard({
          cardId: card.cardId,
          revision: card.revision,
          singleUseNonce: card.singleUseNonce,
          selectedOptionId: "no",
          clientRequestId: "old",
        })
      ).status,
    ).toBe("stale");
    expect(orch.getErrand(errandId)?.state).toBe("confirmed");
    expect(control.placeCalls).toEqual([]);
  });

  test("mid-call owner chat reply injects live context; post-disconnect decision card reply resumes with check-status-first guard and rejects duplicate/stale replies harmlessly", async () => {
    const vault = await createIsolatedVault("# Now\n\n## Needs review\n\n## Waiting\n");
    const control = new FakePhoneLineControl();
    const liveInjections: Array<{ phoneSessionId: string; brief: string }> = [];
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      nowFollowup: () => vault.writer,
      deliverOwnerChat: async () => deliveredChat(),
      injectLiveCallContext: (item) => {
        liveInjections.push({ phoneSessionId: item.phoneSessionId, brief: item.brief });
      },
      now: () => new Date("2026-12-19T10:00:00.000Z"),
    });
    cleanups.push(() => orch.close());

    const dialed = await orch.executeOutboundErrand("owner-1", {
      goal: "Order brake replacement",
      venueName: "Taller Norte",
      phoneNumber: REPAIR_SHOP_NUMBER,
      policy: { maxBudgetEur: 60 },
    });
    if (dialed.status !== "dialing") throw new Error("Expected dialing");
    orch.claimPendingOutboundCall({
      phoneSessionId: "phone-live-esc",
      dialedNumber: REPAIR_SHOP_NUMBER,
      callDirection: "outbound",
    });

    // Out-of-policy price (95 € > 60 € cap) creates durable PhoneDecisionCard & escalates.
    const escRes = await orch.handleOwnerEscalation({
      escalationId: "esc-over-budget",
      sessionId: "phone-live-esc",
      summary: "Shop quoted 95 € for full hydraulic bleed + pads.",
      question: "Approve 95 € repair?",
      urgency: "normal",
      createdAt: "2026-12-19T10:02:00.000Z",
    });
    expect(escRes.channel).toBe("overseer_owner_chat");
    const card = orch.store.getPendingDecisionCardForErrand(dialed.errandId)!;
    expect(card).toBeDefined();

    // 1. Mid-call chat reply injects into live venue call immediately.
    expect(orch.recordOwnerChatReply("owner-1", "Private unrelated instruction")).toBe(false);
    const injected = orch.recordOwnerChatReply(card.sessionId, "Yes, go ahead with 95 EUR.", {
      decisionCardId: card.cardId,
    });
    expect(injected).toBe(true);
    await orch.flushPendingOwnerReplies();
    expect(liveInjections).toHaveLength(1);
    expect(liveInjections[0]!.phoneSessionId).toBe("phone-live-esc");
    expect(liveInjections[0]!.brief).toContain("95 EUR");

    // 2. Call disconnects in uncertain state (venue never spoke confirmation) -> commitmentLocked!
    await orch.handlePhoneCallEnded({
      phoneSessionId: "phone-live-esc",
      connected: true,
      events: [makeTurnEvent("AssistantTurnFinal", "Un segundo, consulto los 95 euros...")],
    });
    expect(orch.getErrand(dialed.errandId)?.state).toBe("awaiting_owner_input");

    // Create a fresh decision card for post-disconnect resume and answer it via answerDecisionCard.
    const card2 = orch.store.createDecisionCard({
      errandId: dialed.errandId,
      sessionId: "owner-1",
      title: "Resume repair call?",
      question: "Approve 95 € and call Taller Norte back?",
      lockScreenPrompt: "Phone errand needs decision",
      urgency: "high",
      options: [
        { id: "yes", label: "Approve 95 €", kind: "yes", value: "Approve 95 EUR repair" },
        { id: "no", label: "Cancel", kind: "no", value: "Cancel" },
      ],
      allowFreeText: true,
      createdAt: "2026-12-19T10:05:00.000Z",
    });
    // A clear commitment keeps the resumed call to a status check.
    orch.store.updateErrand(dialed.errandId, {
      state: "uncertain",
      commitmentLocked: true,
      brief: { ...orch.getErrand(dialed.errandId)!.brief!, earlierCommitment: "made" },
    });

    const accepted = await orch.answerDecisionCard({
      cardId: card2.cardId,
      revision: card2.revision,
      clientRequestId: "req-resume-1",
      singleUseNonce: card2.singleUseNonce,
      selectedOptionId: "yes",
    });
    expect(accepted).toMatchObject({ ok: true, status: "accepted", resumed: true });
    expect(control.placeCalls).toEqual([REPAIR_SHOP_NUMBER, REPAIR_SHOP_NUMBER]);

    const resumedCall = orch.pendingCalls().find((p) => p.errandId === dialed.errandId)!;
    expect(resumedCall.brief.renderedPrompt).toContain("COMPRUEBA EL ESTADO PRIMERO");
    expect(resumedCall.brief.renderedPrompt).toContain("Approve 95 EUR repair");

    // Duplicate answer returns harmless already_answered and does NOT redial a 3rd time!
    const dup = await orch.answerDecisionCard({
      cardId: card2.cardId,
      revision: card2.revision,
      clientRequestId: "req-resume-2",
      selectedOptionId: "yes",
    });
    expect(dup).toMatchObject({ ok: true, status: "already_answered" });
    expect(control.placeCalls).toHaveLength(2);
  });

  test.each(["public", "private", "ending"])(
    "owner notification: %s answer requires a live, targeted companion decision",
    async (mode) => {
      let now = new Date("2026-12-19T10:00:00.000Z");
      const control = new FakePhoneLineControl();
      const orch = new OutboundErrandOrchestrator({
        getPhoneLineSettings: () => makeSettings(),
        phoneLineControl: control,
        deliverOwnerChat: async () =>
          deliveredChat({ delivered: false, persisted: false, liveClients: 0 }),
        now: () => now,
      });
      cleanups.push(() => orch.close());

      const dialed = await orch.executeOutboundErrand("owner-1", {
        goal: "Book dinner table for two",
        venueName: "Restaurante Sol",
        phoneNumber: REPAIR_SHOP_NUMBER,
      });
      if (dialed.status !== "dialing") throw new Error("Expected dialing");
      orch.claimPendingOutboundCall({
        phoneSessionId: "phone-venue-1",
        dialedNumber: REPAIR_SHOP_NUMBER,
        callDirection: "outbound",
      });
      control.inProgress = true;

      const esc = await orch.handleOwnerEscalation({
        escalationId: "esc-owner-cb",
        sessionId: "phone-venue-1",
        summary: "Restaurante Sol only has 21:30 instead of 20:30.",
        question: "Is 21:30 okay?",
        urgency: "high",
        createdAt: "2026-12-19T10:02:00.000Z",
      });
      expect(esc.channel).toBe("owner_phone_callback");
      expect(esc.status).toBe("queued");

      control.inProgress = false;
      await orch.handlePhoneCallEnded({
        phoneSessionId: "phone-venue-1",
        connected: true,
        events: [makeTurnEvent("UserTurnFinal", "Solo tenemos mesa a las 21:30, ¿les encaja?")],
      });
      await Bun.sleep(10);

      const ownerCbPending = orch.pendingCalls().find((p) => p.kind === "owner_callback")!;
      expect(ownerCbPending).toBeDefined();
      expect(ownerCbPending.parentErrandId).toBe(dialed.errandId);

      orch.claimPendingOutboundCall({
        phoneSessionId: "phone-owner-cb-1",
        dialedNumber: OWNER_SYNTHETIC_NUMBER,
        callDirection: "outbound",
      });

      const card = orch.store.getPendingDecisionCardForErrand(dialed.errandId)!;
      const reply = {
        cardId: card.cardId,
        revision: card.revision,
        clientRequestId: "private-approve",
        singleUseNonce: card.singleUseNonce,
        selectedOptionId: "yes",
      };
      control.inProgress = true;
      if (mode !== "public") {
        expect((await orch.answerDecisionCard(reply, () => false)).ok).toBeFalse();
        const answer = orch.answerDecisionCard(reply, () => true);
        if (mode === "ending") orch.markCallEnding("phone-owner-cb-1");
        expect((await answer).status).toBe(mode === "ending" ? "invalid" : "accepted");
        expect(control.placeCalls).toHaveLength(2);
      }
      control.inProgress = false;
      await orch.handlePhoneCallEnded({
        phoneSessionId: "phone-owner-cb-1",
        connected: true,
        events: [
          makeTurnEvent(
            "AssistantTurnFinal",
            "Restaurante Sol only has 21:30 instead of 20:30. Okay?",
          ),
          makeTurnEvent("UserTurnFinal", "Yes, 21:30 is totally fine, go ahead and book it."),
        ],
      });

      expect(control.placeCalls).toEqual([REPAIR_SHOP_NUMBER, OWNER_SYNTHETIC_NUMBER]);
      if (mode === "private") {
        expect(orch.store.getDecisionCard(card.cardId)?.state).toBe("answered");
        now = new Date(now.getTime() + 20000);
        await orch.processScheduledWork();
        await orch.answerDecisionCard(reply, () => true);
        await orch.processScheduledWork();
        expect(control.placeCalls).toEqual([
          REPAIR_SHOP_NUMBER,
          OWNER_SYNTHETIC_NUMBER,
          REPAIR_SHOP_NUMBER,
        ]);
        expect(orch.pendingCalls().map((c) => c.errandId)).toEqual([dialed.errandId]);
        expect(orch.pendingCalls()[0]?.brief.renderedPrompt).toContain("21:30");
        return;
      }
      expect(orch.store.getPendingDecisionCardForErrand(dialed.errandId)?.state).toBe("pending");
      expect(orch.pendingCalls()).toHaveLength(0);
    },
  );
});

describe("Autonomous guardrails: business hours, retry cap, alternate venues + single-commitment lock, standing policy, crash recovery", () => {
  test("business hours window blocks out-of-hours dialing and schedules next open slot; retry cap stops after maxRetryAttempts", async () => {
    const control = new FakePhoneLineControl();
    // Saturday 20:30 UTC (outside Mon-Fri 09:00-18:00 UTC)
    let now = new Date("2026-12-19T20:30:00.000Z");
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      now: () => now,
      readSessionThreadGeneration: () => 3,
    });
    cleanups.push(() => orch.close());

    const scheduled = await orch.executeOutboundErrand("owner-1", {
      goal: "Order bike tube",
      venueName: "Taller Norte",
      phoneNumber: REPAIR_SHOP_NUMBER,
      policy: {
        businessHoursWindow: {
          timezone: "UTC",
          openMinuteOfDay: 9 * 60,
          closeMinuteOfDay: 18 * 60,
          daysOfWeek: [1, 2, 3, 4, 5],
        },
        maxRetryAttempts: 1,
      },
    });
    expect(scheduled.status).toBe("scheduled_retry");
    if (scheduled.status !== "scheduled_retry") throw new Error("Expected scheduled_retry");
    expect(scheduled.nextRetryAt).toBe("2026-12-21T09:00:00.000Z"); // Monday 09:00 UTC
    expect(control.placeCalls).toEqual([]);

    // Sunday 12:00 -> still closed, zero dials!
    now = new Date("2026-12-20T12:00:00.000Z");
    const closedTick = await orch.processScheduledWork(now);
    expect(closedTick.retriedErrandIds).toEqual([]);
    expect(control.placeCalls).toEqual([]);

    // Monday 09:05 -> open! Places the INITIAL dial (does NOT consume retryCount; retryCount stays 0).
    now = new Date("2026-12-21T09:05:00.000Z");
    const openTick = await orch.processScheduledWork(now);
    expect(openTick.retriedErrandIds).toEqual([scheduled.errandId]);
    expect(control.placeCalls).toEqual([REPAIR_SHOP_NUMBER]);
    expect(orch.getErrand(scheduled.errandId)?.retryCount).toBe(0);
    expect(orch.pendingCalls()[0]?.originatingGeneration).toBe(3);

    // Initial dial goes unanswered -> retryCount (0) < maxRetryAttempts (1) -> schedules retry #1!
    await orch.handlePhoneCallEnded({ errandId: scheduled.errandId, connected: false });
    expect(orch.getErrand(scheduled.errandId)?.state).toBe("scheduled_retry");
    const priorities = () =>
      orch.store
        .listInboxItems({ nowIso: now.toISOString(), kind: "call_summary" })
        .map(({ priority }) => priority);
    // The errand carries on by itself, so nothing notifies the owner yet.
    expect(priorities()).toEqual(["normal"]);

    // 20 minutes later -> places retry #1 (increments retryCount to 1).
    now = new Date("2026-12-21T09:25:00.000Z");
    const retryTick = await orch.processScheduledWork(now);
    expect(retryTick.retriedErrandIds).toEqual([scheduled.errandId]);
    expect(control.placeCalls).toHaveLength(2);
    expect(orch.getErrand(scheduled.errandId)?.retryCount).toBe(1);

    // Retry #1 also goes unanswered (unique attemptToken -> NOT swallowed!) -> cap reached (1 >= 1) -> stops!
    await orch.handlePhoneCallEnded({ errandId: scheduled.errandId, connected: false });
    expect(orch.getErrand(scheduled.errandId)?.state).toBe("unanswered");
    now = new Date("2026-12-21T10:00:00.000Z");
    await orch.processScheduledWork(now);
    expect(control.placeCalls).toHaveLength(2);
    expect(priorities().toSorted()).toEqual(["high", "normal"]);

    // S12: Initial out-of-hours dial with maxRetryAttempts: 0 STILL places its initial dial on open!
    now = new Date("2026-12-19T20:30:00.000Z");
    const zeroRetry = await orch.executeOutboundErrand("owner-1", {
      goal: "Single-shot business hours call",
      venueName: "Taller Sur",
      phoneNumber: ALT_VENUE_NUMBER,
      policy: {
        businessHoursWindow: {
          timezone: "UTC",
          openMinuteOfDay: 9 * 60,
          closeMinuteOfDay: 18 * 60,
          daysOfWeek: [1, 2, 3, 4, 5],
        },
        maxRetryAttempts: 0,
      },
    });
    expect(zeroRetry.status).toBe("scheduled_retry");
    if (zeroRetry.status !== "scheduled_retry") throw new Error("Expected scheduled_retry");
    now = new Date("2026-12-21T09:05:00.000Z");
    const zeroOpen = await orch.processScheduledWork(now);
    expect(zeroOpen.retriedErrandIds).toEqual([zeroRetry.errandId]);
    expect(control.placeCalls).toEqual([REPAIR_SHOP_NUMBER, REPAIR_SHOP_NUMBER, ALT_VENUE_NUMBER]);
    await orch.handlePhoneCallEnded({ errandId: zeroRetry.errandId, connected: false });
    expect(orch.getErrand(zeroRetry.errandId)?.state).toBe("unanswered");
  });

  test("a call cancelled while its model is being checked is never dialed", async () => {
    const control = new FakePhoneLineControl();
    const checking = Promise.withResolvers<void>();
    const checked = Promise.withResolvers<void>();
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      schedulerIntervalMs: 0,
      businessCallModel: async () => {
        checking.resolve();
        await checked.promise;
        return { model: { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] } };
      },
    });
    cleanups.push(() => orch.close());
    const cancel = new AbortController();
    const placing = orch.executeOutboundErrand(
      "owner-1",
      { goal: "Order bike tube", venueName: "Taller Norte", phoneNumber: REPAIR_SHOP_NUMBER },
      cancel.signal,
    );
    await checking.promise;
    cancel.abort();
    checked.resolve();
    expect((await placing).status).toBe("aborted");
    expect(control.placeCalls).toEqual([]);
  });

  test("a redial of the same errand reads the setting again", async () => {
    const control = new FakePhoneLineControl();
    let now = new Date("2026-12-21T09:05:00.000Z");
    const [first, second] = ["first", "second"].map((model) => ({
      instanceId: "openai-codex",
      model,
      options: [],
    }));
    let model = first!;
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      businessCallModel: async () => ({ model }),
      schedulerIntervalMs: 0,
      now: () => now,
    });
    cleanups.push(() => orch.close());
    const { errandId } = await orch.executeOutboundErrand("owner-1", {
      goal: "Order bike tube",
      venueName: "Taller Norte",
      phoneNumber: REPAIR_SHOP_NUMBER,
      policy: { maxRetryAttempts: 2 },
    });
    model = second!;
    expect(orch.pendingCalls()[0]?.callModel).toEqual(first);
    await orch.handlePhoneCallEnded({ errandId, connected: false });
    now = new Date("2026-12-21T09:25:00.000Z");
    await orch.processScheduledWork(now);
    expect(control.placeCalls).toHaveLength(2);
    expect(orch.pendingCalls()[0]?.callModel).toEqual(second);
  });

  test("a sign-in check that ends after closing time moves the call to the next opening", async () => {
    const control = new FakePhoneLineControl();
    let now = new Date("2026-12-23T08:00:00.000Z");
    let checks = 0;
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      schedulerIntervalMs: 0,
      now: () => now,
      businessCallModel: async () => {
        if (++checks === 2) now = new Date("2026-12-23T18:00:01.000Z");
        return { model: { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] } };
      },
    });
    cleanups.push(() => orch.close());
    const { errandId } = await orch.executeOutboundErrand("owner-1", {
      goal: "Order bike tube",
      venueName: "Taller Norte",
      phoneNumber: REPAIR_SHOP_NUMBER,
      policy: { businessHoursWindow: OFFICE_HOURS, maxRetryAttempts: 1 },
    });
    now = new Date("2026-12-23T17:59:58.000Z");
    expect((await orch.processScheduledWork(now)).retriedErrandIds).toEqual([]);
    expect(control.placeCalls).toEqual([]);
    expect(orch.pendingCalls()).toEqual([]);
    expect(orch.getErrand(errandId)).toMatchObject({
      state: "scheduled_retry",
      nextRetryAt: "2026-12-24T09:00:00.000Z",
      retryCount: 0,
    });

    now = new Date("2026-12-24T09:00:00.000Z");
    expect((await orch.processScheduledWork(now)).retriedErrandIds).toEqual([errandId]);
    expect(control.placeCalls).toEqual([REPAIR_SHOP_NUMBER]);
  });

  test("reaching the retry limit without another call still tells the owner, once", async () => {
    const control = new FakePhoneLineControl();
    const now = new Date("2026-12-23T11:00:00.000Z");
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      schedulerIntervalMs: 0,
      now: () => now,
    });
    cleanups.push(() => orch.close());
    orch.store.createErrand({
      errandId: "errand-limit",
      originatingSessionId: "owner-1",
      venueName: "Taller Norte",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Order bike tube",
      state: "scheduled_retry",
      nextRetryAt: now.toISOString(),
      policy: { maxRetryAttempts: 0 },
    });
    expect((await orch.processScheduledWork(now)).escalatedErrandIds).toEqual(["errand-limit"]);
    await orch.processScheduledWork(now);
    expect(control.placeCalls).toEqual([]);
    expect(orch.store.listInboxItems({ nowIso: now.toISOString() })).toMatchObject([
      { kind: "errand_update", priority: "high", errandId: "errand-limit", state: "unread" },
    ]);
  });

  test.each(["outside hours", "busy line"])(
    "an approval promises no call whose model cannot run (%s)",
    async (when) => {
      const control = new FakePhoneLineControl();
      control.inProgress = when === "busy line";
      const now = new Date(when === "busy line" ? "2026-12-23T11:00:00Z" : "2026-12-23T08:00:00Z");
      const refused = "No call was placed. Synthetic reason.";
      const because = { model: "gpt-6.1-terra", why: "unreachable" } as const;
      const orch = new OutboundErrandOrchestrator({
        getPhoneLineSettings: () => makeSettings(),
        phoneLineControl: control,
        schedulerIntervalMs: 0,
        now: () => now,
        businessCallModel: async () => ({ refused, because }),
      });
      cleanups.push(() => orch.close());
      orch.store.createErrand({
        errandId: "quote",
        originatingSessionId: "owner-1",
        venueName: "Taller Norte",
        normalizedPhone: REPAIR_SHOP_NUMBER,
        goal: "Get a quote",
        policy: { businessHoursWindow: OFFICE_HOURS },
        state: "awaiting_owner_input",
        createdAt: now.toISOString(),
      });
      const card = orch.store.createDecisionCard({
        errandId: "quote",
        sessionId: "owner-1",
        title: "Quote",
        question: "Shall I call back?",
        lockScreenPrompt: "Review",
        urgency: "normal",
        options: [{ id: "yes", label: "Yes", kind: "yes" }],
        allowFreeText: false,
        createdAt: now.toISOString(),
      });
      const answer = await orch.answerDecisionCard({
        cardId: card.cardId,
        revision: card.revision,
        singleUseNonce: card.singleUseNonce,
        selectedOptionId: "yes",
        clientRequestId: "answer-1",
      });
      expect(answer).toMatchObject({ status: "accepted", resumed: false, note: refused });
      expect(orch.getErrand("quote")).toMatchObject({
        state: "awaiting_owner_input",
        nextRetryAt: null,
        pendingQuestion: refused,
      });
    },
  );

  test("a scheduled call whose model cannot run is not dialed and tells the owner why", async () => {
    const control = new FakePhoneLineControl();
    const refused = "No call was placed. Synthetic reason.";
    const because = { model: "gpt-6.1-terra", why: "unreachable" } as const;
    const model = { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] };
    let choice: BusinessCallChoice = { model };
    let now = new Date("2026-12-21T09:05:00.000Z");
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      businessCallModel: async () => choice,
      schedulerIntervalMs: 0,
      now: () => now,
    });
    cleanups.push(() => orch.close());
    const first = await orch.executeOutboundErrand("owner-1", {
      goal: "Order bike tube",
      venueName: "Taller Norte",
      phoneNumber: REPAIR_SHOP_NUMBER,
      policy: { maxRetryAttempts: 2 },
    });
    expect(orch.pendingCalls()[0]?.callModel).toEqual(model);
    await orch.handlePhoneCallEnded({ errandId: first.errandId, connected: false });
    expect(orch.getErrand(first.errandId)?.state).toBe("scheduled_retry");

    choice = { refused, because };
    now = new Date("2026-12-21T09:25:00.000Z");
    expect((await orch.processScheduledWork(now)).retriedErrandIds).toEqual([]);
    expect(control.placeCalls).toEqual([REPAIR_SHOP_NUMBER]);
    expect(orch.pendingCalls()).toEqual([]);
    expect(orch.getErrand(first.errandId)).toMatchObject({
      state: "awaiting_owner_input",
      pendingQuestion: refused,
      nextRetryAt: null,
      retryCount: 0,
    });
    expect(orch.store.listInboxItems({ nowIso: now.toISOString() })).toContainEqual(
      expect.objectContaining({
        title: "Taller Norte — Not called",
        summary: expect.stringContaining("The provider of gpt-6.1-terra did not answer"),
      }),
    );
    // It waits for the owner and does not dial by itself once the model is back.
    choice = { model };
    now = new Date("2026-12-21T10:00:00.000Z");
    await orch.processScheduledWork(now);
    expect(control.placeCalls).toHaveLength(1);
  });

  test("delayed business-hours first dial records command_timeout after dispatch without redialing across three scheduler ticks and keeps late-pickup correlation", async () => {
    const control = new FakePhoneLineControl();
    let now = new Date("2026-12-19T20:30:00.000Z"); // Saturday 20:30 UTC (closed)
    const orch = new OutboundErrandOrchestrator({
      judgeErrand: async ({ turns }) => ({
        verdict: "callback",
        evidence: turns.findLastIndex((t) => t.speaker === "venue"),
      }),
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      schedulerIntervalMs: 0,
      now: () => now,
    });
    cleanups.push(() => orch.close());

    const scheduled = await orch.executeOutboundErrand("owner-1", {
      goal: "Order bike tube",
      venueName: "Taller Norte",
      phoneNumber: REPAIR_SHOP_NUMBER,
      targetLanguage: "en",
      policy: {
        businessHoursWindow: {
          timezone: "UTC",
          openMinuteOfDay: 9 * 60,
          closeMinuteOfDay: 18 * 60,
          daysOfWeek: [1, 2, 3, 4, 5],
        },
        maxRetryAttempts: 0,
      },
    });
    expect(scheduled.status).toBe("scheduled_retry");
    if (scheduled.status !== "scheduled_retry") throw new Error("Expected scheduled_retry");
    expect(control.placeCalls).toEqual([]);

    // The first dial is delayed until Monday business hours, and its place_call command times out
    // after the Android bridge may already have dispatched the call.
    const timeoutError = Object.assign(new Error("place_call command_timeout"), {
      code: "command_timeout",
    });
    control.placeCall = async (phoneNumber: string) => {
      control.placeCalls.push(phoneNumber);
      throw timeoutError;
    };

    now = new Date("2026-12-21T09:05:00.000Z");
    await orch.processScheduledWork(now);
    const pendingAfterFirstTimeout = orch.pendingCalls().map((call) => call.errandId);
    now = new Date("2026-12-21T09:05:05.000Z");
    await orch.processScheduledWork(now);
    now = new Date("2026-12-21T09:05:10.000Z");
    await orch.processScheduledWork(now);

    const lateSession = orch.claimPendingOutboundCall({
      phoneSessionId: "phone-late-pickup-business-hours",
      dialedNumber: REPAIR_SHOP_NUMBER,
      callDirection: "outbound",
    });
    if (lateSession) {
      await orch.handlePhoneCallEnded({
        phoneSessionId: "phone-late-pickup-business-hours",
        connected: true,
        events: [
          makeTurnEvent(
            "UserTurnFinal",
            "Your order is confirmed. We will call you back in two hours.",
            "2026-12-21T09:05:10.000Z",
          ),
        ],
      });
    }

    orch.store.recoverOnStartup(now.toISOString());
    expect({
      placeCalls: control.placeCalls,
      pendingAfterFirstTimeout,
      latePickupErrandId: lateSession?.errandId,
      latePickupState: orch.getErrand(scheduled.errandId)?.state,
    }).toEqual({
      placeCalls: [REPAIR_SHOP_NUMBER],
      pendingAfterFirstTimeout: [scheduled.errandId],
      latePickupErrandId: scheduled.errandId,
      latePickupState: "awaiting_venue_callback",
    });
  });

  test("confirmed order with promised callback stays commitment-locked: watchdog defers outside business hours, check-back is status-only, and unanswered never dials an authorized alternate", async () => {
    const control = new FakePhoneLineControl();
    let now = new Date("2026-12-18T16:30:00.000Z"); // Friday 16:30 UTC (open)
    const orch = new OutboundErrandOrchestrator({
      judgeErrand: async () => ({ verdict: "callback", evidence: 0, callbackWithin: 120 }),
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      schedulerIntervalMs: 0,
      now: () => now,
    });
    cleanups.push(() => orch.close());

    const dialed = await orch.executeOutboundErrand("owner-1", {
      goal: "Order bike tube",
      venueName: "Taller Norte",
      phoneNumber: REPAIR_SHOP_NUMBER,
      targetLanguage: "en",
      policy: {
        businessHoursWindow: {
          timezone: "UTC",
          openMinuteOfDay: 9 * 60,
          closeMinuteOfDay: 18 * 60,
          daysOfWeek: [1, 2, 3, 4, 5],
        },
        maxRetryAttempts: 1,
        allowAlternateVenues: true,
        alternateVenues: [{ venueName: "Taller Sur", phoneNumber: ALT_VENUE_NUMBER, priority: 1 }],
      },
    });
    if (dialed.status !== "dialing") throw new Error("Expected dialing");
    orch.claimPendingOutboundCall({
      phoneSessionId: "phone-confirmed-callback",
      dialedNumber: REPAIR_SHOP_NUMBER,
      callDirection: "outbound",
    });
    const firstWrap = await orch.handlePhoneCallEnded({
      phoneSessionId: "phone-confirmed-callback",
      connected: true,
      events: [
        makeTurnEvent(
          "UserTurnFinal",
          "Your order is confirmed. We'll call you back in 2 hours.",
          "2026-12-18T16:30:00.000Z",
        ),
      ],
    });
    const firstErrand = orch.getErrand(dialed.errandId);

    // Promised callback expires at 18:30, after Friday close -> watchdog defers to Monday 09:00.
    now = new Date("2026-12-18T18:35:00.000Z");
    const watchdogTick = await orch.processScheduledWork(now);
    const afterWatchdog = orch.getErrand(dialed.errandId);
    const callsAfterWatchdog = [...control.placeCalls];

    // Monday check-back must carry the status-only guard and must not redial an alternate when unanswered.
    now = new Date("2026-12-21T09:05:00.000Z");
    const openTick = await orch.processScheduledWork(now);
    const checkbackCall = orch.pendingCalls().find((call) => call.errandId === dialed.errandId);
    expect(checkbackCall?.brief.renderedPrompt).not.toContain("Order bike tube");
    expect(checkbackCall?.brief.renderedPrompt).toContain("Never create or change");
    const checkbackCheckStatusFirst = checkbackCall?.checkStatusFirst;
    const checkbackPromptHasStatusGuard =
      checkbackCall?.brief.renderedPrompt.includes("CHECK STATUS FIRST") ?? false;
    orch.claimPendingOutboundCall({
      phoneSessionId: "phone-confirmed-callback-checkback",
      dialedNumber: REPAIR_SHOP_NUMBER,
      callDirection: "outbound",
    });
    const checkbackWrap = await orch.handlePhoneCallEnded({
      phoneSessionId: "phone-confirmed-callback-checkback",
      connected: false,
    });
    const finalErrand = orch.getErrand(dialed.errandId);

    expect({
      initialClassification: firstWrap?.outcome.classification,
      initialCommitmentLocked: firstErrand?.commitmentLocked,
      initialCallbackExpectedUntil: firstErrand?.callbackExpectedUntil,
      watchdogRetriedIds: watchdogTick.retriedErrandIds,
      watchdogRescheduledIds: watchdogTick.rescheduledErrandIds,
      watchdogState: afterWatchdog?.state,
      watchdogNextRetryAt: afterWatchdog?.nextRetryAt,
      callsAfterWatchdog,
      openTickRetriedIds: openTick.retriedErrandIds,
      checkbackCheckStatusFirst,
      checkbackPromptHasStatusGuard,
      checkbackClassification: checkbackWrap?.outcome.classification,
      finalPlaceCalls: control.placeCalls,
      finalVenueName: finalErrand?.venueName,
      finalPhone: finalErrand?.normalizedPhone,
    }).toEqual({
      initialClassification: "pending_callback",
      initialCommitmentLocked: true,
      initialCallbackExpectedUntil: "2026-12-18T18:30:00.000Z",
      watchdogRetriedIds: [],
      watchdogRescheduledIds: [dialed.errandId],
      watchdogState: "scheduled_retry",
      watchdogNextRetryAt: "2026-12-21T09:00:00.000Z",
      callsAfterWatchdog: [REPAIR_SHOP_NUMBER],
      openTickRetriedIds: [dialed.errandId],
      checkbackCheckStatusFirst: true,
      checkbackPromptHasStatusGuard: true,
      checkbackClassification: "unanswered",
      finalPlaceCalls: [REPAIR_SHOP_NUMBER, REPAIR_SHOP_NUMBER],
      finalVenueName: "Taller Norte",
      finalPhone: REPAIR_SHOP_NUMBER,
    });
  });

  test("alternate venue triggers ONLY when authorized + primary definitively unavailable + commitment_locked === false", async () => {
    const control = new FakePhoneLineControl();
    const outcomes: Array<"declined" | "agreed" | "possible"> = ["declined", "agreed", "possible"];
    const orch = new OutboundErrandOrchestrator({
      judgeErrand: async () => ({ verdict: outcomes.shift()!, evidence: 0 }),
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      now: () => new Date("2026-12-19T11:00:00.000Z"),
    });
    cleanups.push(() => orch.close());

    // Case 1: Primary declines (closed) + allowAlternateVenues: true + unlocked -> switches to alternate!
    const d1 = await orch.executeOutboundErrand("owner-1", {
      contextNotes: "For four, wheelchair accessible only, no deposit",
      goal: "Book dinner table",
      venueName: "Restaurante A",
      phoneNumber: REPAIR_SHOP_NUMBER,
      policy: {
        allowAlternateVenues: true,
        alternateVenues: [
          { venueName: "Restaurante B", phoneNumber: ALT_VENUE_NUMBER, priority: 1 },
        ],
      },
    });
    if (d1.status !== "dialing") throw new Error("Expected dialing");
    orch.claimPendingOutboundCall({
      phoneSessionId: "phone-primary-declined",
      dialedNumber: REPAIR_SHOP_NUMBER,
      callDirection: "outbound",
    });
    const wrap1 = await orch.handlePhoneCallEnded({
      phoneSessionId: "phone-primary-declined",
      connected: true,
      events: [makeTurnEvent("UserTurnFinal", "Lo siento, estamos completamente cerrados hoy.")],
    });
    expect(wrap1?.alternateVenueDialed).toBe(ALT_VENUE_NUMBER);
    expect(orch.pendingCalls()[0]?.brief.renderedPrompt).toContain(
      "wheelchair accessible only, no deposit",
    );
    expect(control.placeCalls).toEqual([REPAIR_SHOP_NUMBER, ALT_VENUE_NUMBER]);

    // Finish alternate venue call to free phone line.
    orch.claimPendingOutboundCall({
      phoneSessionId: "phone-alt-done",
      dialedNumber: ALT_VENUE_NUMBER,
      callDirection: "outbound",
    });
    await orch.handlePhoneCallEnded({
      phoneSessionId: "phone-alt-done",
      connected: true,
      events: [makeTurnEvent("UserTurnFinal", "Mesa confirmada a las 21:00.")],
    });

    // Case 2: Primary call drops in UNCERTAIN state (possible commitment!) -> commitment_locked = true -> NEVER dials alternate venue!
    control.placeCalls = [];
    const d2 = await orch.executeOutboundErrand("owner-1", {
      goal: "Order dinner delivery",
      venueName: "Restaurante A",
      phoneNumber: REPAIR_SHOP_NUMBER,
      policy: {
        allowAlternateVenues: true,
        alternateVenues: [
          { venueName: "Restaurante B", phoneNumber: ALT_VENUE_NUMBER, priority: 1 },
        ],
      },
    });
    if (d2.status !== "dialing") throw new Error("Expected dialing");
    orch.claimPendingOutboundCall({
      phoneSessionId: "phone-uncertain-lock",
      dialedNumber: REPAIR_SHOP_NUMBER,
      callDirection: "outbound",
    });
    const wrap2 = await orch.handlePhoneCallEnded({
      phoneSessionId: "phone-uncertain-lock",
      connected: true,
      events: [
        makeTurnEvent("AssistantTurnFinal", "Quiero pedir lo de siempre para Rebecca."),
        makeTurnEvent("UserTurnFinal", "Vale, un segundo que apunto..."),
      ],
    });
    expect(wrap2?.outcome.classification).toBe("uncertain");
    expect(wrap2?.alternateVenueDialed).toBeUndefined();
    expect(orch.getErrand(d2.errandId)?.commitmentLocked).toBe(true);
    expect(control.placeCalls).toEqual([REPAIR_SHOP_NUMBER]);
  });

  test("standing policy secrets are refused before persistence or dial", async () => {
    const control = new FakePhoneLineControl();
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      asyncScrubber: async (text) => text.replaceAll("synthetic-secret", "[redacted]"),
      schedulerIntervalMs: 0,
    });
    cleanups.push(() => orch.close());
    const result = await orch.executeOutboundErrand("owner", {
      goal: "Check quote",
      phoneNumber: REPAIR_SHOP_NUMBER,
      policy: { standingPreferences: ["synthetic-secret"] },
    });
    expect(result.status).toBe("unavailable");
    expect(orch.getErrand(result.errandId)).toBeUndefined();
    expect(control.placeCalls).toEqual([]);
  });

  test("standing policy accepts complete proposals only for transactions and permitted actions", async () => {
    const chats: OwnerChatDeliveryInput[] = [];
    const control = new FakePhoneLineControl();
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      deliverOwnerChat: async (input) => {
        chats.push(input);
        return deliveredChat();
      },
      now: () => new Date("2026-12-19T11:00:00.000Z"),
    });
    cleanups.push(() => orch.close());

    const dialed = await orch.executeOutboundErrand("owner-1", {
      goal: "Order brake pads and tune-up",
      venueName: "Taller Norte",
      phoneNumber: REPAIR_SHOP_NUMBER,
      policy: {
        permittedActions: ["purchase"],
        maxBudgetEur: 70,
        maxFeeEur: 10,
        approvedSubstitutions: ["organic pads"],
      },
    });
    if (dialed.status !== "dialing") throw new Error("Expected dialing");
    expect(dialed.brief.renderedPrompt).not.toContain("70 €");
    expect(dialed.brief.renderedPrompt).not.toContain("organic pads");

    const active = orch.claimPendingOutboundCall({
      phoneSessionId: "phone-policy-1",
      dialedNumber: REPAIR_SHOP_NUMBER,
      callDirection: "outbound",
    })!;
    const setMandate = (action: "information" | "transaction") =>
      Object.assign(active.brief, { mandate: { action } });
    const proposal = {
      action: "purchase" as const,
      totalEur: 55,
      fees: [{ description: "Handling", amountEur: 5 }],
      substitutions: [{ original: "metallic pads", replacement: "organic pads" }],
      otherTerms: [],
    };
    const escalate = (
      escalationId: string,
      overrides: Partial<Parameters<typeof orch.handleOwnerEscalation>[0]> = {},
    ) =>
      orch.handleOwnerEscalation({
        escalationId,
        sessionId: "phone-policy-1",
        summary: "They can fit organic pads for 55 €, including 5 € handling.",
        question: "Do you approve?",
        urgency: "normal",
        createdAt: "2026-12-19T11:01:00.000Z",
        ...overrides,
      });

    // The wording of the question does not affect the decision.
    setMandate("transaction");
    for (const question of ["Approve 55 €?", "Do you approve 55 €?", "¿Te parece bien?"]) {
      const accepted = await escalate("esc-in-policy", { question, proposal });
      expect(accepted).toMatchObject({ channel: "standing_policy", delivered: true });
      expect(accepted.note).not.toContain("organic pads");
    }
    expect(chats).toHaveLength(0);
    expect(orch.store.getPendingDecisionCardForErrand(dialed.errandId)).toBeUndefined();

    // The same offer on an enquiry goes to the owner.
    setMandate("information");
    expect((await escalate("esc-enquiry", { proposal })).channel).toBe("overseer_owner_chat");
    expect(chats).toHaveLength(1);
    expect(orch.store.getPendingDecisionCardForErrand(dialed.errandId)).toBeDefined();

    // Text without a structured proposal grants nothing.
    setMandate("transaction");
    const textOnly = await escalate("esc-text-only", {
      summary: "The price is €20.",
      question: "Approve €20?",
    });
    expect(textOnly.channel).toBe("overseer_owner_chat");
    expect(chats).toHaveLength(2);
  });

  test("daemon crash during active order recovers errand to uncertain + commitmentLocked and forces check-status-first on resume", async () => {
    const dbDir = makeTempDir("overseer-crash-db-");
    const dbPath = join(dbDir, "ledger.sqlite");

    const ledger1 = new Ledger(dbPath);
    const orch1 = new OutboundErrandOrchestrator({
      store: ledger1.phoneErrands,
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: new FakePhoneLineControl(),
      now: () => new Date("2026-12-19T11:00:00.000Z"),
    });
    const dialed = await orch1.executeOutboundErrand("owner-1", {
      goal: "Order usual kebab delivery",
      venueName: "Kebab El Sol",
      phoneNumber: REPAIR_SHOP_NUMBER,
    });
    if (dialed.status !== "dialing") throw new Error("Expected dialing");
    orch1.claimPendingOutboundCall({
      phoneSessionId: "phone-crashed-active",
      dialedNumber: REPAIR_SHOP_NUMBER,
      callDirection: "outbound",
    });
    expect(orch1.getErrand(dialed.errandId)?.state).toBe("active");

    // Simulate sudden process crash (close without handlePhoneCallEnded!).
    orch1.close();
    ledger1.close();

    // Restart daemon on the same SQLite DB.
    const ledger2 = new Ledger(dbPath);
    cleanups.push(() => ledger2.close());
    const control2 = new FakePhoneLineControl();
    const orch2 = new OutboundErrandOrchestrator({
      store: ledger2.phoneErrands,
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control2,
      now: () => new Date("2026-12-19T11:05:00.000Z"),
    });
    cleanups.push(() => orch2.close());

    const recovered = orch2.getErrand(dialed.errandId)!;
    expect(recovered.state).toBe("uncertain");
    expect(recovered.commitmentLocked).toBe(true);
    expect(recovered.brief?.checkStatusFirst).toBe(true);

    // Resuming after crash MUST include explicit CHECK STATUS FIRST — DO NOT PLACE A DUPLICATE ORDER!
    const resumed = await orch2.resumeErrandWithOwnerAnswer(
      dialed.errandId,
      "Please check whether the order went through.",
      { source: "owner_chat", decision: "status" },
    );
    expect(resumed.action).toBe("dialing");
    const pending = orch2.pendingCalls().find((p) => p.errandId === dialed.errandId)!;
    expect(pending.brief.renderedPrompt).toContain("COMPRUEBA EL ESTADO PRIMERO");
    expect(pending.brief.renderedPrompt).toContain("NO HAGAS UN PEDIDO DUPLICADO");
  });

  test("runtime wires the inbound callback hint and match_pending_callback strictly to external_public inbound calls", async () => {
    const dir = makeTempDir("overseer-rt-cb-");
    const ledger = new Ledger(join(dir, "ledger.sqlite"), {
      ...DEFAULT_VOICE_SETTINGS,
      persona_id: "sky",
    });
    cleanups.push(() => ledger.close());
    const passphraseStore = new PhoneLinePassphraseStore(join(dir, "passphrase"));
    const createdCalls: Array<{ sessionId: string; instructions: string }> = [];
    let failNextCreateCall = false;
    const realtime = {
      async createCall(input: {
        voiceSessionId: string;
        persona: { effectiveLiveInstructions: string };
      }) {
        if (failNextCreateCall) {
          throw new Error("Simulated OpenAI signaling failure");
        }
        createdCalls.push({
          sessionId: input.voiceSessionId,
          instructions: input.persona.effectiveLiveInstructions,
        });
        return { providerSessionId: `prov-${createdCalls.length}`, answerSdp: "v=0" };
      },
      closeCall() {},
      closeAll() {},
    };
    const operators = {
      async create() {
        return {
          send: async () => {},
          cancel: async () => {},
          dispose: async () => {},
        };
      },
      async discard() {},
    };

    // Seed an open awaiting_venue_callback errand directly in SQLite before starting runtime.
    ledger.phoneErrands.createErrand({
      errandId: "errand_rt_1",
      originatingSessionId: "owner-rt",
      venueName: "Taller Ciclos Norte",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Check bike repair for Rebecca at Calle Secreta 42",
      state: "awaiting_venue_callback",
      createdAt: "2026-12-19T09:00:00.000Z",
    });

    const runtime = await createOperatorRuntime({
      ledger,
      operators: operators as never,
      openAiRealtime: realtime as never,
      authenticate: () => ({ kind: "admin", ownedDesktop: true }),
      phoneLinePassphrase: passphraseStore,
      phoneDataScrubber: (text) => passphraseStore.scrubPassphrase(text),
      outboundResearchSources: {},
    });
    cleanups.push(() => runtime.close());

    // Open a real WebSocket session before calling /v1/openai/calls so signaling succeeds end-to-end.
    const ws = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`);
    cleanups.push(() => ws.close());
    const epoch = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WS start timeout")), GIVE_UP_MS);
      ws.addEventListener("open", () => {
        ws.send(
          JSON.stringify({
            type: "start",
            sessionId: "phone-in-rt-1",
            provider: "openai",
            owner: "desktop",
            sessionChannel: "phone_call",
            callDirection: "inbound",
            callerNumber: REPAIR_SHOP_NUMBER,
          }),
        );
      });
      ws.addEventListener("message", (event) => {
        const msg = JSON.parse(String(event.data)) as {
          type?: string;
          sessionId?: string;
          connectionEpoch?: number;
        };
        if (msg.type === "session" && msg.sessionId === "phone-in-rt-1" && msg.connectionEpoch) {
          clearTimeout(timer);
          resolve(msg.connectionEpoch);
        }
      });
    });

    const okResp = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "phone-in-rt-1",
        connectionEpoch: epoch,
        sdp: "v=0\r\n",
        sessionChannel: "phone_call",
        callDirection: "inbound",
        callerNumber: REPAIR_SHOP_NUMBER,
      }),
    });
    expect(okResp.status).toBe(200);

    expect(createdCalls).toHaveLength(1);
    const fullInstructions = createdCalls[0]!.instructions;
    expect(fullInstructions).toContain("match_pending_callback");
    expect(fullInstructions).toContain("Check bike repair for Rebecca");
    expect(fullInstructions).toContain("Taller Ciclos Norte");
    const hintSection = fullInstructions.slice(
      fullInstructions.indexOf("### Pending Callback Handling"),
      fullInstructions.indexOf("## SkyPhone Call Playbooks"),
    );
    expect(hintSection).not.toMatch(/\bBex\b/iu);
    expect(runtime.outboundErrands.hasInboundCallbackSession("phone-in-rt-1")).toBe(true);

    // S18: If createCall throws on a second inbound call, inbound callback state is cleaned up!
    failNextCreateCall = true;
    const ws2 = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`);
    cleanups.push(() => ws2.close());
    const epoch2 = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WS2 start timeout")), GIVE_UP_MS);
      ws2.addEventListener("open", () => {
        ws2.send(
          JSON.stringify({
            type: "start",
            sessionId: "phone-in-rt-fail",
            provider: "openai",
            owner: "desktop",
            sessionChannel: "phone_call",
            callDirection: "inbound",
            callerNumber: REPAIR_SHOP_NUMBER,
          }),
        );
      });
      ws2.addEventListener("message", (event) => {
        const msg = JSON.parse(String(event.data)) as {
          type?: string;
          sessionId?: string;
          connectionEpoch?: number;
        };
        if (msg.type === "session" && msg.sessionId === "phone-in-rt-fail" && msg.connectionEpoch) {
          clearTimeout(timer);
          resolve(msg.connectionEpoch);
        }
      });
    });
    const failResp = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "phone-in-rt-fail",
        connectionEpoch: epoch2,
        sdp: "v=0\r\n",
        sessionChannel: "phone_call",
        callDirection: "inbound",
        callerNumber: REPAIR_SHOP_NUMBER,
      }),
    });
    expect(failResp.ok).toBe(false);
    expect(runtime.outboundErrands.hasInboundCallbackSession("phone-in-rt-fail")).toBe(false);
  });
});

describe("Issue #337: callback wrap-up recovery, watchdog concurrency, and duplicate-session races", () => {
  test("reconstructing over the same SQLite store reconciles a failed callback closure and owner notification exactly once via scheduled work", async () => {
    const dbDir = makeTempDir("overseer-337-recover-db-");
    const dbPath = join(dbDir, "ledger.sqlite");
    const vault = await createIsolatedVault("# Now\n\n## Waiting\n- Manual keep\n");
    const ownerDeliveries: OwnerChatDeliveryInput[] = [];
    let failNowClosure = true;
    let failOwnerDelivery = true;
    let closureCalls = 0;
    const realResolveFollowup = vault.writer.resolveFollowup.bind(vault.writer);
    vault.writer.resolveFollowup = async (input, isCurrent) => {
      if (failNowClosure) return { ok: false, reason: "Simulated Now.md outage" };
      closureCalls += 1;
      return realResolveFollowup(input, isCurrent);
    };
    const deliverOwnerChat = async (input: OwnerChatDeliveryInput) => {
      if (failOwnerDelivery) throw new Error("Simulated owner chat outage");
      ownerDeliveries.push(input);
      return deliveredChat({ sessionId: input.sessionId ?? "owner-session-1" });
    };

    const errandId = "errand_337_recover";
    const phoneSessionId = "phone-337-recover-1";
    const ledger1 = new Ledger(dbPath);
    ledger1.phoneErrands.createErrand({
      errandId,
      originatingSessionId: "owner-1",
      venueName: "Taller Ciclos Norte",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Bike brake repair quote ticket BK-4821",
      state: "awaiting_venue_callback",
      nowFollowupId: errandId,
      createdAt: "2026-12-19T09:00:00.000Z",
    });
    await vault.writer.upsertFollowup({
      section: "Waiting",
      entry: "Taller Ciclos Norte · awaiting brake quote",
      caller: "Taller Ciclos Norte",
      phoneNumber: REPAIR_SHOP_NUMBER,
      trackingId: errandId,
    });

    const orch1 = new OutboundErrandOrchestrator({
      readCallBack: ringsAbout(),
      judgeCallback: reviewUpdate,
      store: ledger1.phoneErrands,
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: new FakePhoneLineControl(),
      nowFollowup: () => vault.writer,
      deliverOwnerChat,
      schedulerIntervalMs: 0,
      onError: () => {},
      now: () => new Date("2026-12-19T11:00:00.000Z"),
    });
    const callback = await orch1.handleInboundCallEnded({
      phoneSessionId,
      callerNumber: REPAIR_SHOP_NUMBER,
      events: [
        makeTurnEvent(
          "UserTurnFinal",
          "Hola, de Taller Ciclos Norte sobre los frenos de la bicicleta: 52,50 € confirmado hoy a las 18:00.",
        ),
      ],
    });
    expect(callback?.errandId).toBe(errandId);
    expect(callback?.outcome.classification).toBe("confirmed");
    expect(callback?.nowFollowupClosed).toBe(false);
    expect(callback?.ownerChatPosted).toBe(false);
    expect(ownerDeliveries).toHaveLength(0);
    expect(ledger1.phoneErrands.getAttemptByPhoneSession(phoneSessionId)?.wrapupCompleted).toBe(
      false,
    );

    orch1.close();
    ledger1.close();
    failNowClosure = false;
    failOwnerDelivery = false;

    const ledger2 = new Ledger(dbPath);
    cleanups.push(() => ledger2.close());
    const orch2 = new OutboundErrandOrchestrator({
      readCallBack: ringsAbout(),
      judgeCallback: reviewUpdate,
      store: ledger2.phoneErrands,
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: new FakePhoneLineControl(),
      nowFollowup: () => vault.writer,
      deliverOwnerChat,
      schedulerIntervalMs: 0,
      onError: () => {},
      now: () => new Date("2026-12-19T11:05:00.000Z"),
    });
    cleanups.push(() => orch2.close());

    await orch2.processScheduledWork(new Date("2026-12-19T11:05:00.000Z"));
    expect({
      closureCalls,
      ownerDeliveries: ownerDeliveries.length,
      wrapupCompleted:
        ledger2.phoneErrands.getAttemptByPhoneSession(phoneSessionId)?.wrapupCompleted,
    }).toEqual({
      closureCalls: 1,
      ownerDeliveries: 1,
      wrapupCompleted: true,
    });

    await orch2.processScheduledWork(new Date("2026-12-19T11:10:00.000Z"));
    await orch2.processScheduledWork(new Date("2026-12-19T11:15:00.000Z"));
    expect(closureCalls).toBe(1);
    expect(ownerDeliveries).toHaveLength(1);
    expect(ownerDeliveries[0]?.text).toContain(
      "Callback update — Taller Ciclos Norte (Information received)",
    );
    const nowAfterRecovery = vault.readNow();
    expect(nowAfterRecovery).toContain("- [x]");
    expect(
      summarizeNowFollowups(nowAfterRecovery).some((line) => line.includes("Taller Ciclos Norte")),
    ).toBe(false);
    expect(ledger2.phoneErrands.getAttemptByPhoneSession(phoneSessionId)?.wrapupCompleted).toBe(
      true,
    );
  });

  test("an Italian call back that nobody could read is left to the report, and settles nothing", async () => {
    const italianPhone = "+390550000001";
    const said =
      "Sono dell'Osteria della Civetta, per la cena, ticket 35. Avremmo un tavolo domani dalle otto alle dieci, va bene?";
    for (const [normalizedPhone, callerNumber] of [
      [italianPhone, italianPhone],
      [italianPhone, undefined],
      [italianPhone, UNRELATED_CALLER_NUMBER],
      [REPAIR_SHOP_NUMBER, italianPhone],
    ] as const) {
      const transcript = [makeTurnEvent("UserTurnFinal", said)];
      const orch = new OutboundErrandOrchestrator({
        judgeCallback: reviewUpdate,
        readCallBack: async () => undefined,
        readSessionEvents: () => transcript,
        getPhoneLineSettings: () => makeSettings(),
        schedulerIntervalMs: 0,
      });
      cleanups.push(() => orch.close());
      orch.store.createErrand({
        errandId: "civetta",
        originatingSessionId: "owner",
        venueName: "Osteria della Civetta",
        normalizedPhone,
        goal: "Ask what dinner on ticket 35 costs per person.",
        state: "awaiting_venue_callback",
        acceptedTerms: { confirmationReference: "AB12", summary: "ref AB12" },
        createdAt: new Date().toISOString(),
      });
      const waiting = orch.getErrand("civetta");
      const call = { phoneSessionId: "civetta-back", callerNumber };
      const context = orch.matchInboundCallbackContext({ ...call, locale: "it-IT" });
      expect(await context!.promptHint()).toContain("match_pending_callback");

      const calendar = orch.wrapPhoneCalendarBinding(call.phoneSessionId, {
        tools: [],
        invoke: async () => {
          throw new Error("What nobody could match stays out of the calendar.");
        },
      });
      const slot = { title: "Cena", start: "2027-01-02T19:00:00Z", end: "2027-01-02T21:00:00Z" };
      expect(
        await calendar.invoke(paCalendarCreateEventToolName, slot, { toolCallId: "slot" }),
      ).toMatchObject({ kind: "denied" });

      const matcher = orch.bindPendingCallbackTool({
        sessionId: call.phoneSessionId,
        isCurrent: () => true,
      })!;
      expect(
        await matcher.invoke(
          matchPendingCallbackToolName,
          { venueName: "Osteria della Civetta", reference: "35" },
          { toolCallId: "match" },
        ),
      ).toMatchObject({
        data: {
          matchStatus: "not_checked",
          note: expect.stringContaining("The owner gets a report"),
        },
      });
      expect(await orch.handleInboundCallEnded(call)).toBeUndefined();
      expect(orch.getErrand("civetta")).toEqual(waiting);
    }
  });

  describe("an Italian call back, once it has been read", () => {
    const italianPhone = "+390550000001";
    const said = [
      "assistant: Pronto, sono Renata Valli.",
      "caller: Buonasera, sono quelli della Civetta. Per sabato alle otto e mezza ci siamo.",
      "caller: Anzi, scusi, alle nove. Il tavolo è vostro, codice K7.",
      "assistant: Alle nove, codice K7. Riferisco.",
    ];
    function civetta(options: Partial<OutboundErrandOrchestratorOptions> = {}) {
      const chats: OwnerChatDeliveryInput[] = [];
      const events = said.map((line) => {
        const [role, text] = line.split(": ", 2) as [string, string];
        return makeTurnEvent(role === "caller" ? "UserTurnFinal" : "AssistantTurnFinal", text);
      });
      // What the work wrote for her to say. The venue never heard it, so nothing may be read from it.
      const written = makeTurnEvent("AssistantTurnFinal", "Rebecca voleva le otto e mezza.");
      events.splice(3, 0, {
        ...written,
        payload: { ...written.payload, turnId: "t3:work" },
      } as EventEnvelope);
      const orch = new OutboundErrandOrchestrator({
        readSessionEvents: () => events,
        judgeCallback: reviewAgreed,
        readCallBack: async ({ errands }) =>
          errands.find(({ venueName }) => venueName === "Osteria della Civetta")?.errand,
        summarizeCall: async () => "The table is yours on Saturday at 21:00, code K7.",
        getPhoneLineSettings: () => makeSettings(),
        deliverOwnerChat: async (input) => {
          chats.push(input);
          return deliveredChat();
        },
        schedulerIntervalMs: 0,
        ...options,
      });
      cleanups.push(() => orch.close());
      for (const [errandId, venueName, normalizedPhone, goal] of [
        ["civetta", "Osteria della Civetta", italianPhone, "Book a table for two on Saturday."],
        ["lamp", "Bottega dei Limoni", "+390550000002", "Ask when the lamp is ready."],
      ] as const)
        orch.store.createErrand({
          errandId,
          originatingSessionId: "owner",
          venueName,
          normalizedPhone,
          goal,
          state: "awaiting_venue_callback",
          pendingQuestion: "Is there a table?",
          createdAt: new Date().toISOString(),
        });
      return {
        orch,
        chats,
        items: () => orch.store.listInboxItems({ nowIso: new Date().toISOString() }),
        async ring(callerNumber: string | null = italianPhone) {
          const call = { phoneSessionId: "civetta-back", callerNumber, assistant: "Marta" };
          orch.matchInboundCallbackContext({ ...call, locale: "it-IT" });
          return orch.handleInboundCallEnded(call);
        },
      };
    }

    test.each([
      ["from its number", italianPhone],
      ["from a number that it never gave", "+393330000009"],
      ["without a number", null],
    ])("settles its errand, %s", async (_, callerNumber) => {
      const read: CallBack[] = [];
      const judged: Parameters<ErrandJudge>[0][] = [];
      const summed: Parameters<CallSummarizer>[] = [];
      const { orch, chats, items, ring } = civetta({
        readCallBack: async (call) => {
          read.push(call);
          return call.errands.find(({ goal }) => goal.includes("table"))?.errand;
        },
        judgeCallback: async (input) => {
          judged.push(input);
          return reviewAgreed(input);
        },
        summarizeCall: async (...input) => {
          summed.push(input);
          return "The table is yours on Saturday at 21:00, code K7.";
        },
        ownerLocale: () => "es-ES",
      });
      const lamp = orch.getErrand("lamp");
      expect(await ring(callerNumber)).toMatchObject({ errandId: "civetta" });

      expect(orch.getErrand("civetta")).toMatchObject({
        state: "confirmed",
        pendingQuestion: null,
      });
      expect(orch.getErrand("lamp")).toEqual(lamp);
      expect(chats).toHaveLength(1);
      expect(chats[0]!.text).toContain("The table is yours on Saturday at 21:00, code K7.");
      expect(items()).toMatchObject([
        {
          kind: "callback_update",
          errandId: "civetta",
          summary: expect.stringContaining("The table is yours on Saturday at 21:00, code K7."),
          scrubbedTranscript: said.map((line) => ({ text: line.split(": ")[1] })),
        },
      ]);

      expect(read).toHaveLength(1);
      expect(read[0]!.turns.map(({ speaker }) => speaker)).toEqual([
        "assistant",
        "venue",
        "venue",
        "assistant",
      ]);
      expect(read[0]!.errands).toHaveLength(2);
      expect(
        read[0]!.errands.find(({ venueName }) => venueName === "Osteria della Civetta"),
      ).toMatchObject({
        stillOpen: "Is there a table?",
        isItsNumber: callerNumber === italianPhone,
      });
      const foundOnCall = [{ text: "Rebecca voleva le otto e mezza." }];
      expect(judged).toMatchObject([{ venueRangBack: true, foundOnCall }]);
      expect(summed).toMatchObject([
        [{ isCallBack: true, caller: "Marta", foundOnCall }, "es-ES", "civetta-back"],
      ]);
    });

    test("tells the codes that cannot be relied on, beside its summary", async () => {
      const summary = "The table is yours on Saturday at 21:00.";
      const { chats, items, ring } = civetta({
        judgeCallback: async (input) => ({
          ...(await reviewAgreed(input))!,
          codes: [{ code: "K7", sure: false }],
        }),
        summarizeCall: async () => summary,
      });
      await ring();
      const codes = `${errandTexts("en").outcome.codesToCheck}: K7.`;
      const [item] = items();
      for (const text of [chats[0]!.text, item!.summary]) {
        expect(text).toContain(summary);
        expect(text.split(codes)).toHaveLength(2);
      }
      expect(item!.openItems).toEqual([codes]);
    });

    test("quotes the whole call if nobody could sum it up", async () => {
      const { chats, items, ring } = civetta({
        summarizeCall: async () => {
          throw new Error("No summary");
        },
      });
      await ring();
      for (const text of [chats[0]!.text, items()[0]!.summary])
        expect(text).toMatch(/otto e mezza[\s\S]+Anzi, scusi, alle nove/u);
    });

    test.each<[string, PhoneErrandState, string, ErrandJudge]>([
      ["settled", "confirmed", italianPhone, reviewAgreed],
      [
        "left open",
        "awaiting_venue_callback",
        REPAIR_SHOP_NUMBER,
        async () => ({ verdict: "callback", evidence: 1, commitment: "none" }),
      ],
    ])("tells the owner later of an errand %s", async (_, state, normalizedPhone, judge) => {
      let isReachable = false;
      const told: string[] = [];
      const { orch, items, ring } = civetta({
        judgeCallback: judge,
        deliverOwnerChat: async ({ text }) => {
          if (!isReachable) throw new Error("No connection");
          told.push(text);
          return deliveredChat();
        },
      });
      orch.store.updateErrand("civetta", { normalizedPhone });
      await ring();
      expect(told).toEqual([]);
      isReachable = true;
      await orch.processScheduledWork();
      await orch.processScheduledWork();
      expect(told).toEqual([expect.stringContaining("The table is yours on Saturday")]);
      expect(items()).toHaveLength(1);
      expect(orch.getErrand("civetta")?.state).toBe(state);
    });

    test("reaches the owner also if the place still has no answer", async () => {
      const { orch, chats, ring } = civetta({
        judgeCallback: async () => ({ verdict: "callback", evidence: 1, commitment: "none" }),
        summarizeCall: async () => "They will know tomorrow.",
      });
      await ring();
      expect(orch.getErrand("civetta")?.state).toBe("awaiting_venue_callback");
      expect(chats).toMatchObject([{ text: expect.stringContaining("They will know tomorrow.") }]);
    });

    test.each<[string, Partial<OutboundErrandOrchestratorOptions>]>([
      ["the reader fails", { readCallBack: () => Promise.reject(new Error("No answer")) }],
      ["the reader names an errand that is not there", { readCallBack: async () => 4 }],
      ["it is about none of them", { readCallBack: async () => null }],
      ["it could be about several", { readCallBack: async () => "several" }],
    ])("settles nothing and is left to the report of the call if %s", async (_, options) => {
      const { orch, chats, items, ring } = civetta(options);
      const ids = ["civetta", "lamp"];
      const waiting = ids.map((id) => orch.getErrand(id));
      expect(await ring()).toBeUndefined();
      expect(ids.map((id) => orch.getErrand(id))).toEqual(waiting);
      expect(chats).toEqual([]);
      expect(items()).toEqual([]);
    });

    test.each<[string, Partial<OutboundErrandOrchestratorOptions>]>([
      ["the review fails", { judgeCallback: () => Promise.reject(new Error("No review")) }],
      ["the review is not sure", { judgeCallback: async () => ({ verdict: "unverified" }) }],
      [
        "the review goes by what the assistant said",
        { judgeCallback: async () => ({ verdict: "answered", evidence: 0 }) },
      ],
      ["nobody reviews it", { judgeCallback: undefined }],
    ])("stays open and tells the owner what was said if %s", async (_, options) => {
      const { orch, chats, items, ring } = civetta({
        summarizeCall: async () => {
          throw new Error("No summary");
        },
        ...options,
      });
      const lamp = orch.getErrand("lamp");
      expect(await ring()).toMatchObject({ outcome: { classification: "pending_callback" } });
      expect(orch.getErrand("civetta")?.state).toBe("awaiting_venue_callback");
      expect(orch.getErrand("lamp")).toEqual(lamp);
      expect([chats.length, items().length]).toEqual([1, 1]);
      for (const text of [chats[0]!.text, items()[0]!.summary]) {
        expect(text).toContain("Anzi, scusi, alle nove. Il tavolo è vostro, codice K7.");
        expect(text).not.toContain(errandTexts("en").outcome.confirmed);
      }
    });

    test("is told once, also if what follows the message fails", async () => {
      const errors: unknown[] = [];
      const { chats, ring } = civetta({
        onWrapUpComplete: () => {
          throw new Error("No pointer");
        },
        onError: (error) => errors.push(error),
      });
      // Without a result the call would be reported as well.
      expect(await ring()).toMatchObject({ errandId: "civetta" });
      expect(chats).toHaveLength(1);
      expect(errors).toHaveLength(1);
    });

    test("is not taken for an earlier call in the session that still has to be told", async () => {
      let isReachable = false;
      const told: string[] = [];
      let now = Date.parse("2026-12-29T18:00:00Z");
      const { orch, ring } = civetta({
        now: () => new Date(now),
        deliverOwnerChat: async ({ text }) => {
          if (!isReachable) throw new Error("No connection");
          told.push(text);
          return deliveredChat();
        },
      });
      expect(await ring()).toBeDefined();
      now += 60_000;
      isReachable = true;
      expect(await ring("+390550000002")).toBeUndefined();
      expect(orch.getErrand("lamp")?.state).toBe("awaiting_venue_callback");
      await orch.processScheduledWork();
      expect(told).toEqual([expect.stringContaining("Osteria della Civetta")]);
    });

    test.each(["readCallBack", "readBooking"] as const)(
      "does not bring back an errand that the owner ends during %s",
      async (step) => {
        const [asked, answer] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        const wait = async () => {
          asked.resolve();
          await answer.promise;
        };
        const steps: Pick<OutboundErrandOrchestratorOptions, "readCallBack" | "readBooking"> = {
          readCallBack: async ({ errands }) => (
            await wait(),
            errands.find(({ venueName }) => venueName === "Osteria della Civetta")?.errand
          ),
          readBooking: async () => (await wait(), { appointment: "unclear" }),
        };
        const { orch, chats, ring } = civetta({ [step]: steps[step] });
        orch.store.updateErrand("civetta", {
          brief: {
            targetLanguage: "it-IT",
            personaId: "renata-public",
            personaDisplayName: "Renata Valli",
            goal: "Book a table for two on Saturday.",
            venueName: "Osteria della Civetta",
            phoneNumber: italianPhone,
            orderOrDetails: "A table for two on Saturday.",
            clientNameForExternalParty: "Rebecca",
            mandate: { action: "transaction", requested: [] },
            officialBusiness: false,
          },
        });
        const over = ring();
        await asked.promise;
        for (const errandId of ["civetta", "lamp"])
          orch.store.updateErrand(errandId, { state: "cancelled" });
        answer.resolve();
        expect(await over).toBeUndefined();
        expect(orch.getErrand("civetta")?.state).toBe("cancelled");
        expect(chats).toEqual([]);
      },
    );

    test("is on record before it is summed up, and stays ended if the owner ends it then", async () => {
      const [asked, answer] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const { orch, chats, ring } = civetta({
        summarizeCall: async () => {
          asked.resolve();
          await answer.promise;
          return "The table is yours.";
        },
      });
      const over = ring();
      await asked.promise;
      expect(orch.getErrand("civetta")?.state).toBe("confirmed");
      const [attempt] = orch.store.listAttempts("civetta");
      expect(attempt).toMatchObject({ outcomeClassification: "confirmed" });
      orch.store.updateErrand("civetta", { state: "cancelled" });
      answer.resolve();
      await over;
      expect(orch.getErrand("civetta")?.state).toBe("cancelled");
      expect(chats).toMatchObject([{ text: expect.stringContaining("The table is yours.") }]);
    });

    test("is left to the next daemon if this one closes while it is summed up", async () => {
      const [asked, answer] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const { orch, chats, ring } = civetta({
        summarizeCall: async () => {
          asked.resolve();
          await answer.promise;
          return "The table is yours.";
        },
      });
      const over = ring();
      await asked.promise;
      orch.close();
      answer.resolve();
      expect(await over).toBeUndefined();
      expect(chats).toEqual([]);
    });
  });

  describe("a call back whose review was not sure", () => {
    const calls = {
      "it-IT": {
        phone: "+390550000001",
        goal: "Prenota un controllo della vista per Marta martedì mattina. Se non si può, prendi un altro orario della settimana.",
        turns: [
          "assistant: Pronto? Sono Renata, mi dica.",
          "venue: Buongiorno, sono Dani di Ottica Esempio. Ieri ci avete chiesto un controllo della vista.",
          "assistant: Mi dice la data, l'ora e il prezzo?",
          "venue: Giovedì 7 gennaio alle cinque del pomeriggio, e costa 45 euro.",
          "assistant: Mi conferma allora giovedì 7 gennaio alle cinque del pomeriggio, a 45 euro?",
          "venue: Sì, confermo: giovedì 7 gennaio alle cinque del pomeriggio, a 45 euro.",
          "assistant: Confermo. Il salvataggio in agenda è stato avviato.",
          "venue: Perfetto. Mi avvisa appena è completato?",
        ],
      },
      "es-ES": {
        phone: REPAIR_SHOP_NUMBER,
        goal: "Reserva una revisión de la vista para Marta el martes por la mañana. Si no se puede, coge otra hora de esa semana.",
        turns: [
          "assistant: ¿Hola? Dígame.",
          "venue: Buenos días, soy Dani, de Óptica Ejemplo. Ayer nos pidieron una revisión de la vista.",
          "assistant: ¿Me dice la fecha, la hora y el precio?",
          "venue: El jueves 7 de enero a las cinco de la tarde, y cuesta 45 euros.",
          "assistant: ¿Me confirma entonces el jueves 7 de enero a las cinco de la tarde, por 45 euros?",
          "venue: Sí, confirmado: el jueves 7 de enero a las cinco de la tarde, por 45 euros.",
          "assistant: De acuerdo. Lo estoy guardando en la agenda.",
          "venue: Perfecto. ¿Me avisa cuando esté?",
        ],
      },
      en: {
        phone: "+442079460001",
        goal: "Book an eye test for Marta on Tuesday morning. If that is not possible, take another time that week.",
        turns: [
          "assistant: Hello?",
          "venue: Good morning, it's Dani from Example Opticians. You asked us for an eye test yesterday.",
          "assistant: Could you tell me the date, the time and the price?",
          "venue: Thursday 7 January at five in the afternoon, and it costs 45 euros.",
          "assistant: So that is Thursday 7 January at five in the afternoon, for 45 euros?",
          "venue: Yes, confirmed: Thursday 7 January at five in the afternoon, for 45 euros.",
          "assistant: Fine. I am saving it in the calendar.",
          "venue: Perfect. Will you tell me once it is saved?",
        ],
      },
    } as const;
    /**
     * What the review answered on a rehearsed Italian call that settled an appointment. The numbers
     * of the turns are those of the shorter calls here.
     */
    const recorded: Answers = {
      outcome: ["changed", 0.24],
      evidence: ["turn_5", 0.43],
      readback: ["no", 0.4],
      stated_date: ["turn_3", 0.94],
      stated_etaOrTime: ["turn_3", 0.94],
      quote: ["price_0", 0.83],
      commitment: ["none", 0.63],
      beyond_time: ["open", 0.31],
      beyond_cost: ["no", 0.92],
      beyond_extra: ["no", 1],
      beyond_subject: ["no", 0.72],
      beyond_permission: ["no", 1],
    };
    const settled = {
      appointment: "settled",
      event: {
        title: "Eye test",
        start: "2027-01-07T17:00:00+01:00",
        end: "2027-01-07T17:30:00+01:00",
      },
    } as const;

    async function ring(
      language: keyof typeof calls,
      answers: Answers = {},
      reading: BookingReading = settled,
      options: Partial<OutboundErrandOrchestratorOptions> = {},
      {
        phone = calls[language].phone,
        callerNumber = phone,
        assistant = "Renata",
        voice = language,
        original = language,
      }: {
        phone?: string;
        callerNumber?: string;
        assistant?: string;
        voice?: keyof typeof calls;
        original?: keyof typeof calls;
      } = {},
    ) {
      const { goal, turns } = calls[language];
      const chats: OwnerChatDeliveryInput[] = [];
      const orch = new OutboundErrandOrchestrator({
        now: () => new Date("2026-12-30T13:22:00Z"),
        timeZone: "Europe/Madrid",
        readSessionEvents: () =>
          turns.map((line) => {
            const [role, text] = line.split(/: (.*)/su) as [string, string];
            return makeTurnEvent(
              role === "venue" ? "UserTurnFinal" : "AssistantTurnFinal",
              text,
              "2026-12-30T13:20:00.000Z",
            );
          }),
        judgeCallback: recordedReview({ ...recorded, venue_language: [language, 1], ...answers }),
        readCallBack: async () => 1,
        readBooking: async () => reading,
        getPhoneLineSettings: () => makeSettings(),
        deliverOwnerChat: async (input) => {
          chats.push(input);
          return deliveredChat();
        },
        schedulerIntervalMs: 0,
        ...options,
      });
      cleanups.push(() => orch.close());
      orch.store.createErrand({
        errandId: "eyes",
        originatingSessionId: "owner",
        venueName: "Example Opticians",
        normalizedPhone: phone,
        goal,
        state: "awaiting_venue_callback",
        brief: {
          targetLanguage: original,
          personaId: "renata-public",
          personaDisplayName: "Renata Valli",
          goal,
          venueName: "Example Opticians",
          phoneNumber: phone,
          orderOrDetails: "Marta is free on Tuesday at 11:00.",
          clientNameForExternalParty: "Marta",
          mandate: { action: "transaction", requested: ["date", "etaOrTime", "price"] },
          officialBusiness: false,
        },
        createdAt: "2026-12-29T12:00:00.000Z",
      });
      const call = { phoneSessionId: "eyes-back", callerNumber, assistant };
      orch.matchInboundCallbackContext({ ...call, locale: voice });
      const result = await orch.handleInboundCallEnded(call);
      const items = orch.store.listInboxItems({ nowIso: "2026-12-30T13:22:00.000Z" });
      return { outcome: result?.outcome, state: orch.getErrand("eyes")?.state, chats, items };
    }
    const languages = Object.keys(calls) as (keyof typeof calls)[];

    test.each(languages)("settles its errand if the reading is sure, in %s", async (language) => {
      const { outcome, state, chats } = await ring(language);
      expect(outcome).toMatchObject({ classification: "confirmed", etaOrTime: "17:00" });
      expect(state).toBe("confirmed");
      expect(chats).toHaveLength(1);
    });

    test.each(languages)("leaves it open if nothing else is sure, in %s", async (language) => {
      for (const reading of [{ appointment: "unclear" }, { appointment: "none" }] as const) {
        const { outcome, state } = await ring(language, {}, reading);
        expect(outcome?.classification).toBe("pending_callback");
        expect(state).toBe("awaiting_venue_callback");
      }
    });

    test.each(languages)("keeps a doubt about the owner's limits, in %s", async (language) => {
      const { outcome, state } = await ring(language, { beyond_time: ["ruled_out", 0.5] });
      expect(outcome).toMatchObject({
        classification: "partial",
        openQuestion: expect.stringContaining(errandTexts("en").outcome.doubts.time),
      });
      expect(state).toBe("partial");
    });

    test.each(languages)(
      "an unfinished %s callback reaches the current chat exactly once",
      async (language) => {
        for (const readIn of languages) {
          const { chats, items, state } = await ring(
            language,
            {},
            { appointment: "unclear" },
            {
              ownerLocale: () => "es-ES",
              chatLocale: () => readIn,
              ownPosts: { mayTell: () => true, tell: () => {} },
            },
          );
          const { report, title } = errandTexts(readIn);
          expect(state).toBe("awaiting_venue_callback");
          expect(chats).toHaveLength(1);
          expect(chats[0]!.text).toContain(`${report.goal}: `);
          expect(items).toMatchObject([{ title: title.calledBack("Example Opticians") }]);
        }
      },
    );

    test.each(languages)(
      "the %s evidence survives a change of number or speaker",
      async (language) => {
        const { phone } = calls["it-IT"];
        for (const route of [
          { phone },
          { callerNumber: phone },
          { phone: calls.en.phone, callerNumber: calls["es-ES"].phone, original: "en" },
          { assistant: "Kate", voice: "en" },
          { assistant: "Marta", voice: "es-ES" },
          { assistant: "Noor Haddad", voice: "es-ES" },
        ] as const) {
          const summaries: Parameters<CallSummarizer>[] = [];
          const { outcome, state, chats } = await ring(
            language,
            {},
            settled,
            {
              ownerLocale: () => "it-IT",
              summarizeCall: async (...call) => {
                summaries.push(call);
                return "Visita confermata il 7 gennaio alle 17:00, per 45 euro.";
              },
            },
            route,
          );
          expect(summaries).toMatchObject([
            [{ caller: "assistant" in route ? route.assistant : "Renata" }, "it-IT", "eyes-back"],
          ]);
          expect(chats[0]?.text).toContain("Visita confermata");
          expect(state).toBe("confirmed");
          expect(outcome?.etaOrTime).toBe("17:00");
          expect(outcome?.price).toBe(language === "it-IT" ? undefined : "45 euros");
          expect(chats).toHaveLength(1);
        }
      },
    );

    test.each<[string, Answers]>([
      ["it is sure that nothing was booked", { commitment: ["none", 0.9] }],
      ["it leans to an offer that waits for the owner", { outcome: ["changed", 0.6] }],
      ["it leans to another call back", { outcome: ["callback", 0.6] }],
    ])("goes by the review and not by the reading if %s", async (_, answers) => {
      for (const language of languages)
        expect((await ring(language, answers)).state).toBe("awaiting_venue_callback");
    });
  });

  test("an Italian errand still makes a call back ambiguous", async () => {
    const transcript = [
      makeTurnEvent(
        "UserTurnFinal",
        "Hi, this is Osteria della Civetta calling back about the table for dinner. We have one at eight.",
      ),
    ];
    const orch = new OutboundErrandOrchestrator({
      readCallBack: async () => "several",
      judgeCallback: reviewUpdate,
      readSessionEvents: () => transcript,
      getPhoneLineSettings: () => makeSettings(),
      schedulerIntervalMs: 0,
    });
    cleanups.push(() => orch.close());
    for (const [errandId, venueName, normalizedPhone] of [
      ["civetta", "Osteria della Civetta", "+390550000001"],
      ["bistro", "Moonbeam Bistro", ALT_VENUE_NUMBER],
    ] as const)
      orch.store.createErrand({
        errandId,
        originatingSessionId: "owner",
        venueName,
        normalizedPhone,
        goal: "Ask if they have a table for two for dinner.",
        state: "awaiting_venue_callback",
        createdAt: new Date().toISOString(),
      });
    const call = { phoneSessionId: "withheld", callerNumber: undefined };
    orch.matchInboundCallbackContext({ ...call, locale: "it-IT" });
    const matcher = orch.bindPendingCallbackTool({
      sessionId: call.phoneSessionId,
      isCurrent: () => true,
    })!;
    expect(
      await matcher.invoke(
        matchPendingCallbackToolName,
        { topic: "dinner" },
        { toolCallId: "match" },
      ),
    ).toMatchObject({ data: { matched: false, matchStatus: "ambiguous" } });
    expect(await orch.handleInboundCallEnded(call)).toBeUndefined();
    for (const errandId of ["civetta", "bistro"])
      expect(orch.getErrand(errandId)?.state).toBe("awaiting_venue_callback");
  });

  test("the owner is not told that a venue which rang never did", async () => {
    const chats: OwnerChatDeliveryInput[] = [];
    let now = new Date("2026-12-19T11:00:00.000Z");
    const orch = new OutboundErrandOrchestrator({
      judgeCallback: reviewUpdate,
      getPhoneLineSettings: () => makeSettings(),
      deliverOwnerChat: async (input) => {
        chats.push(input);
        return deliveredChat();
      },
      schedulerIntervalMs: 0,
      now: () => now,
    });
    cleanups.push(() => orch.close());
    orch.store.createErrand({
      errandId: "civetta",
      originatingSessionId: "owner",
      venueName: "Osteria della Civetta",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Ask what dinner costs per person.",
      state: "awaiting_venue_callback",
      callbackExpectedUntil: "2026-12-19T12:00:00.000Z",
      retryCount: 1,
      policy: { maxRetryAttempts: 1 },
      createdAt: "2026-12-19T10:00:00.000Z",
    });
    // It was called on its Spanish number and rings back from an Italian mobile.
    const call = { phoneSessionId: "mobile", callerNumber: "+393330000000" };
    orch.matchInboundCallbackContext({ ...call, locale: "it-IT" });
    expect(
      await orch.handleInboundCallEnded({
        ...call,
        events: [
          makeTurnEvent(
            "UserTurnFinal",
            "Hola, soy de la Osteria della Civetta, por la mesa para la cena: 35 euros por persona.",
          ),
        ],
      }),
    ).toBeUndefined();
    now = new Date("2026-12-19T14:00:00.000Z");
    expect((await orch.processScheduledWork(now)).escalatedErrandIds).toEqual(["civetta"]);
    const inbox = orch.store.listInboxItems({ nowIso: now.toISOString() });
    expect(inbox).toHaveLength(1);
    const told = JSON.stringify([chats, inbox, orch.getErrand("civetta")?.pendingQuestion]);
    expect(told).toContain("No answer could be confirmed");
    expect(told).not.toMatch(/did not call back|missed (?:venue )?callback/iu);
  });

  test("a deadline of the owner's is not reported as the venue's own estimate", async () => {
    let now = new Date("2026-12-19T11:00:00.000Z");
    const orch = new OutboundErrandOrchestrator({
      judgeErrand: async () => ({ verdict: "callback", evidence: 0, callbackWithin: 2_880 }),
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: new FakePhoneLineControl(),
      schedulerIntervalMs: 0,
      now: () => now,
    });
    cleanups.push(() => orch.close());
    const placed = await orch.executeOutboundErrand("owner", {
      goal: "Ask whether they have a room.",
      venueName: "Locanda del Girasole Blu",
      phoneNumber: "+390550000000",
      policy: { maxRetryAttempts: 0, callbackDeadlineAt: "2026-12-19T11:30:00.000Z" },
    });
    if (placed.status !== "dialing") throw new Error("not dialing");
    orch.claimPendingOutboundCall({
      phoneSessionId: "locanda",
      dialedNumber: "+390550000000",
      callDirection: "outbound",
    });
    await orch.handlePhoneCallEnded({
      phoneSessionId: "locanda",
      connected: true,
      events: [makeTurnEvent("UserTurnFinal", "La richiamiamo domani dopo le dieci.")],
    });
    now = new Date("2026-12-19T11:31:00.000Z");
    expect((await orch.processScheduledWork(now)).escalatedErrandIds).toEqual([placed.errandId]);
    expect(orch.getErrand(placed.errandId)?.pendingQuestion).toBe(
      "No answer from Locanda del Girasole Blu could be confirmed before the expected deadline.",
    );
  });

  test.each([
    ["Italy to Spain", "+390550000000", undefined, "+34960000001", "es-ES", "marta-public"],
    ["Italy to England", "+390550000000", undefined, "+441632960000", "en", "kate-public"],
    ["Spain to Italy", "+34960000001", undefined, "+390550000000", "it-IT", "renata-public"],
    ["a chosen language", "+390550000000", "en", "+34960000001", "en", "kate-public"],
  ] as const)(
    "the next venue is called in its language: %s",
    async (_, first, chosen, next, language, personaId) => {
      const orch = new OutboundErrandOrchestrator({
        judgeErrand: async () => ({ verdict: "declined", evidence: 0 }),
        getPhoneLineSettings: () => makeSettings(),
        phoneLineControl: new FakePhoneLineControl(),
        schedulerIntervalMs: 0,
        now: () => new Date("2026-12-19T11:00:00.000Z"),
      });
      cleanups.push(() => orch.close());
      const placed = await orch.executeOutboundErrand("owner", {
        goal: "Ask for a spare part.",
        venueName: "Ricambi Aurora",
        phoneNumber: first,
        ...(chosen && { targetLanguage: chosen }),
        policy: {
          allowAlternateVenues: true,
          alternateVenues: [{ venueName: "Casa Norte", phoneNumber: next, priority: 1 }],
        },
      });
      if (placed.status !== "dialing") throw new Error("not dialing");
      orch.claimPendingOutboundCall({
        phoneSessionId: "ricambi",
        dialedNumber: first,
        callDirection: "outbound",
      });
      await orch.handlePhoneCallEnded({
        phoneSessionId: "ricambi",
        connected: true,
        events: [makeTurnEvent("UserTurnFinal", "Mi spiace, non spediamo quel ricambio.")],
      });
      expect(orch.pendingCalls().map(({ brief }) => brief)).toMatchObject([
        { phoneNumber: next, targetLanguage: language, personaId },
      ]);
      expect(orch.getErrand(placed.errandId)?.brief?.targetLanguage).toBe(language);
    },
  );

  const aside = "Il parcheggio è dietro la chiesa e la cena si serve fino alle dieci. ".repeat(9);
  test.each([
    ["it-IT", "+390550000000", []],
    ["it-IT", "+390550000000", [aside, aside, aside]],
    ["es-ES", REPAIR_SHOP_NUMBER, [aside, aside, aside]],
    ["en", "+442079460001", [aside, aside, aside]],
  ] as const)(
    "a correction survives in full with %s on %s (%#)",
    async (targetLanguage, phoneNumber, asides) => {
      const said = [
        "Centoventi euro. Colazione inclusa.",
        ...asides,
        "Mi correggo, centoquaranta euro. Confermo per sabato.",
      ];
      const ledger = new Ledger(":memory:");
      const orch = new OutboundErrandOrchestrator({
        judgeErrand: async () => ({
          verdict: "agreed",
          evidence: said.length - 1,
          commitment: "made",
          supportingTurns: said.map((_text, turn) => turn),
        }),
        getPhoneLineSettings: () => makeSettings(),
        phoneLineControl: new FakePhoneLineControl(),
        schedulerIntervalMs: 0,
        onWrapUpComplete: ({ errandId }, { summary, createdAt }) => {
          ledger.contextPointers.upsertPointer({
            parentSessionId: "owner",
            kind: "phone_call",
            refId: errandId,
            title: "Phone errand",
            summary,
            state: "completed",
            createdAt,
          });
        },
      });
      cleanups.push(() => ledger.close());
      cleanups.push(() => orch.close());
      const placed = await orch.executeOutboundErrand("owner", {
        goal: "Book a room for Saturday.",
        venueName: "Locanda del Girasole Blu",
        phoneNumber,
        targetLanguage,
      });
      if (placed.status !== "dialing") throw new Error("not dialing");
      orch.claimPendingOutboundCall({
        phoneSessionId: "locanda",
        dialedNumber: phoneNumber,
        callDirection: "outbound",
      });
      await orch.handlePhoneCallEnded({
        phoneSessionId: "locanda",
        connected: true,
        events: said.map((text) => makeTurnEvent("UserTurnFinal", text)),
      });
      const [item] = orch.store.listInboxItems({ nowIso: new Date().toISOString() });
      expect(item?.summary).toContain(`Venue: “${said.map((text) => text.trim()).join(" ")}”`);

      const [pointer] = ledger.contextPointers.listPointers("owner");
      const { text: shown } = renderPointerIndex([pointer!], {
        surface: "live",
        viewerSessionId: "owner",
      });
      const stored = orch.store.listAttempts(placed.errandId)[0]?.scrubbedSummary;
      expect(shown).toContain(
        "Confirmed. What was said, with any correction, is in the phone inbox.",
      );
      for (const text of [pointer?.summary, shown, stored])
        if (text?.includes("Centoventi"))
          expect(text).toContain("Mi correggo, centoquaranta euro.");
      expect(pointer?.summary).not.toContain("Centoventi");
      expect(stored?.includes("Centoventi")).toBe(!asides.length);
    },
  );

  test.each([
    ["to Italy is told in the owner's language, with the call below it", "Renata Valli", "written"],
    ["to Italy is quoted if nobody could sum it up", "Renata Valli", "failed"],
    ["to Spain is told in the owner's language too", "Marta Serrano", "written"],
    ["to Spain is quoted if nobody could sum it up", "Marta Serrano", "failed"],
  ])("what came of a call %s", async (_, caller, writer) => {
    const phoneNumber = caller === "Marta Serrano" ? "+34910000333" : "+390550000000";
    const said = "Il codice è 4720. Anzi no, scusi: 4702.";
    const summary = "The code of the front door is 4702.";
    const asked: Parameters<CallSummarizer>[] = [];
    const messages: string[] = [];
    const orch = new OutboundErrandOrchestrator({
      judgeErrand: async () => ({ verdict: "answered", commitment: "none", evidence: 0 }),
      summarizeCall: async (...call) => {
        asked.push(call);
        if (writer === "failed") throw new Error("down");
        return summary;
      },
      ownerLocale: () => "es-ES",
      deliverOwnerChat: async ({ text }) => {
        messages.push(text);
        return { posted: true, delivered: true, persisted: true, liveClients: 0, pushSent: false };
      },
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: new FakePhoneLineControl(),
      schedulerIntervalMs: 0,
    });
    cleanups.push(() => orch.close());
    const placed = await orch.executeOutboundErrand("owner", {
      goal: "Ask for the code of the front door.",
      venueName: "Locanda del Girasole Blu",
      phoneNumber,
    });
    if (placed.status !== "dialing") throw new Error("not dialing");
    orch.claimPendingOutboundCall({
      phoneSessionId: "locanda",
      dialedNumber: phoneNumber,
      callDirection: "outbound",
    });
    await orch.handlePhoneCallEnded({
      phoneSessionId: "locanda",
      connected: true,
      events: [makeTurnEvent("UserTurnFinal", said)],
    });
    expect(asked).toMatchObject([
      [{ caller, turns: [{ speaker: "venue", text: said }] }, "es-ES", "locanda"],
    ]);
    const [item] = orch.store.listInboxItems({ nowIso: new Date().toISOString() });
    const isSummed = writer === "written";
    for (const text of [item?.summary, messages.join(" ")]) {
      expect(text?.includes(summary)).toBe(isSummed);
      expect(text?.includes("4720")).toBe(!isSummed);
    }
    expect(JSON.stringify(item?.scrubbedTranscript)).toContain(said);
  });

  test("a long summary of a call back is on record whole, or not at all", async () => {
    const correction = "In the end it is ready on Friday.";
    const pointers: string[] = [];
    const orch = new OutboundErrandOrchestrator({
      readCallBack: ringsAbout(),
      judgeCallback: reviewUpdate,
      summarizeCall: async () =>
        `North Bike has your bike ready. ${"They talked about the brakes. ".repeat(40)}${correction}`,
      onWrapUpComplete: (_, { summary }) => pointers.push(summary),
      getPhoneLineSettings: () => makeSettings(),
      schedulerIntervalMs: 0,
    });
    cleanups.push(() => orch.close());
    orch.store.createErrand({
      errandId: "bike",
      originatingSessionId: "owner",
      venueName: "North Bike",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Ask for bike brake price ticket BK-4821",
      state: "awaiting_venue_callback",
      createdAt: new Date().toISOString(),
    });
    await orch.handleInboundCallEnded({
      phoneSessionId: "bike-back",
      callerNumber: REPAIR_SHOP_NUMBER,
      events: [
        makeTurnEvent("UserTurnFinal", "North Bike about ticket BK-4821. The brakes are 80 euros."),
      ],
    });
    const [item] = orch.store.listInboxItems({ nowIso: new Date().toISOString() });
    expect(item?.summary).toContain(correction);
    const [attempt] = orch.store.listAttempts("bike");
    for (const text of [attempt?.scrubbedSummary, ...pointers]) {
      expect(text).toContain(errandTexts("en").report.wholeInInbox);
      expect(text).not.toContain("They talked about");
    }
    expect(pointers).toHaveLength(1);
  });

  test("a delayed outbound delivery cannot reopen a resolved callback", async () => {
    const vault = await createIsolatedVault("# Now\n\n## Waiting\n");
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const orch = new OutboundErrandOrchestrator({
      readCallBack: ringsAbout(),
      judgeCallback: reviewUpdate,
      judgeErrand: async () => ({ verdict: "callback", evidence: 0 }),
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: new FakePhoneLineControl(),
      schedulerIntervalMs: 0,
      nowFollowup: () => vault.writer,
      deliverOwnerChat: async (input) => {
        if (input.turnId?.startsWith("errand-summary:")) {
          waiting.resolve();
          await release.promise;
        }
        return deliveredChat();
      },
    });
    cleanups.push(() => orch.close());
    const first = await orch.executeOutboundErrand("owner", {
      goal: "Ask for bike brake price ticket BK-4821",
      mandate: { action: "information", requested: ["price"] },
      venueName: "North Bike",
      phoneNumber: REPAIR_SHOP_NUMBER,
    });
    if (first.status !== "dialing") throw new Error("not dialing");
    orch.claimPendingOutboundCall({
      phoneSessionId: "out-delayed",
      callDirection: "outbound",
      dialedNumber: REPAIR_SHOP_NUMBER,
    });
    const delayed = orch.handlePhoneCallEnded({
      phoneSessionId: "out-delayed",
      events: [makeTurnEvent("UserTurnFinal", "We'll call you back in two hours.")],
    });
    await waiting.promise;
    try {
      const cb = await orch.handleInboundCallEnded({
        phoneSessionId: "return",
        events: [makeTurnEvent("UserTurnFinal", "Ticket BK-4821. Price is 35 euros.")],
      });
      expect(cb?.outcome.classification).toBe("confirmed");
    } finally {
      release.resolve();
      await delayed;
    }
    expect(
      vault
        .readNow()
        .split("\n")
        .filter((l) => l.includes(first.errandId) && l.includes("[ ]")),
    ).toEqual([]);
  });

  test("an older partial replay cannot replace the latest outstanding question or retain excluded memory", async () => {
    const vault = await createIsolatedVault("# Now\n\n## Waiting\n");
    const errandId = "revision-guard";
    let writes = 0;
    const resolutionSteps: Array<"callback" | "answered"> = ["callback", "callback", "answered"];
    let excluded = true;
    let retained = 0;
    const orch = new OutboundErrandOrchestrator({
      readCallBack: ringsAbout(),
      judgeCallback: async (input) => ({
        ...(await reviewUpdate(input)),
        verdict: resolutionSteps.shift()!,
      }),
      getPhoneLineSettings: () => makeSettings(),
      schedulerIntervalMs: 0,
      nowFollowup: () => ({
        bind: vault.writer.bind.bind(vault.writer),
        upsertFollowup: async (input) => {
          if (++writes === 1) throw new Error("synthetic first failure");
          return vault.writer.upsertFollowup(input);
        },
        resolveFollowup: vault.writer.resolveFollowup.bind(vault.writer),
      }),
      isSessionExcludedFromHindsight: () => excluded,
      retainHindsight: async () => {
        retained++;
        return true;
      },
      deliverOwnerChat: async () => {
        throw new Error("synthetic delivery failure");
      },
    });
    cleanups.push(() => orch.close());
    orch.store.createErrand({
      errandId,
      originatingSessionId: "owner",
      venueName: "Bike North",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Ask price and pickup time for ticket BK-4821",
      state: "awaiting_venue_callback",
      createdAt: new Date().toISOString(),
    });
    const callback = (id: string, text: string) =>
      orch.handleInboundCallEnded({
        phoneSessionId: id,
        events: [makeTurnEvent("UserTurnFinal", "Ticket BK-4821. " + text)],
      });
    await callback("older", "Checking.");
    await callback("newer", "The price is 52 euros.");
    expect(writes).toBe(2);
    await orch.processScheduledWork();
    expect(writes).toBe(2);
    const resolution = await callback("final", "Ready at 18:00.");
    expect(resolution?.outcome.classification).toBe("confirmed");
    expect(orch.store.pendingOutcome("final")?.learnedMemory).toBeUndefined();
    excluded = false;
    await orch.processScheduledWork();
    expect(retained).toBe(0);
  });

  test("late work of a call back waits for its inbox item, and for no other step", async () => {
    const phoneSessionId = "call-back";
    const failing = { memory: true, inbox: true };
    const released: boolean[] = [];
    const orch: OutboundErrandOrchestrator = new OutboundErrandOrchestrator({
      readCallBack: ringsAbout(),
      judgeCallback: reviewUpdate,
      getPhoneLineSettings: () => makeSettings(),
      schedulerIntervalMs: 0,
      deliverOwnerChat: async (input) =>
        deliveredChat({ sessionId: input.sessionId ?? "owner-session-1" }),
      retainHindsight: async () => {
        if (failing.memory) throw new Error("The memory is away");
        return true;
      },
      callWork: {
        intoReport: async (_session, _waitMs, save) => save(undefined, false),
        reported: (sessionId) => void released.push(!orch.isReportDue(sessionId)),
      },
    });
    cleanups.push(() => orch.close());
    orch.store.createErrand({
      errandId: "errand_bike",
      originatingSessionId: "owner-session-1",
      venueName: "Taller Ciclos Norte",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Bike brake repair quote",
      state: "awaiting_venue_callback",
      createdAt: new Date().toISOString(),
    });
    const { store } = orch;
    const saveItem = store.upsertInboxItem.bind(store);
    store.upsertInboxItem = (...item) => {
      if (failing.inbox) throw new Error("The disk is full");
      return saveItem(...item);
    };

    orch.matchInboundCallbackContext({
      phoneSessionId,
      callerNumber: REPAIR_SHOP_NUMBER,
      locale: "es-ES",
    });
    await orch.handleInboundCallEnded({
      phoneSessionId,
      callerNumber: REPAIR_SHOP_NUMBER,
      events: [
        makeTurnEvent(
          "UserTurnFinal",
          "Hola, de Taller Ciclos Norte sobre los frenos de la bicicleta: 52,50 € confirmado hoy a las 18:00.",
        ),
      ],
    });
    expect(released).toEqual([false]);

    failing.inbox = false;
    await orch.processScheduledWork();
    expect(store.listInboxItems({ kind: "callback_update" })).toHaveLength(1);
    expect(released).toEqual([false, true]);
    // The memory step is still to be done.
    expect(store.pendingOutcome(phoneSessionId)?.learnedMemory).toBeDefined();
    failing.memory = false;
    await orch.processScheduledWork();
    expect(store.pendingOutcome(phoneSessionId)).toBeUndefined();
    expect(orch.isReportDue(phoneSessionId)).toBe(false);
  });

  test("concurrent valid inbound callback and due deadline watchdog never dials a check-back when callback starts first", async () => {
    const control = new FakePhoneLineControl();
    const now = new Date("2026-12-19T14:00:00.000Z");
    let firstScrub = true;
    const orch = new OutboundErrandOrchestrator({
      readCallBack: ringsAbout(),
      judgeCallback: reviewUpdate,
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      schedulerIntervalMs: 0,
      asyncScrubber: async (text) => {
        if (firstScrub) {
          firstScrub = false;
          await Bun.sleep(20);
        }
        return text;
      },
      deliverOwnerChat: async (input) =>
        deliveredChat({ sessionId: input.sessionId ?? "owner-session-1" }),
      now: () => now,
    });
    cleanups.push(() => orch.close());

    const errandId = "errand_337_watchdog";
    orch.store.createErrand({
      errandId,
      originatingSessionId: "owner-1",
      venueName: "Taller Ciclos Norte",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Bike brake repair quote",
      state: "awaiting_venue_callback",
      callbackExpectedUntil: "2026-12-19T12:00:00.000Z",
      retryCount: 0,
      policy: { maxRetryAttempts: 2 },
      createdAt: "2026-12-19T10:00:00.000Z",
    });
    const events = [
      makeTurnEvent(
        "UserTurnFinal",
        "Hola, de Taller Ciclos Norte sobre los frenos de la bicicleta: 52,50 € confirmado hoy a las 18:00.",
      ),
    ];

    orch.matchInboundCallbackContext({
      phoneSessionId: "phone-337-race-callback",
      callerNumber: REPAIR_SHOP_NUMBER,
      locale: "es-ES",
    });
    await orch.processScheduledWork(now);
    expect(orch.getErrand(errandId)?.state).toBe("awaiting_venue_callback");
    const callbackPromise = orch.handleInboundCallEnded({
      phoneSessionId: "phone-337-race-callback",
      callerNumber: REPAIR_SHOP_NUMBER,
      events,
    });
    const watchdogPromise = orch.processScheduledWork(now);
    const [callback, tick] = await Promise.all([callbackPromise, watchdogPromise]);

    expect(callback?.errandId).toBe(errandId);
    expect(callback?.outcome.classification).toBe("confirmed");
    expect(control.placeCalls).toEqual([]);
    expect(tick.retriedErrandIds).toEqual([]);
    expect(orch.getErrand(errandId)?.state).toBe("confirmed");
  });

  test("two corroborated inbound callback sessions completing the same errand concurrently close Now.md and notify the owner exactly once", async () => {
    const vault = await createIsolatedVault("# Now\n\n## Waiting\n- Manual keep\n");
    const chats: OwnerChatDeliveryInput[] = [];
    let closureCalls = 0;
    const realResolveFollowup = vault.writer.resolveFollowup.bind(vault.writer);
    vault.writer.resolveFollowup = async (input, isCurrent) => {
      closureCalls += 1;
      return realResolveFollowup(input, isCurrent);
    };
    const orch = new OutboundErrandOrchestrator({
      readCallBack: ringsAbout(),
      judgeCallback: reviewUpdate,
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: new FakePhoneLineControl(),
      nowFollowup: () => vault.writer,
      deliverOwnerChat: async (input) => {
        chats.push(input);
        return deliveredChat({ sessionId: input.sessionId ?? "owner-session-1" });
      },
      schedulerIntervalMs: 0,
      now: () => new Date("2026-12-19T11:00:00.000Z"),
    });
    cleanups.push(() => orch.close());

    const errandId = "errand_337_duplicate_sessions";
    orch.store.createErrand({
      errandId,
      originatingSessionId: "owner-1",
      venueName: "Taller Ciclos Norte",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Bike brake repair quote",
      state: "awaiting_venue_callback",
      nowFollowupId: errandId,
      createdAt: "2026-12-19T09:00:00.000Z",
    });
    await vault.writer.upsertFollowup({
      section: "Waiting",
      entry: "Taller Ciclos Norte · awaiting brake quote",
      caller: "Taller Ciclos Norte",
      phoneNumber: REPAIR_SHOP_NUMBER,
      trackingId: errandId,
    });
    const events = [
      makeTurnEvent(
        "UserTurnFinal",
        "Hola, de Taller Ciclos Norte sobre los frenos de la bicicleta: 52,50 € confirmado hoy a las 18:00.",
      ),
    ];

    await Promise.all([
      orch.handleInboundCallEnded({
        phoneSessionId: "phone-337-dup-a",
        callerNumber: REPAIR_SHOP_NUMBER,
        events,
      }),
      orch.handleInboundCallEnded({
        phoneSessionId: "phone-337-dup-b",
        callerNumber: REPAIR_SHOP_NUMBER,
        events,
      }),
    ]);

    expect(orch.getErrand(errandId)?.state).toBe("confirmed");
    expect({
      closureCalls,
      ownerNotifications: chats.length,
    }).toEqual({
      closureCalls: 1,
      ownerNotifications: 1,
    });
    expect(vault.readNow()).toContain("- [x]");
  });
});

describe("Round 1 Review, Security & Crash-Reconciliation Regressions (S1-S18 + Bugbot #1-#4)", () => {
  test("S6 + Bugbot #3 + S11: callback corroboration takes nothing from tool arguments or a caller ID, never offers an errand in awaiting_owner_input, and keeps limits and other errands out of tool output", async () => {
    const chats: OwnerChatDeliveryInput[] = [];
    const offered = new Set<string>();
    const orch = new OutboundErrandOrchestrator({
      readCallBack: (call, id) => {
        for (const { venueName } of call.errands) offered.add(venueName);
        return ringsAbout("", "BK-4821")(call, id);
      },
      readSessionEvents: (id) =>
        id === "phone-real-cb" ? [makeTurnEvent("UserTurnFinal", "Ticket BK-4821")] : [],
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: new FakePhoneLineControl(),
      deliverOwnerChat: async (input) => {
        chats.push(input);
        return deliveredChat();
      },
      now: () => new Date("2026-12-19T11:00:00.000Z"),
    });
    cleanups.push(() => orch.close());

    // 1. Errand in awaiting_venue_callback with private terms that nobody hears of before a match!
    orch.store.createErrand({
      errandId: "errand_sec_cb",
      originatingSessionId: "owner-1",
      venueName: "Taller Ciclos Norte",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Replace rear brake pads on Bex's commuter bike (ticket BK-4821)",
      state: "awaiting_venue_callback",
      pendingQuestion: "Awaiting quote from Taller Ciclos Norte for Bex's bike at Calle Privada 99",
      brief: {
        goal: "Replace rear brake pads on Rebecca's commuter bike (ticket BK-4821)",
        venueName: "Taller Ciclos Norte",
        phoneNumber: REPAIR_SHOP_NUMBER,
        targetLanguage: "es-ES",
        personaId: "marta-public",
        personaDisplayName: "Marta Serrano",
        orderOrDetails: "Rear brake pads replacement, invoice to Calle Privada 99",
        venueAddress: "Calle Privada 99, Madrid",
        officialBusiness: false,
        clientNameForExternalParty: "Rebecca Clair",
      },
      policy: {
        maxBudgetEur: 85,
        maxFeeEur: 12,
        approvedSubstitutions: ["organic ceramic pads"],
      },
      createdAt: "2026-12-19T09:00:00.000Z",
    });

    // 2. Errand in awaiting_owner_input on ALT_VENUE_NUMBER -> MUST NEVER be matched as callback!
    orch.store.createErrand({
      errandId: "errand_owner_input_only",
      originatingSessionId: "owner-1",
      venueName: "Farmacia Central",
      normalizedPhone: ALT_VENUE_NUMBER,
      goal: "Confirm generic medication substitution",
      state: "awaiting_owner_input",
      pendingQuestion: "Approve generic medication?",
      createdAt: "2026-12-19T09:05:00.000Z",
    });

    // awaiting_owner_input errand is NOT offered as a number-matched callback candidate!
    const ownerInputHint = orch.matchInboundCallbackContext({
      callerNumber: ALT_VENUE_NUMBER,
      phoneSessionId: "phone-owner-input-probe",
      locale: "es-ES",
    });
    expect(ownerInputHint?.matchMode).toBe("no_number_match");
    expect(ownerInputHint?.candidateErrandIds).toEqual(["errand_sec_cb"]);

    // Even if caller calls from ALT_VENUE_NUMBER and talks about Farmacia Central + generic medication,
    // handleInboundCallEnded MUST NOT touch the awaiting_owner_input errand!
    const ownerInputEnded = await orch.handleInboundCallEnded({
      phoneSessionId: "phone-owner-input-probe",
      callerNumber: ALT_VENUE_NUMBER,
      events: [
        makeTurnEvent(
          "UserTurnFinal",
          "Hola, llamo de Farmacia Central sobre la sustitución de medicamento genérico. Confirmado.",
        ),
      ],
    });
    expect(ownerInputEnded).toBeUndefined();
    expect([...offered]).toEqual(["Taller Ciclos Norte"]);
    expect(orch.getErrand("errand_owner_input_only")?.state).toBe("awaiting_owner_input");

    // Spoofed caller ID matching REPAIR_SHOP_NUMBER -> test weak/spoofed attempts on tool AND call end!
    orch.matchInboundCallbackContext({
      callerNumber: REPAIR_SHOP_NUMBER,
      phoneSessionId: "phone-spoof-1",
      locale: "es-ES",
    });
    const tool = orch.bindPendingCallbackTool({
      sessionId: "phone-spoof-1",
      isCurrent: () => true,
    })!;

    // (a) Public shop name alone -> REJECTED!
    const nameOnly = await tool.invoke(
      matchPendingCallbackToolName,
      { venueName: "Taller Ciclos Norte" },
      { toolCallId: "spoof-name" },
    );
    expect(nameOnly).toMatchObject({
      kind: "untrusted",
      data: { matched: false, matchStatus: "insufficient_corroboration" },
    });
    expect(JSON.stringify(nameOnly)).not.toContain("85");
    expect(JSON.stringify(nameOnly)).not.toContain("BK-4821");

    // (b) Generic callback framing -> REJECTED!
    const genericOnly = await tool.invoke(
      matchPendingCallbackToolName,
      { venueName: "Taller Ciclos Norte", topic: "calling back about quote" },
      { toolCallId: "spoof-generic" },
    );
    expect(genericOnly).toMatchObject({
      kind: "untrusted",
      data: { matched: false, matchStatus: "insufficient_corroboration" },
    });

    // (c) Weak 3-char reference substring guesses ("rep", "bik", "the", "car") -> REJECTED!
    for (const weakRef of ["rep", "bik", "the", "car", "pad"]) {
      const weakRes = await tool.invoke(
        matchPendingCallbackToolName,
        { reference: weakRef },
        { toolCallId: `weak-${weakRef}` },
      );
      expect(weakRes).toMatchObject({
        kind: "untrusted",
        data: { matched: false, matchStatus: "insufficient_corroboration" },
      });
    }

    // (d) Call end with spoofed caller ID + generic "calling back from Taller Ciclos Norte" -> REJECTED!
    const spoofEnded = await orch.handleInboundCallEnded({
      phoneSessionId: "phone-spoof-1",
      callerNumber: REPAIR_SHOP_NUMBER,
      events: [
        makeTurnEvent(
          "UserTurnFinal",
          "Hola, llamo de Taller Ciclos Norte devolviendo la llamada, ya está confirmado todo por 20 €.",
        ),
      ],
    });
    expect(spoofEnded).toBeUndefined();
    expect(orch.getErrand("errand_sec_cb")?.state).toBe("awaiting_venue_callback");
    expect(chats).toHaveLength(0);

    expect(
      await orch.handleInboundCallEnded({
        phoneSessionId: "wrong-job",
        events: [
          makeTurnEvent(
            "UserTurnFinal",
            "The ticket number is BK-9999. Bike brake pads pickup confirmed at 16:30 for 40 euros.",
          ),
        ],
      }),
    ).toBeUndefined();
    // (e) Exact stored ticket code BK-4821 corroborates cleanly, AND the payload has this errand only, without the owner's limits!
    orch.matchInboundCallbackContext({
      callerNumber: REPAIR_SHOP_NUMBER,
      phoneSessionId: "phone-real-cb",
      locale: "es-ES",
    });
    const realTool = orch.bindPendingCallbackTool({
      sessionId: "phone-real-cb",
      isCurrent: () => true,
    })!;
    const corroborated = await realTool.invoke(
      matchPendingCallbackToolName,
      { reference: "BK-4821" },
      { toolCallId: "real-ref" },
    );
    expect(corroborated).toMatchObject({
      kind: "untrusted",
      source: "callback_match",
      data: {
        matched: true,
        matchStatus: "corroborated",
      },
    });
    const payloadJson = JSON.stringify(corroborated);
    for (const known of ["Rebecca's commuter bike", "invoice to Calle Privada 99"])
      expect(payloadJson).toContain(known);
    for (const forbidden of [
      "maxBudgetEur",
      "maxFeeEur",
      "approvedSubstitutions",
      "organic ceramic pads",
      "85",
      "Bex",
      "errand_sec_cb",
      "Farmacia Central",
      "errand_owner_input_only",
    ]) {
      expect(payloadJson).not.toContain(forbidden);
    }
  });

  test("S1: periodic scheduler timer and cellular-idle transition automatically run due scheduled retries", async () => {
    using timers = stoppedClock();
    const control = new FakePhoneLineControl();
    let now = new Date("2026-12-21T09:10:00.000Z"); // Monday 09:10 UTC
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      schedulerIntervalMs: 25,
      now: () => now,
    });
    cleanups.push(() => orch.close());

    // Seed a due scheduled retry -> periodic timer fires automatically without manual processScheduledWork()!
    orch.store.createErrand({
      errandId: "errand_timer_due",
      originatingSessionId: "owner-1",
      venueName: "Taller Timer",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Check tire stock",
      state: "scheduled_retry",
      nextRetryAt: "2026-12-21T09:00:00.000Z",
      createdAt: "2026-12-21T08:00:00.000Z",
    });

    await timers.pass(80);
    expect(control.placeCalls).toEqual([REPAIR_SHOP_NUMBER]);
    expect(orch.getErrand("errand_timer_due")?.state).toBe("dialing");
    orch.close();

    // Now test cellular-idle trigger with periodic timer disabled (schedulerIntervalMs: 0)!
    const control2 = new FakePhoneLineControl();
    control2.inProgress = true;
    const orch2 = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control2,
      schedulerIntervalMs: 0,
      now: () => now,
    });
    cleanups.push(() => orch2.close());

    orch2.store.createErrand({
      errandId: "errand_idle_trigger",
      originatingSessionId: "owner-1",
      venueName: "Taller Idle",
      normalizedPhone: ALT_VENUE_NUMBER,
      goal: "Check rim stock",
      state: "scheduled_retry",
      nextRetryAt: "2026-12-21T09:00:00.000Z",
      createdAt: "2026-12-21T08:00:00.000Z",
    });

    // Cellular transition from active -> idle triggers scheduled work immediately!
    control2.emitCallState("idle", "active", "inbound", UNRELATED_CALLER_NUMBER);
    await timers.pass(30);
    expect(control2.placeCalls).toEqual([ALT_VENUE_NUMBER]);
    expect(orch2.getErrand("errand_idle_trigger")?.state).toBe("dialing");
  });

  test("S2: untargeted recordOwnerChatReply NEVER cancels or redials disconnected awaiting_owner_input errands", async () => {
    const control = new FakePhoneLineControl();
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      schedulerIntervalMs: 0,
      now: () => new Date("2026-12-19T11:00:00.000Z"),
    });
    cleanups.push(() => orch.close());

    orch.store.createErrand({
      errandId: "errand_disconnected_1",
      originatingSessionId: "owner-1",
      venueName: "Taller Norte",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Approve brake upgrade",
      state: "awaiting_owner_input",
      pendingQuestion: "Approve 95 EUR?",
      createdAt: "2026-12-19T10:00:00.000Z",
    });

    // Unrelated chat/TaskSteer turns ("cancel my calendar reminder", "yes go ahead") MUST return false
    // and leave the disconnected errand completely untouched!
    expect(orch.recordOwnerChatReply("owner-1", "Cancel my gym reminder for tonight")).toBe(false);
    expect(orch.recordOwnerChatReply("owner-1", "Yes, go ahead with the PR")).toBe(false);
    await Bun.sleep(20);
    expect(orch.getErrand("errand_disconnected_1")?.state).toBe("awaiting_owner_input");
    expect(control.placeCalls).toEqual([]);
  });

  test("S7: scrubs passphrase and card from recordOwnerChatReply and answerDecisionCard BEFORE SQLite persist and live injection", async () => {
    const control = new FakePhoneLineControl();
    const liveInjections: Array<{ phoneSessionId: string; brief: string }> = [];
    const PASSPHRASE = "velvet-thunder-99";
    const TEST_CARD = "4111 1111 1111 1111";

    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      deliverOwnerChat: async () => deliveredChat({ sessionId: "owner-1" }),
      injectLiveCallContext: (item) => {
        liveInjections.push({ phoneSessionId: item.phoneSessionId, brief: item.brief });
      },
      asyncScrubber: async (text) => text.replaceAll(PASSPHRASE, REDACTED_PASSPHRASE_MARKER),
      schedulerIntervalMs: 0,
      now: () => new Date("2026-12-19T10:00:00.000Z"),
    });
    cleanups.push(() => orch.close());

    const dialed = await orch.executeOutboundErrand("owner-1", {
      goal: "Order bike brake repair",
      venueName: "Taller Norte",
      phoneNumber: REPAIR_SHOP_NUMBER,
      policy: { maxBudgetEur: 50 },
    });
    if (dialed.status !== "dialing") throw new Error("Expected dialing");
    orch.claimPendingOutboundCall({
      phoneSessionId: "phone-scrub-live",
      dialedNumber: REPAIR_SHOP_NUMBER,
      callDirection: "outbound",
    });

    await orch.handleOwnerEscalation({
      escalationId: "esc-scrub-1",
      sessionId: "phone-scrub-live",
      summary: "Shop quoted 95 €.",
      question: "Approve 95 €?",
      urgency: "normal",
      createdAt: "2026-12-19T10:01:00.000Z",
    });
    const card1 = orch.store.getPendingDecisionCardForErrand(dialed.errandId)!;

    // 1. Mid-call recordOwnerChatReply with passphrase + card + nickname "Bex".
    const handled = orch.recordOwnerChatReply(
      "owner-1",
      `Yes approve 95 EUR for Bex, passphrase ${PASSPHRASE}, card ${TEST_CARD}`,
      { decisionCardId: card1.cardId },
    );
    expect(handled).toBe(true);
    await orch.flushPendingOwnerReplies();

    const storedCard1 = orch.store.getDecisionCard(card1.cardId)!;
    const storedErrand1 = orch.getErrand(dialed.errandId)!;
    expect(liveInjections).toHaveLength(1);
    for (const surface of [
      JSON.stringify(storedCard1),
      JSON.stringify(storedErrand1),
      liveInjections[0]!.brief,
    ]) {
      expect(surface).not.toContain(PASSPHRASE);
      expect(surface).not.toContain("4111 1111");
    }
    expect(liveInjections[0]!.brief).not.toMatch(/\bBex\b/iu);

    // 2. answerDecisionCard with passphrase + card in freeTextReply.
    const card2 = orch.store.createDecisionCard({
      errandId: dialed.errandId,
      sessionId: "owner-1",
      title: "Second decision",
      question: "Approve extra bleed?",
      lockScreenPrompt: "Decision needed",
      urgency: "normal",
      options: [{ id: "other", label: "Reply", kind: "other" }],
      allowFreeText: true,
      createdAt: "2026-12-19T10:02:00.000Z",
    });
    let current = true;
    const revokedReply = orch.answerDecisionCard(
      {
        cardId: card2.cardId,
        revision: card2.revision,
        singleUseNonce: card2.singleUseNonce,
        clientRequestId: "revoked",
        freeTextReply: "Not authorized",
      },
      () => current,
    );
    current = false;
    expect((await revokedReply).status).toBe("invalid");
    expect(orch.store.getDecisionCard(card2.cardId)?.state).toBe("pending");
    expect(liveInjections).toHaveLength(1);
    const ansRes = await orch.answerDecisionCard({
      cardId: card2.cardId,
      revision: card2.revision,
      clientRequestId: "req-scrub-2",
      freeTextReply: `Approve bleed, passphrase ${PASSPHRASE}, card ${TEST_CARD}`,
    });
    expect(ansRes.status).toBe("accepted");
    const storedCard2 = orch.store.getDecisionCard(card2.cardId)!;
    const storedErrand2 = orch.getErrand(dialed.errandId)!;
    expect(liveInjections).toHaveLength(2);
    for (const surface of [
      JSON.stringify(storedCard2),
      JSON.stringify(storedErrand2),
      liveInjections[1]!.brief,
    ]) {
      expect(surface).not.toContain(PASSPHRASE);
      expect(surface).not.toContain("4111 1111");
    }
  });

  test("S8 + Bugbot #4: crash reconciliation recovers BOTH pre-delivery and post-delivery crashes with ZERO duplicates, and quarantines commitment_commit", async () => {
    const dbDir = makeTempDir("overseer-s8-reconcile-");
    const dbPath = join(dbDir, "ledger.sqlite");
    const vault = await createIsolatedVault("# Now\n\n## Waiting\n- Manual keep\n");
    const deliveredTurnIds = new Set<string>();
    const persistedChatMessages: OwnerChatDeliveryInput[] = [];

    const dedupingDeliverChat = async (
      input: OwnerChatDeliveryInput,
    ): Promise<OwnerChatDeliveryResult> => {
      // Mirrors real ControlService.deliverOwnerChatMessage `turnId` dedupe in SQLite!
      if (!input.turnId || !deliveredTurnIds.has(input.turnId)) {
        if (input.turnId) deliveredTurnIds.add(input.turnId);
        persistedChatMessages.push(input);
      }
      return deliveredChat({ sessionId: input.sessionId ?? "owner-1" });
    };

    const callbackEvents: EventEnvelope[] = [
      makeTurnEvent(
        "UserTurnFinal",
        "Hola, llamo de Taller Ciclos Norte por la bicicleta y los frenos. Son 52,50 euros y estará lista hoy a las 18:00, confirmado.",
      ),
    ];

    // --- Case A: Crash AFTER recordAttempt + claimEffect and BEFORE side effect runs ---
    const ledgerA1 = new Ledger(dbPath);
    ledgerA1.phoneErrands.createErrand({
      errandId: "errand_crash_before_fx",
      originatingSessionId: "owner-1",
      venueName: "Taller Ciclos Norte",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Bike brake repair quote",
      state: "confirmed",
      nowFollowupId: "errand_crash_before_fx",
      createdAt: "2026-12-19T09:00:00.000Z",
    });
    await vault.writer.upsertFollowup({
      section: "Waiting",
      entry: "Taller Ciclos Norte · awaiting quote",
      caller: "Taller Ciclos Norte",
      phoneNumber: REPAIR_SHOP_NUMBER,
      trackingId: "errand_crash_before_fx",
    });
    // Simulate mid-wrap-up crash: attempt recorded (wrapup_completed = 0) + effects claimed, BEFORE delivery!
    ledgerA1.phoneErrands.recordAttemptIfAbsent({
      errandId: "errand_crash_before_fx",
      direction: "inbound",
      phoneSessionId: "phone-cb-crash-a",
      startedAt: "2026-12-19T11:00:00.000Z",
      connected: true,
    });
    const suffixA = "callback:errand_crash_before_fx:phone-cb-crash-a";
    ledgerA1.phoneErrands.claimEffect(
      `now_followup_close:${suffixA}`,
      "errand_crash_before_fx",
      "now_followup_close",
      "h1",
    );
    ledgerA1.phoneErrands.claimEffect(
      `owner_chat_notify:${suffixA}`,
      "errand_crash_before_fx",
      "owner_chat_notify",
      "h2",
    );
    ledgerA1.close();

    // Restart -> recoverOnStartup makes stale idempotent effects reclaimable -> replay completes BOTH once!
    const ledgerA2 = new Ledger(dbPath);
    const orchA2 = new OutboundErrandOrchestrator({
      judgeCallback: reviewUpdate,
      store: ledgerA2.phoneErrands,
      getPhoneLineSettings: () => makeSettings(),
      nowFollowup: () => vault.writer,
      deliverOwnerChat: dedupingDeliverChat,
      schedulerIntervalMs: 0,
      now: () => new Date("2026-12-19T11:05:00.000Z"),
    });
    const replayA = await orchA2.handleInboundCallEnded({
      phoneSessionId: "phone-cb-crash-a",
      callerNumber: REPAIR_SHOP_NUMBER,
      events: callbackEvents,
    });
    expect(replayA).toBeDefined();
    expect(replayA!.nowFollowupClosed).toBe(true);
    expect(replayA!.ownerChatPosted).toBe(true);
    expect(persistedChatMessages).toHaveLength(1);
    expect(vault.readNow()).toContain("- [x]");
    expect(ledgerA2.phoneErrands.hasCompletedWrapupForPhoneSession("phone-cb-crash-a")).toBe(true);
    // Second replay is now short-circuited!
    expect(
      await orchA2.handleInboundCallEnded({
        phoneSessionId: "phone-cb-crash-a",
        callerNumber: REPAIR_SHOP_NUMBER,
        events: callbackEvents,
      }),
    ).toBeUndefined();
    expect(persistedChatMessages).toHaveLength(1);
    orchA2.close();
    ledgerA2.close();

    // --- Case B: Crash AFTER side effects ALREADY ran (Now.md closed + owner chat persisted) and BEFORE completeEffect ---
    const ledgerB1 = new Ledger(dbPath);
    ledgerB1.phoneErrands.createErrand({
      errandId: "errand_crash_after_fx",
      originatingSessionId: "owner-1",
      venueName: "Taller Ciclos Norte",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Bike brake repair quote",
      state: "confirmed",
      nowFollowupId: "errand_crash_after_fx",
      createdAt: "2026-12-19T09:00:00.000Z",
    });
    await vault.writer.upsertFollowup({
      section: "Waiting",
      entry: "Taller Ciclos Norte · second quote",
      caller: "Taller Ciclos Norte",
      phoneNumber: REPAIR_SHOP_NUMBER,
      trackingId: "errand_crash_after_fx",
    });
    // Side effects ALREADY ran before process died (Now.md closed + owner chat persisted with turnId),
    // yet completeEffect & markAttemptWrapupCompleted never ran!
    await vault.writer.resolveFollowup({
      trackingId: "errand_crash_after_fx",
      resolutionNote: "52,50 euros",
      targetMode: "check_off",
    });
    const nowBeforeReplayB = vault.readNow();
    await dedupingDeliverChat({
      sessionId: "owner-1",
      text: "Callback update — Taller Ciclos Norte (Information received)",
      turnId: "errand-callback:errand_crash_after_fx:phone-cb-crash-b",
    });
    expect(persistedChatMessages).toHaveLength(2);
    ledgerB1.phoneErrands.recordAttemptIfAbsent({
      errandId: "errand_crash_after_fx",
      direction: "inbound",
      phoneSessionId: "phone-cb-crash-b",
      startedAt: "2026-12-19T11:10:00.000Z",
      connected: true,
    });
    const suffixB = "callback:errand_crash_after_fx:phone-cb-crash-b";
    ledgerB1.phoneErrands.claimEffect(
      `now_followup_close:${suffixB}`,
      "errand_crash_after_fx",
      "now_followup_close",
      "h1",
    );
    ledgerB1.phoneErrands.claimEffect(
      `owner_chat_notify:${suffixB}`,
      "errand_crash_after_fx",
      "owner_chat_notify",
      "h2",
    );
    ledgerB1.close();

    // Restart -> replay reconciles cleanly with ZERO duplicate chat messages, Now.md edits, or inbox items!
    const ledgerB2 = new Ledger(dbPath);
    cleanups.push(() => ledgerB2.close());
    const orchB2 = new OutboundErrandOrchestrator({
      judgeCallback: reviewUpdate,
      store: ledgerB2.phoneErrands,
      getPhoneLineSettings: () => makeSettings(),
      nowFollowup: () => vault.writer,
      deliverOwnerChat: dedupingDeliverChat,
      schedulerIntervalMs: 0,
      now: () => new Date("2026-12-19T11:15:00.000Z"),
    });
    cleanups.push(() => orchB2.close());

    await orchB2.handleInboundCallEnded({
      phoneSessionId: "phone-cb-crash-b",
      callerNumber: REPAIR_SHOP_NUMBER,
      events: callbackEvents,
    });
    expect(persistedChatMessages).toHaveLength(2); // ZERO duplicate owner chat!
    expect(vault.readNow()).toBe(nowBeforeReplayB); // ZERO duplicate Now.md edits!
    expect(
      ledgerB2.phoneErrands
        .listInboxItems({ includeExpired: true })
        .filter((i) => i.errandId === "errand_crash_after_fx"),
    ).toHaveLength(1);
    expect(ledgerB2.phoneErrands.hasCompletedWrapupForPhoneSession("phone-cb-crash-b")).toBe(true);
  });

  test("S9: wrapPhoneCalendarBinding deduplicates pa_calendar_create_event via calendar_upsert and persists calendarEventId", async () => {
    const control = new FakePhoneLineControl();
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      schedulerIntervalMs: 0,
      now: () => new Date("2026-12-19T11:00:00.000Z"),
    });
    cleanups.push(() => orch.close());

    const dialed = await orch.executeOutboundErrand("owner-1", {
      goal: "Book dinner table",
      venueName: "Restaurante Sol",
      phoneNumber: REPAIR_SHOP_NUMBER,
    });
    if (dialed.status !== "dialing") throw new Error("Expected dialing");
    orch.claimPendingOutboundCall({
      phoneSessionId: "phone-cal-1",
      dialedNumber: REPAIR_SHOP_NUMBER,
      callDirection: "outbound",
    });

    let googlePostCount = 0;
    const rawCalendarBinding = {
      tools: [],
      invoke: async (name: string) => {
        if (name === paCalendarCreateEventToolName) {
          googlePostCount += 1;
          return {
            kind: "untrusted" as const,
            source: "pa_calendar",
            data: { eventId: `gcal-evt-${googlePostCount}`, calendarName: "PA Calendar" },
          };
        }
        return { kind: "denied" as const, reason: "unknown" };
      },
    };

    const wrapped = orch.wrapPhoneCalendarBinding("phone-cal-1", rawCalendarBinding);
    const first = await wrapped.invoke(
      paCalendarCreateEventToolName,
      { summary: "Dinner at Restaurante Sol", start: "2026-12-19T20:30:00+01:00" },
      { toolCallId: "cal-1" },
    );
    const replay = await wrapped.invoke(
      paCalendarCreateEventToolName,
      { summary: "Dinner at Restaurante Sol", start: "2026-12-19T20:30:00+01:00" },
      { toolCallId: "cal-2" },
    );

    expect(googlePostCount).toBe(1);
    expect(first).toMatchObject({ kind: "untrusted", data: { eventId: "gcal-evt-1" } });
    expect(replay).toMatchObject({
      kind: "untrusted",
      data: { eventId: "gcal-evt-1", deduplicated: true },
    });
    expect(orch.getErrand(dialed.errandId)?.calendarEventId).toBe("gcal-evt-1");
  });

  test("S10: concurrent handleInboundCallEnded hooks race synchronously and process the callback exactly once", async () => {
    const chats: OwnerChatDeliveryInput[] = [];
    const orch = new OutboundErrandOrchestrator({
      readCallBack: ringsAbout(),
      judgeCallback: reviewUpdate,
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: new FakePhoneLineControl(),
      deliverOwnerChat: async (input) => {
        await Bun.sleep(15);
        chats.push(input);
        return deliveredChat();
      },
      schedulerIntervalMs: 0,
      now: () => new Date("2026-12-19T11:00:00.000Z"),
    });
    cleanups.push(() => orch.close());

    orch.store.createErrand({
      errandId: "errand_race_1",
      originatingSessionId: "owner-1",
      venueName: "Taller Ciclos Norte",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Bike brake repair quote",
      state: "awaiting_venue_callback",
      createdAt: "2026-12-19T09:00:00.000Z",
    });

    const events = [
      makeTurnEvent(
        "UserTurnFinal",
        "Hola, de Taller Ciclos Norte sobre los frenos de la bicicleta: 52,50 € confirmado hoy a las 18:00.",
      ),
    ];

    const [r1, r2] = await Promise.all([
      orch.handleInboundCallEnded({
        phoneSessionId: "phone-race-1",
        callerNumber: REPAIR_SHOP_NUMBER,
        events,
      }),
      orch.handleInboundCallEnded({
        phoneSessionId: "phone-race-1",
        callerNumber: REPAIR_SHOP_NUMBER,
        events,
      }),
    ]);

    expect([r1, r2].filter(Boolean)).toHaveLength(1);
    expect(chats).toHaveLength(1);
    expect(orch.store.listAttempts("errand_race_1")).toHaveLength(1);
  });

  test("S12 + S13: busy line defers missed-callback watchdog cleanly and transitions alternate-venue switch to scheduled_retry with cleared completion fields", async () => {
    const control = new FakePhoneLineControl();
    const now = new Date("2026-12-19T14:00:00.000Z");
    const orch = new OutboundErrandOrchestrator({
      judgeErrand: async ({ turns }) => ({
        verdict: "declined",
        evidence: turns.findLastIndex((t) => t.speaker === "venue"),
      }),
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      schedulerIntervalMs: 0,
      now: () => now,
    });
    cleanups.push(() => orch.close());

    // S12: Overdue callback while cellular line is busy -> defers cleanly instead of escalating to uncertain!
    control.inProgress = true;
    orch.store.createErrand({
      errandId: "errand_busy_watchdog",
      originatingSessionId: "owner-1",
      venueName: "Taller Norte",
      normalizedPhone: REPAIR_SHOP_NUMBER,
      goal: "Brake quote",
      state: "awaiting_venue_callback",
      callbackExpectedUntil: "2026-12-19T12:00:00.000Z",
      retryCount: 0,
      policy: { maxRetryAttempts: 2 },
      createdAt: "2026-12-19T10:00:00.000Z",
    });
    const busyTick = await orch.processScheduledWork(now);
    expect(busyTick.escalatedErrandIds).toEqual([]);
    expect(busyTick.rescheduledErrandIds).toEqual(["errand_busy_watchdog"]);
    expect(orch.getErrand("errand_busy_watchdog")?.state).toBe("awaiting_venue_callback");

    // S13: Primary declines while cellular line is still busy/tearing down -> alternate venue schedules
    // as scheduled_retry (NOT left as declined!) with completedAt: null and outcomeClassification: null!
    control.inProgress = false;
    const dialed = await orch.executeOutboundErrand("owner-1", {
      goal: "Book dinner table",
      venueName: "Restaurante A",
      phoneNumber: REPAIR_SHOP_NUMBER,
      policy: {
        allowAlternateVenues: true,
        alternateVenues: [
          { venueName: "Restaurante B", phoneNumber: ALT_VENUE_NUMBER, priority: 1 },
        ],
      },
    });
    if (dialed.status !== "dialing") throw new Error("Expected dialing");
    orch.claimPendingOutboundCall({
      phoneSessionId: "phone-alt-busy",
      dialedNumber: REPAIR_SHOP_NUMBER,
      callDirection: "outbound",
    });
    // Cellular line still tearing down while wrap-up runs.
    control.inProgress = true;
    const wrap = await orch.handlePhoneCallEnded({
      phoneSessionId: "phone-alt-busy",
      connected: true,
      events: [makeTurnEvent("UserTurnFinal", "Lo siento, estamos cerrados hoy.")],
    });
    expect(wrap?.scheduledRetryAt).toBeTruthy();
    const afterAlt = orch.getErrand(dialed.errandId)!;
    expect(afterAlt.venueName).toBe("Restaurante B");
    expect(afterAlt.normalizedPhone).toBe(ALT_VENUE_NUMBER);
    expect(afterAlt.state).toBe("scheduled_retry");
    expect(afterAlt.completedAt).toBeNull();
    expect(afterAlt.outcomeClassification).toBeNull();
  });

  test("S14: carrier voicemail on owner_callback keeps parent errand in awaiting_owner_input without resuming", async () => {
    const control = new FakePhoneLineControl();
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      deliverOwnerChat: async () =>
        deliveredChat({ delivered: false, persisted: false, liveClients: 0 }),
      schedulerIntervalMs: 0,
      now: () => new Date("2026-12-19T10:00:00.000Z"),
    });
    cleanups.push(() => orch.close());

    const dialed = await orch.executeOutboundErrand("owner-1", {
      goal: "Book dinner table",
      venueName: "Restaurante Sol",
      phoneNumber: REPAIR_SHOP_NUMBER,
    });
    if (dialed.status !== "dialing") throw new Error("Expected dialing");
    orch.claimPendingOutboundCall({
      phoneSessionId: "phone-venue-vm",
      dialedNumber: REPAIR_SHOP_NUMBER,
      callDirection: "outbound",
    });
    control.inProgress = true;

    await orch.handleOwnerEscalation({
      escalationId: "esc-vm-1",
      sessionId: "phone-venue-vm",
      summary: "Only 21:30 available.",
      question: "Is 21:30 okay?",
      urgency: "high",
      createdAt: "2026-12-19T10:01:00.000Z",
    });

    control.inProgress = false;
    await orch.handlePhoneCallEnded({
      phoneSessionId: "phone-venue-vm",
      connected: true,
      events: [makeTurnEvent("UserTurnFinal", "Solo tenemos mesa a las 21:30.")],
    });
    await Bun.sleep(15);

    orch.claimPendingOutboundCall({
      phoneSessionId: "phone-owner-vm-1",
      dialedNumber: OWNER_SYNTHETIC_NUMBER,
      callDirection: "outbound",
    });

    // Carrier voicemail answers the owner callback!
    await orch.handlePhoneCallEnded({
      phoneSessionId: "phone-owner-vm-1",
      connected: true,
      events: [
        makeTurnEvent(
          "UserTurnFinal",
          "El teléfono móvil al que llama no está disponible en este momento. Deje su mensaje tras la señal.",
        ),
      ],
    });

    // Parent errand stays awaiting_owner_input, decision card stays pending, and venue is NOT redialed!
    expect(orch.getErrand(dialed.errandId)?.state).toBe("awaiting_owner_input");
    expect(orch.store.getPendingDecisionCardForErrand(dialed.errandId)?.state).toBe("pending");
    expect(control.placeCalls).toEqual([REPAIR_SHOP_NUMBER, OWNER_SYNTHETIC_NUMBER]);
  });

  test("S16: tracks deliveredChatSessionId so replies from a fallback live owner session inject cleanly", async () => {
    const control = new FakePhoneLineControl();
    const liveInjections: Array<{ phoneSessionId: string; brief: string }> = [];
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      // Originating session was "owner-origin", but deliverOwnerChat routed to fallback "owner-fallback-live"!
      deliverOwnerChat: async () => deliveredChat({ sessionId: "owner-fallback-live" }),
      injectLiveCallContext: (item) => {
        liveInjections.push({ phoneSessionId: item.phoneSessionId, brief: item.brief });
      },
      schedulerIntervalMs: 0,
      now: () => new Date("2026-12-19T10:00:00.000Z"),
    });
    cleanups.push(() => orch.close());

    const dialed = await orch.executeOutboundErrand("owner-origin", {
      goal: "Order brake repair",
      venueName: "Taller Norte",
      phoneNumber: REPAIR_SHOP_NUMBER,
      policy: { maxBudgetEur: 50 },
    });
    if (dialed.status !== "dialing") throw new Error("Expected dialing");
    orch.claimPendingOutboundCall({
      phoneSessionId: "phone-fallback-session",
      dialedNumber: REPAIR_SHOP_NUMBER,
      callDirection: "outbound",
    });

    await orch.handleOwnerEscalation({
      escalationId: "esc-fallback-1",
      sessionId: "phone-fallback-session",
      summary: "Quote is 80 €.",
      question: "Approve 80 €?",
      urgency: "normal",
      createdAt: "2026-12-19T10:01:00.000Z",
    });

    // Decision card updated to track the fallback delivered session!
    const card = orch.store.getPendingDecisionCardForErrand(dialed.errandId)!;
    expect(card.sessionId).toBe("owner-fallback-live");

    // Bex replies from "owner-fallback-live" -> injects into the live venue call cleanly!
    expect(
      orch.recordOwnerChatReply("owner-fallback-live", "Yes, approve 80 EUR", {
        decisionCardId: card.cardId,
      }),
    ).toBe(true);
    await orch.flushPendingOwnerReplies();
    expect(liveInjections).toHaveLength(1);
    expect(liveInjections[0]!.phoneSessionId).toBe("phone-fallback-session");
    expect(liveInjections[0]!.brief).toContain("approve 80 EUR");
  });
});

const reviewAgreed: ErrandJudge = async () => ({
  verdict: "agreed",
  evidence: 2,
  commitment: "made",
  stated: { date: 1, etaOrTime: 2 },
});

async function reviewUpdate({
  turns,
  prices,
}: Parameters<import("@overseer/provider-openai").ErrandJudge>[0]) {
  return {
    verdict: "answered" as const,
    evidence: turns.findIndex((t) => t.speaker === "venue"),
    price: prices?.at(-1),
  };
}

type Answers = Partial<Record<string, readonly [string, number, Record<string, number>?]>>;
function recordedReview(answers: Answers, asked = new Map<string, string[]>()) {
  return createErrandJudge({
    apiKey: "fixture",
    fetch: (async (_, request) => {
      const { questions } = JSON.parse(String(request?.body)) as {
        questions: { name: string; choices: { value: string }[] }[];
      };
      return Response.json({
        answers: questions.map(({ name, choices }) => {
          const values = choices.map(({ value }) => value);
          asked.set(name, values);
          const [choice, confidence, split] = answers[name] ?? ["none", 1];
          return {
            choice,
            confidence,
            probabilities: Object.entries(split ?? {}).map(([value, probability]) => ({
              value,
              probability,
            })),
          };
        }),
      });
    }) as typeof fetch,
  });
}

function callbackFixture(
  requested: ("price" | "etaOrTime" | "confirmationReference" | "date" | "partNumber")[],
  lines: Record<string, string>,
  judgeCallback: ErrandJudge,
  options: Partial<OutboundErrandOrchestratorOptions> = {},
  action: "information" | "transaction" = "information",
) {
  const chats: OwnerChatDeliveryInput[] = [];
  let offline = false;
  const orch = new OutboundErrandOrchestrator({
    now: () => new Date("2026-12-30T13:22:00Z"),
    readSessionEvents: (id) => [makeTurnEvent("UserTurnFinal", lines[id]!)],
    judgeCallback,
    readCallBack: async () => 1,
    readBooking: async () => ({ appointment: "none" }),
    getPhoneLineSettings: () => makeSettings(),
    schedulerIntervalMs: 0,
    deliverOwnerChat: async (input) => {
      if (offline) throw new Error("Chat offline");
      chats.push(input);
      return deliveredChat();
    },
    ...options,
  });
  cleanups.push(() => orch.close());
  const job = {
    goal: "Ask about the repair",
    venueName: "Example Cycles",
    phoneNumber: "+442079460001",
  };
  orch.store.createErrand({
    errandId: "job",
    originatingSessionId: "owner",
    venueName: job.venueName,
    normalizedPhone: job.phoneNumber,
    goal: job.goal,
    state: "awaiting_venue_callback",
    brief: {
      ...job,
      targetLanguage: "en",
      personaId: "kate-public",
      personaDisplayName: "Kate",
      orderOrDetails: "Blue bike",
      clientNameForExternalParty: "Rebecca",
      mandate: { action, requested },
      officialBusiness: false,
    },
    createdAt: "2026-12-29T12:00:00.000Z",
  });
  async function ring(id: string, locale: "en" | "es-ES" | "it-IT" = "en") {
    const call = {
      phoneSessionId: id,
      callerNumber: null,
      assistant: locale === "es-ES" ? "Marta" : "Kate",
    };
    orch.matchInboundCallbackContext({ ...call, locale });
    return orch.handleInboundCallEnded(call);
  }
  return {
    orch,
    ring,
    chats,
    setOffline: (value: boolean) => {
      offline = value;
    },
  };
}
const reviewed = (language: string, outcome: string, other: Answers) =>
  recordedReview({
    outcome: [outcome, 1],
    evidence: ["turn_0", 1],
    commitment: ["none", 1],
    venue_language: [language, 1],
    ...other,
  });

describe("an answer belongs to its call", () => {
  const callbacks = [
    {
      language: "en",
      gone: "That time is gone, all I have is Friday.",
      cancelled: "We had to cancel your booking.",
      branch: "That reference has expired. Pick up at the Station branch instead.",
      partial: "It is ready at 17:30, I don't have a price yet.",
      part: "The new part number is AB-345.",
      correction: "It is not TK-402, it is TK-777. £45.",
      amount: "£45",
    },
    {
      language: "es-ES",
      gone: "Esa hora ya no está disponible, solo tengo el viernes.",
      cancelled: "Hemos tenido que cancelar su reserva.",
      branch: "Ese código ha caducado. Recójalo en la sucursal de la estación.",
      partial: "Lista a las 17:30, falta el precio.",
      part: "La nueva referencia de pieza es AB-345.",
      correction: "No es TK-402, es TK-777. 45 euros.",
      amount: "45 euros",
    },
    {
      language: "it-IT",
      gone: "Quell'orario non c'è più, ho solo venerdì.",
      cancelled: "Abbiamo dovuto annullare la prenotazione.",
      branch: "Il codice non vale più. Lo ritiri invece nella filiale della stazione.",
      partial: "Pronta alle 17:30, il prezzo non lo so ancora.",
      part: "Il nuovo modello è AB-345.",
      correction: "Non è TK-402, è TK-777. 45 euro.",
      amount: "45 euro",
    },
  ] as const;
  const prior = {
    date: "Thursday 31 December",
    etaOrTime: "17:00",
    confirmationReference: "TK-402",
    address: "Old branch",
    partNumber: "AA-123",
    price: "£55",
  };
  describe.each(callbacks)(
    "reports and saves the same terms in $language",
    ({ language, gone, cancelled, branch, partial, part, correction, amount }) => {
      test.each(["changed", "partial", "answered"] as const)(
        "a withdrawn appointment has no current slot (%s)",
        async (verdict) => {
          const { orch, ring, chats } = callbackFixture(
            ["date", "etaOrTime"],
            { one: gone },
            reviewed(language, verdict, {
              stated_date: ["withdrawn", 1],
              stated_etaOrTime: ["withdrawn", 1],
            }),
            {},
            verdict === "answered" ? "information" : "transaction",
          );
          orch.store.updateErrand("job", { acceptedTerms: prior });
          await ring("one", language);
          const terms = orch.getErrand("job")?.acceptedTerms;
          expect(orch.getErrand("job")?.state).not.toBe("confirmed");
          expect(terms?.date).toBeUndefined();
          expect(terms?.etaOrTime).toBeUndefined();
          expect(terms?.price).toBe(prior.price);
          expect(chats[0]?.text).toContain(gone);
          expect(chats[0]?.text).toContain(prior.price);
          expect(chats[0]?.text).not.toMatch(/Thursday|17:00/u);
        },
      );
      test("a cancelled booking leaves no live terms", async () => {
        const { orch, ring, chats } = callbackFixture(
          ["date", "etaOrTime"],
          { one: cancelled },
          reviewed(
            language,
            "declined",
            Object.fromEntries(
              Object.keys(prior).map((key) => ["stated_" + key, ["withdrawn", 1] as const]),
            ),
          ),
          {},
          "transaction",
        );
        orch.store.updateErrand("job", { acceptedTerms: prior });
        await ring("one", language);
        expect(orch.getErrand("job")?.acceptedTerms?.summary).toBeUndefined();
        expect(chats[0]?.text).toContain(cancelled);
        for (const value of Object.values(prior)) expect(chats[0]?.text).not.toContain(value);
      });
      test("a change of branch and a withdrawn code leave the price alone", async () => {
        const { orch, ring, chats } = callbackFixture(
          ["price"],
          { one: branch },
          reviewed(language, "answered", {
            stated_confirmationReference: ["withdrawn", 1],
            stated_address: ["turn_0", 1],
          }),
        );
        orch.store.updateErrand("job", { acceptedTerms: prior });
        await ring("one", language);
        const terms = orch.getErrand("job")?.acceptedTerms;
        expect(terms?.address).toBeUndefined();
        expect(terms?.summary).not.toContain(branch);
        expect(terms?.confirmationReference).toBeUndefined();
        expect(terms?.price).toBe(prior.price);
        expect(chats[0]?.text).toContain(branch);
        expect(chats[0]?.text).not.toMatch(/Old branch|TK-402/u);
      });
      test("a new part number replaces the old one even when it must be quoted", async () => {
        const { orch, ring, chats } = callbackFixture(
          ["partNumber"],
          { one: part },
          reviewed(language, "answered", { stated_partNumber: ["turn_0", 1] }),
        );
        orch.store.updateErrand("job", { acceptedTerms: prior });
        await ring("one", language);
        const terms = orch.getErrand("job")?.acceptedTerms;
        expect(terms?.partNumber).not.toBe(prior.partNumber);
        expect(terms?.summary).not.toContain(prior.partNumber);
        expect(terms?.confirmationReference).toBe(prior.confirmationReference);
        expect(chats[0]?.text).toContain("AB-345");
        expect(chats[0]?.text).not.toContain(prior.partNumber);
      });
      test("a partial answer goes through her own chat in the owner's language", async () => {
        const told: string[] = [];
        const { orch, ring, chats } = callbackFixture(
          ["price", "etaOrTime"],
          { one: partial },
          reviewed(language, "partial", { stated_etaOrTime: ["turn_0", 1] }),
          {
            ownerLocale: () => "es-ES",
            chatLocale: () => "en",
            ownPosts: {
              mayTell: () => true,
              tell: (_, key) => {
                told.push(key);
              },
            },
          },
        );
        await ring("one", language);
        expect(orch.getErrand("job")?.state).toBe("partial");
        expect(chats).toEqual([]);
        expect(told).toHaveLength(1);
        expect(orch.store.listInboxItems({ nowIso: "2026-12-30T13:22:00Z" })).toMatchObject([
          { priority: "normal", title: errandTexts("es-ES").title.calledBack("Example Cycles") },
        ]);
      });
      test.each([true, false])(
        "corrected codes survive even when prices stay in the notes (language known %s)",
        async (known) => {
          const { orch, ring, chats } = callbackFixture(
            ["price"],
            { one: correction },
            async (input) => {
              const answers: Answers = { quote: ["price_0", 1] };
              expect(input.codes).toContain("TK777");
              expect(input.codes).toContain("TK402");
              input.codes!.forEach((code, i) => {
                answers["code_" + i] = [code === "TK777" ? "yes" : "no", 1];
                answers["corrected_" + i] = [code === "TK402" ? "yes" : "no", 1];
              });
              return reviewed(known ? language : "unknown", "answered", answers)(input);
            },
          );
          orch.store.updateErrand("job", { acceptedTerms: prior });
          const result = await ring("one", language);
          expect(orch.getErrand("job")?.acceptedTerms).toMatchObject({
            confirmationReference: "TK-777",
            address: prior.address,
          });
          expect(result?.outcome.price).toBe(known && language !== "it-IT" ? amount : undefined);
          expect(result?.outcome.classification).toBe("confirmed");
          expect(chats[0]?.text).toContain(correction);
          expect(result?.outcome.unsureCodes).toContain("TK-402");
          expect(chats[0]?.text).toContain("TK-777");
          expect(result?.outcome.acceptedTermsSummary).not.toContain("TK-402");
        },
      );
    },
  );
  test.each([
    ["es-ES", 0.75, true],
    ["es-ES", 0.749, false],
    ["unknown", 1, false],
  ] as const)(
    "uses a spoken number reader only for a confident language (%s %d)",
    async (language, confidence, read) => {
      const one = "Example Cycles. Son veintidós euros.";
      const { orch, ring, chats } = callbackFixture(
        ["price"],
        { one },
        reviewed(language, "answered", {
          quote: ["price_0", 1],
          venue_language: [language, confidence],
        }),
      );
      await ring("one", "es-ES");
      expect(orch.getErrand("job")?.state).toBe("confirmed");
      expect(orch.getErrand("job")?.acceptedTerms?.price).toBe(read ? "22 euros" : undefined);
      expect(chats[0]?.text).toContain(one);
    },
  );

  test.each([
    ["en", "it-IT"],
    ["es-ES", "it-IT"],
    ["en", "unknown"],
    ["es-ES", "es-ES"],
  ] as const)(
    "an Italian delivery charge is not a reference on a call answered in %s (language review %s)",
    async (locale, venueLanguage) => {
      const asked = new Map<string, string[]>();
      const judge = recordedReview(
        {
          outcome: ["answered", 1],
          evidence: ["turn_0", 1],
          commitment: ["none", 1],
          venue_language: [venueLanguage, 1],
        },
        asked,
      );
      const line =
        "Example Cycles. Sono quaranta euro, a parte 3 euro di consegna. Il codice ve lo mando domani.";
      const { orch, ring, chats } = callbackFixture(
        ["confirmationReference"],
        { one: line },
        judge,
      );
      await ring("one", locale);
      expect(orch.getErrand("job")?.state).toBe("awaiting_venue_callback");
      expect(asked.get("venue_language")).toContain("it-IT");
      expect(asked.get("stated_confirmationReference")).toContain("turn_0");
      expect(chats[0]?.text).toContain(line);
      expect(chats[0]?.text).not.toContain("ref 3");
    },
  );
  test.each([
    {
      line: "Thursday is off, but the time is the same. We'll call back with a date.",
      requested: "date",
      old: { date: "Thursday", etaOrTime: "17:00" },
      answers: { stated_date: ["withdrawn", 1], stated_etaOrTime: ["unchanged", 1] },
      kept: "17:00",
    },
    {
      line: "Forget the £45 quote. The minimum still stands. We'll call back with a price.",
      requested: "price",
      old: { price: "£45", minimum: "minimum four" },
      answers: { quote: ["withdrawn", 1], minimum: ["unchanged", 1] },
      kept: "minimum four",
    },
  ] as const)(
    "withdrawing the $requested leaves the other term intact",
    async ({ line, requested, old, answers, kept }) => {
      const { orch, ring, chats } = callbackFixture(
        [requested],
        { one: line },
        reviewed("en", "callback", answers),
      );
      orch.store.updateErrand("job", { acceptedTerms: old });
      await ring("one");
      const terms = orch.getErrand("job")?.acceptedTerms;
      expect(terms?.[requested]).toBeUndefined();
      expect(terms?.summary).toBe(kept);
      expect(chats[0]?.text).toContain(kept);
    },
  );

  const longDay = "Friday works. " + "We are waiting for the part. ".repeat(13) + "Call Sam.";
  test.each([
    ["en", "etaOrTime", "It is ready at 5 pm. I will ring with the price.", "It is £45.", false],
    ["en", "etaOrTime", "It is ready at half past five.", "It is £45.", false],
    ["es-ES", "etaOrTime", "Está lista mañana por la tarde.", "Son 45 euros.", false],
    ["es-ES", "etaOrTime", "Está lista a las cinco y media.", "Son 45 euros.", false],
    ["it-IT", "etaOrTime", "È pronta alle 17:30.", "Sono 45 euro.", false],
    [
      "en",
      "etaOrTime",
      "It should be £35, ready at 5 pm, I'll check the price.",
      "Actually, it is £45.",
      false,
    ],
    ["en", "date", "It will be ready on Friday.", "It is £45.", false],
    ["es-ES", "date", "Estará lista el viernes.", "Son 45 euros.", false],
    ["it-IT", "date", "Sarà pronta venerdì.", "Sono 45 euro.", false],
    ["en", "etaOrTime", "Ready at 5 pm.", "It is £45 but 5 pm is off.", true],
    ["en", "date", longDay, "It is £45.", false],
    ["en", "date", longDay + " Thanks.", "It is £45.", false],
  ] as const)(
    "an answer in %s to %s counts until withdrawn (%#)",
    async (language, key, one, two, withdrawal) => {
      const field = "stated_" + key;
      const { orch, ring, chats } = callbackFixture([key, "price"], { one, two }, async (input) => {
        if (input.turns[0]?.text === one)
          return reviewed(language, "answered", { [field]: ["turn_0", 0.55] })(input);
        expect(input.previousTerms?.[key]).toContain(one.length > 400 ? "one:turn:0" : one);
        return reviewed(language, "answered", {
          quote: ["price_0", 1],
          [field]: withdrawal ? ["withdrawn", 1] : ["none", 0.6, { none: 0.6, unchanged: 0.4 }],
        })(input);
      });
      await ring("one", language);
      const pending = orch.getErrand("job")!;
      expect(pending.state).toBe("awaiting_venue_callback");
      expect(remainingFacts(pending)).toEqual(["price"]);
      expect(chats[0]?.text).toContain(one);
      await ring("two", language);
      const job = orch.getErrand("job")!;
      expect(job.state).toBe(withdrawal ? "awaiting_venue_callback" : "confirmed");
      if (withdrawal) expect(remainingFacts(job)).toEqual([key]);
      expect(JSON.stringify(job.acceptedTerms)).not.toContain(one);
      expect(chats[1]?.text).toContain(two);
      expect(chats[1]?.text).not.toContain(one);
      expect(chats[1]?.text).not.toContain("£35");
    },
  );

  test.each([
    ["withdrawn", 0.51, { withdrawn: 0.51, none: 0.49 }],
    ["unchanged", 0.51, { unchanged: 0.51, withdrawn: 0.49 }],
    ["turn_0", 0.7, { turn_0: 0.7, none: 0.3 }],
  ] as const)("an unsure %s leaves the time to check", async (choice, confidence, split) => {
    const { orch, ring, chats } = callbackFixture(
      ["etaOrTime"],
      { one: "That might still work." },
      reviewed("en", "answered", { stated_etaOrTime: [choice, confidence, split] }),
    );
    orch.store.updateErrand("job", { acceptedTerms: { etaOrTime: "17:00" } });
    await ring("one");
    expect(orch.getErrand("job")?.state).not.toBe("confirmed");
    expect(orch.getErrand("job")?.acceptedTerms?.etaOrTime).toBe("17:00");
    expect(chats[0]?.text).toContain("Please check: 17:00");
    expect(chats[0]?.text).not.toContain("Details: 17:00");
  });

  test.each([
    ["it-IT", "La riparazione viene quarantacinque euro, la consegna 3 euro."],
    ["en", "The repair is forty-five pounds, delivery is £3."],
  ] as const)("a fee is not the price given in words in %s", async (language, one) => {
    const { orch, ring, chats } = callbackFixture(
      ["price"],
      { one },
      reviewed(language, "answered", { quote: ["turn_0", 1] }),
    );
    await ring("one");
    expect(orch.getErrand("job")?.state).toBe("confirmed");
    expect(orch.getErrand("job")?.acceptedTerms?.price).toBeUndefined();
    expect(chats[0]?.text).toContain(one);
  });

  test("a venue can reaffirm the existing price without saying the amount again", async () => {
    const asked = new Map<string, string[]>();
    const judge = recordedReview(
      {
        outcome: ["answered", 1],
        evidence: ["turn_0", 1],
        commitment: ["none", 1],
        venue_language: ["en", 1],
        stated_price: ["unchanged", 0.6, { unchanged: 0.6, none: 0.4 }],
        stated_confirmationReference: ["unchanged", 0.6, { none: 0.4, unchanged: 0.6 }],
        stated_etaOrTime: ["turn_0", 0.7, { turn_0: 0.7, withdrawn: 0.3 }],
      },
      asked,
    );
    const line = "Example Cycles here about TK-402. Same price as before. Pickup at 17:30 instead.";
    const { orch, ring, chats } = callbackFixture(["price", "etaOrTime"], { one: line }, judge);
    orch.store.updateErrand("job", {
      acceptedTerms: { price: "45 euros", confirmationReference: "TK-402", etaOrTime: "16:00" },
    });
    await ring("one", "es-ES");
    expect(
      [...asked.keys()].filter(
        (name) =>
          name.startsWith("stated_") ||
          name.startsWith("prior_") ||
          ["quote", "minimum", "notice"].includes(name),
      ),
    ).toEqual(["stated_price", "stated_etaOrTime", "stated_confirmationReference"]);
    expect(asked.get("stated_price")).toContain("unchanged");
    expect(orch.getErrand("job")).toMatchObject({
      state: "confirmed",
      acceptedTerms: { price: "45 euros", confirmationReference: "TK-402" },
    });
    expect(chats[0]?.text).toContain("17:30");
    expect(chats[0]?.text).not.toMatch(/16:00|Please check/u);
    expect(chats[0]?.text).toContain("45 euros");
  });
  test("an unreviewed correction is reported without the earlier time as a current term", async () => {
    const line = "Example Cycles. Non alle cinque, è pronta alle sette.";
    const { orch, ring, chats } = callbackFixture(
      ["price", "etaOrTime"],
      { one: line },
      async () => undefined,
    );
    orch.store.updateErrand("job", { acceptedTerms: { etaOrTime: "È pronta alle cinque." } });
    await ring("one", "it-IT");
    expect(chats[0]?.text).toContain(line);
    expect(chats[0]?.text).not.toContain("È pronta alle cinque.");
    expect(orch.getErrand("job")?.state).toBe("awaiting_venue_callback");
  });
  test("a failed note write cannot reopen an errand settled before recovery", async () => {
    const vault = await createIsolatedVault("# Now\n\n## Waiting\n");
    let writes = 0;
    const { orch, ring } = callbackFixture(
      ["price"],
      { one: "We will ring back." },
      reviewed("en", "callback", {}),
      {
        nowFollowup: () => ({
          bind: vault.writer.bind.bind(vault.writer),
          upsertFollowup: async (input) => {
            if (++writes === 1) throw new Error("Vault offline");
            return vault.writer.upsertFollowup(input);
          },
          resolveFollowup: vault.writer.resolveFollowup.bind(vault.writer),
        }),
      },
    );
    await ring("one");
    expect(orch.store.pendingWrapups()).toHaveLength(1);
    orch.store.updateErrand("job", { state: "confirmed" });
    await orch.processScheduledWork();
    expect(orch.store.pendingWrapups()).toHaveLength(0);
    expect(writes).toBe(1);
    expect(vault.readNow()).not.toContain("[id:job]");
  });

  test.each([true, false])(
    "pending news and resolution each survive chat recovery (second offline %s)",
    async (second) => {
      const vault = await createIsolatedVault("# Now\n\n## Waiting\n");
      const lines = {
        one:
          "Example Cycles. The repair costs £45. We are still checking when it will be ready. " +
          "The part may take longer. ".repeat(8).trim(),
        two: "Example Cycles again. It is ready, pickup at 17:30, and £45.",
      };
      const pointers: string[] = [];
      const { orch, ring, chats, setOffline } = callbackFixture(
        ["price", "etaOrTime"],
        lines,
        async ({ turns }) => ({
          verdict: "answered",
          evidence: 0,
          commitment: "none",
          price: { turn: 0, value: "£45" },
          stated: turns[0]!.text === lines.one ? { price: 0 } : { price: 0, etaOrTime: 0 },
        }),
        {
          nowFollowup: () => vault.writer,
          onWrapUpComplete: (_, pointer) => {
            pointers.push(pointer.summary);
          },
        },
      );
      setOffline(true);
      await ring("one");
      expect(vault.readNow()).toContain("[id:job]");
      expect(orch.getErrand("job")?.state).toBe("awaiting_venue_callback");
      setOffline(second);
      await ring("two");
      expect(orch.getErrand("job")?.state).toBe("confirmed");
      setOffline(false);
      pointers.length = 0;
      await orch.processScheduledWork();
      await orch.processScheduledWork();
      expect(pointers.join(" ")).not.toContain("Awaiting");
      expect(orch.store.pendingWrapups()).toHaveLength(0);
      expect(chats.find((c) => c.turnId === "errand-callback:job:resolved")?.text).toContain(
        "17:30",
      );
      expect(chats.find((c) => c.turnId === "errand-callback:job:one")?.text).toContain(lines.one);
      expect(chats).toHaveLength(2);
      expect(chats.find((c) => c.turnId === "errand-callback:job:one")?.text).not.toContain(
        "Awaiting",
      );
      expect(summarizeNowFollowups(vault.readNow()).join(" ")).not.toContain("Example Cycles");
    },
  );
});
