import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PHONE_LINE_SETTINGS,
  DEFAULT_VOICE_SETTINGS,
  type EventEnvelope,
  type PhoneLineCallCommandAck,
  type PhoneLineCallStateEvent,
} from "@overseer/protocol";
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
  type OwnerHindsightRetainInput,
} from "./outbound-errand.ts";
import type { PhoneLineSettingsRecord } from "./phone-line-settings.ts";
import { PhoneLinePassphraseStore } from "./phone-line-passphrase.ts";
import { createOperatorRuntime } from "./runtime.ts";

// Strictly synthetic RFC / fictional numbers (zero real phone numbers).
const REPAIR_SHOP_NUMBER = "+34900111222";
const REPAIR_SHOP_ALT_LINE = "+34900999777";
const SWITCHBOARD_NUMBER = "+34900111333";
const ALT_VENUE_NUMBER = "+34900111444";
const UNRELATED_CALLER_NUMBER = "+34900555666";
const OWNER_SYNTHETIC_NUMBER = "+34600000111";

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
      turnId: `turn-cb-${eventSeq}`,
      text,
      ...(type === "AssistantTurnFinal" ? { displayed: true } : {}),
    },
  } as EventEnvelope;
}

function makeSettings(overrides: Partial<PhoneLineSettingsRecord> = {}): PhoneLineSettingsRecord {
  return {
    revision: 1,
    inboundPersonaId: DEFAULT_PHONE_LINE_SETTINGS.inboundPersonaId,
    inboundVoice: DEFAULT_PHONE_LINE_SETTINGS.inboundVoice,
    outboundPersonaId: DEFAULT_PHONE_LINE_SETTINGS.outboundPersonaId,
    outboundVoice: DEFAULT_PHONE_LINE_SETTINGS.outboundVoice,
    martaSurname: DEFAULT_PHONE_LINE_SETTINGS.martaSurname,
    kateSurname: DEFAULT_PHONE_LINE_SETTINGS.kateSurname,
    ownerPhoneNumbers: [OWNER_SYNTHETIC_NUMBER],
    ownerNumberTestBypass: false,
    paCalendarName: DEFAULT_PHONE_LINE_SETTINGS.paCalendarName,
    paCalendarId: null,
    answerRingDelay: DEFAULT_PHONE_LINE_SETTINGS.answerRingDelay,
    audioBackend: DEFAULT_PHONE_LINE_SETTINGS.audioBackend,
    fullLineDeviceId: null,
    outboundCompanionDeviceId: null,
    defaultOutboundDeviceRole: DEFAULT_PHONE_LINE_SETTINGS.defaultOutboundDeviceRole,
    allowBluetoothListenIn: false,
    ...overrides,
  };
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

describe("First Acceptance Slice E2E: Repair shop outbound -> callback across simulated daemon restart", () => {
  test("persists awaiting_venue_callback across SQLite restart, gives Marta non-disclosing hint, closes exact Now.md bullet, and notifies Bex once even on replay", async () => {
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
      store: ledger1.phoneErrands,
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
    const orch2 = new OutboundErrandOrchestrator({
      store: ledger2.phoneErrands,
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control2,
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

    // STRICT NON-DISCLOSURE CHECK: initial prompt MUST NOT leak brief, address, venue name, or "Bex"!
    expect(inboundHint!.promptHint).not.toContain("Calle Privada 99");
    expect(inboundHint!.promptHint).not.toContain("Taller Ciclos Norte");
    expect(inboundHint!.promptHint).not.toMatch(/\bBex\b/iu);
    expect(inboundHint!.promptHint).toContain("match_pending_callback");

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
        errandId: dialed.errandId,
        venueName: "Taller Ciclos Norte",
        clientNameForExternalParty: "Rebecca Clair",
      },
    });
    expect(JSON.stringify(matchRes)).not.toMatch(/\bBex\b/iu);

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
    expect(chats[1]!.text).toContain("Callback update — Taller Ciclos Norte (Confirmed)");
    expect(chats[1]!.text).toContain("52,50 euros");
    expect(chats[1]!.text).toContain("TK-402");
    expect(retainedMemories).toHaveLength(1);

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
    const orch = new OutboundErrandOrchestrator({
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
    expect(hint?.promptHint).not.toContain("Dental");
    expect(hint?.promptHint).not.toContain("Fisio");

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
      data: { matched: false, ambiguous: true },
    });
    expect(JSON.stringify(vague)).not.toContain("Dental");
    expect(JSON.stringify(vague)).not.toContain("Fisio");

    // Specific clue matches ONLY physio and never leaks dental!
    const specific = await tool.invoke(
      matchPendingCallbackToolName,
      { topic: "sesión de fisioterapia de hombro" },
      { toolCallId: "ambig-2" },
    );
    expect(specific).toMatchObject({
      kind: "untrusted",
      data: { matched: true, errandId: "errand_physio" },
    });
    expect(JSON.stringify(specific)).not.toContain("Dental");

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

  test("unrelated caller leaves ALL open errands untouched with zero notifications or Now.md edits", async () => {
    const vault = await createIsolatedVault("# Now\n\n## Waiting\n- keep manual\n");
    const chats: OwnerChatDeliveryInput[] = [];
    const orch = new OutboundErrandOrchestrator({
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
    expect(chats[0]!.text).toContain("Missed callback — Óptica Sur");

    // Second watchdog tick is strictly idempotent (zero duplicate dials or chats).
    const tick2 = await orch.processScheduledWork(now);
    expect(tick2.escalatedErrandIds).toEqual([]);
    expect(chats).toHaveLength(1);
  });
});

describe("Owner mid-call & post-disconnect resume (chat, decision card, owner phone callback)", () => {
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
    const injected = orch.recordOwnerChatReply("owner-1", "Yes, go ahead with 95 EUR.");
    expect(injected).toBe(true);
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
    // Mark errand uncertain + commitmentLocked to verify check-status-first injection on resume!
    orch.store.updateErrand(dialed.errandId, {
      state: "uncertain",
      commitmentLocked: true,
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

  test("owner phone callback (kind: owner_callback) extracts Bex's spoken decision and resumes exact parent errand", async () => {
    const control = new FakePhoneLineControl();
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      deliverOwnerChat: async () =>
        deliveredChat({ delivered: false, persisted: false, liveClients: 0 }),
      now: () => new Date("2026-12-19T10:00:00.000Z"),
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

    // Escalate with no live owner chat -> queues owner_callback while venue call is in progress.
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

    // Venue call ends -> line becomes idle -> queued owner_callback dials OWNER_SYNTHETIC_NUMBER!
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

    // Bex answers the owner callback verbally and approves 21:30!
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

    // Parent errand automatically resumed and dialed Restaurante Sol with Bex's spoken decision!
    expect(control.placeCalls).toEqual([
      REPAIR_SHOP_NUMBER,
      OWNER_SYNTHETIC_NUMBER,
      REPAIR_SHOP_NUMBER,
    ]);
    const resumed = orch.pendingCalls().find((p) => p.errandId === dialed.errandId)!;
    expect(resumed).toBeDefined();
    expect(resumed.brief.renderedPrompt).toContain("21:30 is totally fine");
  });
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

    // Monday 09:05 -> open! Dials attempt 1.
    now = new Date("2026-12-21T09:05:00.000Z");
    const openTick = await orch.processScheduledWork(now);
    expect(openTick.retriedErrandIds).toEqual([scheduled.errandId]);
    expect(control.placeCalls).toEqual([REPAIR_SHOP_NUMBER]);

    // Attempt 1 goes unanswered -> retryCount is already 1 (=== maxRetryAttempts), so NO 2nd retry!
    await orch.handlePhoneCallEnded({ errandId: scheduled.errandId, connected: false });
    expect(orch.getErrand(scheduled.errandId)?.state).toBe("unanswered");
    now = new Date("2026-12-21T10:00:00.000Z");
    await orch.processScheduledWork(now);
    expect(control.placeCalls).toHaveLength(1);
  });

  test("alternate venue triggers ONLY when authorized + primary definitively unavailable + commitment_locked === false", async () => {
    const control = new FakePhoneLineControl();
    const orch = new OutboundErrandOrchestrator({
      getPhoneLineSettings: () => makeSettings(),
      phoneLineControl: control,
      now: () => new Date("2026-12-19T11:00:00.000Z"),
    });
    cleanups.push(() => orch.close());

    // Case 1: Primary declines (closed) + allowAlternateVenues: true + unlocked -> switches to alternate!
    const d1 = await orch.executeOutboundErrand("owner-1", {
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

  test("standing policy auto-authorizes in-policy budgets, fees, substitutions, and preferences without nagging Bex, while out-of-policy creates a decision card", async () => {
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
        maxBudgetEur: 70,
        maxFeeEur: 10,
        approvedSubstitutions: ["organic pads"],
        standingPreferences: ["afternoon pickup"],
      },
    });
    if (dialed.status !== "dialing") throw new Error("Expected dialing");
    expect(dialed.brief.renderedPrompt).toContain("70 €");
    expect(dialed.brief.renderedPrompt).toContain("organic pads");

    orch.claimPendingOutboundCall({
      phoneSessionId: "phone-policy-1",
      dialedNumber: REPAIR_SHOP_NUMBER,
      callDirection: "outbound",
    });

    // In-policy price (55 € <= 70 €) -> auto-authorized, ZERO chat / decision card!
    const inBudget = await orch.handleOwnerEscalation({
      escalationId: "esc-in-budget",
      sessionId: "phone-policy-1",
      summary: "Total quote is 55 €.",
      question: "Approve 55 €?",
      urgency: "normal",
      createdAt: "2026-12-19T11:01:00.000Z",
    });
    expect(inBudget.channel).toBe("standing_policy");
    expect(inBudget.delivered).toBe(true);
    expect(chats).toHaveLength(0);
    expect(orch.store.getPendingDecisionCardForErrand(dialed.errandId)).toBeUndefined();

    // In-policy substitution -> auto-authorized, ZERO chat / decision card!
    const inSub = await orch.handleOwnerEscalation({
      escalationId: "esc-in-sub",
      sessionId: "phone-policy-1",
      summary: "Metallic pads are out of stock; they offer organic pads instead.",
      question: "Substitute with organic pads?",
      urgency: "normal",
      createdAt: "2026-12-19T11:02:00.000Z",
    });
    expect(inSub.channel).toBe("standing_policy");
    expect(chats).toHaveLength(0);

    // Out-of-policy fee (25 € > 10 € cap) -> escalates to Bex & creates durable decision card!
    const overFee = await orch.handleOwnerEscalation({
      escalationId: "esc-over-fee",
      sessionId: "phone-policy-1",
      summary: "Shop requires a 25 € express surcharge fee.",
      question: "Approve 25 € express fee?",
      urgency: "high",
      createdAt: "2026-12-19T11:03:00.000Z",
    });
    expect(overFee.channel).toBe("overseer_owner_chat");
    expect(chats).toHaveLength(1);
    expect(orch.store.getPendingDecisionCardForErrand(dialed.errandId)).toBeDefined();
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
      { source: "owner_chat" },
    );
    expect(resumed.action).toBe("dialing");
    const pending = orch2.pendingCalls().find((p) => p.errandId === dialed.errandId)!;
    expect(pending.brief.renderedPrompt).toContain("COMPRUEBA EL ESTADO PRIMERO");
    expect(pending.brief.renderedPrompt).toContain("NO HAGAS UN PEDIDO DUPLICADO");
  });

  test("runtime wires inbound non-disclosing callback hint and match_pending_callback strictly to external_public inbound calls", async () => {
    const dir = makeTempDir("overseer-rt-cb-");
    const ledger = new Ledger(join(dir, "ledger.sqlite"), {
      ...DEFAULT_VOICE_SETTINGS,
      persona_id: "sky",
    });
    cleanups.push(() => ledger.close());
    const passphraseStore = new PhoneLinePassphraseStore(join(dir, "passphrase"));
    const createdCalls: Array<{ sessionId: string; instructions: string }> = [];
    const realtime = {
      async createCall(input: {
        voiceSessionId: string;
        persona: { effectiveLiveInstructions: string };
      }) {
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

    ledger.startSessionConnection("phone-in-rt-1", "openai", "android");
    await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "phone-in-rt-1",
        connectionEpoch: 1,
        sdp: "v=0",
        sessionChannel: "phone_call",
        callDirection: "inbound",
        callerNumber: REPAIR_SHOP_NUMBER,
      }),
    });

    expect(createdCalls).toHaveLength(1);
    const fullInstructions = createdCalls[0]!.instructions;
    expect(fullInstructions).toContain("Pending Callback Handling (Non-Disclosing)");
    expect(fullInstructions).toContain("match_pending_callback");
    // Must NEVER disclose private address, venue name, or errand goal in initial prompt!
    expect(fullInstructions).not.toContain("Calle Secreta 42");
    expect(fullInstructions).not.toContain("Taller Ciclos Norte");
    const hintSection = fullInstructions.slice(
      fullInstructions.indexOf("### Pending Callback Handling (Non-Disclosing)"),
      fullInstructions.indexOf("## SkyPhone Call Playbooks"),
    );
    expect(hintSection).not.toMatch(/\bBex\b/iu);
    expect(runtime.outboundErrands.hasInboundCallbackSession("phone-in-rt-1")).toBe(true);
  });
});
