import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readBtwContextSnapshot } from "./btw-mode.ts";
import { HindsightSpeech } from "./hindsight-live.ts";
import { HindsightReceipts } from "./hindsight-receipts.ts";
import { Ledger, SCHEMA_VERSION } from "./ledger.ts";
import { OP_RESOLVE_SECRET_TOOL_NAME } from "./onepassword-secrets.ts";
import { hasOperatorLanes } from "./operator-lanes.ts";
import { isWithheldFromMemory } from "./private-memory.ts";
import { HEARD, SecretStretches, type StretchedLeg } from "./secret-stretches.ts";

const directories: string[] = [];
const ledgers: Ledger[] = [];
afterEach(() => {
  for (const ledger of ledgers.splice(0)) ledger.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

function open(path: string) {
  const ledger = new Ledger(path);
  ledgers.push(ledger);
  return ledger;
}

const OPEN = ["pending", "dispatching", "active", "indeterminate"] as const;

function steer(epoch: number, id: string, sessionId = "mac") {
  return {
    protocolVersion: 1,
    sessionId,
    provider: "openai",
    connectionEpoch: epoch,
    eventId: `request-${id}`,
    commandId: id,
    source: "desktop",
    ingestionPolicy: "eligible",
    createdAt: "2026-07-27T10:00:00.000Z",
    type: "TaskSteer",
    taskId: `task-${id}`,
    payload: { instruction: "Build it" },
  };
}

const ended = (id: string) => ({
  eventId: `ended-${id}`,
  source: "operator" as const,
  ingestionPolicy: "eligible" as const,
  type: "TaskCompleted" as const,
  payload: { summary: "Done" },
});

/** A task that waits outside the slot of its lane. */
const hold = (ledger: Ledger, task: ReturnType<typeof steer>) =>
  ledger.commitCommand(task, () => [], undefined, undefined, undefined, { queued: true });

/** A task that takes the slot of a lane, and the thread that is to do it. */
function begin(ledger: Ledger, task: ReturnType<typeof steer>, lane: "chat" | "work") {
  ledger.commitCommand(task, () => [], undefined, undefined, undefined, { lane });
  return ledger.operatorGeneration(task.sessionId, lane)!.threadGeneration;
}

const reset = (epoch: number, id: string, generation: number) => ({
  ...steer(epoch, id),
  type: "SessionReset",
  taskId: undefined,
  payload: { expectedThreadGeneration: generation, expectedContextEpoch: generation },
});

/** The ledger as schema 89 had it, with one slot and one thread per session. */
function removeLanes(database: Database) {
  database.exec(`
    DROP INDEX task_dispatches_chat;
    DROP INDEX task_dispatches_one_nonterminal;
    ALTER TABLE task_dispatches DROP COLUMN lane;
    CREATE UNIQUE INDEX task_dispatches_one_nonterminal ON task_dispatches ((1))
      WHERE quarantined_session_id IS NULL
        AND state IN ('pending','dispatching','active','indeterminate');
    DROP INDEX operator_thread_bindings_one_active;
    ALTER TABLE operator_thread_bindings DROP COLUMN predecessor;
    ALTER TABLE operator_thread_bindings DROP COLUMN origin;
    ALTER TABLE operator_thread_bindings DROP COLUMN lane;
    CREATE UNIQUE INDEX operator_thread_bindings_one_active
      ON operator_thread_bindings (voice_session_id) WHERE status = 'active';
    CREATE TABLE old_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      settling INTEGER NOT NULL CHECK (settling IN (0, 1)),
      settling_session_id TEXT
    ) STRICT;
    INSERT INTO old_state SELECT 1, settling, settling_session_id FROM operator_runtime_state
      WHERE lane = 'work';
    DROP TABLE operator_runtime_state;
    ALTER TABLE old_state RENAME TO operator_runtime_state;
    PRAGMA user_version = 89;
  `);
}

function databasePath() {
  const directory = mkdtempSync(join(tmpdir(), "overseer-lanes-"));
  directories.push(directory);
  return join(directory, "ledger.sqlite");
}

const threads = (ledger: Ledger) =>
  ledger.database
    .query<Record<string, unknown>, []>(`
      SELECT voice_session_id AS session, thread_generation AS generation, lane, origin,
        predecessor, status
      FROM operator_thread_bindings ORDER BY voice_session_id, thread_generation
    `)
    .all();

test.each(OPEN)("everything from before is work, with a task that is %s", (state) => {
  const path = databasePath();
  const before = new Ledger(path);
  const epoch = before.startSessionConnection("mac", "openai", "desktop");
  before.startSessionConnection("new", "openai", "desktop");
  const states = ["queued", "completed", "failed", "cancelled", state];
  for (const each of states) {
    hold(before, steer(epoch, each));
    before.database.run("UPDATE task_dispatches SET state = ? WHERE command_id = ?", [each, each]);
  }
  before.setOperatorSettling("mac");
  removeLanes(before.database);
  const rows = before.database
    .query<Record<string, unknown>, []>("SELECT * FROM task_dispatches ORDER BY command_id")
    .all();
  expect(rows).toHaveLength(states.length);
  before.close();

  const ledger = open(path);
  expect(ledger.database.query("PRAGMA user_version").get()).toEqual({
    user_version: SCHEMA_VERSION,
  });
  expect(ledger.database.query("SELECT * FROM task_dispatches ORDER BY command_id").all()).toEqual(
    rows.map((row) => Object.assign({}, row, { lane: "work" })),
  );
  expect(ledger.operatorSettlingSessionId()).toBe("mac");
  expect(ledger.operatorSettling("chat")).toBeFalse();
  expect(threads(ledger)).toEqual(
    ["mac", "new"].map((session) => ({
      session,
      generation: 1,
      lane: "work",
      origin: "session",
      predecessor: null,
      status: "active",
    })),
  );
});

const version = (path: string) => {
  using database = new Database(path, { readonly: true });
  return database.query("PRAGMA user_version").get();
};

test("an older version can still open a copy from before the lanes, which is made once", () => {
  const path = databasePath();
  const before = new Ledger(path);
  const epoch = before.startSessionConnection("mac", "openai", "desktop");
  hold(before, steer(epoch, "kayak"));
  removeLanes(before.database);
  before.close();

  new Ledger(path).close();
  const copy = `${path}.v89-before-operator-lanes`;
  expect(version(path)).toEqual({ user_version: SCHEMA_VERSION });
  expect(version(copy)).toEqual({ user_version: 89 });
  expect(statSync(copy).mode & 0o777).toBe(0o600);
  {
    using database = new Database(copy, { readonly: true });
    expect(hasOperatorLanes(database)).toBeFalse();
    expect(database.query("SELECT command_id FROM task_dispatches").all()).toEqual([
      { command_id: "kayak" },
    ]);
  }

  rmSync(copy);
  new Ledger(path).close();
  new Ledger(databasePath()).close();
  for (const directory of directories) expect(readdirSync(directory)).toEqual(["ledger.sqlite"]);
});

test("a ledger that cannot be copied is not upgraded, says why, and is upgraded later", () => {
  const path = databasePath();
  const before = new Ledger(path);
  before.startSessionConnection("mac", "openai", "desktop");
  removeLanes(before.database);
  before.close();
  const content = readFileSync(path);
  const copy = `${path}.v89-before-operator-lanes`;
  // A directory in its place: the copy cannot take its name.
  mkdirSync(join(copy, "occupied"), { recursive: true });

  expect(() => new Ledger(path)).toThrow(`The ledger stays at schema 89: it could not be copied`);
  expect(readFileSync(path).equals(content)).toBeTrue();
  expect(readdirSync(dirname(path)).toSorted()).toEqual([
    "ledger.sqlite",
    "ledger.sqlite.v89-before-operator-lanes",
  ]);

  rmSync(copy, { recursive: true });
  expect(threads(open(path))).toMatchObject([{ session: "mac", lane: "work" }]);
  expect(version(copy)).toEqual({ user_version: 89 });
});

test("a thread from before has its reason if the ledger still knows it", () => {
  const path = databasePath();
  const before = new Ledger(path);
  const epoch = before.startSessionConnection("mac", "openai", "desktop");
  before.commitSessionReset(reset(epoch, "reset", 1));
  before.database.exec(`
    UPDATE operator_thread_bindings SET status = 'superseded';
    UPDATE operator_thread_bindings SET driver = 't3' WHERE thread_generation = 1;
    INSERT INTO operator_thread_bindings (voice_session_id, thread_generation, context_epoch,
      status, created_at, updated_at, driver)
    VALUES ('mac', 3, 3, 'superseded', '2026-08-01', '2026-08-01', 't3'),
      ('mac', 4, 4, 'superseded', '2026-08-02', '2026-08-02', 'brain'),
      ('mac', 5, 5, 'active', '2026-08-03', '2026-08-03', 'brain');
  `);
  removeLanes(before.database);
  before.close();

  const ledger = open(path);
  expect(threads(ledger).map(({ origin, predecessor }) => [origin, predecessor])).toEqual([
    ["session", null],
    // It also went from T3 Code to the Brain, but the owner had reset it.
    ["reset", 1],
    [null, 2],
    ["move", 3],
    // Such as an unlocked phone call. Nothing says so.
    [null, 4],
  ]);
});

test("each lane has one thread in a session and one unfinished task in all of them", () => {
  const ledger = open(databasePath());
  for (const sessionId of ["mac", "phone"]) {
    const epoch = ledger.startSessionConnection(sessionId, "openai", "desktop");
    for (const n of [1, 2]) hold(ledger, steer(epoch, `${sessionId}-${n}`, sessionId));
  }
  const runs = (id: string, lane: string) => () =>
    ledger.database.run(
      "UPDATE task_dispatches SET lane = ?, state = 'active' WHERE command_id = ?",
      [lane, id],
    );
  runs("mac-1", "work")();
  expect(runs("mac-2", "work")).toThrow("UNIQUE");
  expect(runs("phone-1", "work")).toThrow("UNIQUE");
  runs("mac-2", "chat")();
  expect(runs("phone-1", "chat")).toThrow("UNIQUE");

  const begins = (generation: number, lane: string) => () =>
    ledger.database.run(
      `INSERT INTO operator_thread_bindings (voice_session_id, thread_generation, context_epoch,
         status, created_at, updated_at, lane) VALUES ('mac', ?1, ?1, 'active', '', '', ?2)`,
      [generation, lane],
    );
  expect(begins(2, "work")).toThrow("UNIQUE");
  begins(2, "chat")();
  expect(begins(3, "chat")).toThrow("UNIQUE");
});

test("lanes settle on their own, and no number of a thread is used twice", () => {
  const ledger = open(databasePath());
  const epoch = ledger.startSessionConnection("mac", "openai", "desktop");
  ledger.setOperatorSettling("mac", "chat");
  expect([ledger.operatorSettling(), ledger.operatorSettling("chat")]).toEqual([false, true]);
  ledger.setOperatorSettling("phone");
  ledger.setOperatorSettling(undefined, "chat");
  expect(ledger.operatorSettlingSessionId()).toBe("phone");
  expect(ledger.operatorSettlingSessionId("chat")).toBeUndefined();

  // The first thread of the chat has taken the number after the one that is reset.
  ledger.database.run(`
    INSERT INTO operator_thread_bindings (voice_session_id, thread_generation, context_epoch,
      status, created_at, updated_at, lane, origin, predecessor)
    VALUES ('mac', 2, 2, 'superseded', '', '', 'chat', 'chat', 1)
  `);
  expect(ledger.commitSessionReset(reset(epoch, "reset", 1)).outcome.reset).toEqual({
    previousThreadGeneration: 1,
    threadGeneration: 3,
    previousContextEpoch: 1,
    contextEpoch: 3,
  });
  expect(threads(ledger).at(-1)).toMatchObject({ lane: "work", origin: "reset", predecessor: 1 });
});

test("the chat begins with its first request, and again after a Reset, which ends both threads", () => {
  const ledger = open(databasePath());
  const epoch = ledger.startSessionConnection("mac", "openai", "desktop");
  begin(ledger, steer(epoch, "job"), "work");
  ledger.appendTaskEvent("job", ended("job"), "completed");
  expect(ledger.operatorGeneration("mac", "chat")).toBeUndefined();
  // What was before its first request counts too.
  expect(begin(ledger, steer(epoch, "one"), "chat")).toBe(2);
  expect(ledger.taskDispatchForCommand("one")).toMatchObject({ lane: "chat", state: "pending" });
  ledger.appendTaskEvent("one", ended("one"), "completed");
  expect(begin(ledger, steer(epoch, "two"), "chat")).toBe(2);
  expect(() => ledger.commitSessionReset(reset(epoch, "early", 1))).toThrow("outstanding");
  ledger.appendTaskEvent("two", ended("two"), "completed");

  ledger.commitSessionReset(reset(epoch, "reset", 1));
  expect(ledger.operatorGeneration("mac", "chat")).toBeUndefined();
  expect(begin(ledger, steer(epoch, "three"), "chat")).toBe(4);
  expect(
    ledger.database
      .query(`
        SELECT thread_generation AS generation, lane, origin, predecessor, status,
          context_start_sequence AS start
        FROM operator_thread_bindings ORDER BY thread_generation
      `)
      .all(),
  ).toEqual([
    {
      generation: 1,
      lane: "work",
      origin: "session",
      predecessor: null,
      status: "superseded",
      start: 0,
    },
    { generation: 2, lane: "chat", origin: "chat", predecessor: 1, status: "superseded", start: 0 },
    { generation: 3, lane: "work", origin: "reset", predecessor: 1, status: "active", start: 3 },
    { generation: 4, lane: "chat", origin: "chat", predecessor: 3, status: "active", start: 3 },
  ]);
});

test("a held task waits for its own lane alone", () => {
  const ledger = open(databasePath());
  const epoch = ledger.startSessionConnection("mac", "openai", "desktop");
  begin(ledger, steer(epoch, "job"), "work");
  for (const lane of ["work", "chat"] as const)
    ledger.commitCommand(steer(epoch, lane), () => [], undefined, undefined, undefined, {
      queued: true,
      lane,
    });
  expect(ledger.claimTaskDispatch("work")).toBeNull();
  expect(ledger.claimTaskDispatch("chat")).toMatchObject({ lane: "chat", state: "dispatching" });
});

test("a session is still known by its thread for work, and stays one session", () => {
  const ledger = open(databasePath());
  const epoch = ledger.startSessionConnection("mac", "openai", "desktop");
  const state = () => ({
    page: ledger
      .sessionCatalogPage(undefined, {})
      .sessions.map(({ sessionId, threadGeneration, contextEpoch, hasOutstandingWork }) => [
        sessionId,
        threadGeneration,
        contextEpoch,
        hasOutstandingWork,
      ]),
    one: ledger.sessionCatalogSession(undefined, "mac")?.threadGeneration,
    thread: ledger.contextPointers.threadOf("mac"),
    typed: readBtwContextSnapshot(ledger.database, "mac").length,
    speech: new HindsightSpeech(new HindsightReceipts(ledger.database)).pending(),
  });
  ledger.appendEvent("mac", epoch, {
    eventId: "voice:call:user:1",
    source: "openai",
    ingestionPolicy: "eligible",
    type: "UserTurnFinal",
    payload: { turnId: "1", text: "Where is the boathouse?" },
  });
  const before = state();
  expect(before).toMatchObject({
    page: [["mac", 1, 1, false]],
    one: 1,
    thread: "mac/1",
    typed: 1,
    speech: [{ sessionId: "mac", threadGeneration: 1 }],
  });

  begin(ledger, steer(epoch, "typed"), "chat");
  ledger.appendTaskEvent("typed", ended("typed"), "completed");
  expect(state()).toEqual(before);
});

test("a chat that settles keeps its session from being reset, and no other", () => {
  const ledger = open(databasePath());
  const epoch = ledger.startSessionConnection("mac", "openai", "desktop");
  ledger.startSessionConnection("other", "openai", "desktop");
  const busy = () =>
    ledger
      .sessionCatalogPage(undefined, {})
      .sessions.filter((session) => session.hasOutstandingWork)
      .map((session) => session.sessionId);
  ledger.setOperatorSettling("mac", "chat");
  expect(busy()).toEqual(["mac"]);
  expect(ledger.sessionCatalogStatus(undefined).deleteAllBlockers).toEqual(["outstanding_work"]);
  expect(() => ledger.commitSessionReset(reset(epoch, "early", 1))).toThrow("settling");
  ledger.setOperatorSettling("other");
  expect(busy().toSorted()).toEqual(["mac", "other"]);
  ledger.setOperatorSettling(undefined, "chat");
  expect(busy()).toEqual(["other"]);
  ledger.commitSessionReset(reset(epoch, "reset", 1));
});

test.each(["work", "chat"] as const)(
  "a secret that the thread for %s opened keeps out both until a Reset",
  (lane) => {
    const ledger = open(databasePath());
    const epoch = ledger.startSessionConnection("mac", "openai", "desktop");
    const generations = {
      work: 1,
      chat: begin(ledger, steer(epoch, "typed"), "chat"),
    };
    ledger.appendTaskEvent("typed", ended("typed"), "completed");
    const through = ledger.sessionEventSequence("mac");
    ledger.database
      .query(`
        INSERT INTO brain_transcript_entries
          (voice_session_id, thread_generation, sequence, kind, payload, committed_at)
        VALUES ('mac', ?, 1, 'message', ?, '2026-07-27T10:00:00.000Z')
      `)
      .run(
        generations[lane],
        JSON.stringify({
          message: { content: [{ type: "toolCall", name: OP_RESOLVE_SECRET_TOOL_NAME }] },
        }),
      );
    ledger.commitSessionReset(reset(epoch, "reset", 1));
    const after = [3, begin(ledger, steer(epoch, "later"), "chat")];

    const withheld = (threadGeneration: number) =>
      isWithheldFromMemory(ledger, { sessionId: "mac", threadGeneration });
    expect([generations.work, generations.chat].map(withheld)).toEqual([true, true]);
    expect(after.map(withheld)).toEqual([false, false]);

    const { heard } = ledger.database
      .query<Pick<StretchedLeg, "heard">, []>(`SELECT ${HEARD("'mac'")}`)
      .get()!;
    expect(
      new SecretStretches(ledger.database).of({ sessionId: "mac", withheld: 0, cleared: 0, heard }),
    ).toEqual([expect.objectContaining({ after: 0, through })]);
  },
);
