import type { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, SCHEMA_VERSION } from "./ledger.ts";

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

/** A task that waits outside the slot of its lane. */
const hold = (ledger: Ledger, task: ReturnType<typeof steer>) =>
  ledger.commitCommand(task, () => [], undefined, undefined, undefined, { queued: true });

const reset = (epoch: number, id: string, generation: number) => ({
  ...steer(epoch, id),
  type: "SessionReset",
  taskId: undefined,
  payload: { expectedThreadGeneration: generation, expectedContextEpoch: generation },
});

/** The ledger as schema 89 had it, with one slot and one thread per session. */
function removeLanes(database: Database) {
  database.exec(`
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
