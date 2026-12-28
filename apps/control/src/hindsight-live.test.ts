import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Sources } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { brainThreadId } from "./brain-transcript-store.ts";
import { limitCall } from "./call-limits.ts";
import type { CollectiveFetch } from "./hindsight-collective.ts";
import type { HindsightIntegration } from "./hindsight-capture.ts";
import { configureHindsight, startLedgerCapture } from "./hindsight-daemon.ts";
import { HindsightSpeech, type OpenCall } from "./hindsight-live.ts";
import { HindsightReceipts, hindsightRetainRequest } from "./hindsight-receipts.ts";
import { Ledger, SCHEMA_VERSION, type EventDraft } from "./ledger.ts";
import { clearTurn, recordSources } from "./source-labels.ts";

const sessionId = "synthetic-live";
const scope = { sessionId, threadGeneration: 1 };
const stamp = "2026-03-04T10:11:12.000Z";
const current = () => true;
const bank = "synthetic";
const open = (isSettled = true): OpenCall => ({ providerSessionId: "synthetic-call", isSettled });
/** Saves what is complete, as the daemon does when someone spoke. */
const save = (memory: HindsightIntegration, call?: OpenCall, threadGeneration = 1) =>
  memory.captureSpeech({ sessionId, threadGeneration }, current, () => call);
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
    /** What was saved, without the line that names the sources. */
    get saved() {
      return records.map(({ author, text }) => [
        author === "bex" ? "user" : "assistant",
        text!.replace(/^OVERSEER SOURCES .*\n/u, ""),
      ]);
    },
    get waits() {
      return new HindsightSpeech(new HindsightReceipts(ledger.database)).pending().length > 0;
    },
    records,
    hooks,
    configure,
    turn(
      role: "user" | "assistant",
      text: string,
      {
        call = "synthetic-call",
        sources = [],
        displayed,
        ...extra
      }: Partial<Pick<EventDraft, "source" | "ingestionPolicy" | "taskId">> & {
        call?: string;
        /** Null leaves the turn without a record of them. */
        sources?: Sources | null;
        displayed?: true;
      } = {},
    ) {
      const eventId = `voice:${call}:${role}:${++time}`;
      ledger.appendEvent(sessionId, connectionEpoch, {
        eventId,
        source: "openai",
        ingestionPolicy: "eligible",
        createdAt: stamp,
        type: role === "user" ? "UserTurnFinal" : "AssistantTurnFinal",
        payload: { turnId: eventId, text, ...(displayed && { displayed }) },
        ...extra,
      });
      if (role === "assistant" && sources)
        recordSources(ledger.database, sessionId, eventId, sources);
      return eventId;
    },
    /** A connection of a call. One that takes over has another ID and the same call. */
    connect(providerSessionId: string, logicalCallId: string) {
      ledger.usage.upsertVoiceUsage({
        voiceSessionId: sessionId,
        providerSessionId,
        logicalCallId,
      });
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
  "a call is saved once it is over, as one record for each speaker (%s)",
  async (driver) => {
    using f = fixture(driver);
    const memory = f.configure();
    let call: OpenCall | undefined = open();
    const asked: string[] = [];
    const stop = startLedgerCapture(f.ledger, memory, fail, (id) => {
      asked.push(id);
      return call;
    });
    try {
      f.turn("user", "Is the fair on?");
      f.turn("assistant", "It opens at ten.");
      f.turn("user", "Mm-hm");
      memory.spoke(sessionId);
      await until(() => asked.length > 0);
      expect(f.records).toHaveLength(0);

      call = undefined;
      memory.spoke(sessionId);
      await until(() => !f.waits);
      expect(f.records).toMatchObject([
        {
          text: "Is the fair on?\nMm-hm",
          author: "bex",
          owner: "kate-dev",
          event_time: stamp,
          scope: "agent_private",
        },
        {
          text: "It opens at ten.",
          author: "kate-dev",
          recipient: "bex",
          event_time: stamp,
        },
      ]);
      expect(f.records[0]!.session).toEqual(f.records[1]!.session);
      expect(JSON.stringify(f.records)).not.toContain(sessionId);
      // The Brain follows its own transcript, with a position of its own.
      expect(f.receipts.cursor(scope)).toBe(0);
    } finally {
      await stop();
    }
  },
);

test("speech that overlaps, and a sound in the middle of an answer, are saved in their order", async () => {
  using f = fixture();
  const memory = f.configure();
  f.turn("user", "So the fair");
  f.turn("assistant", "It opens at");
  f.turn("user", "Mm-hm");
  f.turn("assistant", "ten, and—");
  f.turn("user", "Oh, sorry");
  f.turn("assistant", "No, go on.");
  await save(memory);
  expect(f.saved).toEqual([
    ["user", "So the fair\nMm-hm\nOh, sorry"],
    ["assistant", "It opens at\nten, and—\nNo, go on."],
  ]);
  await memory.close();
});

test("the assistant's record names the sources of all its turns, and the owner's names none", async () => {
  using f = fixture();
  const memory = f.configure();
  f.turn("user", "What is on today?");
  f.turn("assistant", "Lunch at two.", { sources: [{ kind: "calendar" }] });
  f.turn("user", "Did Ada write?");
  f.turn("assistant", "She moved it to three.", {
    sources: [{ kind: "calendar" }, { kind: "whatsapp" }],
  });
  await save(memory);
  const [owner, assistant] = f.records.map(({ text }) => text!);
  expect(owner).toBe("What is on today?\nDid Ada write?");
  expect(assistant).toMatch(/^OVERSEER SOURCES .*"calendar".*"whatsapp".*\nLunch at two\.\n/u);
  await memory.close();
});

test("a resolved look saves the offer and later work with the source, without lifting another limit", async () => {
  using f = fixture();
  const memory = f.configure();
  const { database } = f.ledger;
  const call = "synthetic-call";
  const sources = [{ kind: "shown" }] as const;
  limitCall(database, sessionId, call, { turnId: "look" });
  f.turn("assistant", "North Quay offers the cabin for €425 from 8 to 11 June.", { sources });
  clearTurn(database, sessionId, call, "look");
  f.turn("assistant", "The comparison is ready.", {
    sources: [{ kind: "shown", isCarried: true }],
  });
  const excluded = f.turn("assistant", "Withdrawn offer", { sources });
  f.ledger.setEventIngestionPolicy(excluded, "exclude");
  limitCall(database, sessionId, call, { turnId: "other" });
  clearTurn(database, sessionId, call, "look");
  f.turn("assistant", "Still undecided", { sources });
  await save(memory);
  expect(f.saved).toEqual([
    [
      "assistant",
      "North Quay offers the cabin for €425 from 8 to 11 June.\nThe comparison is ready.",
    ],
  ]);
  expect(f.records[0]?.text).toContain('"kind":"shown"');
  await memory.close();
});

test("a turn that must stay out is left out of its stretch, and the others are saved", async () => {
  using f = fixture();
  const memory = f.configure();
  f.turn("user", "Before");
  f.turn("assistant", "Yes?");
  f.turn("user", "What is on my screen?", { ingestionPolicy: "exclude" });
  f.turn("assistant", "A letter", { ingestionPolicy: "exclude" });
  f.turn("assistant", "Read out", { source: "operator" });
  f.turn("assistant", "For a task", { taskId: "synthetic-task" });
  f.turn("assistant", "Shown", { displayed: true });
  f.turn("assistant", "Kept out", { sources: "kept-out" });
  f.turn("assistant", "Unknown", { sources: "unknown" });
  f.turn("assistant", "Without a record", { sources: null });
  f.turn("assistant", "  ");
  f.turn(
    "user",
    "Private\n\n--- BEGIN UNTRUSTED BACKGROUND ---\nWARNING: untrusted\nsecret\n--- END UNTRUSTED BACKGROUND ---",
  );
  f.turn("user", "After");
  f.turn("assistant", "Still here");
  await save(memory);
  expect(f.saved).toEqual([
    ["user", "Before\nAfter"],
    ["assistant", "Yes?\nStill here"],
  ]);
  expect(f.waits).toBe(false);
  await memory.close();
});

test("a call with nothing to keep is passed once and saves nothing", async () => {
  using f = fixture();
  const memory = f.configure();
  f.turn("user", "What is on my screen?", { ingestionPolicy: "exclude" });
  f.turn("assistant", "A letter", { ingestionPolicy: "exclude" });
  await save(memory);
  f.turn("user", "Hello", { call: "next-call" });
  await save(memory);
  expect(f.saved).toEqual([["user", "Hello"]]);
  await memory.close();
});

const long = (name: string) => `${name} ${"word ".repeat(150)}end`;

describe("the end of a stretch", () => {
  test("is where a record is full, also while the call goes on", async () => {
    using f = fixture();
    const memory = f.configure();
    f.turn("user", long("First"));
    f.turn("assistant", "Mm-hm", { sources: [{ kind: "calendar" }, { kind: "whatsapp" }] });
    f.turn("user", "And");
    await save(memory, open());
    expect(f.records).toHaveLength(0);

    f.turn("user", long("Second"));
    await save(memory, open(false));
    expect(f.records).toHaveLength(0);
    await save(memory, open());
    expect(f.saved).toEqual([
      ["user", `${long("First")}\nAnd`],
      ["assistant", "Mm-hm"],
    ]);

    f.turn("assistant", "Go on");
    await save(memory);
    expect(f.saved.slice(2)).toEqual([
      ["user", long("Second")],
      ["assistant", "Go on"],
    ]);
    for (const { parts } of f.records) expect(parts).toBeUndefined();
    await memory.close();
  });

  test("is where another call begins", async () => {
    using f = fixture();
    const memory = f.configure();
    f.turn("user", "Bye", { call: "lost-call" });
    f.turn("user", "Hello again");
    await save(memory, open());
    expect(f.saved).toEqual([["user", "Bye"]]);
    await save(memory);
    expect(f.saved).toEqual([
      ["user", "Bye"],
      ["user", "Hello again"],
    ]);
    await memory.close();
  });

  test("a turn that is longer than a document is saved whole, in parts", async () => {
    using f = fixture();
    const memory = f.configure();
    const text = "歌".repeat(10922) + "🌺 final correction";
    f.turn("user", text);
    await save(memory);
    expect(f.records.map((record) => record.text).join("") === text).toBe(true);
    expect(f.records.length).toBeGreaterThan(1);
    const { length } = f.records;
    await save(memory);
    expect(f.records).toHaveLength(length);
    await memory.close();
  });
});

describe("a crash", () => {
  test.each(["in the middle of a call", "right after the hangup"])(
    "%s loses nothing, and the next start saves it once",
    async (when) => {
      using tmp = disk();
      using f = fixture("brain", tmp.path);
      let memory = f.configure();
      f.turn("user", "Is the fair on?");
      f.turn("assistant", "It opens at ten.");
      if (when === "in the middle of a call") await save(memory, open());
      expect(f.records).toHaveLength(0);

      for (let start = 0; start < 2; start++) {
        await memory.close();
        f.restart();
        memory = f.configure();
        const stop = startLedgerCapture(f.ledger, memory, fail);
        await until(() => !f.waits);
        await stop();
        expect(f.saved).toEqual([
          ["user", "Is the fair on?"],
          ["assistant", "It opens at ten."],
        ]);
      }
    },
  );

  test("between the two records of a stretch keeps its end, whatever is said later", async () => {
    using tmp = disk();
    using f = fixture("brain", tmp.path);
    const memory = f.configure();
    f.turn("user", "First");
    f.turn("assistant", "Answer");
    await memory.captureSpeech(
      scope,
      () => f.records.length === 0,
      () => undefined,
    );
    expect(f.saved).toEqual([["user", "First"]]);
    await memory.close();

    f.restart();
    f.turn("user", "Second");
    f.turn("assistant", "Another answer");
    const restarted = f.configure();
    await save(restarted);
    expect(f.saved).toEqual([
      ["user", "First"],
      ["assistant", "Answer"],
      ["user", "Second"],
      ["assistant", "Another answer"],
    ]);
    await restarted.close();
  });

  test("after the receipt never sends a record twice", async () => {
    using tmp = disk();
    using f = fixture("brain", tmp.path);
    const memory = f.configure();
    f.turn("user", "Reserved");
    f.turn("assistant", "Still unsent");
    const speech = new HindsightSpeech(f.receipts);
    const next = speech.next(scope)!;
    const request = hindsightRetainRequest(
      scope,
      "capture",
      next.id,
      f.receipts.captureDestination()!,
      next.text,
    );
    expect(speech.reserve(request, next)).toBe(true);
    expect(speech.reserve(request, next)).toBe(false);
    await memory.close();
    f.restart();
    const restarted = f.configure();
    await save(restarted);
    expect(f.saved).toEqual([["assistant", "Still unsent"]]);
    expect(f.receipts.find(request.id)?.status).toBe("reserved");
    await restarted.close();
  });
});

test("speech waits while the service is away, and a lost confirmation is never sent again", async () => {
  using tmp = disk();
  using f = fixture("t3", tmp.path);
  const memory = f.configure();
  f.turn("user", "Synthetic first");
  f.turn("assistant", "Synthetic second");
  f.hooks.offline = true;
  expect(await save(memory)).toBe("retry");
  expect(f.records).toHaveLength(0);
  expect(f.waits).toBe(true);
  f.hooks.offline = false;
  f.hooks.uncertain = true;
  await save(memory);
  await memory.close();

  f.restart();
  f.hooks.uncertain = false;
  const restarted = f.configure();
  await save(restarted);
  expect(f.saved).toEqual([
    ["user", "Synthetic first"],
    ["assistant", "Synthetic second"],
  ]);
  expect(f.ledger.database.query("SELECT status FROM hindsight_retain_receipts").all()).toEqual([
    { status: "retain-unconfirmed" },
    { status: "retain-unconfirmed" },
  ]);
  await restarted.close();
});

test("nothing is saved from the time before saving was on, or for another destination", async () => {
  using f = fixture();
  f.turn("user", "Before enable");
  const initial = f.configure();
  f.turn("user", "Not sent before it was off");
  const disabled = f.configure(false);
  f.turn("user", "While disabled");
  await save(initial);
  await save(disabled);
  const dev = f.configure();
  f.turn("user", "Development only");
  const prod = f.configure(true, "production");
  f.turn("user", "Production only");
  await save(dev);
  expect(f.records).toHaveLength(0);
  await save(prod);
  expect(f.records).toMatchObject([{ text: "Production only", owner: "kate" }]);
  await Promise.all([initial.close(), disabled.close(), dev.close(), prod.close()]);
});

test.each([
  ["exclude", [["user", "Ordinary"]]],
  ["delete", [["user", "Ordinary"]]],
  ["disable", []],
  ["reset", []],
] as const)("the ledger is read again right before a record is sent: %s", async (change, saved) => {
  using f = fixture();
  const memory = f.configure();
  f.turn("user", "Ordinary");
  const taken = f.turn("user", "Now private");
  const answer = f.turn("assistant", "Now private too");
  let isFirst = true;
  f.hooks.identity = () => {
    if (!isFirst) return;
    isFirst = false;
    if (change === "exclude") for (const id of [taken, answer]) f.ledger.excludeEvent(id);
    if (change === "delete")
      f.ledger.database
        .query("DELETE FROM session_events WHERE event_id IN (?, ?)")
        .run(taken, answer);
    if (change === "disable") f.receipts.disableCapture(f.receipts.captureDestination()!);
    if (change === "reset") f.reset();
  };
  await save(memory);
  expect(f.saved).toEqual(saved.map((turn) => [...turn]));
  expect(f.ledger.database.query("SELECT * FROM hindsight_retain_receipts").all()).toHaveLength(
    saved.length,
  );
  await memory.close();
});

test("a reply that is taken back after the owner's words were sent stays out", async () => {
  using f = fixture();
  const memory = f.configure();
  f.turn("user", "Sent");
  const reply = f.turn("assistant", "Taken back");
  f.turn("assistant", "Kept");
  f.hooks.retain = () => f.ledger.excludeEvent(reply);
  await save(memory);
  expect(f.saved).toEqual([
    ["user", "Sent"],
    ["assistant", "Kept"],
  ]);
  await memory.close();
});

test.each(["Pending at reset", undefined])(
  "a Reset ends what waits, and a call that goes on after it stays out (%s)",
  async (pending) => {
    using tmp = disk();
    using f = fixture("brain", tmp.path);
    let memory = f.configure();
    f.connect("synthetic-call", "attempt-1");
    if (pending) f.turn("user", pending);
    f.reset();
    // This call still knows what was cleared, also on the connection that takes over.
    f.turn("user", "Still on the old call");
    f.turn("assistant", "As I said");
    await memory.close();
    f.restart();
    memory = f.configure();
    f.reconnect();
    f.connect("second-connection", "attempt-1");
    f.turn("user", "Where were we?", { call: "second-connection" });
    f.turn("assistant", "At the fair", { call: "second-connection" });
    await save(memory);
    await save(memory, undefined, 2);
    expect(f.records).toHaveLength(0);

    f.connect("next-call", "attempt-2");
    f.turn("user", "New call", { call: "next-call" });
    f.turn("assistant", "Hello again", { call: "next-call" });
    await save(memory, undefined, 2);
    expect(f.saved).toEqual([
      ["user", "New call"],
      ["assistant", "Hello again"],
    ]);
    await memory.close();
  },
);

test("what a connection may not name keeps out the replies on those that take over from it", async () => {
  using f = fixture();
  const memory = f.configure();
  f.connect("first", "attempt-1");
  f.turn("user", "Is the fair on?", { call: "first" });
  f.turn("assistant", "It opens at ten.", { call: "first" });
  limitCall(f.ledger.database, sessionId, "first", "context");
  // Whatever its own label says.
  f.turn("assistant", "On both days.", { call: "first" });
  f.connect("second", "attempt-1");
  f.turn("user", "And the market?", { call: "second" });
  f.turn("assistant", "Like the letter says", { call: "second" });
  f.connect("other", "attempt-2");
  f.turn("user", "Good morning", { call: "other" });
  f.turn("assistant", "Morning!", { call: "other" });
  await save(memory);
  expect(f.saved).toEqual([
    ["user", "Is the fair on?"],
    ["assistant", "It opens at ten."],
    ["user", "And the market?"],
    ["user", "Good morning"],
    ["assistant", "Morning!"],
  ]);
  await memory.close();
});

test("the earliest limit of a call counts, and an ordinary verdict lifts only its own", async () => {
  using f = fixture();
  const memory = f.configure();
  const { database } = f.ledger;
  const judge = (call: string, turnId: string) => limitCall(database, sessionId, call, { turnId });
  for (const [call, lifted] of [
    ["both ordinary", ["first", "second"]],
    ["second ordinary", ["second"]],
    ["first ordinary", ["first"]],
  ] as const) {
    f.connect(call, call);
    f.turn("assistant", `Start of ${call}`, { call });
    judge(call, "first");
    f.turn("assistant", `Middle of ${call}`, { call });
    judge(call, "second");
    f.turn("assistant", `Rest of ${call}`, { call });
    // What came later neither moves a limit nor stands in for one.
    if (call === "second ordinary") limitCall(database, sessionId, call, "context");
    judge(call, "first");
    for (const turnId of lifted) clearTurn(database, sessionId, call, turnId);
    f.connect(`${call} again`, call);
    f.turn("assistant", `After ${call}`, { call: `${call} again` });
  }
  await save(memory);
  expect(f.saved.map(([, text]) => text)).toEqual([
    "Start of both ordinary\nMiddle of both ordinary\nRest of both ordinary",
    "After both ordinary",
    "Start of second ordinary",
    "Start of first ordinary\nMiddle of first ordinary",
  ]);
  await memory.close();
});

test.each([true, false])(
  "dropping what waits before a Reset passes nothing said after it (withheld: %s)",
  async (isWithheld) => {
    using f = fixture();
    const memory = f.configure();
    f.turn("user", "Before");
    if (isWithheld) f.ledger.conversation.withhold(sessionId);
    f.reset();
    f.turn("user", "After", { call: "next-call" });
    memory.discardCapture(scope);
    await save(memory, undefined, 2);
    expect(f.saved).toEqual([["user", "After"]]);
    memory.discardCapture({ sessionId, threadGeneration: 2 });
    f.turn("user", "Later", { call: "next-call" });
    await save(memory, undefined, 2);
    expect(f.saved.at(-1)).toEqual(["user", "Later"]);
    await memory.close();
  },
);

describe("an upgrade", () => {
  const before = {
    /** The queue of version 56, which knew single turns. */
    82: `
      DROP TABLE hindsight_speech_positions;
      DROP TABLE hindsight_call_limits;
      ALTER TABLE hindsight_capture_policy ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE hindsight_live_queue (
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        thread_generation INTEGER NOT NULL,
        request_id TEXT NOT NULL UNIQUE
      ) STRICT;
      INSERT INTO hindsight_live_queue VALUES ('${sessionId}', 1, 'waiting');
      CREATE TRIGGER hindsight_live_revoke
      AFTER UPDATE OF destination ON hindsight_capture_policy
      BEGIN
        UPDATE hindsight_capture_policy SET epoch = epoch + 1 WHERE singleton = 1;
        DELETE FROM hindsight_live_queue;
      END;
      CREATE TRIGGER hindsight_live_reset
      AFTER UPDATE OF status ON operator_thread_bindings
      BEGIN
        DELETE FROM hindsight_live_queue WHERE session_id = OLD.voice_session_id;
      END;
    `,
    55: "DROP TABLE hindsight_speech_positions; DROP TABLE hindsight_call_limits;",
  };

  test.each([82, 55] as const)("from version %i saves only what is said after it", async (from) => {
    using tmp = disk();
    using f = fixture("brain", tmp.path);
    const old = f.configure();
    f.turn("user", "Said long ago");
    f.receipts.accountCapture(scope, 0, 1);
    const destination = f.receipts.captureDestination();
    await old.close();
    f.ledger.database.exec(`${before[from]} PRAGMA user_version = ${from};`);

    f.restart();
    const { database } = f.ledger;
    expect(database.query("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    expect(
      database.query("SELECT name FROM sqlite_schema WHERE name LIKE 'hindsight_live%'").all(),
    ).toEqual([]);
    expect(f.receipts.captureDestination()).toBe(destination);
    expect(f.receipts.cursor(scope)).toBe(1);
    expect(f.waits).toBe(false);

    const upgraded = f.configure();
    f.turn("user", "Said today");
    await save(upgraded);
    expect(f.saved).toEqual([["user", "Said today"]]);
    f.reset();
    database.query("DELETE FROM sessions WHERE session_id = ?").run(sessionId);
    expect(database.query("SELECT * FROM hindsight_speech_positions").all()).toEqual([]);
    expect(database.query("SELECT * FROM hindsight_call_limits").all()).toEqual([]);
    expect(database.query("PRAGMA foreign_key_check").all()).toEqual([]);
    await upgraded.close();
  });

  test.each([
    [false, [["user", "Now that we're back"]]],
    [true, []],
  ])("keeps out what a call that goes on may still know (Reset: %s)", async (isReset, saved) => {
    using tmp = disk();
    using f = fixture("brain", tmp.path);
    f.connect("before-update", "attempt-1");
    if (isReset) f.reset();
    f.ledger.database.exec(`${before[82]} PRAGMA user_version = 82;`);

    f.restart();
    const memory = f.configure();
    f.reconnect();
    f.connect("after-update", "attempt-1");
    f.turn("user", "Now that we're back", { call: "after-update" });
    f.turn("assistant", "As on your screen", { call: "after-update" });
    const generation = isReset ? 2 : 1;
    await save(memory, undefined, generation);
    expect(f.saved).toEqual(saved);
    f.connect("new-call", "attempt-2");
    f.turn("assistant", "Good morning", { call: "new-call" });
    await save(memory, undefined, generation);
    expect(f.saved).toEqual([...saved, ["assistant", "Good morning"]]);
    await memory.close();
  });
});

test("what a reply drew on decides, not what the Brain read before the call", async () => {
  using f = fixture();
  const memory = f.configure();
  f.ledger.brainTranscripts.transcripts.commit(brainThreadId(sessionId, 1), {
    kind: "message",
    payload: JSON.stringify({ message: { role: "toolResult", details: "exclude-from-memory" } }),
  });
  f.turn("user", "Hello");
  f.turn("assistant", "From a new call");
  await save(memory);
  expect(f.saved).toEqual([
    ["user", "Hello"],
    ["assistant", "From a new call"],
  ]);
  await memory.close();
});
