import { describe, expect, test } from "bun:test";
import {
  PhoneInboxItemSchema,
  PhoneInboxSnapshotSchema,
  activePhoneCallSnapshotSchema,
  phoneLineTranscriptEntrySchema,
} from "./index.ts";

const NOW = "2026-12-19T10:00:00.000Z";
const LATER = "2026-12-22T10:00:00.000Z";

function makeTranscriptEntry(index: number) {
  return {
    id: `turn-${index}`,
    role: index % 2 === 0 ? ("caller" as const) : ("assistant" as const),
    text: `Turn ${index} content`,
    createdAt: NOW,
    sequence: index,
  };
}

function makeInboxItem(scrubbedTranscript: ReturnType<typeof makeTranscriptEntry>[]) {
  return {
    itemId: "inbox_long",
    kind: "call_summary" as const,
    priority: "normal" as const,
    state: "unread" as const,
    errandId: "errand_long",
    sessionId: "owner-1",
    title: "Taller Norte — confirmed",
    summary: "Confirmed after a long call.",
    lockScreenSummary: "Phone errand confirmed",
    agreements: [],
    openItems: [],
    scrubbedTranscript,
    actions: [{ id: "open", label: "Open", kind: "open" as const }],
    deepLink: "overseer://phone-inbox/inbox_long",
    createdAt: NOW,
    updatedAt: NOW,
    expiresAt: LATER,
    dedupeKey: "phone-inbox:long",
  };
}

describe("phone inbox long transcript protocol contract", () => {
  test("accepts more than 200 ordered transcript entries on one inbox item and snapshot", () => {
    const entries = Array.from({ length: 250 }, (_, index) => makeTranscriptEntry(index));
    const item = PhoneInboxItemSchema.parse(makeInboxItem(entries));
    expect(item.scrubbedTranscript).toHaveLength(250);
    expect(item.scrubbedTranscript?.at(249)?.id).toBe("turn-249");

    const snapshot = PhoneInboxSnapshotSchema.parse({
      items: [item],
      pendingDecisions: [],
      unreadCount: 1,
      updatedAt: NOW,
      recordCalls: false,
    });
    expect(snapshot.items[0]?.scrubbedTranscript).toHaveLength(250);
  });

  test("keeps the existing 8000-character entry bound and live call transcript max of 200 unchanged", () => {
    expect(
      phoneLineTranscriptEntrySchema.safeParse({
        id: "entry-8000",
        role: "assistant",
        text: "x".repeat(8000),
        createdAt: NOW,
      }).success,
    ).toBe(true);
    expect(
      phoneLineTranscriptEntrySchema.safeParse({
        id: "entry-8001",
        role: "assistant",
        text: "x".repeat(8001),
        createdAt: NOW,
      }).success,
    ).toBe(false);

    const liveEntries = Array.from({ length: 201 }, (_, index) => makeTranscriptEntry(index));
    expect(
      activePhoneCallSnapshotSchema.safeParse({
        active: true,
        sessionId: "call-1",
        phase: "active",
        callerNumber: null,
        callDirection: "outbound",
        personaId: null,
        personaDisplayName: null,
        authState: "external_public",
        startedAt: NOW,
        transcript: liveEntries,
        vocalis: { status: "connected" },
        recordCalls: false,
      }).success,
    ).toBe(false);
  });
});
