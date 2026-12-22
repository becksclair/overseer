import type { PhoneInboxItem, PhoneLineTranscriptEntry } from "@overseer/protocol";
import { describe, expect, test } from "bun:test";
import { PhoneInboxItemCard, type PhoneInboxItemCardProps } from "./phone-inbox.tsx";
import { mountComponent } from "./component-fixture.ts";

const FUTURE = "2099-01-01T00:00:00.000Z";

function makeTranscript(count: number): PhoneLineTranscriptEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `turn-${index + 1}`,
    role: index % 2 === 0 ? ("caller" as const) : ("assistant" as const),
    text: `Turn ${index + 1} placeholder.`,
    createdAt: "2026-12-19T10:01:00.000Z",
    sequence: index + 1,
  }));
}

function makeItem(entries: PhoneLineTranscriptEntry[]): PhoneInboxItem {
  return {
    itemId: "inbox-long-transcript",
    kind: "call_summary",
    priority: "normal",
    state: "unread",
    errandId: "errand-long",
    callSessionId: "call-long",
    sessionId: "session-long",
    title: "Taller Norte — confirmed",
    summary: "Confirmed.",
    lockScreenSummary: "Phone errand confirmed",
    scrubbedTranscript: entries,
    actions: [],
    deepLink: "overseer://phone-inbox/inbox-long-transcript",
    createdAt: "2026-12-19T10:01:00.000Z",
    updatedAt: "2026-12-19T10:01:10.000Z",
    expiresAt: FUTURE,
    dedupeKey: "phone-inbox:long",
  };
}

function createItemHarness(item: PhoneInboxItem) {
  const props: PhoneInboxItemCardProps = { item };
  const card = mountComponent(PhoneInboxItemCard, props, { nested: true });
  return {
    ...card,
    pressEarlier: () => card.fire("phone-inbox__transcript-earlier", "onClick"),
  };
}

describe("phone inbox long transcript reveal", () => {
  test("initially renders a bounded latest window including the final correction", () => {
    const entries = makeTranscript(250);
    entries[247] = {
      ...entries[247]!,
      text: "Corrección final: confirmación REF-9942, total 52,50 €.",
    };
    entries[248] = {
      ...entries[248]!,
      text: "Confirmado, anoto referencia REF-9942 y total 52,50 €.",
    };
    const longText = "🚲 café ".repeat(1000);
    entries[249] = { ...entries[249]!, text: longText };

    const harness = createItemHarness(makeItem(entries));
    const html = harness.markup();

    expect(html).toContain("Scrubbed transcript (250)");
    expect(html).toContain("Corrección final: confirmación REF-9942, total 52,50 €.");
    expect(html).toContain("Confirmado, anoto referencia REF-9942 y total 52,50 €.");
    expect(html).toContain(longText.trim());
    expect(html).not.toContain("Turn 1 placeholder.");
    expect(html).not.toContain("Turn 100 placeholder.");
    expect(harness.elements("phone-inbox__turn").length).toBeLessThan(250);
    expect(harness.elements("phone-inbox__turn").length).toBeGreaterThan(0);
    expect(harness.markup()).toContain("Showing latest");
    expect(harness.element("phone-inbox__transcript-earlier").props.children).toBeDefined();
  });

  test("progressively reveals earlier entries in bounded batches until all are visible", () => {
    const entries = makeTranscript(250);
    const harness = createItemHarness(makeItem(entries));
    const initialCount = harness.elements("phone-inbox__turn").length;
    expect(initialCount).toBeLessThan(250);
    expect(initialCount).toBeGreaterThan(0);
    expect(harness.markup()).not.toContain("Turn 1 placeholder.");
    expect(harness.markup()).toContain("Turn 250 placeholder.");

    harness.pressEarlier();
    const secondCount = harness.elements("phone-inbox__turn").length;
    expect(secondCount).toBeGreaterThan(initialCount);
    expect(secondCount).toBeLessThan(250);
    expect(secondCount - initialCount).toBe(initialCount);

    let previousCount = secondCount;
    while (harness.elements("phone-inbox__transcript-earlier").length > 0) {
      harness.pressEarlier();
      const currentCount = harness.elements("phone-inbox__turn").length;
      expect(currentCount).toBeGreaterThan(previousCount);
      expect(currentCount - previousCount).toBeLessThanOrEqual(initialCount);
      previousCount = currentCount;
      if (previousCount > 1000) throw new Error("Reveal loop did not converge");
    }

    expect(harness.elements("phone-inbox__turn").length).toBe(250);
    expect(harness.markup()).toContain("Turn 1 placeholder.");
    expect(harness.markup()).toContain("Turn 250 placeholder.");
    expect(harness.elements("phone-inbox__transcript-earlier").length).toBe(0);
  });
});
