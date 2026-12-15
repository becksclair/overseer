import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { Ledger } from "./ledger.ts";
import { currentOwner } from "./routine-transcripts.ts";
import { createControlService } from "./service.ts";
import { migrateWatchRules, WatchRuleStore, WatchTriageBusyError } from "./watch-rule-store.ts";
import { WatchRulesBroker, type WatchEventRecord } from "./watch-rules.ts";

const build = {
  source: "build",
  kind: "finished",
  eventId: "job-1",
  subjectId: "synthetic-project",
  title: "Synthetic build",
  summary: "Synthetic checks finished",
} as const;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

function ledgerPath() {
  const root = mkdtempSync(join(tmpdir(), "watch-claim-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "ledger.sqlite");
}

test("schema 50 upgrades in place and the first retry after process exit recovers only a badge", async () => {
  const path = ledgerPath();
  const prior = new Ledger(path);
  const old = new WatchRulesBroker({ store: new WatchRuleStore(prior.database) });
  const rule = old.addRule({ name: "Prior", kinds: ["other"], action: "badge" });
  const previous = await old.ingest({
    ...build,
    eventId: "before",
    kind: "other",
    subjectId: "prior",
  });
  prior.database.exec("DROP TABLE watch_event_claims; PRAGMA user_version=50");
  prior.close();

  // Exit from inside triage, before the broker can commit any decision or clean up.
  const child = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "--eval",
      `
    import { Ledger } from "./ledger.ts";
    import { WatchRuleStore } from "./watch-rule-store.ts";
    import { WatchRulesBroker } from "./watch-rules.ts";
    const db = new Ledger(process.env.TEST_PATH);
    await new WatchRulesBroker({
      store: new WatchRuleStore(db.database),
      triageAmbiguous: async () => process.exit(42),
    }).ingest(JSON.parse(process.env.TEST_EVENT));
  `,
    ],
    {
      cwd: import.meta.dir,
      env: { PATH: process.env.PATH, TEST_PATH: path, TEST_EVENT: JSON.stringify(build) },
    },
  );
  expect(child.exitCode, child.stderr.toString()).toBe(42);
  const ledger = new Ledger(path);
  cleanups.push(() => ledger.close());
  const store = new WatchRuleStore(ledger.database);
  expect(ledger.database.query("PRAGMA user_version").get()).toEqual({
    user_version: SCHEMA_VERSION,
  });
  expect(store.findRule(rule.id)).toEqual(rule);
  const claim = store.triageClaim(build.eventId);
  expect(claim?.digest).toHaveLength(64);
  for (const text of [build.summary, build.title, build.subjectId])
    expect(JSON.stringify(claim)).not.toContain(text);
  let calls = 0;
  const broker = new WatchRulesBroker({
    store,
    triageAmbiguous: async () => {
      calls++;
      return "nudge";
    },
    deliverNudge: () => {
      calls++;
      return true;
    },
  });
  for (const change of [
    { source: "t3" as const, kind: "completed" },
    { summary: "changed" },
    { subjectId: "another" },
    { title: "changed" },
    { observedAt: "2026-01-01T00:00:00Z" },
  ]) {
    await expect(broker.ingest({ ...build, ...change })).rejects.toThrow("different input");
  }
  expect(store.triageClaim(build.eventId)).toEqual(claim);
  const recovered = await broker.ingest({ ...build, kind: " FINISHED " });
  expect(recovered).toMatchObject({ ...build, delivery: "badge" });
  expect(store.triageClaim(build.eventId)).toBeNull();
  expect(broker.unreadBadges()).toEqual([previous!, recovered!]);
  broker.clearUnread();
  expect(await broker.ingest(build)).toBeUndefined();
  expect(broker.unreadBadges()).toEqual([]);
  expect(calls).toBe(0);
});

test("a live peer gets 503, recovery beats a late answer even after a rule change and ack", async () => {
  const path = ledgerPath();
  using db = new Database(path);
  migrateWatchRules(db);
  let now = 1_000;
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<"nudge">();
  const delivered: WatchEventRecord[] = [];
  let sends = 0;
  const original = new WatchRulesBroker({
    store: new WatchRuleStore(db),
    now: () => now,
    triageAmbiguous: () => {
      sends++;
      started.resolve();
      return response.promise;
    },
    onDeliver: (event) => delivered.push(event),
  });
  const first = original.ingest(build);
  await started.promise;
  await expect(original.ingest({ ...build, summary: "other" })).rejects.toThrow("different input");

  const ledger = new Ledger(path);
  cleanups.push(() => ledger.close());
  const store = new WatchRuleStore(ledger.database);
  const peer = new WatchRulesBroker({
    store,
    now: () => now,
    triageAmbiguous: async () => {
      sends++;
      return "silent";
    },
  });
  await expect(peer.ingest(build)).rejects.toThrow(WatchTriageBusyError);
  const standalone = new WatchRulesBroker({ store, now: () => now });
  const service = createControlService({
    ledger,
    port: 0,
    authenticate: () => true,
    watchRules: standalone,
  });
  cleanups.push(() => service.close());
  const post = () =>
    fetch(`http://127.0.0.1:${service.port}/v1/watch-events`, {
      method: "POST",
      body: JSON.stringify(build),
    });
  expect((await post()).status).toBe(503);
  standalone.addRule({ name: "New rule", action: "nudge" });
  now += 29_999;
  expect((await post()).status).toBe(503);
  expect(store.hasSeen(build.eventId)).toBe(false);
  expect(() => standalone.recordUnread({ ...build, observedAt: "t", delivery: "badge" })).toThrow(
    WatchTriageBusyError,
  );
  now++;
  const recovered = await post();
  expect(recovered.status).toBe(201);
  expect((await recovered.json()).event.delivery).toBe("badge");
  expect(standalone.unreadBadges()).toHaveLength(1);
  standalone.clearUnread();
  response.resolve("nudge");
  expect(await first).toBeUndefined();
  expect(delivered).toEqual([]);
  expect(sends).toBe(1);
  expect(await (await post()).json()).toEqual({ duplicate: true });
  expect(standalone.unreadBadges()).toEqual([]);
});

test("a same-broker retry at the deadline settles all waiters before a late nudge", async () => {
  let now = 0;
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<"nudge">();
  const delivered: WatchEventRecord[] = [];
  let calls = 0;
  const broker = new WatchRulesBroker({
    now: () => now,
    triageAmbiguous: () => {
      calls++;
      started.resolve();
      return response.promise;
    },
    onDeliver: (event) => delivered.push(event),
  });
  const first = broker.ingest(build);
  await started.promise;
  now = 29_999;
  const joined = broker.ingest(build);
  await Bun.sleep(0);
  expect(delivered).toEqual([]);
  now++;
  await expect(broker.ingest({ ...build, title: "Changed" })).rejects.toThrow("different input");
  expect(delivered).toEqual([]);
  const retry = broker.ingest(build);
  await Bun.sleep(0);
  const beforeAnswer = broker.unreadBadges();
  broker.clearUnread();
  response.resolve("nudge");
  const result = await first;
  expect(result?.delivery).toBe("badge");
  expect(beforeAnswer).toEqual([result!]);
  expect(await joined).toBeUndefined();
  expect(await retry).toBeUndefined();
  expect(delivered).toEqual([result!]);
  expect(broker.unreadBadges()).toEqual([]);
  expect(calls).toBe(1);
});

test("a failed deadline commit rejects all waiters and leaves the claim for coalesced recovery", async () => {
  using db = new Database(":memory:");
  migrateWatchRules(db);
  const store = new WatchRuleStore(db);
  let now = 0;
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<"nudge">();
  let calls = 0;
  const broker = new WatchRulesBroker({
    store,
    now: () => now,
    triageAmbiguous: () => {
      calls++;
      started.resolve();
      return response.promise;
    },
  });
  db.exec(
    "CREATE TRIGGER reject_event BEFORE INSERT ON watch_events BEGIN SELECT RAISE(ABORT, 'fixture failure'); END",
  );
  const first = broker.ingest(build);
  await started.promise;
  now = 30_000;
  const retry = broker.ingest(build);
  const outcomes = await Promise.allSettled([first, retry]);
  for (const outcome of outcomes) {
    expect(outcome).toMatchObject({ status: "rejected", reason: { message: "fixture failure" } });
  }
  expect(store.triageClaim(build.eventId)).not.toBeNull();
  expect(store.hasSeen(build.eventId)).toBe(false);
  db.exec("DROP TRIGGER reject_event");
  response.resolve("nudge");
  await Bun.sleep(0);
  expect(store.hasSeen(build.eventId)).toBe(false);
  broker.addRule({ name: "Related", action: "badge", kinds: ["related"] });
  await broker.ingest({ ...build, eventId: "related", kind: "related" });
  expect(await broker.ingest(build)).toBeUndefined();
  expect(store.hasSeen(build.eventId)).toBe(true);
  expect(store.triageClaim(build.eventId)).toBeNull();
  expect(broker.unreadBadges().map((x) => x.eventId)).toEqual(["related"]);
  expect(calls).toBe(1);
});

test("capacity protects recent claims and lets free, deterministic and anonymous events through", async () => {
  using db = new Database(":memory:");
  migrateWatchRules(db);
  const store = new WatchRuleStore(db);
  const owner = currentOwner();
  const token = store.claimTriage("old", "digest", owner, 0)!;
  for (let i = 1; i < 1000; i++) store.claimTriage("seed-" + i, "digest", owner, i);
  let now = 86_399_999;
  let calls = 0;
  const broker = new WatchRulesBroker({
    store,
    now: () => now,
    triageAmbiguous: async (event) => {
      calls++;
      expect(store.triageClaim(event.eventId)).toBeNull();
      return "silent";
    },
  });
  await expect(broker.ingest(build)).rejects.toThrow(WatchTriageBusyError);
  await expect(broker.ingest({ ...build, source: "t3" })).rejects.toThrow(WatchTriageBusyError);
  expect(calls).toBe(0);
  expect(store.triageClaim("old")?.token).toBe(token);
  for (const kind of ["completed", "failed", "waiting_question", "waiting_approval"]) {
    expect((await broker.ingest({ ...build, eventId: kind, source: "t3", kind }))?.delivery).toBe(
      "silent",
    );
  }
  expect((await broker.ingest({ ...build, eventId: undefined }))?.delivery).toBe("silent");
  broker.addRule({ name: "Free", kinds: ["free"], action: "badge" });
  expect((await broker.ingest({ ...build, eventId: "free", kind: "free" }))?.delivery).toBe(
    "badge",
  );
  expect(calls).toBe(5);
  now++;
  const late = { ...build, eventId: "old", observedAt: "t", delivery: "badge" as const };
  const replacement = store.claimTriage("new", "digest", owner, now);
  expect(replacement).toBeString();
  expect(store.triageClaim("old")).toBeNull();
  expect(store.triageClaim("seed-1")).not.toBeNull();
  expect(() => store.recordEvent(late, now, 0, true, 50, token)).toThrow(WatchTriageBusyError);
  expect(store.hasSeen("old")).toBe(false);
  expect(db.query("SELECT count(*) AS n FROM watch_event_claims").get()).toEqual({ n: 1000 });
});
