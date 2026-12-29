import { describe, expect, test } from "bun:test";
import {
  PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
  PHONE_INBOX_POST_REVIEW_TTL_MS,
  PHONE_INBOX_RETENTION_POLICY,
  PhoneDecisionCardSchema,
  PhoneDecisionReplyRequestSchema,
  PhoneDecisionReplyResponseSchema,
  PhoneErrandPolicySchema,
  PhoneErrandRecordSchema,
  PhoneInboxItemSchema,
  PhoneInboxSnapshotSchema,
  ProvenanceRecordSchema,
  inboxRowLink,
  readInboxRef,
  SpeakerAttributedFactSchema,
} from "./index.ts";

const NOW = "2026-12-19T10:00:00.000Z";
const LATER = "2026-12-22T10:00:00.000Z";

describe("provenance, phone-errand, and phone-inbox protocol contracts", () => {
  test("validates ProvenanceRecord and SpeakerAttributedFact", () => {
    const provenance = ProvenanceRecordSchema.parse({
      sourceKind: "external_claim",
      sourceId: "phone-session-1:turn-4",
      sourceLabel: "venue_turn",
      observedAt: NOW,
      freshness: "fresh",
      verifiedBy: ["venue"],
      confidence: 0.95,
    });
    const fact = SpeakerAttributedFactSchema.parse({
      field: "price",
      value: "52,50 €",
      speaker: "venue",
      turnIndex: 4,
      supersedesPrevious: true,
      acceptedByVenue: true,
      acceptedByAssistant: true,
      provenance,
    });
    expect(fact.acceptedByVenue).toBe(true);
    expect(fact.supersedesPrevious).toBe(true);
  });

  test("validates PhoneErrandPolicy and PhoneErrandRecord with recordCalls strictly false", () => {
    const policy = PhoneErrandPolicySchema.parse({
      maxBudgetEur: 80,
      maxFeeEur: 15,
      allowSubstitutions: true,
      approvedSubstitutions: ["organic pads", "standard cable"],
      allowAlternateVenues: true,
      alternateVenues: [{ venueName: "Taller Sur", phoneNumber: "+34900111223", priority: 1 }],
      standingPreferences: ["morning pickup"],
      businessHoursWindow: {
        timezone: "Europe/Madrid",
        openMinuteOfDay: 9 * 60,
        closeMinuteOfDay: 19 * 60,
        daysOfWeek: [1, 2, 3, 4, 5],
      },
      maxRetryAttempts: 2,
      callbackDeadlineAt: LATER,
    });
    const record = PhoneErrandRecordSchema.parse({
      errandId: "errand_1",
      originatingSessionId: "owner-1",
      venueName: "Taller Norte",
      normalizedPhone: "+34900111222",
      alternatePhones: [],
      goal: "Check brake repair quote",
      state: "awaiting_venue_callback",
      outcomeClassification: "pending_callback",
      policy,
      commitmentLocked: false,
      retryCount: 0,
      createdAt: NOW,
      updatedAt: NOW,
      recordCalls: false,
    });
    expect(record.recordCalls).toBe(false);
    expect(() =>
      PhoneErrandRecordSchema.parse({
        ...record,
        recordCalls: true,
      }),
    ).toThrow();
    expect(() =>
      PhoneErrandPolicySchema.parse({
        businessHoursWindow: { openMinuteOfDay: 600, closeMinuteOfDay: 500 },
      }),
    ).toThrow();
  });

  test("validates PhoneInboxItem, PhoneDecisionCard, Reply, Snapshot, and retention constants", () => {
    expect(PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS).toBe(72 * 60 * 60 * 1000);
    expect(PHONE_INBOX_POST_REVIEW_TTL_MS).toBe(24 * 60 * 60 * 1000);
    expect(PHONE_INBOX_RETENTION_POLICY.recordCalls).toBe(false);

    const card = PhoneDecisionCardSchema.parse({
      cardId: "card_1",
      errandId: "errand_1",
      sessionId: "owner-1",
      revision: 1,
      title: "Approve repair quote?",
      question: "Taller Norte quoted 95 € (above 80 € cap). Proceed?",
      lockScreenPrompt: "Phone errand needs your decision",
      urgency: "high",
      state: "pending",
      options: [
        { id: "yes", label: "Approve", kind: "yes", value: "Approve 95 EUR" },
        { id: "no", label: "Decline", kind: "no", value: "Cancel repair" },
      ],
      allowFreeText: true,
      createdAt: NOW,
      expiresAt: LATER,
      singleUseNonce: "nonce-abc",
    });

    const replyReq = PhoneDecisionReplyRequestSchema.parse({
      cardId: card.cardId,
      revision: 1,
      clientRequestId: "req-1",
      selectedOptionId: "yes",
    });
    expect(replyReq.selectedOptionId).toBe("yes");
    expect(() =>
      PhoneDecisionReplyRequestSchema.parse({
        cardId: card.cardId,
        revision: 1,
        clientRequestId: "req-2",
      }),
    ).toThrow();

    const replyRes = PhoneDecisionReplyResponseSchema.parse({
      ok: true,
      status: "already_answered",
      card: { ...card, state: "answered", answeredAt: NOW, selectedOptionId: "yes" },
      errandId: "errand_1",
    });
    expect(replyRes.status).toBe("already_answered");

    const item = PhoneInboxItemSchema.parse({
      itemId: "inbox_1",
      kind: "callback_update",
      priority: "normal",
      state: "unread",
      errandId: "errand_1",
      sessionId: "owner-1",
      title: "Taller Norte called back",
      summary: "Brake repair ready at 18:00 for 52,50 €.",
      lockScreenSummary: "Phone errand update ready",
      agreements: ["Ready at 18:00", "Total 52,50 €"],
      openItems: [],
      linkedNowFollowupId: "errand_1",
      actions: [{ id: "open", label: "View", kind: "open" }],
      deepLink: "overseer://phone-inbox/inbox_1",
      createdAt: NOW,
      updatedAt: NOW,
      expiresAt: LATER,
      dedupeKey: "callback:errand_1:session-2",
    });

    const snapshot = PhoneInboxSnapshotSchema.parse({
      items: [item],
      pendingDecisions: [card],
      unreadCount: 1,
      updatedAt: NOW,
      recordCalls: false,
    });
    expect(snapshot.recordCalls).toBe(false);
    expect(() =>
      PhoneInboxItemSchema.parse({
        ...item,
        lockScreenSummary: "bad\nline",
      }),
    ).toThrow();
  });

  test("a reference to a row tells the items that it holds from every other one", () => {
    const rest = "-0c37-4597-94c1-45a2f287ca84";
    const [lead, held, alike] = ["bafeddd6", "8f27c640", "8f27c641"].map((id) => id + rest);
    const { itemId, holds, isList } = readInboxRef(
      inboxRowLink([lead!, held!])!.split("phone-inbox/")[1]!,
    );
    expect(itemId).toBe(lead!);
    expect([lead, held, alike].map((id) => holds(id!))).toEqual([true, true, false]);
    expect(isList).toBeTrue();
    expect(readInboxRef(lead!).isList).toBeFalse();
  });
});
