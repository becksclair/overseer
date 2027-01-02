import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Sources } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { onOwnClock } from "@overseer/test-support/clock";
import { brainThreadId } from "./brain-transcript-store.ts";
import { formatHindsightMemories } from "./live-context-briefing.ts";
import { ownerReads } from "./owner-reads.ts";
import { createControlService } from "./service.ts";
import { saidLater } from "./hindsight-recall.ts";
import { limitCall } from "./call-limits.ts";
import { readStatement, type CollectiveFetch } from "./hindsight-collective.ts";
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

function fixture(driver: "brain" | "t3" = "brain", path = ":memory:", persona = "sky") {
  let ledger = new Ledger(path);
  ledger.operatorDriver = driver;
  let connectionEpoch = ledger.startSessionConnection(sessionId, "openai", "desktop", {
    ...ledger.defaultSettings().settings,
    persona_id: persona,
  });
  let time = 0;
  const records: Record<string, string>[] = [];
  const writes = new Map<string, { body: string; id: string }>();
  const outcomes = new Map<string, string>();
  const calls: string[] = [];
  const documents: string[][] = [];
  const summaries: {
    claim_id: string;
    source_fact_ids: string[];
    text: string;
    provenance?: { document_id: string }[];
  }[] = [];
  const hooks = {
    identity: () => {},
    retain: () => {},
    outcome: "completed",
    offline: false,
    uncertain: false,

    receipt: () => {},
  };

  function configure(enabled = true, profile: "development" | "production" = "development") {
    const prefix = "OVERSEER_HINDSIGHT_" + (profile === "development" ? "DEV_" : "PRODUCTION_");
    const peer = profile === "development" ? "kate-dev" : "kate";
    const transport: CollectiveFetch = async (url, init) => {
      if (url.endsWith("/identity")) {
        hooks.identity();
        if (hooks.offline) return new Response(null, { status: 503 });
        return Response.json({
          role: new Headers(init.headers).get("authorization")?.includes("synthetic-read")
            ? "companion"
            : "capture",
          peer_id: peer,
          scope: profile,
          bank_id: bank,
          private_only: true,
        });
      }
      if (url.endsWith("/recall")) {
        const domain = "private:" + peer;
        const items = records.toReversed().map(({ text, ...record }) => ({
          claim_id: record.original_id,
          mentioned_at: "2030-10-12T12:10:00Z",
          text:
            "SOURCE PROVENANCE\n" + JSON.stringify(record) + "\nSource.\nORIGINAL CONTENT\n" + text,
        }));
        return Response.json({
          bank_id: bank,
          viewer: peer,
          domains: [domain],
          items: [...summaries, ...items].map((item) =>
            Object.assign({ domain, owner: peer }, item),
          ),
        });
      }
      if (url.endsWith("/retain")) {
        const items: { document_id: string; metadata: { record: string } }[] = JSON.parse(
          String(init.body),
        ).items;
        const key = new Headers(init.headers).get("idempotency-key")!;
        documents.push(items.map((item) => item.document_id));
        calls.push(key);
        const previous = writes.get(key);
        const operation_id = previous?.id ?? crypto.randomUUID();
        if (previous) {
          if (previous.body !== init.body) throw Error("Different body for the same key");
        } else {
          writes.set(key, { body: String(init.body), id: operation_id });
          outcomes.set(operation_id, hooks.outcome);
          if (hooks.outcome === "completed")
            for (const item of items) records.push(JSON.parse(item.metadata.record));
        }
        hooks.retain();
        if (hooks.uncertain) throw new Error("lost acknowledgement");
        return Response.json(
          { bank_id: bank, operation_id, document_ids: items.map((item) => item.document_id) },
          { status: 202 },
        );
      }
      hooks.receipt();
      const operation_id = url.split("/").at(-1)!;
      return Response.json({
        bank_id: bank,
        operation_id,
        status: outcomes.get(operation_id),
        terminal: true,
      });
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
      return records.map((record) => [
        record.author === "bex" ? "user" : "assistant",
        readStatement(record.text!, record).text,
      ]);
    },
    get waits() {
      return new HindsightSpeech(new HindsightReceipts(ledger.database)).pending().length > 0;
    },
    records,
    calls,
    summaries,
    documents,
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
      }: Partial<Pick<EventDraft, "source" | "ingestionPolicy" | "taskId" | "createdAt">> & {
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
    const persona = driver === "brain" ? "Marta" : "Renata";
    using f = fixture(driver, ":memory:", persona.toLowerCase());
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
          text: `The byline identifies storage accounts. In the actual conversation, Bex told ${persona}: Is the fair on?\nMm-hm`,
          speaker: "Bex",
          listener: persona,
          author: "bex",
          owner: "kate-dev",
          event_time: stamp,
          scope: "agent_private",
        },
        {
          text: `The byline identifies storage accounts. In the actual conversation, ${persona} told Bex: It opens at ten.`,
          speaker: persona,
          listener: "Bex",
          author: "kate-dev",
          recipient: "bex",
          event_time: stamp,
        },
      ]);
      const found = await memory.recallBackground("fair");
      expect(found[0]).toMatchObject({
        text: "It opens at ten.",
        speaker: persona,
        listener: "Bex",
      });
      const spoken = formatHindsightMemories(found)
        .map((item) => item.text)
        .join(" ");
      expect(spoken).toContain(persona + " → Bex");
      expect(spoken).toContain("Bex → " + persona);
      expect(spoken).not.toContain("you said");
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
    const stop = startLedgerCapture(f.ledger, upgraded, fail);
    try {
      expect((await importCalls(upgraded)).turns).toMatchObject({ alreadyThere: 1, saved: 1 });
      expect(f.saved).toEqual([
        ["user", "Said today"],
        ["user", "Said long ago"],
      ]);
    } finally {
      await stop();
    }
    f.reset();
    database.query("DELETE FROM sessions WHERE session_id = ?").run(sessionId);
    expect(database.query("SELECT * FROM hindsight_speech_positions").all()).toEqual([]);
    expect(database.query("SELECT * FROM hindsight_call_limits").all()).toEqual([]);
    expect(database.query("PRAGMA foreign_key_check").all()).toEqual([]);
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

const importCalls = async (memory: HindsightIntegration, action: "run" | "dry-run" = "run") => {
  const job = memory.olderCalls!;
  expect(job.command(action)?.running).toBe(true);
  await job.finished;
  const result = job.command("report")!;
  expect(result.errors).toBe(0);
  return result;
};

describe("older calls", () => {
  test.each(["failed", "refused"] as const)(
    "retries a terminal %s with a new key and the same documents",
    async (status) => {
      using f = fixture();
      f.turn("user", "Two green lamps");
      const memory = f.configure();
      const stop = startLedgerCapture(f.ledger, memory, fail);
      try {
        f.hooks.outcome = status;
        expect((await onOwnClock(() => importCalls(memory))).turns.failed).toBe(1);
        f.hooks.outcome = "completed";
        expect((await onOwnClock(() => importCalls(memory))).turns.saved).toBe(1);
        expect(f.calls).toHaveLength(2);
        expect(f.calls[1]).not.toBe(f.calls[0]!);
        expect(f.documents[1]).toEqual(f.documents[0]!);
        expect(f.records).toHaveLength(1);
        expect((await importCalls(memory)).turns.alreadyThere).toBe(1);
      } finally {
        await stop();
      }
    },
  );

  test.each(["withhold", "reset"] as const)(
    "completed imports survive %s just like live memories",
    async (change) => {
      using f = fixture();
      f.turn("user", "An old fact");
      const memory = f.configure();
      f.turn("user", "A live fact", { call: "live" });
      await save(memory);
      const stop = startLedgerCapture(f.ledger, memory, fail);
      try {
        await importCalls(memory);
        if (change === "reset") f.reset();
        else f.ledger.conversation.withhold(sessionId);
        expect(await memory.recallBackground("fact")).toHaveLength(2);
        expect((await importCalls(memory)).hidden).toBe(0);
      } finally {
        await stop();
      }
    },
  );

  test("a summary citing only a withdrawn document stays hidden and a recall page expires", async () => {
    using f = fixture();
    const id = f.turn("assistant", "An old harbor. ".repeat(600), { sources: [{ kind: "mail" }] });
    const memory = f.configure();
    const stop = startLedgerCapture(f.ledger, memory, fail);
    try {
      await importCalls(memory);
      expect(f.documents[0]!.length).toBeGreaterThan(1);
      f.records.length = 0;
      f.summaries.push({
        claim_id: "summary",
        source_fact_ids: [],
        text: "<".repeat(15000),
        provenance: [{ document_id: f.documents[0]!.at(-1)! }],
      });
      const bound = memory.bind({
        scope,
        trigger: "read-only",
        isCurrent: current,
        claimRetain: () => false,
      });
      const result = await bound.invoke("memory_recall", { query: "harbor" });
      if (result.kind !== "recall") throw Error("Expected a page");
      const continuation = result.value.page?.continuation;
      expect(continuation).toBeString();
      f.ledger.excludeEvent(id);
      expect(await bound.invoke("memory_recall", { query: "harbor", continuation })).toMatchObject({
        kind: "denied",
      });
      expect(await memory.recallBackground("harbor")).toEqual([]);
    } finally {
      await stop();
    }
  });

  test("a withdrawal that shifts a stretch boundary leaves later records intact", async () => {
    using f = fixture();
    f.turn("user", "Open ".repeat(160));
    const taken = f.turn("user", "Back ".repeat(60));
    f.turn("user", "Next ".repeat(120));
    f.turn("user", "Last ".repeat(100));
    const memory = f.configure();
    const stop = startLedgerCapture(f.ledger, memory, fail);
    try {
      expect((await importCalls(memory)).turns.saved).toBe(4);
      expect(f.calls).toHaveLength(2);
      f.ledger.excludeEvent(taken);
      memory.olderCalls!.command("undo");
      const report = await importCalls(memory);
      expect(report.turns).toMatchObject({ saved: 2, leftOut: 2 });
      expect(report.reasons).toEqual({ excluded: 1, changed: 1 });
      expect(f.calls).toHaveLength(2);
      expect(await memory.recallBackground("Next")).toHaveLength(1);
    } finally {
      await stop();
    }
  });

  test("a prior uncertain capture is distinct from a retryable failure", async () => {
    using f = fixture();
    const id = f.turn("user", "Older reservation");
    f.turn("user", "New write");
    const memory = f.configure();
    const request = hindsightRetainRequest(
      scope,
      "capture",
      id,
      f.receipts.captureDestination()!,
      "Older reservation",
    );
    f.receipts.reserve(request);
    const stop = startLedgerCapture(f.ledger, memory, fail);
    f.hooks.offline = true;
    try {
      expect((await onOwnClock(() => importCalls(memory))).failures).toEqual({
        retryable: 1,
        uncertainCapture: 1,
      });
      f.hooks.offline = false;
      expect((await importCalls(memory)).failures).toEqual({ retryable: 0, uncertainCapture: 1 });
      expect(f.saved).toEqual([["user", "New write"]]);
    } finally {
      await stop();
    }
  });

  test("a stop during the grant check leaves the unsent turn out of failures", async () => {
    using f = fixture();
    f.turn("user", "Old lamp");
    const memory = f.configure();
    const stop = startLedgerCapture(f.ledger, memory, fail);
    f.hooks.identity = () => memory.olderCalls!.command("stop");
    try {
      expect(await importCalls(memory)).toMatchObject({
        stopped: true,
        turns: { failed: 0, saved: 0 },
      });
      expect(f.calls).toHaveLength(0);
    } finally {
      await stop();
    }
  });

  test("a live open call and trailing unknown replies are accounted for separately", async () => {
    using f = fixture();
    const memory = f.configure();
    f.turn("user", "Pending");
    f.turn("assistant", "Missing labels", { sources: null });
    const stop = startLedgerCapture(f.ledger, memory, fail, () => open());
    try {
      const result = await importCalls(memory);
      expect(result.reasons).toEqual({ live: 1, unknown: 1 });
      expect(f.calls).toHaveLength(0);
    } finally {
      await stop();
    }
  });

  test("a public persona cannot contribute a turn even if the session is a conversation leg", async () => {
    using f = fixture();
    f.turn("user", "Public");
    const memory = f.configure();
    f.ledger.database
      .query("UPDATE session_persona_snapshots SET persona_id='kate-public' WHERE session_id=?")
      .run(sessionId);
    expect(f.ledger.conversation.has(sessionId)).toBe(true);
    const stop = startLedgerCapture(f.ledger, memory, fail);
    try {
      expect((await importCalls(memory)).reasons).toEqual({ outside: 1 });
      expect(f.calls).toHaveLength(0);
    } finally {
      await stop();
    }
  });

  test("a busy daemon gets no background grant checks", async () => {
    using f = fixture();
    f.turn("user", "Background");
    const memory = f.configure();
    let busy = true;
    let checks = 0;

    const stop = startLedgerCapture(f.ledger, memory, fail, undefined, () => {
      if (busy)
        queueMicrotask(() => {
          busy = false;
        });
      return busy;
    });
    try {
      f.hooks.identity = () => {
        if (busy) checks++;
      };
      expect((await onOwnClock(() => importCalls(memory))).turns.saved).toBe(1);
      expect(checks).toBe(0);
    } finally {
      await stop();
    }
  });

  test("groups the same turns and sources together as a live call", async () => {
    using f = fixture();
    f.turn("user", "What about the fair?");
    f.turn("assistant", "The fair is tomorrow.", { sources: [{ kind: "calendar" }] });
    f.turn("user", "Yes.");
    f.turn("assistant", "It opens early.", { sources: [{ kind: "mail" }] });
    const memory = f.configure();
    const stop = startLedgerCapture(f.ledger, memory, fail);
    try {
      expect((await importCalls(memory)).turns.saved).toBe(4);
      expect(f.saved).toEqual([
        ["user", "What about the fair?\nYes."],
        ["assistant", "The fair is tomorrow.\nIt opens early."],
      ]);
      expect(f.records[1]?.text).toContain('"calendar"');
      expect(f.records[1]?.text).toContain('"mail"');
      expect((await importCalls(memory)).turns.alreadyThere).toBe(4);
      expect(f.calls).toHaveLength(2);
    } finally {
      await stop();
    }
  });

  test("reads behind each speaker, skips both sorts of live receipt and preserves the correction", async () => {
    using f = fixture();
    f.connect("old", "first");
    f.connect("again", "first");
    const saved = f.turn("user", "Already there", { call: "old" });
    f.turn("assistant", "The shop opens at six.", { call: "old", sources: [{ kind: "mail" }] });
    f.turn("user", "It opens on Friday.", { call: "again" });
    f.turn("assistant", "Unknown reply", { call: "again", sources: null });
    f.turn("user", "Withdrawn", { call: "again", ingestionPolicy: "exclude" });
    const memory = f.configure();
    const old = hindsightRetainRequest(
      scope,
      "capture",
      saved,
      f.receipts.captureDestination()!,
      "Already there",
    );
    f.receipts.reserve(old);
    f.receipts.settle(old.id, "completed");
    const correction = "2026-04-04T10:11:12.000Z";
    f.turn("user", "Actually it opens on Monday.", { createdAt: correction });
    f.turn("assistant", "Understood.", { createdAt: correction });
    f.turn("user", "Thanks.", { createdAt: correction });
    await save(memory);
    const stop = startLedgerCapture(f.ledger, memory, fail);
    try {
      const cursor = () => [
        new HindsightSpeech(f.receipts).position(sessionId),
        f.receipts.cursor(scope),
      ];
      const before = cursor();
      const dry = await importCalls(memory, "dry-run");
      expect(dry).toMatchObject({
        turns: { read: 8, saved: 2, alreadyThere: 4, leftOut: 2, failed: 0 },
        calls: { read: 2, saved: 1, alreadyThere: 2, leftOut: 1, failed: 0 },
        reasons: { unknown: 1, excluded: 1 },
      });
      expect(JSON.stringify(dry)).not.toContain("Friday");
      expect(f.calls).toHaveLength(2);
      expect(
        f.ledger.database.query("SELECT 1 FROM sqlite_schema WHERE name='hindsight_imports'").get(),
      ).toBeNull();
      expect(await importCalls(memory)).toEqual({ ...dry, dryRun: false, details: undefined });
      expect((await importCalls(memory)).turns).toMatchObject({ alreadyThere: 6, saved: 0 });
      expect(cursor()).toEqual(before);
      expect(f.records).toHaveLength(4);
      const found = await memory.recallBackground("shop");
      expect(found).toMatchObject([
        { sourceRole: "user", eventTime: stamp, heard: true, text: "It opens on Friday." },
        { sourceRole: "assistant", eventTime: stamp, heard: true, sources: [{ kind: "mail" }] },
        { sourceRole: "assistant", eventTime: correction },
        { sourceRole: "user", eventTime: correction },
      ]);
      expect(saidLater(found[3]!, found[0]!)).toBe(true);
      expect(saidLater(found[0]!, found[3]!)).toBe(false);
      const lines = formatHindsightMemories(found, { timeZone: "UTC", maxBytes: 48 });
      expect(lines[0]!.text).toContain("2026-03-04 10:11:12");
      expect(lines[0]!.text).toContain("said later");
      expect(lines[0]!.text).toContain("Bex → Kate");
      expect(formatHindsightMemories(found)[1]!.text).toContain("Kate → Bex");
      const reads = ownerReads({ hindsight: memory }, f.ledger, {
        sessionId,
        signal: new AbortController().signal,
      });
      expect(
        await reads.invoke("memory_recall", { query: "shop" }, { toolCallId: "lookup" }),
      ).toMatchObject({
        kind: "untrusted",
        data: {
          results: found.map(({ sourceRole, eventTime, heard }) => ({
            sourceRole,
            eventTime,
            heard,
          })),
        },
      });
      const bound = memory.bind({
        scope,
        trigger: "read-only",
        isCurrent: current,
        claimRetain: () => false,
      });
      expect(await bound.invoke("memory_recall", { query: "shop" })).toMatchObject({
        kind: "recall",
        value: {
          results: found.map(({ sourceRole, eventTime, heard }) => ({
            sourceRole,
            eventTime,
            heard,
          })),
        },
      });
      expect(memory.olderCalls!.command("undo")?.hidden).toBe(2);
      expect(await memory.recallBackground("shop")).toHaveLength(2);
      await importCalls(memory);
      expect(f.calls).toHaveLength(4);
      expect(await memory.recallBackground("shop")).toHaveLength(4);
    } finally {
      await stop();
    }
  });

  test("uses current call limits, resets, labels and the main conversation", async () => {
    using f = fixture();
    f.turn("user", "Before reset", { call: "early" });
    f.reset();
    f.connect("a", "whole");
    f.connect("b", "whole");
    f.turn("user", "Keep this", { call: "a" });
    limitCall(f.ledger.database, sessionId, "a", "context");
    f.turn("assistant", "Limited", { call: "b" });
    f.turn("assistant", "Held", { call: "other", sources: "kept-out" });
    f.turn("assistant", "Screen", { displayed: true });
    f.turn("user", "Task", { taskId: "synthetic" });
    const memory = f.configure();
    const stop = startLedgerCapture(f.ledger, memory, fail);
    try {
      expect((await importCalls(memory)).reasons).toEqual({
        reset: 1,
        callLimit: 1,
        "kept-out": 1,
        displayed: 1,
        task: 1,
      });
      expect(f.saved).toEqual([["user", "Keep this"]]);
      f.ledger.conversation.withhold(sessionId);
      expect((await importCalls(memory)).turns.saved).toBe(0);
      expect(await memory.recallBackground("keep")).toHaveLength(1);
    } finally {
      await stop();
    }
  });

  test.each(["exclude", "delete"] as const)(
    "withdraws the import and linked summaries on %s",
    async (change) => {
      using f = fixture();
      const id = f.turn("user", "The map is blue");
      const memory = f.configure();
      const stop = startLedgerCapture(f.ledger, memory, fail);
      try {
        await importCalls(memory);
        f.summaries.push(
          { claim_id: "second", source_fact_ids: ["first"], text: "Repeated" },
          { claim_id: "first", source_fact_ids: [f.calls[0]!], text: "The color" },
        );
        expect(await memory.recallBackground("map")).toHaveLength(2);
        if (change === "exclude") f.ledger.excludeEvent(id);
        if (change === "delete")
          f.ledger.database.query("DELETE FROM sessions WHERE session_id=?").run(sessionId);

        expect(await memory.recallBackground("map")).toEqual([]);
        expect((await importCalls(memory)).hidden).toBe(1);
        expect(f.calls).toHaveLength(1);
      } finally {
        await stop();
      }
    },
  );

  test("an interrupted retain resumes at the same document after restart", async () => {
    using tmp = disk();
    using f = fixture("brain", tmp.path);
    f.turn("user", "Lost acknowledgement");

    let memory = f.configure();
    let stop = startLedgerCapture(f.ledger, memory, fail);
    f.hooks.uncertain = true;
    f.hooks.retain = () => memory.olderCalls!.command("stop");
    await importCalls(memory);
    await stop();
    expect(f.calls).toHaveLength(1);
    // A process killed after dispatch leaves the reservation without a terminal receipt.
    f.ledger.database.run("UPDATE hindsight_retain_receipts SET status='reserved'");
    f.restart();
    f.hooks.retain = () => {};
    f.hooks.uncertain = false;
    memory = f.configure();
    stop = startLedgerCapture(f.ledger, memory, fail);
    try {
      expect((await importCalls(memory)).turns.saved).toBe(1);
      expect(f.calls).toEqual([f.calls[0]!, f.calls[0]!]);
      expect(f.records).toHaveLength(1);
      expect((await importCalls(memory)).turns.alreadyThere).toBe(1);
    } finally {
      await stop();
    }
  });

  test("gives a live turn priority and rechecks the next historical turn", async () => {
    using f = fixture();
    f.turn("user", "Old one", { call: "one" });
    const taken = f.turn("user", "Old two");
    f.turn("user", "Old three", { call: "three" });
    const memory = f.configure();
    const stop = startLedgerCapture(f.ledger, memory, fail);
    f.hooks.retain = () => {
      f.hooks.retain = () => {};
      f.ledger.excludeEvent(taken);
      f.turn("user", "Live now", { call: "another" });
      f.turn("assistant", "Live reply", { call: "another" });
      memory.spoke(sessionId);
    };
    try {
      expect((await importCalls(memory)).turns.saved).toBe(2);
      expect(f.saved.map(([, text]) => text)).toEqual([
        "Old one",
        "Live now",
        "Live reply",
        "Old three",
      ]);
      expect(f.waits).toBe(false);
    } finally {
      await stop();
    }
  });

  test("only a local administrator can start and inspect the background job", async () => {
    using f = fixture();
    f.turn("user", "A synthetic bell");
    f.connect("one", "test-call");
    f.connect("two", "test-call");
    f.turn("user", "Rehearsal", { call: "one" });
    f.turn("assistant", "A reply", { call: "two", createdAt: "2026-03-04T10:11:27.000Z" });
    const memory = f.configure();
    const stop = startLedgerCapture(f.ledger, memory, fail);
    const service = createControlService({
      ledger: f.ledger,
      hindsight: memory,
      authenticate: (request) =>
        request.headers.get("authorization") === "synthetic"
          ? { kind: "admin" }
          : { kind: "device", deviceId: "device" },
    });
    try {
      const command = (action: string, admin = true) =>
        fetch(`http://127.0.0.1:${service.port}/v1/memory/older-calls?action=${action}`, {
          method: "POST",
          headers: admin ? { authorization: "synthetic" } : {},
        });
      expect((await command("run", false)).status).toBe(403);
      expect((await command("unknown")).status).toBe(400);
      expect((await command("run&exclude=bad")).status).toBe(400);
      expect((await command("dry-run")).status).toBe(200);
      await memory.olderCalls!.finished;
      const preview = await (await command("report")).text();
      expect(preview).not.toContain("Rehearsal");
      expect(preview).not.toContain("test-call");
      const { details } = JSON.parse(preview);
      expect(details).toHaveLength(2);
      expect(details[1]).toEqual({
        id: expect.any(String),
        date: stamp,
        seconds: 15,
        line: "owner",
        eligible: 2,
      });
      expect((await command("run&exclude=" + details[1].id)).status).toBe(200);
      await memory.olderCalls!.finished;
      const result = await (await command("report")).text();
      expect(result).not.toContain("bell");
      expect(JSON.parse(result)).toMatchObject({
        running: false,
        turns: { saved: 1 },
        reasons: { skipped: 2 },
      });
      expect(JSON.parse(result).details).toBeUndefined();
      expect(f.saved).toEqual([["user", "A synthetic bell"]]);
    } finally {
      await service.close();
      await stop();
    }
  });

  test("rechecks an accepted operation without a second write when polling failed", async () => {
    using f = fixture();
    f.turn("user", "A green lamp");
    const memory = f.configure();
    const stop = startLedgerCapture(f.ledger, memory, fail);
    f.hooks.receipt = () => {
      throw Error("offline");
    };
    try {
      expect((await onOwnClock(() => importCalls(memory))).turns.failed).toBe(1);
      f.hooks.receipt = () => {};
      expect((await importCalls(memory)).turns.saved).toBe(1);
      expect(f.calls).toHaveLength(1);
    } finally {
      await stop();
    }
  });

  test.each(["exclude", "delete", "legacy exclusion"] as const)(
    "a changed stretch cannot swallow later turns after %s",
    async (change) => {
      using f = fixture();
      const memory = f.configure();
      const first = f.turn("user", "First");
      f.turn("user", "Also saved");
      await save(memory);
      if (change === "legacy exclusion")
        f.ledger.database.exec("DROP TABLE hindsight_speech_turns");
      if (change === "delete")
        f.ledger.database.query("DELETE FROM session_events WHERE event_id=?").run(first);
      else f.ledger.excludeEvent(first);
      f.turn("user", "Later");
      f.turn("user", "Later still");
      f.receipts.skipCapture(scope);
      const stop = startLedgerCapture(f.ledger, memory, fail);
      try {
        const excluded = Number(change !== "delete");
        const dry = await importCalls(memory, "dry-run");
        expect(dry.turns).toEqual({
          read: 3 + excluded,
          saved: 2,
          alreadyThere: 1,
          leftOut: excluded,
          failed: 0,
        });
        expect(dry.reasons).toEqual(excluded ? { excluded } : {});
        expect(await importCalls(memory)).toEqual({ ...dry, dryRun: false, details: undefined });
        expect((await importCalls(memory)).turns).toMatchObject({ saved: 0, alreadyThere: 3 });
        expect(f.saved.map(([, text]) => text)).toEqual([
          "First\nAlso saved",
          "Later\nLater still",
        ]);
      } finally {
        await stop();
      }
    },
  );

  test("reports an unverifiable changed stretch separately from confirmed saves", async () => {
    using f = fixture();
    const memory = f.configure();
    const first = f.turn("user", "First");
    f.turn("user", "Also saved");
    await save(memory);
    f.ledger.database.exec("DROP TABLE hindsight_speech_turns");
    f.ledger.database.query("DELETE FROM session_events WHERE event_id=?").run(first);
    f.turn("user", "Later");
    f.turn("user", "Next call", { call: "another" });
    f.receipts.skipCapture(scope);
    const stop = startLedgerCapture(f.ledger, memory, fail);
    try {
      const dry = await importCalls(memory, "dry-run");
      expect(dry.turns).toEqual({ read: 3, saved: 1, alreadyThere: 0, leftOut: 2, failed: 0 });
      expect(dry.reasons).toEqual({ uncertainStretch: 2 });
      expect(await importCalls(memory)).toEqual({ ...dry, dryRun: false, details: undefined });
      expect(f.saved.map(([, text]) => text)).toEqual(["First\nAlso saved", "Next call"]);
    } finally {
      await stop();
    }
  });

  test("an old connection can continue after the last saved words", async () => {
    using f = fixture();
    const memory = f.configure();
    f.turn("user", "The first words");
    await save(memory);
    f.turn("user", "Later on the same connection");
    f.receipts.skipCapture(scope);
    const stop = startLedgerCapture(f.ledger, memory, fail);
    try {
      expect((await importCalls(memory)).turns).toMatchObject({ saved: 1, alreadyThere: 1 });
      expect(f.saved.map(([, text]) => text)).toEqual([
        "The first words",
        "Later on the same connection",
      ]);
    } finally {
      await stop();
    }
  });

  test("a change during the grant check cannot leak a turn and a phone call is never a leg", async () => {
    using f = fixture();
    const turn = f.turn("user", "Taken back");
    const phone = "phone-line-synthetic";
    const epoch = f.ledger.startSessionConnection(phone, "openai", "desktop");
    const eventId = "voice:remote:user:1";
    f.ledger.appendEvent(phone, epoch, {
      eventId,
      type: "UserTurnFinal",
      ingestionPolicy: "eligible",
      source: "openai",
      createdAt: stamp,
      payload: { text: "Other caller", turnId: eventId },
    });
    const memory = f.configure();
    const stop = startLedgerCapture(f.ledger, memory, fail);
    f.hooks.identity = () => f.ledger.excludeEvent(turn);
    try {
      expect((await importCalls(memory)).reasons).toEqual({ outside: 1, changed: 1 });
      expect(f.calls).toHaveLength(0);
    } finally {
      await stop();
    }
  });

  test("provider outages delay the next attempt and a rerun recovers all missed turns", async () => {
    using f = fixture();
    for (let i = 0; i < 3; i++) f.turn("user", "The missed turn " + i, { call: "connection" + i });
    const memory = f.configure();
    const stop = startLedgerCapture(f.ledger, memory, fail);
    const at: number[] = [];
    f.hooks.identity = () => {
      at.push(Date.now());
    };
    f.hooks.offline = true;
    try {
      await onOwnClock(async () => {
        expect((await importCalls(memory)).turns.failed).toBe(3);
        expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(1000);
        expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(2000);
      });
      f.hooks.offline = false;
      expect((await importCalls(memory)).turns.saved).toBe(3);
    } finally {
      await stop();
    }
  });

  test("a call or chat starting during verification gets the next turn", async () => {
    using f = fixture();
    f.turn("user", "Older words");
    const memory = f.configure();
    let busy = false;
    const idle = Promise.withResolvers<void>();
    const stop = startLedgerCapture(f.ledger, memory, fail, undefined, () => {
      if (busy) idle.resolve();
      return busy;
    });
    f.hooks.identity = () => {
      busy = true;
    };
    try {
      await onOwnClock(async () => {
        const report = importCalls(memory);
        await idle.promise;
        expect(f.calls).toHaveLength(0);
        busy = false;
        expect((await report).turns.saved).toBe(1);
      });
    } finally {
      await stop();
    }
  });
});
