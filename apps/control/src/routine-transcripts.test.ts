import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { brainThreadId } from "./brain-transcript-store.ts";
import { LEARNING_NOW, scheduleLearning } from "./learning-executor-fixture.ts";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { Ledger } from "./ledger.ts";
import { createControlService } from "./service.ts";
import {
  currentOwner,
  processStarted,
  ROUTINE_TRANSCRIPT_RETENTION_MS,
  routineThreadId,
} from "./routine-transcripts.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const DAY = 24 * 60 * 60_000;
const NOW = LEARNING_NOW;

function openLedger() {
  const opened = new Ledger(":memory:");
  cleanups.push(() => opened.close());
  return opened;
}

const record = (text: string) => ({ kind: "message", payload: JSON.stringify({ text }) });

describe("routine transcripts", () => {
  test("a run's records are its own, never a session's, and never offered to capture", () => {
    const db = openLedger();
    const runId = scheduleLearning(db);
    const { transcripts } = db.routineTranscripts;
    const thread = routineThreadId(runId);
    transcripts.commit(thread, {
      ...record("evidence"),
      capture: { role: "user", text: "x", sources: [] },
    });
    transcripts.commit(thread, record("answer"));
    expect(transcripts.load(thread)).toEqual([record("evidence"), record("answer")]);
    expect(db.routineTranscripts.records(runId)).toEqual(transcripts.load(thread));
    expect(db.database.query("SELECT count(*) AS n FROM brain_transcript_entries").get()).toEqual({
      n: 0,
    });
    // No session thread can be a routine thread: session threads always end in `/<generation>`.
    expect(routineThreadId(runId)).not.toMatch(/\/\d+$/);
    for (const session of ["routine:x", "routine-x", `routine:${runId}`])
      expect(() => transcripts.load(brainThreadId(session, 1))).toThrow("Invalid routine thread");
  });

  test("records need a claimed run, and a malformed thread is refused", () => {
    const db = openLedger();
    const { transcripts } = db.routineTranscripts;
    expect(() => transcripts.commit(routineThreadId("never-claimed"), record("x"))).toThrow();
    expect(() => transcripts.commit("routine:", record("x"))).toThrow("Invalid routine thread");
    expect(() => transcripts.load("voice-1/1")).toThrow("Invalid routine thread");
  });

  test("retention drops settled runs' payloads after seven days and keeps everything else", () => {
    const db = openLedger();
    const runId = scheduleLearning(db);
    const thread = routineThreadId(runId);
    db.routineTranscripts.transcripts.commit(thread, record("evidence"));
    const settle = (state: string, at: number) =>
      db.database
        .query("UPDATE routine_executions SET state = ?, settled_at = ? WHERE run_id = ?")
        .run(state, at, runId);

    // An open or indeterminate run keeps its transcript however old it is.
    settle("indeterminate", NOW - 30 * DAY);
    expect(db.routineTranscripts.prune(NOW)).toBe(0);
    settle("completed", NOW - ROUTINE_TRANSCRIPT_RETENTION_MS + DAY);
    expect(db.routineTranscripts.prune(NOW)).toBe(0);
    expect(db.routineTranscripts.prune(NOW + DAY)).toBe(0);
    expect(db.routineTranscripts.prune(NOW + DAY + 1)).toBe(1);
    expect(db.routineTranscripts.records(runId)).toEqual([]);
    // The outcome itself stays.
    expect(
      db.database.query("SELECT state FROM routine_executions WHERE run_id = ?").get(runId),
    ).toEqual({ state: "completed" });
  });

  test("a populated schema 42 ledger upgrades with its open runs unowned", async () => {
    const directory = mkdtempSync(join(tmpdir(), "overseer-routines-43-"));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "ledger.sqlite");
    const before = new Ledger(path);
    for (const title of ["Claimed", "Starting", "Running"])
      before.reminders.createRoutine(
        {
          title,
          cron: "0 8 * * *",
          timezone: "UTC",
          action: { executor: "learning", input: null },
        },
        NOW - DAY,
      );
    before.reminders.fireDue(NOW, NOW - DAY);
    before.database.exec(`
      UPDATE routine_executions SET state = 'starting', started_at = ${NOW} WHERE title = 'Starting';
      UPDATE routine_executions SET state = 'running', started_at = ${NOW}, ref = 'ref-running'
        WHERE title = 'Running';
      DROP TABLE routine_transcript_entries;
      ALTER TABLE routine_executions DROP COLUMN owner;
      ALTER TABLE routine_executions DROP COLUMN interrupted_at;
      PRAGMA user_version = 42;
    `);
    const rows = () =>
      after.database
        .query(
          "SELECT title, state, ref, owner, interrupted_at FROM routine_executions ORDER BY title",
        )
        .all();
    before.close();

    const after = new Ledger(path);
    cleanups.push(() => after.close());
    expect(after.database.query("PRAGMA user_version").get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(after.database.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(after.database.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(rows()).toEqual([
      { title: "Claimed", state: "claimed", ref: null, owner: null, interrupted_at: null },
      { title: "Running", state: "running", ref: "ref-running", owner: null, interrupted_at: null },
      { title: "Starting", state: "starting", ref: null, owner: null, interrupted_at: null },
    ]);
    // A start from before owners were recorded may have reached its executor.
    const runner = after.reminders.routineRunner({}, { now: () => NOW });
    runner.recover();
    await runner.stop();
    expect(rows()).toContainEqual({
      title: "Starting",
      state: "indeterminate",
      ref: null,
      owner: null,
      interrupted_at: null,
    });
  });

  test("the control service prunes settled transcripts as it reconciles", async () => {
    const db = openLedger();
    const runId = scheduleLearning(db);
    db.routineTranscripts.transcripts.commit(routineThreadId(runId), record("evidence"));
    db.database
      .query("UPDATE routine_executions SET state = 'completed', settled_at = ? WHERE run_id = ?")
      .run(Date.now() - ROUTINE_TRANSCRIPT_RETENTION_MS - DAY, runId);
    const service = createControlService({ ledger: db, authenticate: () => true });
    cleanups.push(() => service.close());
    // Startup recovery is the first reconcile.
    expect(db.routineTranscripts.records(runId)).toEqual([]);
  });

  test("an owner names this host and process, and a dead pid has no start time", async () => {
    const owner = currentOwner("instance-1");
    expect(owner).toMatchObject({ host: hostname(), pid: process.pid, instance: "instance-1" });
    expect(owner.started).toBe(processStarted(process.pid)!);
    expect(owner.started.length).toBeGreaterThan(0);
    const child = Bun.spawn(["sleep", "30"]);
    expect(processStarted(child.pid)).toBeString();
    child.kill(9);
    await child.exited;
    expect(processStarted(child.pid)).toBeUndefined();
  });
});
