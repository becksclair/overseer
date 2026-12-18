import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createWatchTriage } from "@overseer/provider-openai";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateWatchRules, WatchRuleStore } from "./watch-rule-store.ts";
import { WatchRulesBroker, type WatchEventInput, type WatchEventRecord } from "./watch-rules.ts";

const failedBuild: WatchEventInput = {
  eventId: "build-1",
  source: "build",
  subjectId: "desktop",
  kind: "failed",
  title: "Test build",
  summary: "Typecheck failed",
};

/** A stand-in Decisions endpoint that counts its requests. */
const decisions = (respond: () => Promise<Response>) => {
  let requests = 0;
  const fetcher = (async () => {
    requests += 1;
    return respond();
  }) as unknown as typeof fetch;
  return { fetcher, requests: () => requests };
};

/** A Decisions answer naming `choice` with `confidence`. */
const verdict = (choice: string, confidence: number) => () =>
  Promise.resolve(Response.json({ answers: [{ choice, confidence }] }));

/** How the broker delivers an ambiguous build event triaged through a stubbed Decisions API. */
const triaged = async (respond: () => Promise<Response>, event: Partial<WatchEventInput> = {}) => {
  const api = decisions(respond);
  const errors: unknown[] = [];
  const broker = new WatchRulesBroker({
    triageAmbiguous: createWatchTriage({ apiKey: "key", fetch: api.fetcher }),
    onError: (error) => errors.push(error),
  });
  const record = await broker.ingest({ ...failedBuild, kind: "log", ...event });
  return {
    delivery: record?.delivery,
    unread: broker.unreadBadges().length,
    errors: errors.length,
    requests: api.requests(),
  };
};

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

  test("rules, unread fallback, coalescing, and acknowledgments survive reopening SQLite", async () => {
    const root = mkdtempSync(join(tmpdir(), "overseer-watch-"));
    const path = join(root, "ledger.sqlite");
    let database = new Database(path, { strict: true });
    const delivered: WatchEventRecord[] = [];
    let now = Date.parse("2026-12-01T10:00:00Z");
    const openBroker = () =>
      new WatchRulesBroker({
        store: new WatchRuleStore(database),
        now: () => now,
        coalesceWindowSeconds: 30,
        deliverNudge: () => false,
        onDeliver: (event) => delivered.push(event),
      });
    const restart = () => {
      database.close();
      database = new Database(path, { strict: true });
      return openBroker();
    };

    try {
      migrateWatchRules(database);
      let broker = openBroker();
      const rule = broker.addRule({ name: "Build failures", kinds: ["failed"], action: "nudge" });
      const first = await broker.ingest(failedBuild);
      expect(first?.matchedRuleId).toBe(rule.id);

      broker = restart();
      expect(broker.listRules()).toEqual([rule]);
      expect(broker.unreadBadges()).toEqual([first!]);
      expect(delivered).toEqual([first!]);
      expect(await broker.ingest(failedBuild)).toBeUndefined();
      broker.clearUnread();

      now += 1_000;
      const coalesced = { ...failedBuild, eventId: "build-2" };
      expect(await broker.ingest(coalesced)).toBeUndefined();
      const anotherSource = { ...failedBuild, source: "t3", eventId: "t3-1" } as const;
      expect(await broker.ingest(anotherSource)).toMatchObject({ eventId: "t3-1" });

      broker = restart();
      expect(broker.unreadBadges().map(({ eventId }) => eventId)).toEqual(["t3-1"]);
      expect(await broker.ingest(failedBuild)).toBeUndefined();
      broker.recordUnread(first!);
      expect(broker.unreadBadges().map(({ eventId }) => eventId)).toEqual(["t3-1"]);

      now += 29_000;
      expect(await broker.ingest(coalesced)).toBeUndefined();
      expect(await broker.ingest({ ...failedBuild, eventId: "build-3" })).toMatchObject({
        eventId: "build-3",
      });
      expect(delivered.map(({ eventId }) => eventId)).toEqual(["build-1", "t3-1", "build-3"]);
      expect(broker.removeRule(rule.id)).toBe(true);
      expect(restart().listRules()).toEqual([]);
    } finally {
      database.close();
      rmSync(root, { force: true, recursive: true });
    }
  });

  test("bounds retention independently so suppressed traffic cannot evict alerts", async () => {
    using database = new Database(":memory:", { strict: true });
    migrateWatchRules(database);
    const broker = new WatchRulesBroker({ store: new WatchRuleStore(database), maxUnread: 10 });
    broker.addRule({ name: "Build failures", kinds: ["failed"], action: "badge" });
    for (let i = 0; i <= 1_000; i++) {
      await broker.ingest({ ...failedBuild, eventId: `alert-${i}`, subjectId: undefined });
    }
    for (let i = 0; i <= 1_000; i++) {
      await broker.ingest({ ...failedBuild, eventId: `silent-${i}`, kind: "started" });
    }

    const rowCount = database.query(
      "SELECT alert, count(*) AS count FROM watch_events GROUP BY alert",
    );
    expect(rowCount.all()).toEqual([
      { alert: 0, count: 1_000 },
      { alert: 1, count: 1_000 },
    ]);
    expect(broker.unreadBadges().map(({ eventId }) => eventId)).toEqual(
      Array.from({ length: 10 }, (_, i) => `alert-${991 + i}`),
    );
    expect(await broker.ingest({ ...failedBuild, eventId: "alert-1" })).toBeUndefined();
    expect(await broker.ingest({ ...failedBuild, eventId: "silent-1" })).toBeUndefined();
    expect(await broker.ingest({ ...failedBuild, eventId: "alert-0" })).toMatchObject({
      eventId: "alert-0",
    });
  });

  test("concurrent retries wait for one triage and one committed delivery", async () => {
    const triage = Promise.withResolvers<"badge">();
    const delivered: WatchEventRecord[] = [];
    let triageCalls = 0;
    const broker = new WatchRulesBroker({
      triageAmbiguous: () => {
        triageCalls += 1;
        return triage.promise;
      },
      onDeliver: (event) => delivered.push(event),
    });
    const first = broker.ingest(failedBuild);
    let retryFinished = false;
    const retry = broker.ingest(failedBuild).then((result) => {
      retryFinished = true;
      return result;
    });
    await Bun.sleep(0);
    const retryFinishedBeforeCommit = retryFinished;
    triage.resolve("badge");
    expect(await first).toMatchObject({ eventId: failedBuild.eventId });
    expect(await retry).toBeUndefined();
    expect(retryFinishedBeforeCommit).toBe(false);
    expect(triageCalls).toBe(1);
    expect(delivered).toHaveLength(1);
    expect(broker.unreadBadges()).toEqual(delivered);
  });

  test("concurrent retries fail with the original if SQLite cannot commit the event", async () => {
    const database = new Database(":memory:", { strict: true });
    migrateWatchRules(database);
    const triageStarted = Promise.withResolvers<void>();
    const triage = Promise.withResolvers<"badge">();
    const broker = new WatchRulesBroker({
      store: new WatchRuleStore(database),
      triageAmbiguous: () => {
        triageStarted.resolve();
        return triage.promise;
      },
    });
    const outcomes = Promise.allSettled([broker.ingest(failedBuild), broker.ingest(failedBuild)]);
    await triageStarted.promise;
    database.close();
    triage.resolve("badge");
    expect((await outcomes).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
  });

  const failed = { delivery: "badge" as const, unread: 1, errors: 1, requests: 1 };
  const quiet = { delivery: "silent" as const, unread: 0, errors: 0, requests: 1 };
  test.each([
    ["HTTP 503", () => Promise.resolve(new Response("", { status: 503 })), failed],
    ["a refused connection", () => Promise.reject(new TypeError("connection refused")), failed],
    ["a timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError")), failed],
    ["a reply that is not JSON", () => Promise.resolve(new Response("not json")), failed],
    ["an unsure answer", verdict("nudge", 0.4), quiet],
    ["no answers", () => Promise.resolve(Response.json({})), quiet],
    ["a choice it was not offered", verdict("bogus", 0.9), quiet],
    ["a confident answer", verdict("silent", 0.9), quiet],
  ] as const)("Decisions triage after %s is recorded as expected", async (_, respond, expected) => {
    // A failed request keeps the event unread and is reported once; an answer is used as given.
    expect(await triaged(respond)).toEqual(expected);
  });

  test("a known T3 kind is never sent to a failing Decisions API", async () => {
    const refused = triaged(() => Promise.reject(new TypeError("connection refused")), {
      source: "t3",
      kind: "failed",
    });
    expect(await refused).toEqual({
      delivery: "nudge",
      unread: 0,
      errors: 0,
      requests: 0,
    });
  });

  test("preferredDelivery bypasses rules and triage while preserving dedupe, coalescing, unread badges, deliverNudge, and onDeliver", async () => {
    let triageCalls = 0;
    const nudged: WatchEventRecord[] = [];
    const delivered: WatchEventRecord[] = [];
    let acceptNudge = false;
    let now = Date.parse("2026-12-18T10:00:00Z");

    const broker = new WatchRulesBroker({
      readOnlyConnectorLaneAvailable: true,
      now: () => now,
      coalesceWindowSeconds: 30,
      triageAmbiguous: async () => {
        triageCalls += 1;
        return "badge";
      },
      deliverNudge: (event) => {
        nudged.push(event);
        return acceptNudge;
      },
      onDeliver: (event) => delivered.push(event),
    });

    // Deterministic rule that would otherwise force "silent" for all connector events.
    broker.addRule({
      name: "Silence connector events",
      source: "connector",
      action: "silent",
    });

    // 1. preferredDelivery: "nudge" when no live call accepts -> stays unread, invokes deliverNudge & onDeliver.
    const unackedNudge = await broker.ingest({
      eventId: "conn-nudge-1",
      source: "connector",
      subjectId: "whatsapp:chat-1",
      kind: "whatsapp.chat_activity",
      title: "WhatsApp",
      summary: "New message from Alice",
      preferredDelivery: "nudge",
    });
    expect(unackedNudge?.delivery).toBe("nudge");
    expect(unackedNudge?.matchedRuleId).toBeUndefined();
    expect(triageCalls).toBe(0);
    expect(nudged).toHaveLength(1);
    expect(broker.unreadBadges().map((e) => e.eventId)).toEqual(["conn-nudge-1"]);
    expect(delivered.map((e) => e.eventId)).toEqual(["conn-nudge-1"]);

    // Deduplicate identical eventId.
    expect(
      await broker.ingest({
        eventId: "conn-nudge-1",
        source: "connector",
        subjectId: "whatsapp:chat-1",
        kind: "whatsapp.chat_activity",
        title: "WhatsApp",
        summary: "New message from Alice",
        preferredDelivery: "nudge",
      }),
    ).toBeUndefined();

    // Coalesce second alert for the same (source, subjectId) inside coalesceWindowSeconds.
    now += 5_000;
    expect(
      await broker.ingest({
        eventId: "conn-nudge-2",
        source: "connector",
        subjectId: "whatsapp:chat-1",
        kind: "whatsapp.chat_activity",
        title: "WhatsApp",
        summary: "Second message from Alice",
        preferredDelivery: "nudge",
      }),
    ).toBeUndefined();

    // 2. preferredDelivery: "nudge" accepted by live call -> acknowledged unread (not in unreadBadges).
    now += 35_000;
    acceptNudge = true;
    const ackedNudge = await broker.ingest({
      eventId: "conn-nudge-3",
      source: "connector",
      subjectId: "whatsapp:chat-1",
      kind: "whatsapp.chat_activity",
      title: "WhatsApp",
      summary: "Follow-up from Alice",
      preferredDelivery: "nudge",
    });
    expect(ackedNudge?.delivery).toBe("nudge");
    expect(nudged.map((e) => e.eventId)).toEqual(["conn-nudge-1", "conn-nudge-3"]);
    expect(broker.unreadBadges().map((e) => e.eventId)).toEqual(["conn-nudge-1"]);

    // 3. preferredDelivery: "badge" -> persists unread badge, does not call deliverNudge, calls onDeliver.
    const badged = await broker.ingest({
      eventId: "conn-badge-1",
      source: "connector",
      subjectId: "whatsapp:chat-2",
      kind: "whatsapp.chat_activity",
      title: "WhatsApp",
      summary: "Message from Bob",
      preferredDelivery: "badge",
    });
    expect(badged?.delivery).toBe("badge");
    expect(nudged).toHaveLength(2);
    expect(broker.unreadBadges().map((e) => e.eventId)).toEqual(["conn-nudge-1", "conn-badge-1"]);

    // 4. preferredDelivery: "silent" -> overrides default/triage, no badge, no nudge, still invokes onDeliver.
    const silenced = await broker.ingest({
      eventId: "conn-silent-1",
      source: "connector",
      subjectId: "whatsapp:chat-3",
      kind: "whatsapp.chat_activity",
      title: "WhatsApp",
      summary: "Quiet update",
      preferredDelivery: "silent",
    });
    expect(silenced?.delivery).toBe("silent");
    expect(nudged).toHaveLength(2);
    expect(broker.unreadBadges().map((e) => e.eventId)).toEqual(["conn-nudge-1", "conn-badge-1"]);
    expect(delivered.map((e) => e.eventId)).toEqual([
      "conn-nudge-1",
      "conn-nudge-3",
      "conn-badge-1",
      "conn-silent-1",
    ]);
    expect(triageCalls).toBe(0);
  });

  test("preferredDelivery is included in retry digest consistency check and connector fail-closed still applies", async () => {
    const closedBroker = new WatchRulesBroker({ readOnlyConnectorLaneAvailable: false });
    await expect(
      closedBroker.ingest({
        eventId: "conn-closed-1",
        source: "connector",
        kind: "whatsapp.chat_activity",
        title: "WhatsApp",
        summary: "Blocked event",
        preferredDelivery: "badge",
      }),
    ).rejects.toThrow(/fail closed/i);

    const triage = Promise.withResolvers<"badge">();
    const broker = new WatchRulesBroker({
      readOnlyConnectorLaneAvailable: true,
      triageAmbiguous: () => triage.promise,
    });
    const first = broker.ingest({
      eventId: "conn-digest-1",
      source: "connector",
      kind: "whatsapp.chat_activity",
      title: "WhatsApp",
      summary: "Same summary",
    });
    const mismatchedRetry = broker.ingest({
      eventId: "conn-digest-1",
      source: "connector",
      kind: "whatsapp.chat_activity",
      title: "WhatsApp",
      summary: "Same summary",
      preferredDelivery: "nudge",
    });
    await expect(mismatchedRetry).rejects.toThrow(/different input/i);
    triage.resolve("badge");
    expect((await first)?.delivery).toBe("badge");
  });
});
