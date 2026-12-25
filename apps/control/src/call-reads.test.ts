import { afterEach, beforeEach, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { readCleared } from "./call-limits.ts";
import { recapSessions, recordCallReads } from "./call-reads.ts";
import { CallEpisodeStore } from "./call-episodes.ts";
import { CallRecords } from "./call-records.ts";
import { Ledger } from "./ledger.ts";
import { recordLegReads } from "./leg-reads.ts";
import { IdleOperatorManager, openSocket } from "./live-context-test-support.ts";
import { exchange, reset, saveCall, startSession } from "./main-conversation-fixture.ts";
import { ObjectiveStore } from "./objective-store.ts";
import { createOperatorRuntime } from "./runtime.ts";

const SOURCE = "workshop";
const CALLER = "kitchen";
let ledger: Ledger;
let calls: CallRecords;
beforeEach(() => {
  ledger = new Ledger(":memory:");
  startSession(ledger, SOURCE);
  startSession(ledger, CALLER);
  calls = new CallRecords(ledger.database);
});
afterEach(() => ledger.close());

/** A connection of a call that is up in the other session. */
const connect = (leg: string, callId: string) => {
  calls.open(CALLER, callId, new Date().toISOString(), true);
  ledger.usage.upsertVoiceUsage({
    voiceSessionId: CALLER,
    providerSessionId: leg,
    logicalCallId: callId,
    seconds: 1,
  });
};
const told = (leg: string, source: string, readAt?: string) =>
  recordCallReads(
    ledger.database,
    { sessionId: CALLER, providerSessionId: leg },
    [source, CALLER],
    readAt,
  );
/** Work that the call handed to the Brain. */
const delegate = (leg: string) => {
  ledger.database.exec("PRAGMA foreign_keys = OFF");
  ledger.database
    .query("INSERT INTO delegations VALUES (?1, ?2, ?1, ?1, ?3, ?1, 'sent', NULL, NULL, ?4, ?4)")
    .run(`work-${leg}`, CALLER, leg, new Date().toISOString());
  ledger.database.exec("PRAGMA foreign_keys = ON");
};
const opened = (source: string) => {
  const { pointerId } = saveCall(ledger, source, "kayak");
  recordLegReads(ledger.database, { sessionId: CALLER, threadId: `${CALLER}/1` }, [
    { pointerId, parentSessionId: source, kind: "episode", refId: "recap" },
  ]);
};
const objective = (sessionId: string, title: string) => {
  const turn = { sessionId, id: exchange(ledger, sessionId, title, "I will.") };
  const store = new ObjectiveStore(ledger.database);
  const made = store.create(
    {
      title,
      goal: title,
      next: { kind: "wake", at: "2099-01-01T09:00:00Z" },
      seenOpen: store.list({ isOpen: true }).map(({ id }) => id),
    },
    { by: "kate", turn, sources: [] },
  );
  if (!("objective" in made)) throw new Error(JSON.stringify(made));
  return made.objective.id;
};
const limited = () => [...readCleared(ledger.database, CALLER).legs].toSorted();

test.each<[string, () => void]>([
  ["was told of it at once", () => told("first", SOURCE)],
  [
    "was told of an objective made from it",
    () => told("first", objective(SOURCE, "Hide the kayak")),
  ],
  [
    "handed over work, for which the Brain opened something of it",
    () => {
      opened(SOURCE);
      delegate("first");
    },
  ],
])("a Reset reaches the whole of an open call that %s", (_how, hear) => {
  connect("first", "call");
  hear();
  connect("second", "call");
  expect(limited()).toEqual([]);
  reset(ledger, SOURCE);
  expect(limited()).toEqual(["first", "second"]);
  // The session itself was not Reset: only this call is held back.
  expect(readCleared(ledger.database, CALLER)).toMatchObject({ at: "", through: 0 });
});

test.each<[string, () => void]>([
  ["heard nothing", () => {}],
  ["was told of another session", () => told("first", "garden")],
  ["was told of its own session alone", () => told("first", CALLER)],
  [
    "asked for nothing, while the Brain opened something for an earlier one",
    () => {
      opened(SOURCE);
      connect("earlier", "earlier-call");
      delegate("earlier");
      calls.end(CALLER, "earlier-call", new Date().toISOString(), true);
    },
  ],
  [
    "had ended",
    () => {
      told("first", SOURCE);
      calls.end(CALLER, "call", new Date().toISOString(), true);
    },
  ],
])("it leaves alone a call that %s", (_why, hear) => {
  startSession(ledger, "garden");
  connect("first", "call");
  hear();
  reset(ledger, SOURCE);
  expect(limited()).toEqual([]);
});

test("a Reset between reading and telling counts, and one from before the reading does not", async () => {
  connect("first", "call");
  reset(ledger, SOURCE);
  await Bun.sleep(2);
  const readAt = new Date().toISOString();
  told("first", SOURCE, readAt);
  expect(limited()).toEqual([]);

  connect("second", "later-call");
  reset(ledger, SOURCE);
  told("second", SOURCE, readAt);
  expect(limited()).toContain("second");
});

test("the recap of a dropped connection goes, since it was written from the whole call", () => {
  connect("first", "call");
  const { refId } = saveCall(ledger, CALLER, "kayak");
  ledger.database
    .query(`
      INSERT INTO call_episode_summaries (episode_id, voice_session_id, provider_session_id,
        started_at, ended_at, updated_at, summary)
      VALUES (?1, ?2, 'first', ?3, ?3, ?3, 'They hid the kayak.')
    `)
    .run(refId, CALLER, new Date().toISOString());
  expect(recapSessions(ledger.database, [refId, "unknown"])).toEqual([CALLER]);
  told("first", SOURCE);
  reset(ledger, SOURCE);
  expect(recapSessions(ledger.database, [refId])).toEqual([]);
  expect(ledger.contextPointers.listPointers(CALLER)).toEqual([]);
});

test.each([
  ["the list of recent pointers", "Active & recent context pointers", true],
  ["what was looked up for its words", "[Silent context pointer peek", true],
  ["a recap that came while it was up", "Recent calls & open loops", true],
  ["nothing, because it was never sent", "", false],
])("the daemon records that a call was told %s", async (_what, start, isTold) => {
  const recap = saveCall(ledger, SOURCE, "kayak");
  const sent: string[] = [];
  const providerSessionId = "live-leg";
  const runtime = await createOperatorRuntime({
    ledger,
    port: 0,
    operators: new IdleOperatorManager(),
    openAiRealtime: {
      createCall: async () => ({ answerSdp: "v=0\r\nanswer", providerSessionId }),
      async waitUntilConnected() {},
      async sendFunctionOutput() {},
      closeCall() {},
      closeAll() {},
      addBackground({ brief, onSent }: { brief: string; onSent?: () => void }) {
        if (!start || !brief.startsWith(start)) return;
        sent.push(brief);
        onSent?.();
      },
    },
  });
  try {
    const { epoch } = await openSocket(runtime.port!, {
      type: "resume",
      afterSequence: 0,
      sessionId: CALLER,
      provider: "openai",
      owner: "desktop",
    });
    const response = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: CALLER, connectionEpoch: epoch, sdp: "v=0\r\n" }),
    });
    expect(response.ok).toBeTrue();
    new CallEpisodeStore(ledger.database).save({
      episodeId: recap.refId,
      voiceSessionId: SOURCE,
      providerSessionId: "workshop-leg",
      startedAt: recap.createdAt,
      endedAt: recap.createdAt,
      registerArc: "friendly",
      summary: "They hid the kayak.",
      openLoops: [],
      topics: ["kayak"],
      turnCount: 2,
      source: "deterministic",
    });
    const call = { voiceSessionId: CALLER, providerSessionId };
    runtime.handleOpenAiContextCompacted(call);
    runtime.handleOpenAiMemoryRecall({ ...call, conversation: "Her: What about the kayak?" });
    await until(() => !isTold || sent.some((brief) => brief.includes("kayak")));
    reset(ledger, SOURCE);
    expect(limited()).toEqual(isTold ? [providerSessionId] : []);
  } finally {
    await runtime.close();
  }
});
