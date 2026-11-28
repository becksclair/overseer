import { describe, expect, test } from "bun:test";
import { WatchRulesBroker, type WatchEventRecord } from "./watch-rules.ts";

describe("WatchRulesBroker (Phase 3)", () => {
  test("applies deterministic rules before optional ambiguous triage and deduplicates by eventId", async () => {
    let triageCalls = 0;
    const delivered: WatchEventRecord[] = [];
    const broker = new WatchRulesBroker({
      triageAmbiguous: async () => {
        triageCalls += 1;
        return "badge";
      },
      onDeliver: (ev) => delivered.push(ev),
    });

    const rule = broker.addRule({
      name: "Interrupt on failed release",
      source: "build",
      kinds: ["failed"],
      containsText: "release",
      action: "nudge",
    });

    // Matches deterministic rule -> nudge without paying for triage.
    const matched = await broker.ingest({
      eventId: "evt-1",
      source: "build",
      kind: "failed",
      title: "release:mac",
      summary: "Release signing failed on step 2.",
    });
    expect(matched?.delivery).toBe("nudge");
    expect(matched?.matchedRuleId).toBe(rule.id);
    expect(triageCalls).toBe(0);

    // Duplicate eventId ignored.
    expect(
      await broker.ingest({
        eventId: "evt-1",
        source: "build",
        kind: "failed",
        title: "release:mac",
        summary: "Release signing failed on step 2.",
      }),
    ).toBeUndefined();

    // Unmatched event falls through to ambiguous triage -> badge inbox.
    const unmatched = await broker.ingest({
      eventId: "evt-2",
      source: "build",
      kind: "completed",
      title: "unit tests",
      summary: "All tests passed.",
    });
    expect(unmatched?.delivery).toBe("badge");
    expect(triageCalls).toBe(1);
    expect(broker.unreadBadges()).toHaveLength(1);
    expect(delivered).toHaveLength(2);
  });

  test("fails closed for connector events when no read-only background instance is verified", async () => {
    const broker = new WatchRulesBroker({ readOnlyConnectorLaneAvailable: false });
    await expect(
      broker.ingest({
        source: "connector",
        kind: "email",
        title: "Mail",
        summary: "New message",
      }),
    ).rejects.toThrow(/fail closed/i);

    const safeBroker = new WatchRulesBroker({ readOnlyConnectorLaneAvailable: true });
    const ok = await safeBroker.ingest({
      source: "connector",
      kind: "email",
      title: "Mail",
      summary: "New message",
    });
    expect(ok?.delivery).toBe("silent");
  });

  test("a rejected event does not consume its eventId, so a corrected retry is delivered", async () => {
    const broker = new WatchRulesBroker();
    await expect(
      broker.ingest({ eventId: "build-42", source: "build", kind: "ci", title: "CI", summary: "" }),
    ).rejects.toThrow(/required/);
    const retried = await broker.ingest({
      eventId: "build-42",
      source: "build",
      kind: "ci",
      title: "CI",
      summary: "Checks passed",
    });
    expect(retried?.eventId).toBe("build-42");
  });
});
