import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
  PHONE_INBOX_POST_REVIEW_TTL_MS,
  PhoneInboxItemSchema,
  type EventEnvelope,
  type PhoneLineCallCommandAck,
  type PhoneLineCallStateEvent,
  voiceTurnId,
} from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import { OutboundErrandOrchestrator, type OwnerChatDeliveryResult } from "./outbound-errand.ts";
import { makeSettings } from "./outbound-errand-fixture.ts";

const REPAIR_SHOP_NUMBER = "+34900111222";
const SYNTHETIC_IBAN = "ES91 2100 0418 4502 0005 1332";
const SYNTHETIC_CARD = "4111 1111 1111 1111";
const LONG_TURN_ID = "evt-long-turn";
const NOW = "2026-12-19T10:30:00.000Z";
const EARLY_WRONG_REF = "REF-OLD1";
const FINAL_REF = "REF-9942";
const FINAL_PRICE = "52,50 €";
const FINAL_CORRECTION_TEXT =
  "Pedido confirmado. Confirmación: REF-9942. Total 52,50 €. Listo a las 18:00.";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()!;
    try {
      await cleanup();
    } catch {
      // Best-effort test cleanup.
    }
  }
});

class FakePhoneLineControl {
  async placeCall(phoneNumber: string): Promise<PhoneLineCallCommandAck> {
    void phoneNumber;
    return {
      commandId: "cmd-long-1",
      ok: true,
      timestamp: NOW,
    };
  }

  snapshot() {
    return {
      connected: true,
      deviceId: "dev-test",
      callState: null,
      updatedAt: null,
    };
  }

  isCellularCallInProgress() {
    return false;
  }

  onCallStateChange(_listener: (event: PhoneLineCallStateEvent, previous: null) => void) {
    void _listener;
    return () => {};
  }
}

function makeTurnEvent(
  type: "UserTurnFinal" | "AssistantTurnFinal",
  text: string,
  index: number,
  eventId?: string,
): EventEnvelope {
  const createdAt = new Date(Date.parse(NOW) - 25 * 60_000 + index * 1000).toISOString();
  return {
    protocolVersion: 1,
    sessionId: "phone-long-session",
    provider: "openai",
    connectionEpoch: 1,
    sequence: index,
    eventId: eventId ?? `evt-long-${index}`,
    source: type === "UserTurnFinal" ? "user" : "openai",
    ingestionPolicy: "exclude",
    createdAt,
    type,
    payload: {
      turnId: voiceTurnId("line", type === "UserTurnFinal" ? "user" : "assistant", index),
      text,
      ...(type === "AssistantTurnFinal" ? { displayed: true } : {}),
    },
  } as EventEnvelope;
}

function buildLongCallEvents(): { events: EventEnvelope[]; longTurnText: string } {
  let index = 0;
  const events: EventEnvelope[] = [];
  const push = (type: "UserTurnFinal" | "AssistantTurnFinal", text: string, eventId?: string) => {
    events.push(makeTurnEvent(type, text, ++index, eventId));
  };

  push("UserTurnFinal", `Hola, precio inicial 99,00 €. Referencia: ${EARLY_WRONG_REF}.`);
  push("AssistantTurnFinal", "Entendido, tomo nota de la referencia provisional.");

  let longTurnText = "INICIO-LARGO ";
  while (longTurnText.length < 7975) longTurnText += "🚲 café ";
  longTurnText += `FINAL-LARGO CARD ${SYNTHETIC_CARD} COLA-FINAL-LARGO ${SYNTHETIC_IBAN} password: hunter2`;
  push("UserTurnFinal", longTurnText, LONG_TURN_ID);

  for (let turn = 0; turn < 210; turn += 1) {
    push(
      turn % 2 === 0 ? "AssistantTurnFinal" : "UserTurnFinal",
      `Seguimiento ${turn} sin cambios.`,
    );
  }

  push("UserTurnFinal", FINAL_CORRECTION_TEXT);
  push("AssistantTurnFinal", "Confirmado, anoto referencia REF-9942 y total 52,50 €.");
  return { events, longTurnText };
}

function makeChatDelivery(
  overrides: Partial<OwnerChatDeliveryResult> = {},
): OwnerChatDeliveryResult {
  return {
    delivered: true,
    persisted: true,
    sessionId: "owner-session-long",
    liveClients: 1,
    pushSent: false,
    ...overrides,
  };
}

async function createLongCallFixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "overseer-long-transcript-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "ledger.sqlite");
  const ledger = new Ledger(dbPath);
  cleanups.push(() => ledger.close());
  const orchestrator = new OutboundErrandOrchestrator({
    judgeErrand: async ({ turns, prices }) => ({
      verdict: "agreed",
      price: prices?.at(-1),
      evidence: turns.findLastIndex((t) => t.speaker === "venue"),
    }),
    store: ledger.phoneErrands,
    getPhoneLineSettings: () => makeSettings(),
    phoneLineControl: new FakePhoneLineControl(),
    now: () => new Date(NOW),
    deliverOwnerChat: async (input) => makeChatDelivery({ sessionId: input.sessionId }),
  });
  cleanups.push(() => orchestrator.close());

  const dialed = await orchestrator.executeOutboundErrand("owner-session-long", {
    goal: "Order bike brake repair",
    venueName: "Taller Ciclos Norte",
    phoneNumber: REPAIR_SHOP_NUMBER,
  });
  if (dialed.status !== "dialing") {
    throw new Error(`Expected dialing result, got ${JSON.stringify(dialed)}`);
  }
  orchestrator.claimPendingOutboundCall({
    phoneSessionId: "phone-long-1",
    dialedNumber: REPAIR_SHOP_NUMBER,
    callDirection: "outbound",
  });
  const { events, longTurnText } = buildLongCallEvents();
  const wrapUp = await orchestrator.handlePhoneCallEnded({
    phoneSessionId: "phone-long-1",
    connected: true,
    events,
  });
  if (!wrapUp) throw new Error("Expected long call wrap-up result");
  return { ledger, dbPath, orchestrator, dialed, wrapUp, events, longTurnText };
}

describe("outbound errand long transcript preservation with SQLite", () => {
  test("retains complete ordered >200-turn transcript in one item and applies review then expiry", async () => {
    const { ledger, wrapUp, events, longTurnText } = await createLongCallFixture();

    expect(wrapUp.outcome.status).toBe("confirmed");
    expect(wrapUp.outcome.confirmationReference).toBe(FINAL_REF);
    expect(wrapUp.outcome.price).toContain(FINAL_PRICE);
    expect(wrapUp.outcome.acceptedTermsSummary).toContain(FINAL_REF);
    expect(wrapUp.outcome.acceptedTermsSummary).not.toContain(EARLY_WRONG_REF);

    const items = ledger.phoneErrands.listInboxItems({ nowIso: NOW });
    expect(items).toHaveLength(1);
    const item = PhoneInboxItemSchema.parse(items[0]!);
    expect(Date.parse(item.expiresAt)).toBe(
      Date.parse(NOW) + PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
    );
    expect(item.scrubbedTranscript).toBeDefined();
    const entries = item.scrubbedTranscript!;
    expect(entries.length).toBeGreaterThan(200);
    expect(events.length).toBeGreaterThan(200);

    const loneSurrogate = /\p{Surrogate}/u;
    expect(
      entries.every(
        (entry) =>
          entry.text.length > 0 && entry.text.length <= 8_000 && !loneSurrogate.test(entry.text),
      ),
    ).toBe(true);

    const longChunks = entries.filter((entry) => entry.id.startsWith(`${LONG_TURN_ID}#`));
    expect(longChunks.length).toBeGreaterThan(1);
    const longChunksText = longChunks.map((entry) => entry.text).join("");
    expect(longChunksText).toContain("INICIO-LARGO");
    expect(longChunksText).toContain("FINAL-LARGO");
    expect(longChunksText).toContain(`COLA-FINAL-LARGO ${SYNTHETIC_IBAN}`);
    expect(longChunksText.length).toBeGreaterThan(8_000);
    const secretStart = longTurnText.indexOf(SYNTHETIC_CARD);
    expect(secretStart).toBeGreaterThan(0);
    expect(secretStart).toBeLessThan(8_000);
    expect(secretStart + SYNTHETIC_CARD.length).toBeGreaterThan(8_000);

    const transcriptSerialized = JSON.stringify(entries);
    for (const forbidden of ["4111", "1111 1111", "hunter2"]) {
      expect(transcriptSerialized).not.toContain(forbidden);
    }
    expect(transcriptSerialized).toContain("[REDACTED]");

    const ordered = entries.map((entry) => entry.text).join(" ");
    const earlyIndex = ordered.indexOf("precio inicial 99,00 €");
    const firstFollowupIndex = ordered.indexOf("Seguimiento 0 sin cambios.");
    const lastFollowupIndex = ordered.indexOf("Seguimiento 209 sin cambios.");
    const finalCorrectionIndex = ordered.indexOf(FINAL_CORRECTION_TEXT);
    expect(earlyIndex).toBeGreaterThanOrEqual(0);
    expect(firstFollowupIndex).toBeGreaterThan(earlyIndex);
    expect(lastFollowupIndex).toBeGreaterThan(firstFollowupIndex);
    expect(finalCorrectionIndex).toBeGreaterThan(lastFollowupIndex);
    expect(entries.at(-2)?.text).toContain(FINAL_REF);
    expect(entries.at(-2)?.text).toContain(FINAL_PRICE);

    const expectedTurnCount = events.filter(
      (event) => event.type === "UserTurnFinal" || event.type === "AssistantTurnFinal",
    ).length;
    expect(entries.length).toBe(expectedTurnCount + longChunks.length - 1);

    const reviewed = ledger.phoneErrands.markInboxItemReviewed(
      item.itemId,
      "read",
      "2026-12-19T12:00:00.000Z",
    );
    expect(reviewed?.reviewedAt).toBe("2026-12-19T12:00:00.000Z");
    expect(Date.parse(reviewed!.expiresAt)).toBe(
      Date.parse("2026-12-19T12:00:00.000Z") + PHONE_INBOX_POST_REVIEW_TTL_MS,
    );
    expect(Date.parse(reviewed!.expiresAt)).toBeLessThan(Date.parse(item.expiresAt));
    expect(reviewed?.scrubbedTranscript).toHaveLength(entries.length);
    expect(
      ledger.phoneErrands.listInboxItems({
        nowIso: new Date(Date.parse(reviewed!.expiresAt) - 1).toISOString(),
      }),
    ).toHaveLength(1);

    const purged = ledger.phoneErrands.purgeExpiredInboxItems(
      new Date(Date.parse(reviewed!.expiresAt) + 1).toISOString(),
    );
    expect(purged.purgedInboxCount).toBe(1);
    expect(ledger.phoneErrands.listInboxItems({ includeExpired: true })).toHaveLength(0);
  });

  test("the scrubbed transcript exists in its inbox item only, and is gone with it", async () => {
    const { ledger, dbPath } = await createLongCallFixture();
    const database = new Database(dbPath, { readonly: true });
    cleanups.push(() => database.close());
    const tables = database
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
      .all();
    // Prompts, recaps, pointers and memory are made from the others.
    const holding = (words: string) =>
      tables
        .map(({ name }) => name)
        .filter((name) =>
          JSON.stringify(database.query(`SELECT * FROM "${name}"`).all()).includes(words),
        );
    expect(holding("Seguimiento 100 sin cambios.")).toEqual(["phone_inbox_items"]);
    ledger.phoneErrands.removeInboxItem(
      ledger.phoneErrands.listInboxItems({ nowIso: NOW })[0]!.itemId,
    );
    expect(holding("Seguimiento 100 sin cambios.")).toEqual([]);
  });

  test("deletes the single long-transcript inbox item cleanly", async () => {
    const { ledger, wrapUp } = await createLongCallFixture();
    const items = ledger.phoneErrands.listInboxItems({ nowIso: NOW });
    expect(items).toHaveLength(1);
    const itemId = items[0]!.itemId;
    expect(items[0]!.scrubbedTranscript!.length).toBeGreaterThan(200);

    ledger.phoneErrands.removeInboxItem(itemId);
    expect(ledger.phoneErrands.listInboxItems({ nowIso: NOW })).toHaveLength(0);
    expect(ledger.phoneErrands.getInboxSnapshot(NOW).items).toHaveLength(0);
    expect(ledger.phoneErrands.getErrand(wrapUp.errandId)).toBeDefined();
  });
});
