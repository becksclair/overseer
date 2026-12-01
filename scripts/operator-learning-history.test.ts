import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { T3McpError } from "../packages/t3-operator/src/mcp-client.ts";
import { markReviewed, nextEvidence, openHistory } from "./operator-learning-history.ts";

const directories: string[] = [];
const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "overseer-learn-"));
  directories.push(base);
  const file = join(base, "ledger.sqlite");
  const ledger = new Database(file, { create: true });
  databases.push(ledger);
  ledger.exec(`
    CREATE TABLE operator_thread_bindings(voice_session_id, opencode_session_id, directory, context_start_sequence, status, agent);
    CREATE TABLE session_events(event_id, session_id, event_type, created_at, sequence, command_id, envelope_json);
    CREATE TABLE task_dispatches(command_id, session_id, task_id, instruction, transcript_tail_json);
    CREATE TABLE delegation_steers(session_id, task_id, state, instruction);
    CREATE TABLE command_receipts(command_id, command_type, envelope_json);
    CREATE TABLE deletion_operation_sessions(session_id);
    INSERT INTO operator_thread_bindings VALUES ('session','thread','project',0,'active','t3');
  `);
  const stateFile = join(base, "reviewed.sqlite");
  const db = openHistory(file, stateFile);
  databases.push(db);
  function add(
    sequence: number,
    session = "session",
    status: "completed" | "failed" = "completed",
  ) {
    const ref = `t3:run-${sequence}:${status}:${status}`;
    const command = `command-${sequence}`;
    ledger
      .query("INSERT INTO task_dispatches VALUES (?, ?, ?, ?, 'private voice transcript')")
      .run(command, session, command, `request ${sequence}`);
    ledger
      .query("INSERT INTO command_receipts VALUES (?, 'TaskSteer', ?)")
      .run(command, JSON.stringify({ source: "desktop", ingestionPolicy: "eligible" }));
    ledger.query("INSERT INTO session_events VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      ref,
      session,
      status === "completed" ? "TaskCompleted" : "TaskFailed",
      new Date().toISOString(),
      sequence,
      command,
      JSON.stringify({
        source: "operator",
        ingestionPolicy: "eligible",
        taskId: command,
        payload: { summary: `outcome ${sequence}` },
      }),
    );
    return ref;
  }
  return { db, ledger, file, stateFile, add };
}

const thread = { threadId: "thread", projectId: "project", archived: false, parentThreadId: null };
const item = {
  itemId: "player",
  type: "dynamic_tool",
  title: "get player status",
  sourceThreadId: "thread",
  runId: "run-1",
  visibility: "local",
  status: "completed",
  text: '{"toolName":"music.get_player_status","input":{"secret":"private dynamic-tool payload"}',
};
const empty = async () => ({ thread, items: [], hasMore: false, nextPosition: null });

const unexpected = async () => {
  throw new Error("unbound evidence reached T3");
};

test("matches only same-run public actions and never exports transcript tails or T3 item bodies", async () => {
  const { db, add } = fixture();
  add(1);
  const calls: number[] = [];
  const packet = await nextEvidence(db, async (_, after) => {
    calls.push(after);
    if (after === -1)
      return {
        thread,
        items: [
          { ...item, type: "user_message", text: "private injected tail" },
          { ...item, type: "reasoning" },
          { ...item, visibility: "inherited" },
          { ...item, visibility: "synthetic" },
          { ...item, sourceThreadId: "lookup" },
          { ...item, runId: "side-run" },
        ],
        hasMore: true,
        nextPosition: 5,
      };
    return {
      thread,
      items: [
        item,
        { ...item, type: "command_execution", title: "private shell arguments", status: "failed" },
      ],
      hasMore: false,
      nextPosition: 7,
    };
  });
  expect(calls).toEqual([-1, 5]);
  expect(packet?.request).toBe("request 1");
  expect(packet?.actions).toEqual([
    { kind: "dynamic_tool", status: "completed", tool: "music.get_player_status" },
    { kind: "command_execution", status: "failed" },
  ]);
  expect(JSON.stringify(packet)).not.toContain("private");
});

test("attributes actions on either side of an operator send-back using only its recorded events", async () => {
  const { db, add, ledger } = fixture();
  const ref = add(9);
  function progress(sequence: number, eventId: string, policy = "eligible", command = "command-9") {
    ledger
      .query("INSERT INTO session_events VALUES (?, 'session', 'TaskProgress', ?, ?, ?, ?)")
      .run(
        eventId,
        new Date().toISOString(),
        sequence,
        command,
        JSON.stringify({
          source: "operator",
          ingestionPolicy: policy,
          taskId: command,
          payload: {},
        }),
      );
  }
  // sendBack records the first run's terminal ID as TaskProgress on the original command.
  progress(5, "t3:first-run:failed:failed");
  progress(6, "t3:unattributed-item:detail:progress");
  progress(7, "t3:excluded-run:completed:completed", "exclude");
  progress(8, "t3:foreign-run:completed:completed", "eligible", "other-command");
  const packet = await nextEvidence(db, async () => ({
    thread,
    hasMore: false,
    nextPosition: null,
    items: [
      { ...item, runId: "first-run", type: "command_execution", status: "failed" },
      { ...item, runId: "excluded-run" },
      { ...item, runId: "foreign-run" },
      { ...item, runId: null, itemId: "other-item" },
      { ...item, runId: null, itemId: "unattributed-item", type: "file_change" },
      { ...item, runId: "run-9" },
    ],
  }));
  expect(packet?.sourceRef).toBe(ref);
  expect(packet?.actions).toEqual([
    { kind: "command_execution", status: "failed" },
    { kind: "file_change", status: "completed" },
    { kind: "dynamic_tool", status: "completed", tool: "music.get_player_status" },
  ]);
});

test("checkpoints individual completed tasks only after disposition; a reopened thread keeps prior evidence", async () => {
  const { db, add, file, stateFile } = fixture();
  const a = add(1);
  expect((await nextEvidence(db, empty))?.sourceRef).toBe(a);
  expect((await nextEvidence(db, empty))?.sourceRef).toBe(a);
  const b = add(2);
  markReviewed(db, a);
  const recovered = openHistory(file, stateFile);
  databases.push(recovered);
  markReviewed(recovered, a);
  const next = await nextEvidence(recovered, empty);
  expect(next?.sourceRef).toBe(b);
  expect(next?.previous?.sourceRef).toBe(a);
  markReviewed(db, b);
  expect(await nextEvidence(recovered, empty)).toBeNull();
  expect(() => markReviewed(db, "foreign")).toThrow("no longer eligible");
});

test("excludes superseded, pending-deletion, ineligible, old and reset history before reading T3", async () => {
  const { db, add, ledger } = fixture();
  add(1);
  add(2);
  add(3);
  add(4);
  add(5);
  ledger.exec(`
    UPDATE operator_thread_bindings SET context_start_sequence=1;
    UPDATE session_events SET envelope_json=json_set(envelope_json,'$.ingestionPolicy','exclude') WHERE sequence=2;
    UPDATE command_receipts SET envelope_json=json_set(envelope_json,'$.ingestionPolicy','exclude') WHERE command_id='command-3';
    UPDATE session_events SET created_at='2020-01-01T00:00:00Z' WHERE sequence=4;
    UPDATE command_receipts SET envelope_json=json_set(envelope_json,'$.source','system') WHERE command_id='command-5';
  `);
  expect(await nextEvidence(db, unexpected)).toBeNull();
  add(6);
  ledger.exec("UPDATE operator_thread_bindings SET status='superseded'");
  expect(await nextEvidence(db, unexpected)).toBeNull();
  ledger.exec(
    "UPDATE operator_thread_bindings SET status='active'; INSERT INTO deletion_operation_sessions VALUES('session')",
  );
  expect(await nextEvidence(db, unexpected)).toBeNull();
  const events = () => ledger.query("SELECT count(*) AS count FROM session_events").get();
  const before = events();
  expect(() => db.exec("DELETE FROM ledger.session_events")).toThrow(
    expect.objectContaining({ code: "SQLITE_READONLY" }),
  );
  expect(events()).toEqual(before);
});

test("rechecks deletion after pagination, and never marks a failed read complete", async () => {
  const { db, add, ledger } = fixture();
  const ref = add(1);
  await expect(
    nextEvidence(db, async () => ({
      ...(await empty()),
      thread: { ...thread, projectId: "other" },
    })),
  ).rejects.toThrow("binding");
  await expect(
    nextEvidence(db, async () => ({ ...(await empty()), hasMore: true, nextPosition: -1 })),
  ).rejects.toThrow("stalled");
  expect((await nextEvidence(db, empty))?.sourceRef).toBe(ref);
  expect(
    await nextEvidence(db, async () => {
      ledger.exec("INSERT INTO deletion_operation_sessions VALUES('session')");
      return empty();
    }),
  ).toBeNull();
  expect(() => markReviewed(db, ref)).toThrow("no longer eligible");
});

test("skips steered work as both a candidate and a previous attempt", async () => {
  const { db, add, ledger } = fixture();
  const before = add(1, "session", "failed");
  const steered = add(2);
  ledger.exec(
    "INSERT INTO delegation_steers VALUES ('session','command-2','completed','private steer')",
  );
  const after = add(3);
  const packet = await nextEvidence(db, empty);
  expect(packet?.sourceRef).toBe(after);
  expect(packet?.previous?.sourceRef).toBe(before);
  expect(packet?.status).toBe("completed");
  expect(packet?.previous?.status).toBe("failed");
  expect(() => markReviewed(db, steered)).toThrow("no longer eligible");
});

test("excludes previous attempts older than the seven-day window", async () => {
  const { db, add, ledger } = fixture();
  add(1);
  ledger.exec("UPDATE session_events SET created_at='2020-01-01T00:00:00Z'");
  const recent = add(2);
  const packet = await nextEvidence(db, empty);
  expect(packet?.sourceRef).toBe(recent);
  expect(packet?.previous).toBeUndefined();
});

test("drops previous evidence if a steer was delivered during the T3 read", async () => {
  const { db, add, ledger } = fixture();
  add(1, "session", "failed");
  const after = add(2);
  const packet = await nextEvidence(db, async () => {
    ledger.exec(
      "INSERT INTO delegation_steers VALUES ('session','command-1','completed','private steer')",
    );
    return empty();
  });
  expect(packet?.sourceRef).toBe(after);
  expect(packet?.previous).toBeUndefined();
});

for (const unavailable of ["archived", "missing", "subagent"]) {
  test(`skips ${unavailable} threads after one read, then returns available work`, async () => {
    const { db, add, ledger } = fixture();
    add(1);
    add(2);
    ledger.exec(
      "INSERT INTO operator_thread_bindings VALUES ('next','other','project',0,'active','t3')",
    );
    const usable = add(3, "next");
    const calls: string[] = [];
    const packet = await nextEvidence(db, async (threadId) => {
      calls.push(threadId);
      const page = await empty();
      if (threadId === "other") return { ...page, thread: { ...thread, threadId } };
      if (unavailable === "missing")
        throw new T3McpError("missing", "definite", "thread_not_found");
      return {
        ...page,
        thread: {
          ...thread,
          archived: unavailable === "archived",
          parentThreadId: unavailable === "subagent" ? "parent" : null,
        },
      };
    });
    expect(packet?.sourceRef).toBe(usable);
    expect(calls).toEqual(["thread", "other"]);
  });
}

test("rejects a malformed page that promises more activity without a position", async () => {
  const { db, add } = fixture();
  add(1);
  await expect(
    nextEvidence(db, async (_, cursor) => {
      if (cursor !== -1) throw new Error("read past malformed cursor");
      return { thread, items: [], hasMore: true };
    }),
  ).rejects.toThrow("stalled");
});

test("skips work acknowledged by another reviewer during pagination but can use it as prior evidence", async () => {
  const { db, file, stateFile, add } = fixture();
  const first = add(1);
  const second = add(2);
  const another = openHistory(file, stateFile);
  databases.push(another);
  const packet = await nextEvidence(db, async () => {
    markReviewed(another, first);
    return empty();
  });
  expect(packet?.sourceRef).toBe(second);
  expect(packet?.previous?.sourceRef).toBe(first);
});
