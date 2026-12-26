import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import type { Sources } from "@overseer/protocol";
import { growth, until } from "@overseer/test-support";
import { task } from "./brain-driver-fixture.ts";
import { legLimit, readCleared } from "./call-limits.ts";
import {
  CallOffer,
  forgetCallTold,
  forgetLateResults,
  NOTHING,
  recapPieces,
  recordLateResult,
  recordCallTold,
  recordWorkTold,
} from "./call-reads.ts";
import { CallEpisodeStore } from "./call-episodes.ts";
import { CallRecords } from "./call-records.ts";
import { recordTaskSources } from "./conversation-archive.ts";
import { Ledger } from "./ledger.ts";
import { onLegReadsWithdrawn, type Opened, recordLegReads, withdrawPointer } from "./leg-reads.ts";
import { liveCalls, type LiveCallOptions } from "./live-context-test-support.ts";
import {
  append,
  epochOf,
  exchange,
  pointerTools,
  reset,
  saveCall,
  startSession,
  tick,
} from "./main-conversation-fixture.ts";
import { ObjectiveStore } from "./objective-store.ts";
import { recordSources } from "./source-labels.ts";
import { saidPiece, taskPiece, typedPiece } from "./said-reads.ts";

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
const callOn = (leg: string) => ({
  sessionId: CALLER,
  callId: ledger.usage.logicalCallForLeg(CALLER, leg)!,
});
const told = (leg: string, pieces: readonly Opened[]) =>
  recordCallTold(ledger.database, callOn(leg), { pieces });
const recapOf = (sessionId: string) => saveCall(ledger, sessionId, "kayak");
/** Work that the call hands to the Brain, which is done with it once `complete` is called. */
const delegate = (leg: string) => {
  ledger.database.exec("PRAGMA foreign_keys = OFF");
  ledger.database
    .query("INSERT INTO delegations VALUES (?1, ?2, ?1, ?1, ?3, ?1, 'sent', NULL, NULL, ?4, ?4)")
    .run(`work-${leg}`, CALLER, leg, new Date().toISOString());
  ledger.database.exec("PRAGMA foreign_keys = ON");
};
const complete = (leg: string) => recordWorkTold(ledger.database, CALLER, `work-${leg}`);
const opened = (piece: Opened) =>
  recordLegReads(ledger.database, { sessionId: CALLER, threadId: `${CALLER}/1` }, [piece]);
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
  const { id } = made.objective;
  return ledger.contextPointers.getByRef(id, "objective", id)!;
};
/** The connections of the calls that count as ones that had a Reset, without what waits for a call. */
const limited = () =>
  [...readCleared(ledger.database, CALLER).legs].filter((leg) => leg !== "next-call").toSorted();
/** From where on her replies on a call are not told on, if the owner's words still are. */
const heldBackAfter = (leg: string) => {
  const { user, keptOut } = legLimit(ledger.database, CALLER, leg);
  return user === Infinity && keptOut < Infinity ? keptOut : undefined;
};

test.each<[string, () => void]>([
  ["was told of it at once", () => told("first", [recapOf(SOURCE)])],
  [
    "was told of an objective made from it",
    () => told("first", [objective(SOURCE, "Hide the kayak")]),
  ],
  [
    "was told of it, and waits for a daemon that ended",
    () => {
      told("first", [recapOf(SOURCE)]);
      // The daemon ends the cards of its calls as it stops.
      calls.end(CALLER, "call", new Date().toISOString(), true);
    },
  ],
  [
    "was answered by the Brain, which had opened something of it",
    () => {
      delegate("first");
      opened(recapOf(SOURCE));
      complete("first");
      // Nothing that the Brain loses or reads from here on changes what the call heard.
      ledger.database.query("DELETE FROM leg_reads").run();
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
  ["was told of another session", () => told("first", [recapOf("garden")])],
  ["was told of its own session alone", () => told("first", [recapOf(CALLER)])],
  [
    "was answered before the Brain opened something",
    () => {
      delegate("first");
      complete("first");
      opened(recapOf(SOURCE));
    },
  ],
  [
    "asked for nothing, while the Brain opened something for an earlier one",
    () => {
      connect("earlier", "earlier-call");
      delegate("earlier");
      opened(recapOf(SOURCE));
      calls.end(CALLER, "earlier-call", new Date().toISOString(), true);
      complete("earlier");
    },
  ],
  [
    "was answered by one thread, while only that of the chat opened something",
    () => {
      ledger.commitCommand(
        task(CALLER, epochOf(ledger, CALLER), "typed", "Where is the paddle?"),
        () => [],
        undefined,
        undefined,
        undefined,
        { queued: true, lane: "chat" },
      );
      recordLegReads(ledger.database, { sessionId: CALLER, threadId: `${CALLER}/2` }, [
        recapOf(SOURCE),
      ]);
      tick();
      delegate("first");
      complete("first");
    },
  ],
  [
    "hung up",
    () => {
      told("first", [recapOf(SOURCE)]);
      calls.end(CALLER, "call", new Date().toISOString(), true);
      forgetCallTold(ledger.database, callOn("first"));
    },
  ],
  [
    "asked the Brain only after a Reset of its own session, which the Brain had read something before",
    () => {
      calls.end(CALLER, "call", new Date().toISOString(), true);
      opened(recapOf(SOURCE));
      tick();
      reset(ledger, CALLER);
      ledger.database.query("DELETE FROM hindsight_call_limits").run();
      tick();
      connect("fresh", "fresh-call");
      delegate("fresh");
      complete("fresh");
    },
  ],
])("it leaves alone a call that %s", (_why, hear) => {
  startSession(ledger, "garden");
  connect("first", "call");
  hear();
  reset(ledger, SOURCE);
  expect(limited()).toEqual([]);
});

test("a call is charged with what the thread of the chat had read for its first request", () => {
  startSession(ledger, "garden");
  const type = (id: string, source: string) => {
    tick();
    ledger.commitCommand(
      task(CALLER, epochOf(ledger, CALLER), id, "Where is the paddle?"),
      (command) => [
        {
          eventId: `accepted-${id}`,
          source: "system",
          ingestionPolicy: "eligible",
          type: "TaskAccepted",
          taskId: command.taskId!,
          payload: { title: "Where is the paddle?" },
        },
      ],
      undefined,
      undefined,
      undefined,
      { lane: "chat" },
    );
    // The thread begins right after the request was accepted, which can be a millisecond later.
    ledger.database
      .query("UPDATE session_events SET created_at = ? WHERE event_id = ?")
      .run(new Date(Date.now() - 1).toISOString(), `accepted-${id}`);
    const { threadGeneration } = ledger.operatorGeneration(CALLER, "chat")!;
    const recap = recapOf(source);
    recordLegReads(
      ledger.database,
      { sessionId: CALLER, threadId: `${CALLER}/${threadGeneration}` },
      [recap],
    );
    ledger.appendTaskEvent(
      id,
      {
        eventId: `ended-${id}`,
        source: "operator",
        ingestionPolicy: "eligible",
        type: "TaskCompleted",
        payload: { summary: "In the shed." },
      },
      "completed",
    );
    connect(`leg-${id}`, `call-${id}`);
    recordCallTold(ledger.database, callOn(`leg-${id}`), { tasks: [`task-${id}`] });
    return recap.pointerId;
  };
  const toldOf = (id: string) =>
    ledger.database
      .query<{ pointer: string }, [string]>(
        "SELECT pointer_id AS pointer FROM call_told WHERE call_id = ? AND source_session_id <> 'kitchen'",
      )
      .all(`call-${id}`)
      .map(({ pointer }) => pointer);

  const first = type("first", SOURCE);
  expect(toldOf("first")).toEqual([first]);
  tick();
  reset(ledger, CALLER);
  // Not with what the thread from before the Reset had read.
  const afterReset = type("after-reset", "garden");
  expect(toldOf("after-reset")).toEqual([afterReset]);
});

test("a call that was finished is left alone until it goes on after all", () => {
  const recap = recapOf(SOURCE);
  connect("first", "call");
  told("first", [recap]);
  calls.briefTried(CALLER, "call");
  // Another one that was told the same is still up.
  connect("other", "other-call");
  told("other", [recap]);
  reset(ledger, SOURCE);
  expect(limited()).toEqual(["other"]);
  tick();
  connect("second", "call");
  reset(ledger, SOURCE);
  expect(limited()).toEqual(["first", "other", "second"]);
});

test.each([
  ["records of calls have no briefs to come yet", "ALTER TABLE call_records DROP COLUMN brief_due"],
  ["call is from before they had", "UPDATE call_records SET brief_due = NULL"],
])("a Reset reaches a call while the %s", (_when, before) => {
  connect("first", "call");
  told("first", [recapOf(SOURCE)]);
  ledger.database.exec(before);
  reset(ledger, SOURCE);
  expect(limited()).toEqual(["first"]);
});

test("a call and a thread are told apart, whatever their sessions are named", () => {
  for (const sessionId of ["call:study", "subagent:study", "t3_thread:study"]) {
    startSession(ledger, sessionId);
    const threadId = `${sessionId}/1`;
    const recap = recapOf(SOURCE);
    recordLegReads(ledger.database, { sessionId, threadId }, [recap]);
    const lost: string[] = [];
    const stop = onLegReadsWithdrawn(ledger.database, (read) => {
      expect(read.helper).toBeUndefined();
      lost.push(read.threadId);
    });
    withdrawPointer(ledger.database, recap.pointerId);
    stop();
    expect(lost).toEqual([threadId]);
    expect(ledger.database.query("SELECT 1 FROM leg_reads").all()).toEqual([]);
  }
});

/** What waits for the gateway, for a call that has no ID yet. */
const offer = (recap: Opened) => {
  const made = new CallOffer(ledger.database, CALLER, undefined);
  made.record({ pieces: [recap] });
  return made;
};

describe("what a call is offered", () => {
  test("counts for it if it is taken back before it is accepted", () => {
    const [cleared, keptOut] = [recapOf(SOURCE), recapOf(SOURCE)];
    const first = offer(keptOut);
    withdrawPointer(ledger.database, keptOut.pointerId);
    connect("first", "call");
    first.accept("call");
    expect(heldBackAfter("first")).toBeDefined();
    // Of what is kept out, the owner's words stay until it is cleared too.
    expect(limited()).toEqual([]);

    const second = offer(cleared);
    reset(ledger, SOURCE);
    connect("second", "later-call");
    second.accept("later-call");
    expect(limited()).toEqual(["first", "second"]);
  });

  test("does not count if another offer takes its place, or none is accepted", () => {
    const [stale, fresh] = [recapOf(SOURCE), recapOf(CALLER)];
    const dropped = offer(stale);
    const replaced = offer(stale);
    reset(ledger, SOURCE);
    dropped.drop();
    replaced.record({ pieces: [fresh] });
    connect("first", "call");
    replaced.accept("call");
    expect([limited(), heldBackAfter("first")]).toEqual([[], undefined]);
    expect(ledger.database.query("SELECT 1 FROM hindsight_call_limits").all()).toEqual([]);
    withdrawPointer(ledger.database, fresh.pointerId);
    expect(heldBackAfter("first")).toBeDefined();
  });

  test("ends what the call before it in the session was told", () => {
    connect("first", "call");
    told("first", [recapOf(SOURCE)]);
    const next = offer(recapOf(CALLER));
    connect("second", "later-call");
    next.accept("later-call");
    reset(ledger, SOURCE);
    expect(limited()).toEqual([]);
  });
});

test.each<[string, (recap: Opened) => void]>([
  ["was told of it", (recap) => told("first", [recap])],
  [
    "was answered by the Brain, which had opened it",
    (recap) => {
      opened(recap);
      delegate("first");
      complete("first");
    },
  ],
])("a recap that is taken back on its own reaches an open call that %s", (_how, hear) => {
  connect("first", "call");
  const [recap, other] = [recapOf(SOURCE), recapOf(SOURCE)];
  exchange(ledger, CALLER, "Buy candles", "Added.");
  const before = ledger.sessionEventSequence(CALLER);
  hear(recap);
  exchange(ledger, CALLER, "Buy matches", "Added.");
  connect("second", "call");
  withdrawPointer(ledger.database, other.pointerId);
  expect(heldBackAfter("first")).toBeUndefined();
  withdrawPointer(ledger.database, recap.pointerId);
  // The owner's words stay, and so do her replies from before.
  expect([limited(), heldBackAfter("first"), heldBackAfter("second")]).toEqual([
    [],
    before,
    before,
  ]);
  // A Reset can still follow.
  told("first", [recapOf(SOURCE)]);
  reset(ledger, SOURCE);
  expect(limited()).toEqual(["first", "second"]);
});

/** A turn of a call, as the provider records it. */
const speak = (leg: string, role: "user" | "assistant", at: number, text: string) => {
  const turnId = `voice:${leg}:${role}:${at}`;
  append(ledger, CALLER, {
    eventId: turnId,
    source: "openai",
    type: role === "user" ? "UserTurnFinal" : "AssistantTurnFinal",
    payload: { turnId, text },
  });
};
const hangUp = (callId = "call") => calls.end(CALLER, callId, new Date().toISOString(), false);

/** As a result that a client was given to say on a later call. */
const presentLate = (work: string) => {
  ledger.database.exec("PRAGMA foreign_keys = OFF");
  ledger.database
    .query(`
      INSERT INTO late_outcome_candidates (candidate_id, session_id, delegation_id, task_id,
        terminal_event_sequence, policy_version, thread_generation, context_epoch, outcome_kind,
        terminal_kind, information, information_utf8_bytes, state, created_at, updated_at,
        claimed_at)
      VALUES ('late', ?1, 'work', ?2, 3, 1, 1, 1, 'search', 'TaskCompleted', 'One kayak.', 10,
        'presented', ?3, ?3, ?3)
    `)
    .run(CALLER, work, new Date().toISOString());
  ledger.database.exec("PRAGMA foreign_keys = ON");
};

// Both recorded only what a call was told directly.
describe.each([87, 88])("the upgrade from schema %i", (from) => {
  let path: string;
  beforeEach(() => {
    const directory = mkdtempSync(join(tmpdir(), "call-reads-upgrade-"));
    path = join(directory, "ledger.sqlite");
    ledger.close();
    ledger = new Ledger(path);
    startSession(ledger, SOURCE);
    startSession(ledger, CALLER);
    calls = new CallRecords(ledger.database);
  });
  afterEach(() => rmSync(path.slice(0, -"/ledger.sqlite".length), { recursive: true }));

  const open = () => {
    ledger.close();
    ledger = new Ledger(path);
    calls = new CallRecords(ledger.database);
  };
  /** As the old version left the ledger, and opened by this one. */
  const upgrade = (direct: readonly { leg: string; source: string }[] = []) => {
    ledger.database.exec(`
      DROP TABLE call_told;
      CREATE TABLE call_reads (
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        provider_session_id TEXT NOT NULL,
        source_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        PRIMARY KEY (session_id, provider_session_id, source_session_id)
      ) STRICT, WITHOUT ROWID;
      ${from === 87 ? "ALTER TABLE conversation_legs DROP COLUMN archived_held_back;" : ""}
      PRAGMA user_version = ${from};
    `);
    for (const { leg, source } of direct)
      ledger.database.query("INSERT INTO call_reads VALUES (?, ?, ?)").run(CALLER, leg, source);
    open();
  };
  const ways: Record<string, () => void> = {
    "the Brain had opened it for the call": () => {
      opened(recapOf(SOURCE));
      delegate("first");
      upgrade();
    },
    "the Brain had opened an objective made from it": () => {
      opened({ ...objective(SOURCE, "Hide the kayak"), kind: "objective" });
      delegate("first");
      upgrade();
    },
    "it started with an answer for which the Brain had opened it": () => {
      opened(recapOf(SOURCE));
      exchange(ledger, CALLER, "List the boats", "One kayak.");
      const { threadGeneration, contextEpoch } = ledger.operatorGeneration(CALLER)!;
      ledger.captureContextSnapshot({
        snapshotId: "start",
        voiceSessionId: CALLER,
        connectionEpoch: epochOf(ledger, CALLER),
        expectedThreadGeneration: threadGeneration,
        expectedContextEpoch: contextEpoch,
      });
      upgrade();
    },
    "a client was given a late result for which the Brain had opened it": () => {
      opened(recapOf(SOURCE));
      const work = exchange(ledger, CALLER, "List the boats", "One kayak.");
      presentLate(work);
      upgrade();
    },
    "the call was told directly": () => upgrade([{ leg: "first", source: SOURCE }]),
    "the call was told of an objective made from it": () =>
      upgrade([{ leg: "first", source: objective(SOURCE, "Hide the kayak").refId }]),
  };

  test.each(Object.keys(ways).flatMap((how) => [1, 2].map((times) => [how, times] as const)))(
    "a Reset still reaches an open call if %s, opened %i times since",
    (how, times) => {
      connect("first", "call");
      ways[how]!();
      if (times === 2) open();
      connect("second", "call");
      expect(limited()).toEqual([]);
      reset(ledger, SOURCE);
      expect(limited()).toEqual(["first", "second"]);
    },
  );

  test("a call that the daemon ended as it stopped can go on, so it counts", () => {
    connect("first", "call");
    tick();
    connect("other", "last-call");
    opened(recapOf(SOURCE));
    delegate("first");
    delegate("other");
    hangUp();
    hangUp("last-call");
    upgrade();
    reset(ledger, SOURCE);
    // The call before it cannot: a session has one call at a time.
    expect(limited()).toEqual(["other"]);
  });

  test("a late result for the next call counts for that one", () => {
    opened(recapOf(SOURCE));
    presentLate(exchange(ledger, CALLER, "List the boats", "One kayak."));
    upgrade();
    nextCall();
    reset(ledger, SOURCE);
    expect(limited()).toEqual(["next"]);
  });

  test("a call with a brief had hung up, so nothing holds it back", () => {
    connect("first", "call");
    ledger.database.query("UPDATE call_records SET private = 0").run();
    opened(recapOf(SOURCE));
    delegate("first");
    hangUp();
    calls.saveBrief(CALLER, "call", "They talked about the kayak.");
    upgrade();
    reset(ledger, SOURCE);
    expect(limited()).toEqual([]);
  });

  test("the thread that answered counts, not one from after a Reset", () => {
    connect("first", "call");
    delegate("first");
    tick();
    reset(ledger, CALLER);
    recordLegReads(ledger.database, { sessionId: CALLER, threadId: `${CALLER}/2` }, [
      recapOf(SOURCE),
    ]);
    upgrade();
    ledger.database.query("DELETE FROM hindsight_call_limits").run();
    reset(ledger, SOURCE);
    expect(limited()).toEqual([]);
  });

  // Nothing says when it was told, so every reply on it can repeat it.
  test.each(from === 87 ? ["at the upgrade", "later"] : ["later"])(
    "a recap that is found to be kept out %s holds back all of her replies on the call",
    (when) => {
      exchange(ledger, CALLER, "Buy candles", "Added.");
      const before = ledger.sessionEventSequence(CALLER);
      connect("first", "call");
      speak("first", "user", 1, "Where is it?");
      const recap = recapOf(SOURCE);
      opened(recap);
      delegate("first");
      speak("first", "assistant", 2, "Behind the boathouse.");
      if (when === "at the upgrade")
        ledger.database
          .query(`UPDATE context_pointers SET sources = '"kept-out"' WHERE pointer_id = ?`)
          .run(recap.pointerId);
      upgrade();
      if (when === "later") {
        expect(heldBackAfter("first")).toBeUndefined();
        withdrawPointer(ledger.database, recap.pointerId);
      }
      expect([limited(), heldBackAfter("first")]).toEqual([[], before]);
    },
  );
});

test("a ledger without the record of what calls were told is not taken for one where nothing was", () => {
  connect("first", "call");
  const damaged = new Ledger(":memory:");
  damaged.database.exec("DROP TABLE call_told");
  try {
    expect(() =>
      recordCallTold(
        damaged.database,
        { sessionId: CALLER, callId: "call" },
        { pieces: [recapOf(SOURCE)] },
      ),
    ).toThrow("no record of what calls were told");
  } finally {
    damaged.close();
  }
});

const saveEpisode = (recap: ReturnType<typeof saveCall>, providerSessionId: string) =>
  new CallEpisodeStore(ledger.database).save({
    episodeId: recap.refId,
    voiceSessionId: recap.parentSessionId,
    providerSessionId,
    startedAt: recap.createdAt,
    endedAt: recap.createdAt,
    registerArc: "friendly",
    summary: "They hid the kayak.",
    openLoops: [],
    topics: ["kayak"],
    turnCount: 2,
    source: "deterministic",
  });

test("after a Reset the recap of a dropped connection goes, since it was written from the whole call", () => {
  connect("first", "call");
  const recap = recapOf(CALLER);
  saveEpisode(recap, "first");
  expect(recapPieces(ledger.database, [recap.refId, "unknown"])).toMatchObject([
    { pointerId: recap.pointerId, parentSessionId: CALLER },
  ]);
  told("first", [recapOf(SOURCE)]);
  reset(ledger, SOURCE);
  expect(recapPieces(ledger.database, [recap.refId])).toEqual([]);
  expect(ledger.contextPointers.listPointers(CALLER)).toEqual([]);
});

test("a recap without a pointer is taken back with its session", () => {
  connect("first", "call");
  const recap = recapOf(SOURCE);
  saveEpisode(recap, "workshop-leg");
  ledger.contextPointers.deletePointer(recap.pointerId);
  told("first", recapPieces(ledger.database, [recap.refId]));
  reset(ledger, SOURCE);
  expect(limited()).toEqual(["first"]);
});

test("of its own session a call is told recaps and other calls, not what it said itself", () => {
  connect("first", "call");
  connect("earlier", "earlier-call");
  const say = (leg: string, at: number) => {
    const turnId = `voice:${leg}:user:${at}`;
    append(ledger, CALLER, {
      eventId: turnId,
      source: "openai",
      type: "UserTurnFinal",
      payload: { turnId, text: "Hide the kayak." },
    });
    return ledger.sessionEventSequence(CALLER);
  };
  const [ofEarlier, ofItself] = [say("earlier", 1), say("first", 2)];
  const [recap, itsRecap] = [recapOf(CALLER), recapOf(CALLER)];
  saveEpisode(itsRecap, "first");
  opened(saidPiece(CALLER, [ofEarlier, ofItself]));
  opened(itsRecap);
  delegate("first");
  complete("first");
  told("first", [recap, itsRecap]);
  const pieces = ledger.database
    .query<{ id: string }, []>("SELECT pointer_id AS id FROM call_told ORDER BY id")
    .all()
    .map(({ id }) => id);
  expect(pieces.slice(0, 2)).toEqual([recap.pointerId, `said:${CALLER}:${ofEarlier}`]);
  // The rest is what the thread behind the work had: the task and what was typed until then.
  expect(pieces.slice(2)).toEqual([
    taskPiece(CALLER, "work-first"),
    typedPiece(CALLER, 1, ofItself),
  ]);

  // The recap stays open to its own session.
  withdrawPointer(ledger.database, recap.pointerId, { keepsOwn: true });
  expect(heldBackAfter("first")).toBeUndefined();
  ledger.excludeEvent(`voice:earlier:user:1`);
  expect(heldBackAfter("first")).toBeDefined();
});

describe("what was typed in its session before work that it asked for", () => {
  beforeEach(() => connect("first", "call"));

  test("limits it if that is kept out later, but not what is typed after the work", () => {
    const early = exchange(ledger, CALLER, "Where is the kayak?", "Behind the boathouse.");
    const work = exchange(ledger, CALLER, "List the boats", "One kayak.");
    recordCallTold(ledger.database, callOn("first"), { tasks: [work] });
    const late = exchange(ledger, CALLER, "Read me the sign", "No parking.");
    recordTaskSources(ledger.database, CALLER, late, "kept-out");
    expect(heldBackAfter("first")).toBeUndefined();
    recordTaskSources(ledger.database, CALLER, early, "kept-out");
    expect(heldBackAfter("first")).toBeDefined();
  });

  test("is not what was said on a call before, unless the thread was told of that", () => {
    connect("earlier", "earlier-call");
    speak("earlier", "assistant", 1, "The sign says no parking.");
    const work = exchange(ledger, CALLER, "List the boats", "One kayak.");
    recordCallTold(ledger.database, callOn("first"), { tasks: [work] });
    recordSources(ledger.database, CALLER, "voice:earlier:assistant:1", "kept-out");
    expect(heldBackAfter("first")).toBeUndefined();
  });

  test("limits it at once if the work is kept out already", () => {
    const work = exchange(ledger, CALLER, "Read me the sign", "No parking.");
    recordTaskSources(ledger.database, CALLER, work, "kept-out");
    recordCallTold(ledger.database, callOn("first"), { tasks: [work] });
    expect(heldBackAfter("first")).toBe(ledger.sessionEventSequence(CALLER));
  });
});

const lateResult = () => {
  opened(recapOf(SOURCE));
  const work = exchange(ledger, CALLER, "List the boats", "One kayak.");
  recordLateResult(ledger.database, { sessionId: CALLER }, [work]);
  return work;
};
const nextCall = () => {
  const made = new CallOffer(ledger.database, CALLER, undefined);
  made.record(NOTHING);
  connect("next", "next-call-up");
  made.accept("next-call-up");
};
describe("a late result that comes while no call is up", () => {
  test("counts for the next call, whenever it is taken back", () => {
    lateResult();
    nextCall();
    expect(limited()).toEqual([]);
    reset(ledger, SOURCE);
    expect(limited()).toEqual(["next"]);
  });

  test("counts for it too if that happens before the call starts", () => {
    const work = lateResult();
    recordTaskSources(ledger.database, CALLER, work, "kept-out");
    nextCall();
    expect(heldBackAfter("next")).toBeDefined();
  });

  test("counts for none once its own session was Reset", () => {
    lateResult();
    forgetLateResults(ledger.database, CALLER);
    nextCall();
    reset(ledger, SOURCE);
    expect(limited()).toEqual([]);
  });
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
      saveEpisode(recap, "workshop-leg");
      const call = { voiceSessionId: CALLER, providerSessionId };
      runtime.handleOpenAiContextCompacted(call);
      runtime.handleOpenAiMemoryRecall({ ...call, conversation: "Her: What about the kayak?" });
      await until(() => !isTold || sent.some((brief) => brief.includes("kayak")));
      if (how === "reset") reset(ledger, SOURCE);
      else {
        withdrawPointer(ledger.database, saveCall(ledger, SOURCE, "lantern").pointerId);
        expect(heldBackAfter(providerSessionId)).toBeUndefined();
        withdrawPointer(ledger.database, recap.pointerId);
      }
      expect(limited()).toEqual(isTold && how === "reset" ? [providerSessionId] : []);
      expect(heldBackAfter(providerSessionId) !== undefined).toBe(isTold && how !== "reset");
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
    saveEpisode(recap, "earlier-leg");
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
    CREATE TRIGGER full BEFORE INSERT ON call_told BEGIN SELECT RAISE(ABORT, 'full'); END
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

const rows = () => ledger.database.query("SELECT 1 FROM call_told").all().length;
test("what a call was told is kept while it can go on, and goes once it hangs up", async () => {
  const first = await withCall();
  told("live-leg", [recapOf(SOURCE)]);
  expect((await first.end("media-recovery")).status).toBe(200);
  expect(rows()).toBe(1);
  await first.close();
  // The daemon stopped, and the call can go on.
  expect(rows()).toBe(1);

  const next = await withCall();
  told("live-leg", [recapOf(SOURCE)]);
  expect(rows()).toBeGreaterThan(0);
  expect((await next.end()).status).toBe(200);
  expect(rows()).toBe(0);
  await next.close();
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
