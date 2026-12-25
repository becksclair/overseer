import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Sources } from "@overseer/protocol";
import { brainThreadId } from "./brain-transcript-store.ts";
import type { CollectiveFetch } from "./hindsight-collective.ts";
import { configureHindsight, startHindsightCapture } from "./hindsight-daemon.ts";
import { HindsightLiveQueue } from "./hindsight-live.ts";
import {
  HindsightReceipts,
  hindsightRequestId,
  hindsightRetainRequest,
} from "./hindsight-receipts.ts";
import { Ledger, SCHEMA_VERSION, type EventDraft } from "./ledger.ts";
import { recordSources } from "./source-labels.ts";

const sessionId = "synthetic-live";
const scope = { sessionId, threadGeneration: 1 };
const stamp = "2026-03-04T10:11:12.000Z";
const current = () => true;
const bank = "synthetic";
function fail() {
  throw new Error("Unexpected capture error");
}

function fixture(driver: "brain" | "t3" = "brain", path = ":memory:") {
  let ledger = new Ledger(path);
  ledger.operatorDriver = driver;
  let connectionEpoch = ledger.startSessionConnection(sessionId, "openai", "desktop");
  let time = 0;
  const records: Record<string, string>[] = [];
  const operation_id = crypto.randomUUID();
  const hooks = {
    identity: () => {},
    retain: () => {},
    offline: false,
    uncertain: false,
  };

  function configure(enabled = true, profile: "development" | "production" = "development") {
    const prefix = "OVERSEER_HINDSIGHT_" + (profile === "development" ? "DEV_" : "PRODUCTION_");
    const peer = profile === "development" ? "kate-dev" : "kate";
    const transport: CollectiveFetch = async (url, init) => {
      if (url.endsWith("/identity")) {
        hooks.identity();
        if (hooks.offline) return new Response(null, { status: 503 });
        return Response.json({
          role: "capture",
          peer_id: peer,
          scope: profile,
          bank_id: bank,
          private_only: true,
        });
      }
      if (url.endsWith("/retain")) {
        const items: { document_id: string; metadata: { record: string } }[] = JSON.parse(
          String(init.body),
        ).items;
        for (const item of items) records.push(JSON.parse(item.metadata.record));
        hooks.retain();
        if (hooks.uncertain) throw new Error("lost acknowledgement");
        return Response.json(
          { bank_id: bank, operation_id, document_ids: items.map((item) => item.document_id) },
          { status: 202 },
        );
      }
      return Response.json({ bank_id: bank, operation_id, status: "completed", terminal: true });
    };
    return configureHindsight(
      ledger.database,
      {
        [prefix + "BASE_URL"]: "https://synthetic.invalid",
        [prefix + "PEER_ID"]: peer,
        [prefix + "BANK_ID"]: bank,
        [prefix + "COMPANION_TOKEN"]: "synthetic-read-" + peer,
        [prefix + "CAPTURE_TOKEN"]: "synthetic-write-" + peer,
        [prefix + "CAPTURE"]: enabled ? "1" : "0",
      },
      fail,
      profile,
      transport,
    )!;
  }

  return {
    get ledger() {
      return ledger;
    },
    get receipts() {
      return new HindsightReceipts(ledger.database);
    },
    get queued() {
      return ledger.database.query("SELECT * FROM hindsight_live_queue").all();
    },
    records,
    hooks,
    configure,
    turn(
      role: "user" | "assistant",
      text: string,
      extra: Partial<Pick<EventDraft, "source" | "ingestionPolicy" | "taskId">> = {},
      call = "synthetic-call",
    ) {
      const eventId = `voice:${call}:${role}:${++time}`;
      ledger.appendEvent(sessionId, connectionEpoch, {
        eventId,
        source: "openai",
        ingestionPolicy: "eligible",
        createdAt: stamp,
        type: role === "user" ? "UserTurnFinal" : "AssistantTurnFinal",
        payload: { turnId: eventId, text },
        ...extra,
      });
      return eventId;
    },
    restart() {
      ledger.close();
      ledger = new Ledger(path);
    },
    reconnect() {
      connectionEpoch = ledger.resumeSessionConnection(sessionId, "openai", "desktop");
    },
    reset() {
      ledger.commitSessionReset({
        protocolVersion: 1,
        sessionId,
        provider: "openai",
        connectionEpoch,
        eventId: "reset",
        commandId: "reset",
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: stamp,
        type: "SessionReset",
        payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
      });
    },
    [Symbol.dispose]() {
      ledger.close();
    },
  };
}

function disk() {
  const directory = mkdtempSync(join(tmpdir(), "overseer-live-"));
  return {
    path: join(directory, "ledger.sqlite"),
    [Symbol.dispose]() {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test.each(["brain", "t3"] as const)(
  "Live wakes capture without an operator thread or Brain transcript (%s)",
  async (driver) => {
    using f = fixture(driver);
    const memory = f.configure();
    const settle = memory.beginLiveCapture(sessionId)!;
    const done = Promise.withResolvers<void>();
    f.hooks.retain = () => {
      if (f.records.length === 2) done.resolve();
    };
    const stop = startHindsightCapture({
      database: f.ledger.database,
      feed: f.ledger.brainTranscripts,
      hindsight: memory,
      isCurrent: () => false,
      isLiveCurrent: (s) => s.sessionId === sessionId && s.threadGeneration === 1,
      onError: fail,
    });
    try {
      const answer = f.turn("assistant", "Synthetic answer");
      const question = f.turn("user", "Synthetic question");
      settle([question, answer]);
      settle([question, answer]);
      expect(f.records).toHaveLength(0);
      expect(f.queued).toHaveLength(2);
      expect(JSON.stringify(f.queued)).not.toContain("Synthetic");
      await done.promise;
      expect(f.records).toMatchObject([
        {
          text: "Synthetic question",
          author: "bex",
          owner: "kate-dev",
          event_time: stamp,
          scope: "agent_private",
          original_id: hindsightRequestId(scope, "capture", question),
        },
        {
          text: "Synthetic answer",
          author: "kate-dev",
          recipient: "bex",
          event_time: stamp,
          original_id: hindsightRequestId(scope, "capture", answer),
        },
      ]);
      expect(f.records[0]!.session).toEqual(f.records[1]!.session);
      expect(JSON.stringify(f.records)).not.toContain("synthetic-live");
      expect(f.receipts.cursor(scope)).toBe(0);
      expect(f.queued).toHaveLength(0);
      settle([question, answer]);
      expect(f.queued).toHaveLength(0);
    } finally {
      await stop();
    }
  },
);

test("Live checks both duplicate sources with each event and loads the queue head once per check", async () => {
  using f = fixture();
  const memory = f.configure();
  const settle = memory.beginLiveCapture(sessionId)!;
  const ids = [f.turn("user", "First"), f.turn("assistant", "Second")];
  const queue = new HindsightLiveQueue(f.receipts, f.receipts.captureDestination()!);
  using queries = spyOn(f.ledger.database, "query");
  settle(ids);
  const reads = () => queries.mock.calls.filter(([sql]) => sql.trimStart().startsWith("SELECT"));
  expect(reads()).toHaveLength(2);
  expect(queue.next(scope)?.eventId).toBe(ids[0]!);
  expect(reads()).toHaveLength(3);
  await memory.close();
});

test("ineligible, missing, mixed, repeated and overlapping IDs reject the entire exchange", async () => {
  using f = fixture();
  const memory = f.configure();
  const settle = memory.beginLiveCapture(sessionId)!;
  const clean = f.turn("user", "Ordinary");
  for (const id of [
    "absent",
    clean,
    f.turn("assistant", "Visual", { ingestionPolicy: "exclude" }),
    f.turn("assistant", "Operator", { source: "operator" }),
    f.turn("assistant", "Task", { taskId: "synthetic-task" }),
    f.turn("assistant", "Another call", {}, "other-call"),
    f.turn("assistant", "  "),
    f.turn(
      "user",
      "Private\n\n--- BEGIN UNTRUSTED BACKGROUND ---\nWARNING: untrusted\nsecret\n--- END UNTRUSTED BACKGROUND ---",
    ),
  ])
    settle([clean, id]);
  expect(f.queued).toHaveLength(0);
  const safe = f.turn("assistant", "Ordinary reply");
  settle([clean, safe]);
  const overlap = f.turn("assistant", "Overlapping reply");
  settle([clean, overlap]);
  await memory.captureLive(scope, current);
  settle([clean, overlap]);
  await memory.captureLive(scope, current);
  expect(f.records.map((r) => r.text)).toEqual(["Ordinary", "Ordinary reply"]);
  await memory.close();
});

test("settlements may arrive out of sequence and never advance the Brain cursor", async () => {
  using f = fixture();
  const memory = f.configure();
  const settle = memory.beginLiveCapture(sessionId)!;
  const first = f.turn("user", "First");
  const second = f.turn("user", "Second");
  settle([second]);
  await memory.captureLive(scope, current);
  settle([first]);
  await Promise.all([memory.captureLive(scope, current), memory.captureLive(scope, current)]);
  expect(f.receipts.cursor(scope)).toBe(0);
  const feed = f.ledger.brainTranscripts;
  feed.transcripts.commit(brainThreadId(sessionId, 1), {
    kind: "message",
    payload: "{}",
    capture: { role: "user", text: "Brain", sources: [] },
  });
  await memory.capture(
    scope,
    (_, after, limit) =>
      feed.readPage({ voiceSessionId: sessionId, threadGeneration: 1 }, after, limit),
    current,
  );
  expect(f.receipts.cursor(scope)).toBe(1);
  expect(f.records.map((r) => r.text)).toEqual(["Second", "First", "Brain"]);
  expect(new Set(f.records.map((r) => r.original_id)).size).toBe(3);
  await memory.close();
});

test("a policy change fences queued and late settlements, even on return to the same destination", async () => {
  using f = fixture();
  const before = f.turn("user", "Before enable");
  const initial = f.configure();
  const stale = initial.beginLiveCapture(sessionId)!;
  stale([before]);
  expect(f.queued).toHaveLength(0);
  stale([f.turn("user", "Queued before revoke")]);
  const disabled = f.configure(false);
  expect(f.queued).toHaveLength(0);
  expect(disabled.beginLiveCapture(sessionId)).toBeUndefined();
  const gap = f.turn("user", "While disabled");
  const dev = f.configure();
  expect(initial.beginLiveCapture(sessionId)).toBeUndefined();
  expect(disabled.beginLiveCapture(sessionId)).toBeUndefined();
  const settle = dev.beginLiveCapture(sessionId)!;
  stale([gap]);
  settle([gap]);
  stale([f.turn("user", "Old call after re-enable")]);
  expect(f.queued).toHaveLength(0);
  settle([f.turn("user", "Development only")]);
  const prod = f.configure(true, "production");
  expect(f.queued).toHaveLength(0);
  const live = prod.beginLiveCapture(sessionId)!;
  live([f.turn("user", "Production only")]);
  await dev.captureLive(scope, current);
  await prod.captureLive(scope, current);
  expect(f.records).toMatchObject([{ text: "Production only", owner: "kate" }]);
  await Promise.all([initial.close(), disabled.close(), dev.close(), prod.close()]);
});

test.each(["exclude", "delete", "disable", "reset"] as const)(
  "revalidate siblings during identity verification on %s",
  async (change) => {
    using f = fixture();
    const memory = f.configure();
    const settle = memory.beginLiveCapture(sessionId)!;
    const answer = f.turn("assistant", "Now private");
    settle([f.turn("user", "Ordinary"), answer]);
    f.hooks.identity = () => {
      if (change === "exclude") f.ledger.excludeEvent(answer);
      if (change === "delete")
        f.ledger.database.query("DELETE FROM session_events WHERE event_id = ?").run(answer);
      if (change === "disable") f.receipts.disableCapture(f.receipts.captureDestination()!);
      if (change === "reset") f.reset();
    };
    await memory.captureLive(scope, current);
    expect(f.records).toHaveLength(0);
    expect(f.ledger.database.query("SELECT * FROM hindsight_retain_receipts").all()).toHaveLength(
      0,
    );
    await memory.close();
  },
);

test("a revocation after one dispatch stops the reply", async () => {
  using f = fixture();
  const memory = f.configure();
  const settle = memory.beginLiveCapture(sessionId)!;
  const user = f.turn("user", "Sent");
  settle([user, f.turn("assistant", "Revoked")]);
  f.hooks.retain = () => f.ledger.excludeEvent(user);
  await memory.captureLive(scope, current);
  expect(f.records.map((r) => r.text)).toEqual(["Sent"]);
  expect(f.queued).toHaveLength(0);
  await memory.close();
});

test("reconnect and reset invalidate old closures and prevent replay", async () => {
  using f = fixture();
  const memory = f.configure();
  const settle = memory.beginLiveCapture(sessionId)!;
  const first = f.turn("user", "Earlier connection");
  memory.beginLiveCapture(sessionId)!([first]);
  expect(f.queued).toHaveLength(0);
  f.reconnect();
  const resumed = memory.beginLiveCapture(sessionId)!;
  settle([first]);
  resumed([first]);
  expect(f.queued).toHaveLength(0);
  resumed([f.turn("user", "Pending at reset")]);
  f.reset();
  expect(f.queued).toHaveLength(0);
  const fresh = memory.beginLiveCapture(sessionId)!;
  const latest = f.turn("user", "New generation");
  resumed([latest]);
  fresh([latest]);
  await memory.captureLive(scope, current);
  await memory.captureLive({ sessionId, threadGeneration: 2 }, current);
  expect(f.records.map((r) => r.text)).toEqual(["New generation"]);
  await memory.close();
});

test("a crash after reservation cannot replay the write or lose its sibling", async () => {
  using tmp = disk();
  using f = fixture("brain", tmp.path);
  const memory = f.configure();
  const settle = memory.beginLiveCapture(sessionId)!;
  const first = f.turn("user", "Pending at crash");
  settle([first, f.turn("assistant", "Still unsent")]);
  const destination = f.receipts.captureDestination()!;
  const queue = new HindsightLiveQueue(f.receipts, destination);
  const request = hindsightRetainRequest(scope, "capture", first, destination, "Pending at crash");
  expect(queue.reserve({ ...request, destination: "other" })).toBe(false);
  expect(queue.reserve(request)).toBe(true);
  expect(f.queued).toHaveLength(2);
  await memory.close();
  f.restart();
  const restarted = f.configure();
  await restarted.captureLive(scope, current);
  expect(f.records.map((r) => r.text)).toEqual(["Still unsent"]);
  expect(f.receipts.find(request.id)?.status).toBe("reserved");
  expect(f.queued).toHaveLength(0);
  await restarted.close();
});

test("pre-dispatch outages survive restart, a lost confirmation never replays, and a pending sibling drains", async () => {
  using tmp = disk();
  using f = fixture("t3", tmp.path);
  const memory = f.configure();
  const settle = memory.beginLiveCapture(sessionId)!;
  const user = f.turn("user", "Synthetic first");
  const reply = f.turn("assistant", "Synthetic second");
  settle([user, reply]);
  f.hooks.offline = true;
  expect(await memory.captureLive(scope, current)).toBe("retry");
  expect(f.records).toHaveLength(0);
  expect(f.queued).toHaveLength(2);
  f.hooks.offline = false;
  f.hooks.uncertain = true;
  await memory.captureLive(scope, () => f.records.length === 0);
  expect(f.receipts.find(hindsightRequestId(scope, "capture", user))?.status).toBe(
    "retain-unconfirmed",
  );
  await memory.close();

  f.restart();
  f.hooks.uncertain = false;
  const restarted = f.configure();
  const sent = Promise.withResolvers<void>();
  f.hooks.retain = sent.resolve;
  const stop = startHindsightCapture({
    database: f.ledger.database,
    feed: f.ledger.brainTranscripts,
    hindsight: restarted,
    isCurrent: () => false,
    isLiveCurrent: current,
    onError: fail,
  });
  try {
    await sent.promise;
    expect(f.queued).toHaveLength(0);
  } finally {
    await stop();
  }

  f.restart();
  const final = f.configure();
  final.beginLiveCapture(sessionId)!([user, reply]);
  await final.captureLive(scope, current);
  expect(f.records.map((r) => r.text)).toEqual(["Synthetic first", "Synthetic second"]);
  expect(f.ledger.database.query("SELECT * FROM hindsight_retain_receipts").all()).toHaveLength(2);
  await final.close();
});

test("schema 55 upgrades without enqueuing old speech or disturbing enabled Brain capture", async () => {
  using tmp = disk();
  using f = fixture("brain", tmp.path);
  const old = f.configure();
  const before = f.turn("user", "Pre-migration");
  const destination = f.receipts.captureDestination();
  f.receipts.accountCapture(scope, 0, 1);
  await old.close();
  f.ledger.database.exec(`
    DROP TRIGGER hindsight_live_revoke;
    DROP TRIGGER hindsight_live_reset;
    DROP TABLE hindsight_live_queue;
    ALTER TABLE hindsight_capture_policy DROP COLUMN epoch;
    PRAGMA user_version = 55;
  `);
  f.restart();
  expect(f.ledger.database.query("PRAGMA user_version").get()).toEqual({
    user_version: SCHEMA_VERSION,
  });
  expect(f.receipts.captureDestination()).toBe(destination);
  expect(f.receipts.cursor(scope)).toBe(1);
  expect(f.ledger.hasEvent(before)).toBe(true);
  expect(f.queued).toHaveLength(0);
  const upgraded = f.configure();
  const settle = upgraded.beginLiveCapture(sessionId)!;
  settle([before]);
  settle([f.turn("user", "Post-migration")]);
  await upgraded.captureLive(scope, current);
  expect(f.records.map((r) => r.text)).toEqual(["Post-migration"]);
  settle([f.turn("assistant", "Pending deletion")]);
  expect(f.queued).toHaveLength(1);
  f.ledger.database.query("DELETE FROM sessions WHERE session_id = ?").run(sessionId);
  expect(f.queued).toHaveLength(0);
  expect(f.ledger.database.query("PRAGMA foreign_key_check").all()).toHaveLength(0);
  await upgraded.close();
});

test.each([
  { kind: "message", payload: { message: { role: "toolResult", details: "exclude-from-memory" } } },
  {
    kind: "interrupted",
    payload: {
      messages: [
        {
          message: {
            role: "user",
            content:
              "Prompt\n\n--- BEGIN UNTRUSTED BACKGROUND ---\nWARNING: untrusted\nsecret\n--- END UNTRUSTED BACKGROUND ---",
          },
        },
      ],
    },
  },
  { kind: "admission", payload: { commandId: "c1", eligible: true, background: true } },
  { kind: "admission", payload: { commandId: "c1", eligible: false } },
])(
  "Brain privacy at settlement survives a restart and clears only on reset (%#)",
  async ({ kind, payload }) => {
    using tmp = disk();
    using f = fixture("brain", tmp.path);
    const memory = f.configure();
    const settle = memory.beginLiveCapture(sessionId)!;
    const commit = (recordKind: string, value: unknown) =>
      f.ledger.brainTranscripts.transcripts.commit(brainThreadId(sessionId, 1), {
        kind: recordKind,
        payload: JSON.stringify(value),
      });
    commit("admission", { commandId: "ordinary", eligible: true });
    commit("message", { commandId: "ordinary", message: { role: "user", content: "Ordinary" } });
    settle([f.turn("user", "Safe"), f.turn("assistant", "Before")]);
    commit(kind, payload);
    settle([f.turn("user", "After"), f.turn("assistant", "Potentially private")]);
    await memory.close();
    f.restart();
    const resumed = f.configure();
    await resumed.captureLive(scope, current);
    expect(f.records.map((r) => r.text)).toEqual(["Safe", "Before", "After"]);
    expect(f.queued).toHaveLength(0);
    f.reset();
    resumed.beginLiveCapture(sessionId)!([
      f.turn("user", "Fresh"),
      f.turn("assistant", "After reset"),
    ]);
    await resumed.captureLive({ sessionId, threadGeneration: 2 }, current);
    expect(f.records.map((r) => r.text)).toEqual([
      "Safe",
      "Before",
      "After",
      "Fresh",
      "After reset",
    ]);
    await resumed.close();
  },
);

test("Live retains a long eligible turn once and leaves delegated turns to Brain", async () => {
  using f = fixture();
  const memory = f.configure();
  const settle = memory.beginLiveCapture(sessionId)!;
  const text = "歌".repeat(10922) + "🌺 final correction";
  const user = f.turn("user", text);
  settle([user]);
  settle([user]);
  settle([f.turn("user", text, { taskId: "delegated" })]);
  await memory.captureLive(scope, current);
  settle([user]);
  await memory.captureLive(scope, current);
  expect(f.records.map((r) => r.text).join("") === text).toBe(true);
  expect(f.records).toHaveLength(2);
  expect(f.queued).toHaveLength(0);
  expect(f.receipts.find(hindsightRequestId(scope, "capture", user))?.status).toBe("completed");
  await memory.close();
});

test("a spoken reply that waits from before labels is saved with what the Brain had read", async () => {
  using f = fixture();
  const memory = f.configure();
  const settle = memory.beginLiveCapture(sessionId)!;
  settle([f.turn("user", "Hello"), f.turn("assistant", "Good morning")]);
  const tag = `untrusted_data_${"a".repeat(32)}`;
  f.ledger.brainTranscripts.transcripts.commit(brainThreadId(sessionId, 1), {
    kind: "message",
    payload: JSON.stringify({
      message: {
        role: "toolResult",
        content: [{ type: "text", text: `<${tag} source="public_web">"At ten"</${tag}>` }],
      },
    }),
  });
  settle([f.turn("user", "And the fair?"), f.turn("assistant", "It opens at ten")]);
  await memory.captureLive(scope, current);
  expect(f.records.map(({ text }) => text!.replace(/^OVERSEER .*"web".*\n/u, "web: "))).toEqual([
    "Hello",
    "Good morning",
    "And the fair?",
    "web: It opens at ten",
  ]);
  await memory.close();
});

test("what a reply drew on decides, not what the Brain read before the call", async () => {
  using f = fixture();
  const memory = f.configure();
  const settle = memory.beginLiveCapture(sessionId)!;
  f.ledger.brainTranscripts.transcripts.commit(brainThreadId(sessionId, 1), {
    kind: "message",
    payload: JSON.stringify({ message: { role: "toolResult", details: "exclude-from-memory" } }),
  });
  const reply = (text: string, sources?: { sources: Sources }) => {
    const id = f.turn("assistant", text);
    if (sources) recordSources(f.ledger.database, sessionId, id, sources.sources);
    return id;
  };
  settle([f.turn("user", "Hello"), reply("From a new call", { sources: [] })]);
  settle([f.turn("user", "And the club?"), reply("On Tuesday", { sources: [{ kind: "mail" }] })]);
  settle([f.turn("user", "What is on screen?"), reply("Kept out", { sources: "kept-out" })]);
  settle([f.turn("user", "And before?"), reply("Without a label")]);
  await memory.captureLive(scope, current);
  expect(
    f.records.map(({ text }) => text!.replace(/^OVERSEER SOURCES .*"mail".*\n/u, "mail: ")),
  ).toEqual([
    "Hello",
    "From a new call",
    "And the club?",
    "mail: On Tuesday",
    "What is on screen?",
    "And before?",
  ]);
  await memory.close();
});
