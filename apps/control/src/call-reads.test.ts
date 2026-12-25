import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import type { Sources } from "@overseer/protocol";
import { growth, until } from "@overseer/test-support";
import { readCleared } from "./call-limits.ts";
import { forgetCallReads, recapPieces, recapSessions, recordCallReads } from "./call-reads.ts";
import { CallEpisodeStore } from "./call-episodes.ts";
import { CallRecords } from "./call-records.ts";
import { Ledger } from "./ledger.ts";
import { recordLegReads, withdrawPointer } from "./leg-reads.ts";
import { liveCalls, type LiveCallOptions } from "./live-context-test-support.ts";
import {
  exchange,
  pointerTools,
  reset,
  saveCall,
  startSession,
  tick,
} from "./main-conversation-fixture.ts";
import { ObjectiveStore } from "./objective-store.ts";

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
afterEach(() => {
  ledger.close();
  setSystemTime();
});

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
    "was told of it, and waits for a daemon that ended",
    () => {
      told("first", SOURCE);
      // The daemon ends the cards of its calls as it stops.
      calls.end(CALLER, "call", new Date().toISOString(), true);
    },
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
    "hung up",
    () => {
      told("first", SOURCE);
      calls.end(CALLER, "call", new Date().toISOString(), true);
      forgetCallReads(ledger.database, CALLER, "call");
    },
  ],
  [
    "asked the Brain only after a Reset of its own session, which the Brain had read something before",
    () => {
      calls.end(CALLER, "call", new Date().toISOString(), true);
      opened(SOURCE);
      tick();
      reset(ledger, CALLER);
      ledger.database.query("DELETE FROM hindsight_call_limits").run();
      tick();
      connect("fresh", "fresh-call");
      delegate("fresh");
    },
  ],
])("it leaves alone a call that %s", (_why, hear) => {
  startSession(ledger, "garden");
  connect("first", "call");
  hear();
  reset(ledger, SOURCE);
  expect(limited()).toEqual([]);
});

test("work counts for the thread that did it, also once there is a later one", () => {
  connect("first", "call");
  delegate("first");
  opened(SOURCE);
  tick();
  reset(ledger, CALLER);
  ledger.database.query("DELETE FROM hindsight_call_limits").run();
  reset(ledger, SOURCE);
  expect(limited()).toEqual(["first"]);
});

test("a Reset between reading and telling counts, and one from before the reading does not", () => {
  connect("first", "call");
  reset(ledger, SOURCE);
  tick();
  const readAt = new Date().toISOString();
  told("first", SOURCE, readAt);
  expect(limited()).toEqual([]);

  connect("second", "later-call");
  reset(ledger, SOURCE);
  told("second", SOURCE, readAt);
  expect(limited()).toContain("second");
});

test.each<[string, (pieces: ReturnType<typeof saveCall>) => void]>([
  [
    "was told of it",
    (recap) =>
      recordCallReads(
        ledger.database,
        { sessionId: CALLER, providerSessionId: "first" },
        [SOURCE],
        undefined,
        recapPieces(ledger.database, [recap.refId]),
      ),
  ],
  [
    "handed over work, for which the Brain had opened it",
    (recap) => {
      recordLegReads(ledger.database, { sessionId: CALLER, threadId: `${CALLER}/1` }, [recap]);
      delegate("first");
    },
  ],
])("a recap that is taken back on its own reaches an open call that %s", (_how, hear) => {
  connect("first", "call");
  const [recap, other] = [saveCall(ledger, SOURCE, "kayak"), saveCall(ledger, SOURCE, "lantern")];
  hear(recap);
  connect("second", "call");
  withdrawPointer(ledger.database, other.pointerId);
  expect(limited()).toEqual([]);
  withdrawPointer(ledger.database, recap.pointerId);
  expect(limited()).toEqual(["first", "second"]);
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

test("a recap of its own session reaches it too, and later words of that session do not", () => {
  connect("first", "call");
  const recap = saveCall(ledger, CALLER, "kayak");
  const words = { pointerId: `said:${CALLER}:1`, kind: "said", refId: `said:${CALLER}:1` };
  recordLegReads(ledger.database, { sessionId: CALLER, threadId: `${CALLER}/1` }, [
    { ...words, parentSessionId: CALLER },
  ]);
  delegate("first");
  recordCallReads(
    ledger.database,
    { sessionId: CALLER, providerSessionId: "first" },
    [],
    undefined,
    recapPieces(ledger.database, [recap.refId]),
  );
  // A thread that loses words of a call takes nothing from the call that said them.
  withdrawPointer(ledger.database, words.pointerId);
  // The recap stays open to its own session.
  withdrawPointer(ledger.database, recap.pointerId, true);
  expect(limited()).toEqual([]);
  withdrawPointer(ledger.database, recap.pointerId);
  expect(limited()).toEqual(["first"]);
});

/** A daemon over the ledger, with a call that is up in the other session. */
async function withCall(options: LiveCallOptions = {}) {
  const daemon = await liveCalls(ledger, CALLER, options);
  expect((await daemon.start()).status).toBe(200);
  return daemon;
}

test.each(
  [
    ["the list of recent pointers", "Active & recent context pointers", true],
    ["what was looked up for its words", "[Silent context pointer peek", true],
    ["a recap that came while it was up", "Recent calls & open loops", true],
    ["nothing, because it was never sent", "", false],
  ].flatMap(
    ([what, start, isTold]) =>
      [
        [what, start, isTold, "reset"],
        [what, start, isTold, "kept out"],
      ] as [string, string, boolean, string][],
  ),
)(
  "the daemon records that a call was told %s (sent as %p: %p), and its source is %s",
  async (_what, start, isTold, how) => {
    const recap = saveCall(ledger, SOURCE, "kayak");
    const sent: string[] = [];
    const providerSessionId = "live-leg";
    const { runtime, close } = await withCall({
      addBackground({ brief, isCurrent }) {
        if (!start || !brief.startsWith(start) || isCurrent?.() === false) return;
        // The rest of it may never arrive.
        sent.push(brief);
      },
    });
    try {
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
      if (how === "reset") reset(ledger, SOURCE);
      else {
        withdrawPointer(ledger.database, saveCall(ledger, SOURCE, "lantern").pointerId);
        expect(limited()).toEqual([]);
        withdrawPointer(ledger.database, recap.pointerId);
      }
      expect(limited()).toEqual(isTold ? [providerSessionId] : []);
    } finally {
      await close();
    }
  },
);

test.each<[string, boolean, Sources]>([
  ["says that its sources are unknown", true, "unknown"],
  ["is from before there were labels", false, []],
])("a recap that %s is read so, however it is reached", async (_what, isLabelled, read) => {
  const recap = saveCall(ledger, CALLER, "kayak");
  if (isLabelled)
    ledger.database
      .query(`UPDATE context_pointers SET sources = '"unknown"' WHERE pointer_id = ?`)
      .run(recap.pointerId);
  const { peek, search } = pointerTools(ledger, CALLER);
  expect(await peek(recap.pointerId)).toMatchObject({ sourceLabels: read });
  expect(await search("kayak")).toMatchObject({ sourceLabels: read });

  const listed: (Sources | undefined)[] = [];
  const briefed: (Sources | undefined)[] = [];
  const { runtime, close } = await withCall({
    addBackground({ brief, sources, isCurrent }) {
      if (isCurrent?.() === false) return;
      if (brief.startsWith("Active & recent context pointers")) listed.push(sources);
      if (brief.startsWith("Recent calls & open loops")) briefed.push(sources);
    },
  });
  try {
    // A recap that came while the call was up.
    new CallEpisodeStore(ledger.database).save({
      episodeId: recap.refId,
      voiceSessionId: CALLER,
      providerSessionId: "earlier-leg",
      startedAt: recap.createdAt,
      endedAt: recap.createdAt,
      registerArc: "friendly",
      summary: "They talked about the kayak.",
      openLoops: [],
      topics: ["kayak"],
      turnCount: 2,
      source: "deterministic",
    });
    runtime.handleOpenAiContextCompacted({
      voiceSessionId: CALLER,
      providerSessionId: "live-leg",
    });
    await until(() => listed.length > 0 && briefed.length > 0);
    // The call that is up is told it as at its start: it names nothing, and only memory is spared.
    expect([listed.at(-1), briefed.at(-1)]).toEqual([[], []]);
    expect(ledger.database.query("SELECT cause FROM hindsight_call_limits").all()).toEqual(
      isLabelled ? [{ cause: "unrecorded" }] : [],
    );
  } finally {
    await close();
  }
});

test("a recap that says it is unknown limits nothing if its session is Reset before it is sent", async () => {
  const recap = saveCall(ledger, CALLER, "kayak");
  ledger.database
    .query(`UPDATE context_pointers SET sources = '"unknown"' WHERE pointer_id = ?`)
    .run(recap.pointerId);
  // What waits while she speaks is asked about only right before it is sent.
  const queued: { brief: string; isCurrent?: () => boolean }[] = [];
  const daemon = await withCall({ addBackground: (input) => queued.push(input) });
  const call = { voiceSessionId: CALLER, providerSessionId: "live-leg" };
  const waiting = () => queued.filter(({ brief }) => brief.includes("kayak"));
  try {
    daemon.runtime.handleOpenAiContextCompacted(call);
    daemon.runtime.handleOpenAiMemoryRecall({ ...call, conversation: "What about the kayak?" });
    await until(() => waiting().length > 1);
    expect(ledger.database.query("SELECT cause FROM hindsight_call_limits").all()).toEqual([]);

    tick();
    reset(ledger, CALLER);
    expect(waiting().map(({ isCurrent }) => isCurrent?.())).not.toContain(true);
    expect(
      ledger.database.query("SELECT 1 FROM hindsight_call_limits WHERE cause <> 'reset'").all(),
    ).toEqual([]);
  } finally {
    setSystemTime();
    await daemon.close();
  }
});

test("a call is told nothing if that cannot be recorded", async () => {
  saveCall(ledger, SOURCE, "kayak");
  ledger.database.exec(`
    CREATE TRIGGER full BEFORE INSERT ON call_reads BEGIN SELECT RAISE(ABORT, 'full'); END
  `);
  const asked: boolean[] = [];
  const errors: string[] = [];
  const call = { voiceSessionId: CALLER, providerSessionId: "live-leg" };
  const daemon = await withCall({
    onError: (error) => errors.push(String(error)),
    addBackground: ({ brief, isCurrent }) => {
      if (brief.includes("kayak")) asked.push(isCurrent?.() ?? true);
    },
  });
  daemon.runtime.handleOpenAiMemoryRecall({ ...call, conversation: "What about the kayak?" });
  await daemon.close();
  expect(asked.length).toBeGreaterThan(0);
  expect(new Set(asked)).toEqual(new Set([false]));
  expect(errors.join()).toContain("full");
});

const rows = () => ledger.database.query("SELECT 1 FROM call_reads").all().length;
test("what a call was told is kept while it can go on, and goes once it hangs up", async () => {
  const first = await withCall();
  told("live-leg", SOURCE);
  expect((await first.end("media-recovery")).status).toBe(200);
  expect(rows()).toBe(1);
  await first.close();

  const next = await withCall();
  told("live-leg", SOURCE);
  await next.close();
  // The daemon stopped in the middle of the call.
  expect(rows()).toBeGreaterThan(0);

  const last = await withCall();
  connect("other", "other-call");
  told("other", SOURCE);
  expect((await last.end()).status).toBe(200);
  // That of the other call stays.
  expect(rows()).toBe(1);
  await last.close();
});

test("reading what a Reset cleared costs no more than the calls there were", async () => {
  const ledgers = new Map<number, Ledger>();
  const filled = (count: number) => {
    let other = ledgers.get(count);
    if (other) return other;
    other = new Ledger(":memory:");
    ledgers.set(count, other);
    startSession(other, CALLER);
    const { usage } = other;
    other.database.transaction(() => {
      for (let at = 0; at < count; at++)
        usage.upsertVoiceUsage({
          voiceSessionId: CALLER,
          providerSessionId: `leg-${at}`,
          logicalCallId: `call-${at}`,
          seconds: 1,
        });
    })();
    reset(other, CALLER);
    return other;
  };
  try {
    const read = (count: number) => readCleared(filled(count).database, CALLER).legs.size;
    expect(read(1_000)).toBe(1_000);
    expect(await growth(read, 250)).toBeLessThan(8);
  } finally {
    for (const other of ledgers.values()) other.close();
  }
});
