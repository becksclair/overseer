import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { homedir } from "node:os";
import { join } from "node:path";
import { T3McpError } from "@overseer/t3-operator";
import { estimateEvidenceTokens, MAX_EVIDENCE_PACKET_TOKENS } from "./brain-evidence.ts";
import {
  acknowledge,
  markReviewed,
  nextEvidence,
  openHistory,
  writeLearnedSkill,
} from "./history.ts";
import { Ledger } from "../ledger.ts";
import { readSkill, sha256, writeSkill } from "./skill.ts";
import { cleanup, databases, fixture, learnedSkill, project, recordStep } from "./test-fixture.ts";

afterEach(cleanup);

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
      .query(
        "INSERT INTO session_events(event_id, session_id, event_type, created_at, sequence, command_id, envelope_json) VALUES (?, 'session', 'TaskProgress', ?, ?, ?, ?)",
      )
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
  // Typed work first seen after it settled is recorded under a settled ID.
  progress(6, "t3:settled-item:settled:progress");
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
      { ...item, runId: null, itemId: "settled-item", type: "web_search" },
      { ...item, runId: "run-9" },
    ],
  }));
  expect(packet?.sourceRef).toBe(ref);
  expect(packet?.actions).toEqual([
    { kind: "command_execution", status: "failed" },
    { kind: "file_change", status: "completed" },
    { kind: "web_search", status: "completed" },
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

test("work that is kept out of what later models read is not learned from", async () => {
  const { add, ledger, file, stateFile } = fixture();
  add(1);
  const told = add(2);
  ledger.exec(`
    CREATE TABLE source_labels (session_id TEXT, source TEXT, labels TEXT);
    INSERT INTO source_labels VALUES
      ('session', 'command-1', '"kept-out"'), ('session', 'command-2', '[]');
  `);
  const db = openHistory(file, stateFile);
  databases.push(db);
  expect((await nextEvidence(db, empty))?.sourceRef).toBe(told);
  markReviewed(db, told);
  expect(await nextEvidence(db, empty)).toBeNull();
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

test("both readers review only current T3 bindings, never a Brain generation's tasks", async () => {
  const { db, add, ledger } = fixture();
  ledger.exec(
    "INSERT INTO operator_thread_bindings(voice_session_id, opencode_session_id, directory, context_start_sequence, status, agent) VALUES ('brain-session','brain-thread','brain',0,'active','brain')",
  );
  // The ledger records a Brain task as eligible, yet its own transcript alone marks personal reads.
  add(1, "brain-session");
  const t3Task = add(2);
  expect((await nextEvidence(db, "local"))?.sourceRef).toBe(t3Task);
  const reads: string[] = [];
  const packet = await nextEvidence(db, (threadId) => {
    reads.push(threadId);
    return empty();
  });
  expect(packet?.sourceRef).toBe(t3Task);
  expect(reads).toEqual(["thread"]);
  markReviewed(db, t3Task);
  expect(await nextEvidence(db, "local")).toBeNull();
  expect(await nextEvidence(db, unexpected)).toBeNull();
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
      "INSERT INTO operator_thread_bindings(voice_session_id, opencode_session_id, directory, context_start_sequence, status, agent) VALUES ('next','other','project',0,'active','t3')",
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

test("local mode reads typed steps and their real status from the ledger without T3", async () => {
  const { db, add, ledger } = fixture();
  const ref = add(9);
  recordStep(ledger, 1, "t3:first-run:failed:failed", {});
  recordStep(ledger, 2, "t3:cmd:progress:progress", {
    itemId: "cmd",
    item: { type: "command_execution" },
  });
  recordStep(ledger, 3, "t3:cmd:detail:progress", {
    itemId: "cmd",
    detail: { kind: "command", text: "private command output" },
    item: { type: "command_execution", local: true, status: "failed" },
  });
  recordStep(ledger, 4, "t3:tool:progress:progress", {
    itemId: "tool",
    item: { type: "dynamic_tool" },
  });
  recordStep(ledger, 5, "t3:tool:settled:progress", {
    itemId: "tool",
    item: { type: "dynamic_tool", local: true, status: "completed", tool: "music.play" },
  });
  // Inherited work from another thread is shown but never learned from.
  recordStep(ledger, 6, "t3:copied:detail:progress", {
    itemId: "copied",
    detail: { kind: "command", text: "copied command" },
    item: { type: "command_execution", local: false },
  });
  recordStep(ledger, 6, "t3:forwarded:progress:progress", {
    item: { type: "dynamic_tool", local: false },
  });
  recordStep(ledger, 6, "t3:think:progress:progress", { item: { type: "reasoning" } });
  recordStep(ledger, 7, "t3:plan:detail:progress", {
    itemId: "plan",
    detail: { kind: "plan", text: "private plan" },
    item: { type: "todo_list", status: "completed" },
  });
  recordStep(ledger, 8, "t3:agent:subagent:2026:abc:progress", {
    itemId: "agent",
    subagent: { id: "agent", title: "helper", status: "completed" },
  });
  const packet = await nextEvidence(db, "local");
  expect(packet?.sourceRef).toBe(ref);
  expect(packet?.status).toBe("completed");
  expect(packet?.actions).toEqual([
    { kind: "command_execution", status: "failed" },
    { kind: "dynamic_tool", status: "completed", tool: "music.play" },
  ]);
  expect(JSON.stringify(packet)).not.toContain("private");
});

/** A final reply, which the ledger records with its dispatch's task ID. */
function recordReply(
  ledger: Database,
  sequence: number,
  eventId: string,
  options: {
    session?: string;
    command?: string;
    taskId?: string;
    type?: string;
    source?: string;
    policy?: string;
    displayed?: boolean | number;
  } = {},
) {
  const command = options.command ?? "command-9";
  ledger
    .query(
      "INSERT INTO session_events(event_id, session_id, event_type, created_at, sequence, command_id, envelope_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      eventId,
      options.session ?? "session",
      options.type ?? "AssistantTurnFinal",
      new Date().toISOString(),
      sequence,
      command,
      JSON.stringify({
        taskId: options.taskId ?? command,
        source: options.source ?? "operator",
        ingestionPolicy: options.policy ?? "eligible",
        payload: {
          turnId: "reply",
          text: "private reply",
          displayed: options.displayed ?? true,
        },
      }),
    );
}

/** A tool step, then a rich final reply shown as a display (whose item ID contains colons). */
function richReplyTask(ledger: Database) {
  recordStep(ledger, 1, "t3:tool:settled:progress", {
    itemId: "tool",
    item: { type: "dynamic_tool", local: true, status: "completed", tool: "files.read" },
  });
  recordStep(
    ledger,
    2,
    "t3:msg:a:b:display:display",
    { text: "private display body" },
    { type: "TaskDisplay", policy: "exclude" },
  );
}

test("local mode describes a task whose final reply was also shown as a display", async () => {
  const { db, add, ledger } = fixture();
  const ref = add(9);
  richReplyTask(ledger);
  recordReply(ledger, 3, "t3:msg:a:b:text:assistant-text");
  const packet = await nextEvidence(db, "local");
  expect(packet?.sourceRef).toBe(ref);
  expect(packet?.actions).toEqual([
    { kind: "dynamic_tool", status: "completed", tool: "files.read" },
  ]);
  expect(JSON.stringify(packet)).not.toContain("private");
});

test("a display is set aside only as the companion of that task's own displayed reply", async () => {
  for (const reply of [
    // No reply, or a reply for another item: a display tool's own result.
    undefined,
    ["t3:msg:a:text:assistant-text"],
    ["t3:msg:a:b:display-summary:assistant-text"],
    // Not the same task's eligible operator reply, before its terminal.
    ["t3:msg:a:b:text:assistant-text", { displayed: false }],
    ["t3:msg:a:b:text:assistant-text", { displayed: 1 }],
    ["t3:msg:a:b:text:assistant-text", { taskId: "command-8" }],
    ["t3:msg:a:b:text:assistant-text", { command: "command-8" }],
    ["t3:msg:a:b:text:assistant-text", { session: "other" }],
    ["t3:msg:a:b:text:assistant-text", { policy: "exclude" }],
    ["t3:msg:a:b:text:assistant-text", { source: "openai" }],
    ["t3:msg:a:b:text:assistant-text", { type: "TaskProgress" }],
  ] as const) {
    const { db, add, ledger } = fixture();
    const pending = add(9);
    richReplyTask(ledger);
    if (reply) recordReply(ledger, 3, reply[0], reply[1]);
    expect(await nextEvidence(db, "local")).toBeNull();
    // The same task is still offered to a T3 read.
    expect((await nextEvidence(db, empty))?.sourceRef).toBe(pending);
  }
  // A reply recorded after the terminal is another turn's.
  const { db, add, ledger } = fixture();
  add(9);
  richReplyTask(ledger);
  recordReply(ledger, 10, "t3:msg:a:b:text:assistant-text");
  expect(await nextEvidence(db, "local")).toBeNull();
});

test("local mode leaves work pending when only T3 can describe a step", async () => {
  for (const [eventId, payload, options] of [
    // An older record names the step only by its title.
    ["t3:old:progress:progress", {}, {}],
    // A tool that never recorded a settled status.
    ["t3:tool:progress:progress", { itemId: "tool", item: { type: "web_search" } }, {}],
    // A typed, settled action recorded before its origin was: it may be another thread's.
    [
      "t3:tool:settled:progress",
      { itemId: "tool", item: { type: "web_search", status: "completed" } },
      {},
    ],
    // A display row is excluded from ingestion.
    ["t3:shown:display:display", {}, { type: "TaskDisplay", policy: "exclude" }],
  ] as const) {
    const { db, add, ledger } = fixture();
    const pending = add(9);
    recordStep(ledger, 1, eventId, payload, options);
    expect(await nextEvidence(db, "local")).toBeNull();
    // The same task is still offered to a T3 read; nothing was acknowledged.
    expect((await nextEvidence(db, empty))?.sourceRef).toBe(pending);
  }
});

test("local mode skips to a describable task and marks an undescribable earlier attempt", async () => {
  const { db, add, ledger } = fixture();
  add(1);
  recordStep(ledger, 0, "t3:old:progress:progress", {}, { command: "command-1" });
  const second = add(2);
  const packet = await nextEvidence(db, "local");
  expect(packet?.sourceRef).toBe(second);
  expect(packet?.actions).toEqual([]);
  expect(packet?.previous).toBeUndefined();
  expect(packet?.previousPending).toBe(true);
});

test("a learned-skill write acknowledges its record only once the skill holds it", async () => {
  const { db, add } = fixture();
  const workspace = project();
  const ref = add(9);
  const written = await writeLearnedSkill(
    db,
    workspace,
    ref,
    "retry-playback",
    learnedSkill("Retry."),
    "absent",
  );
  expect((await readSkill(workspace, "retry-playback")).sha256).toBe(written.sha256);
  expect(await nextEvidence(db, "local")).toBeNull();

  // A failed write leaves the next record pending, with no intent left behind.
  const next = add(10);
  await expect(
    writeLearnedSkill(db, workspace, next, "retry-playback", learnedSkill("Stale."), "absent"),
  ).rejects.toMatchObject({ code: "conflict" });
  expect((await nextEvidence(db, "local"))?.sourceRef).toBe(next);
  expect(db.query("SELECT COUNT(*) AS n FROM skill_writes").get()).toEqual({ n: 0 });
  await expect(
    acknowledge(db, workspace, next, {
      wrote: { skill: "retry-playback", sha256: "0".repeat(64) },
    }),
  ).rejects.toThrow();
  // A rejected write is never acknowledged, even when the skill already holds the same bytes.
  await expect(
    writeLearnedSkill(db, workspace, next, "retry-playback", learnedSkill("Retry."), "absent"),
  ).rejects.toMatchObject({ code: "conflict" });
  expect((await nextEvidence(db, "local"))?.sourceRef).toBe(next);
  await acknowledge(db, workspace, next, { skipped: true });
  expect(await nextEvidence(db, "local")).toBeNull();
});

test("a run that died after its skill write is acknowledged once, unless the skill changed", async () => {
  for (const changed of [false, true]) {
    const { db, add } = fixture();
    const workspace = project();
    const ref = add(9);
    const content = learnedSkill("Retry.");
    // State a run leaves when it dies after the write and before the acknowledgement.
    const written = await writeSkill(workspace, "retry-playback", content, "absent");
    db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
      ref,
      workspace,
      written.sha256,
    );
    if (changed)
      await writeSkill(workspace, "retry-playback", learnedSkill("Edited."), written.sha256);
    // A refused retry of the same create leaves the earlier run's intent in place.
    await expect(
      writeLearnedSkill(db, workspace, ref, "retry-playback", content, "absent"),
    ).rejects.toMatchObject({ code: "conflict" });
    const packet = await nextEvidence(db, "local");
    expect(packet?.sourceRef).toBe(changed ? ref : undefined);
    expect(db.query("SELECT COUNT(*) AS n FROM skill_writes").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM reviewed").get()).toEqual({ n: changed ? 0 : 1 });
  }
});

test("recovery never acknowledges a write that is waiting, refused or never published", async () => {
  const { db, add } = fixture();
  const workspace = project();
  const ref = add(9);
  const content = learnedSkill("Retry.");
  // The skill already holds the exact bytes a waiting writer proposes.
  const existing = await writeSkill(workspace, "retry-playback", content, "absent");
  const holder = new Database(join(workspace, ".overseer-learning/skill-writes.sqlite"));
  databases.push(holder);
  holder.exec("BEGIN IMMEDIATE");
  const waiting = writeLearnedSkill(db, workspace, ref, "retry-playback", content, "absent");
  // nextEvidence runs recovery while the writer waits for the lock, and again as the lock frees,
  // before the waiting writer's next attempt takes it.
  expect((await nextEvidence(db, "local"))?.sourceRef).toBe(ref);
  holder.exec("ROLLBACK");
  expect((await nextEvidence(db, "local"))?.sourceRef).toBe(ref);
  await expect(waiting).rejects.toMatchObject({ code: "conflict" });
  expect((await nextEvidence(db, "local"))?.sourceRef).toBe(ref);

  // Rewriting identical bytes is not a write; the review skips instead.
  await expect(
    writeLearnedSkill(db, workspace, ref, "retry-playback", content, existing.sha256),
  ).rejects.toMatchObject({ code: "invalid" });

  // A writer that validated, recorded its intent and still holds the lock is left alone.
  const next = learnedSkill("Retry twice.");
  db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
    ref,
    workspace,
    sha256(next),
  );
  holder.exec("BEGIN IMMEDIATE");
  expect((await nextEvidence(db, "local"))?.sourceRef).toBe(ref);
  expect(db.query("SELECT COUNT(*) AS n FROM skill_writes").get()).toEqual({ n: 1 });
  holder.exec("ROLLBACK");
  // That writer died before publishing: the skill does not hold its write, so the record stays.
  expect((await nextEvidence(db, "local"))?.sourceRef).toBe(ref);
  expect(db.query("SELECT COUNT(*) AS n FROM skill_writes").get()).toEqual({ n: 0 });
  expect(db.query("SELECT COUNT(*) AS n FROM reviewed").get()).toEqual({ n: 0 });
});

const sourceChanges = {
  reset: (ledger: Database) =>
    ledger.exec("UPDATE operator_thread_bindings SET status = 'superseded'"),
  deletion: (ledger: Database) =>
    ledger.exec("INSERT INTO deletion_operation_sessions VALUES ('session')"),
  acknowledged: (_: Database, db: Database, ref: string) => markReviewed(db, ref),
};

test.each([
  ["creating", "before", "eligible"],
  ["replacing", "before", "eligible"],
  ["creating", "before", "reset"],
  ["replacing", "before", "reset"],
  ["creating", "after", "reset"],
  ["replacing", "after", "reset"],
])(
  "recovery of a run that died %s a skill %s publishing, with its source %s, acknowledges nothing",
  async (mode, crashed, source) => {
    const { db, add, ledger } = fixture();
    const workspace = project();
    const ref = add(9);
    const before =
      mode === "replacing"
        ? await writeSkill(workspace, "retry-playback", learnedSkill("Retry."), "absent")
        : null;
    // The run recorded its intent, then died either before or after publishing it.
    const content = learnedSkill("Retry twice.");
    db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
      ref,
      workspace,
      sha256(content),
    );
    const after =
      crashed === "after"
        ? await writeSkill(workspace, "retry-playback", content, before?.sha256 ?? "absent")
        : before;
    if (source === "reset") sourceChanges.reset(ledger);
    expect((await nextEvidence(db, "local"))?.sourceRef).toBe(
      source === "eligible" ? ref : undefined,
    );
    expect((await readSkill(workspace, "retry-playback")).sha256).toBe(after?.sha256 ?? null);
    expect(db.query("SELECT COUNT(*) AS n FROM skill_writes").get()).toEqual({ n: 0 });
    expect(db.query("SELECT COUNT(*) AS n FROM reviewed").get()).toEqual({ n: 0 });
  },
);

test.each(
  Object.keys(sourceChanges).flatMap((change) => [
    [change, "creating"],
    [change, "replacing"],
  ]) as [keyof typeof sourceChanges, string][],
)("a skill write %s while it waited for the lock is refused when %s", async (change, mode) => {
  const { db, add, ledger } = fixture();
  const workspace = project();
  const ref = add(9);
  const before =
    mode === "replacing"
      ? await writeSkill(workspace, "retry-playback", learnedSkill("Retry."), "absent")
      : null;
  mkdirSync(join(workspace, ".overseer-learning"), { recursive: true });
  const holder = new Database(join(workspace, ".overseer-learning/skill-writes.sqlite"));
  databases.push(holder);
  holder.exec("BEGIN IMMEDIATE");
  const writing = writeLearnedSkill(
    db,
    workspace,
    ref,
    "retry-playback",
    learnedSkill("Retry twice."),
    before?.sha256 ?? "absent",
  );
  await Bun.sleep(50);
  sourceChanges[change](ledger, db, ref);
  holder.exec("ROLLBACK");
  await expect(writing).rejects.toMatchObject({
    code: "conflict",
    message: "The completed operator task is no longer eligible",
  });
  expect((await readSkill(workspace, "retry-playback")).sha256).toBe(before?.sha256 ?? null);
  expect(db.query("SELECT COUNT(*) AS n FROM skill_writes").get()).toEqual({ n: 0 });
  expect(db.query("SELECT COUNT(*) AS n FROM reviewed").get()).toEqual({
    n: change === "acknowledged" ? 1 : 0,
  });
});

test("a skill write rechecks its source in the snapshot that publishes it", async () => {
  const { db, add } = fixture();
  const workspace = project();
  const ref = add(9);
  // A peer acknowledges the record in the same commit as this write's intent, so only the
  // check made while publishing can see it.
  db.exec(`CREATE TEMP TRIGGER peer AFTER INSERT ON main.skill_writes
    BEGIN INSERT INTO main.reviewed VALUES (NEW.source_ref); END`);
  await expect(
    writeLearnedSkill(db, workspace, ref, "retry-playback", learnedSkill("Retry."), "absent"),
  ).rejects.toMatchObject({
    code: "conflict",
    message: "The completed operator task is no longer eligible",
  });
  expect((await readSkill(workspace, "retry-playback")).sha256).toBeNull();
  expect(db.query("SELECT COUNT(*) AS n FROM skill_writes").get()).toEqual({ n: 0 });
});

test("a skill published before its source was reset stays published and is never acknowledged", async () => {
  const { db, add, ledger } = fixture();
  const workspace = project();
  const ref = add(9);
  const content = learnedSkill("Retry.");
  // The reset commits once the write is published, before it is acknowledged.
  const reset = () =>
    queueMicrotask(() => ledger.exec("UPDATE operator_thread_bindings SET status = 'superseded'"));
  await expect(
    writeLearnedSkill(db, workspace, ref, "retry-playback", content, "absent", reset),
  ).rejects.toMatchObject({
    name: "SkillPublishedUnacknowledged",
    written: { name: "retry-playback", sha256: sha256(content) },
  });
  expect((await readSkill(workspace, "retry-playback")).sha256).toBe(sha256(content));
  expect(db.query("SELECT COUNT(*) AS n FROM skill_writes").get()).toEqual({ n: 0 });
  expect(db.query("SELECT COUNT(*) AS n FROM reviewed").get()).toEqual({ n: 0 });
});

test("a skill write never replaces an earlier run's unsettled write for the same record", async () => {
  const { db, add } = fixture();
  const workspace = project();
  const ref = add(9);
  // A run died after publishing, before its acknowledgement.
  const earlier = await writeSkill(workspace, "retry-playback", learnedSkill("Retry."), "absent");
  db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
    ref,
    workspace,
    earlier.sha256,
  );
  await expect(
    writeLearnedSkill(
      db,
      workspace,
      ref,
      "retry-playback",
      learnedSkill("Retry twice."),
      earlier.sha256,
    ),
  ).rejects.toMatchObject({ code: "busy" });
  expect((await readSkill(workspace, "retry-playback")).sha256).toBe(earlier.sha256);
  expect(db.query("SELECT sha256 FROM skill_writes").all()).toEqual([{ sha256: earlier.sha256 }]);
  // Recovery then settles the earlier run's write.
  expect(await nextEvidence(db, "local")).toBeNull();
  expect(db.query("SELECT COUNT(*) AS n FROM reviewed").get()).toEqual({ n: 1 });
});

test("the production ledger keeps the review's snapshot from letting another process reset", () => {
  // Skill publication relies on this: in rollback-journal mode a read transaction holds off a
  // writer in another process, which waits instead of committing.
  const directory = project();
  const file = join(directory, "ledger.sqlite");
  const ledger = new Ledger(file);
  try {
    expect(ledger.database.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
    const review = openHistory(file, join(directory, "reviewed.sqlite"));
    databases.push(review);
    const reset = () =>
      Bun.spawnSync([
        process.execPath,
        "-e",
        `const { Database } = require("bun:sqlite");
        const writer = new Database(${JSON.stringify(file)});
        writer.exec("PRAGMA busy_timeout = 0");
        try { writer.exec("UPDATE operator_thread_bindings SET status = 'superseded'"); console.log("committed"); }
        catch (error) { console.log(error.code); }`,
      ])
        .stdout.toString()
        .trim();
    review.exec("BEGIN");
    review.query("SELECT COUNT(*) FROM tasks").get();
    expect(reset()).toBe("SQLITE_BUSY");
    review.exec("COMMIT");
    expect(reset()).toBe("committed");
  } finally {
    ledger.close();
  }
});

const skillFile = (workspace: string) => join(workspace, ".agents/skills/retry-playback/SKILL.md");
const intents = (db: Database) => db.query("SELECT sha256 FROM skill_writes").all();
const receipts = (db: Database) => db.query("SELECT COUNT(*) AS n FROM reviewed").get();
const otherSkill = (step: string) =>
  learnedSkill(step).replace("name: retry-playback", "name: other-skill");

test("a refused write withdraws its intent before it releases the write lock", async () => {
  const { db, add } = fixture();
  const workspace = project();
  const ref = add(9);
  const content = learnedSkill("Retry.");
  let whileLocked: unknown;
  // A foreground agent creates the same bytes once the write is validated. The refusal's first
  // await is still under the lock.
  const foreground = () => {
    writeFileSync(skillFile(workspace), content);
    queueMicrotask(() => (whileLocked = intents(db)));
  };
  await expect(
    writeLearnedSkill(db, workspace, ref, "retry-playback", content, "absent", foreground),
  ).rejects.toMatchObject({ code: "conflict" });
  expect(whileLocked).toEqual([]);
  expect((await nextEvidence(db, "local"))?.sourceRef).toBe(ref);
  expect(receipts(db)).toEqual({ n: 0 });
});

test.each([
  ["withdrawn", "present"],
  ["withdrawn", "absent"],
  ["replaced", "present"],
  ["replaced", "absent"],
  ["redigested", "present"],
  ["redigested", "absent"],
])(
  "recovery leaves an intent %s after it was listed to its own writer, with the old skill %s",
  async (change, old) => {
    const { db, add } = fixture();
    const workspace = project();
    const ref = add(9);
    // The listed write is published when its skill is present, so a stale listing would
    // acknowledge it; otherwise a stale listing would delete whatever intent is there.
    const listed =
      old === "present"
        ? (await writeSkill(workspace, "retry-playback", learnedSkill("Retry."), "absent")).sha256
        : sha256(learnedSkill("Retry."));
    db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
      ref,
      workspace,
      listed,
    );
    const recovering = nextEvidence(db, "local");
    // Replaced by the same record writing another skill, or the same skill with other bytes.
    const [skill, replacement] =
      change === "replaced"
        ? ["other-skill", sha256(otherSkill("Other."))]
        : ["retry-playback", sha256(learnedSkill("Retry twice."))];
    db.transaction(() => {
      db.exec("DELETE FROM skill_writes");
      if (change !== "withdrawn")
        db.query("INSERT INTO skill_writes VALUES (?, ?, ?, ?)").run(
          ref,
          workspace,
          skill,
          replacement,
        );
    })();
    expect((await recovering)?.sourceRef).toBe(ref);
    expect(receipts(db)).toEqual({ n: 0 });
    expect(intents(db)).toEqual(change === "withdrawn" ? [] : [{ sha256: replacement }]);
    // The next recovery settles the replacement on its own merits: it was never written.
    expect((await nextEvidence(db, "local"))?.sourceRef).toBe(ref);
    expect(intents(db)).toEqual([]);
    expect(receipts(db)).toEqual({ n: 0 });
  },
);

test.each(["before", "after"])(
  "a write for another record waits for an unsettled write of the same skill that died %s publishing",
  async (crashed) => {
    const { db, add } = fixture();
    const workspace = project();
    const [a, b] = [add(9), add(10)];
    const content = learnedSkill("Retry.");
    // A recorded its intent, then died before or after publishing it.
    db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
      a,
      workspace,
      sha256(content),
    );
    const current =
      crashed === "after"
        ? (await writeSkill(workspace, "retry-playback", content, "absent")).sha256
        : "absent";
    // B proposes a change to the skill as it currently stands, through another spelling of the
    // same workspace: identical bytes before A published, different bytes after.
    const proposed = crashed === "after" ? learnedSkill("Retry twice.") : content;
    const write = () =>
      writeLearnedSkill(db, `${workspace}/.`, b, "retry-playback", proposed, current);
    await expect(write()).rejects.toMatchObject({ code: "busy" });
    expect(intents(db)).toEqual([{ sha256: sha256(content) }]);
    expect((await readSkill(workspace, "retry-playback")).sha256).toBe(
      current === "absent" ? null : current,
    );
    // Recovery settles A on its own merits, acknowledging it only if A's write was published.
    await nextEvidence(db, "local");
    expect(db.query("SELECT source_ref AS ref FROM reviewed").all()).toEqual(
      crashed === "after" ? [{ ref: a }] : [],
    );
    expect(intents(db)).toEqual([]);
    // Then B's write goes ahead.
    expect((await write()).sha256).toBe(sha256(proposed));
    expect(db.query("SELECT source_ref AS ref FROM reviewed ORDER BY ref").all()).toEqual(
      (crashed === "after" ? [a, b] : [b]).toSorted().map((ref) => ({ ref })),
    );
  },
);

test("an unsettled write of one skill does not hold up a write of another", async () => {
  const { db, add } = fixture();
  const workspace = project();
  const [a, b] = [add(9), add(10)];
  db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
    a,
    workspace,
    sha256(learnedSkill("Retry.")),
  );
  const content = otherSkill("Other.");
  expect((await writeLearnedSkill(db, workspace, b, "other-skill", content, "absent")).sha256).toBe(
    sha256(content),
  );
  expect(intents(db)).toEqual([{ sha256: sha256(learnedSkill("Retry.")) }]);
});

// Type-level: an async callback could await while it holds the review snapshot. Never called.
const asyncCallbacks = (workspace: string) => [
  // @ts-expect-error -- publish must place the file synchronously.
  writeSkill(workspace, "x", "", "absent", { publish: async (place) => place() }),
  // @ts-expect-error -- onValidated must finish synchronously.
  writeSkill(workspace, "x", "", "absent", { onValidated: async () => {} }),
];

test("skill publication accepts only synchronous callbacks", () => {
  expect(asyncCallbacks).toBeFunction();
});

test("a write that fails after publishing keeps its intent for recovery and is not a refusal", async () => {
  const { db, add } = fixture();
  const workspace = project();
  const ref = add(9);
  const content = learnedSkill("Retry.");
  // A foreground agent edits the skill once it is published, before it is read back or
  // acknowledged.
  const edit = () =>
    queueMicrotask(() => writeFileSync(skillFile(workspace), learnedSkill("Edited.")));
  const error = await writeLearnedSkill(
    db,
    workspace,
    ref,
    "retry-playback",
    content,
    "absent",
    edit,
  ).catch((caught: unknown) => caught);
  expect(error).toMatchObject({
    name: "SkillPublishedUnacknowledged",
    written: { name: "retry-playback", sha256: sha256(content) },
  });
  expect(intents(db)).toEqual([{ sha256: sha256(content) }]);
  // The skill no longer holds the write, so recovery withdraws it and the record stays pending.
  expect((await nextEvidence(db, "local"))?.sourceRef).toBe(ref);
  expect(intents(db)).toEqual([]);
  expect(receipts(db)).toEqual({ n: 0 });
});

test("a replacement rechecks the skill just before it is published", async () => {
  const { db, add } = fixture();
  const workspace = project();
  const ref = add(9);
  const before = await writeSkill(workspace, "retry-playback", learnedSkill("Retry."), "absent");
  const patched = learnedSkill("Patched by hand.");
  await expect(
    writeLearnedSkill(
      db,
      workspace,
      ref,
      "retry-playback",
      learnedSkill("Retry twice."),
      before.sha256,
      () => writeFileSync(skillFile(workspace), patched),
    ),
  ).rejects.toMatchObject({ code: "conflict" });
  expect((await readSkill(workspace, "retry-playback")).sha256).toBe(sha256(patched));
  expect(intents(db)).toEqual([]);
});

test("a skill write refuses malformed Unicode and an already ineligible record", async () => {
  const { db, add, ledger } = fixture();
  const workspace = project();
  const ref = add(9);
  await expect(
    writeLearnedSkill(
      db,
      workspace,
      ref,
      "retry-playback",
      learnedSkill("Retry \ud800."),
      "absent",
    ),
  ).rejects.toMatchObject({ code: "invalid" });
  sourceChanges.reset(ledger);
  await expect(
    writeLearnedSkill(db, workspace, ref, "retry-playback", learnedSkill("Retry."), "absent"),
  ).rejects.toMatchObject({ code: "conflict" });
  expect((await readSkill(workspace, "retry-playback")).sha256).toBeNull();
  expect(intents(db)).toEqual([]);
});

test("recovery keeps an intent it cannot settle and stops the review until it can", async () => {
  const { db, add, ledger } = fixture();
  const workspace = project();
  const ref = add(9);
  const written = await writeSkill(workspace, "retry-playback", learnedSkill("Retry."), "absent");
  db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
    ref,
    workspace,
    written.sha256,
  );
  db.exec("PRAGMA busy_timeout = 0");
  ledger.exec("BEGIN EXCLUSIVE");
  try {
    await expect(nextEvidence(db, "local")).rejects.toMatchObject({ code: "SQLITE_BUSY" });
  } finally {
    ledger.exec("ROLLBACK");
  }
  expect(intents(db)).toEqual([{ sha256: written.sha256 }]);
  // Once the ledger is free, the published write is acknowledged.
  expect(await nextEvidence(db, "local")).toBeNull();
  expect(receipts(db)).toEqual({ n: 1 });
});

test("recovery withdraws an intent whose workspace no longer exists", async () => {
  const { db, add } = fixture();
  const ref = add(9);
  db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
    ref,
    join(project(), "removed"),
    sha256(learnedSkill("Retry.")),
  );
  expect((await nextEvidence(db, "local"))?.sourceRef).toBe(ref);
  expect(intents(db)).toEqual([]);
  expect(receipts(db)).toEqual({ n: 0 });
});

test("a write whose acknowledgement cannot reach the ledger still reports its published skill", async () => {
  const { db, add, ledger } = fixture();
  const workspace = project();
  const ref = add(9);
  const content = learnedSkill("Retry.");
  db.exec("PRAGMA busy_timeout = 0");
  // Another connection locks the ledger once the skill is published.
  const lock = () => queueMicrotask(() => ledger.exec("BEGIN EXCLUSIVE"));
  try {
    const error = await writeLearnedSkill(
      db,
      workspace,
      ref,
      "retry-playback",
      content,
      "absent",
      lock,
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      name: "SkillPublishedUnacknowledged",
      written: { name: "retry-playback", sha256: sha256(content) },
      cause: { code: "SQLITE_BUSY" },
    });
  } finally {
    if (ledger.inTransaction) ledger.exec("ROLLBACK");
  }
  expect(intents(db)).toEqual([{ sha256: sha256(content) }]);
  expect(await nextEvidence(db, "local")).toBeNull();
  expect(receipts(db)).toEqual({ n: 1 });
});

/** Makes the home directory the skill lookup resolves fail, while the workspace stays intact. */
const homeFails = (code: string) => {
  const resolve = fs.realpath;
  return spyOn(fs, "realpath").mockImplementation((async (path: string) => {
    if (path === homedir()) throw Object.assign(new Error(`${code}: ${path}`), { code });
    return resolve(path);
  }) as typeof fs.realpath);
};

test.each(["ENOENT", "ENOTDIR"])(
  "recovery keeps an intent when a path other than its workspace fails with %s",
  async (code) => {
    const { db, add } = fixture();
    const workspace = project();
    const ref = add(9);
    const written = await writeSkill(workspace, "retry-playback", learnedSkill("Retry."), "absent");
    db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
      ref,
      workspace,
      written.sha256,
    );
    const home = homeFails(code);
    try {
      await expect(nextEvidence(db, "local")).rejects.toMatchObject({ code });
    } finally {
      home.mockRestore();
    }
    expect(intents(db)).toEqual([{ sha256: written.sha256 }]);
    expect(await nextEvidence(db, "local")).toBeNull();
    expect(receipts(db)).toEqual({ n: 1 });
  },
);

test("recovery withdraws an intent for an ineligible record without reading its skill", async () => {
  const { db, add, ledger } = fixture();
  const workspace = project();
  const [ref, next] = [add(9), add(10)];
  const written = await writeSkill(workspace, "retry-playback", learnedSkill("Retry."), "absent");
  db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
    ref,
    workspace,
    written.sha256,
  );
  ledger.query("DELETE FROM session_events WHERE event_id = ?").run(ref);
  // Reading the skill would fail inconclusively, so only checking the record first settles it.
  const home = homeFails("ENOENT");
  try {
    expect((await nextEvidence(db, "local"))?.sourceRef).toBe(next);
  } finally {
    home.mockRestore();
  }
  expect(intents(db)).toEqual([]);
  expect(receipts(db)).toEqual({ n: 0 });
});

test("recovery withdraws an intent whose skill path is a file", async () => {
  const { db, add } = fixture();
  const workspace = project();
  const ref = add(9);
  db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
    ref,
    workspace,
    sha256(learnedSkill("Retry.")),
  );
  mkdirSync(join(workspace, ".agents/skills"), { recursive: true });
  writeFileSync(join(workspace, ".agents/skills/retry-playback"), "not a directory");
  expect((await nextEvidence(db, "local"))?.sourceRef).toBe(ref);
  expect(intents(db)).toEqual([]);
  expect(receipts(db)).toEqual({ n: 0 });
});

test("recovery withdraws an intent whose workspace link no longer leads anywhere", async () => {
  const { db, add } = fixture();
  const target = project();
  const link = join(project(), "workspace");
  symlinkSync(target, link);
  const ref = add(9);
  const written = await writeSkill(link, "retry-playback", learnedSkill("Retry."), "absent");
  db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
    ref,
    link,
    written.sha256,
  );
  renameSync(target, `${target}-moved`);
  try {
    expect((await nextEvidence(db, "local"))?.sourceRef).toBe(ref);
  } finally {
    renameSync(`${target}-moved`, target);
  }
  expect(intents(db)).toEqual([]);
  expect(receipts(db)).toEqual({ n: 0 });
});

/** Ways a published write's workspace or skill path can stop being a directory after the write. */
const replacedByFile: [string, (paths: { root: string; workspace: string }) => void][] = [
  [
    "the workspace is now a file",
    ({ workspace }) => {
      renameSync(workspace, `${workspace}-moved`);
      writeFileSync(workspace, "not a directory");
    },
  ],
  [
    "a parent of the workspace is now a file",
    ({ root }) => {
      renameSync(join(root, "parent"), join(root, "parent-moved"));
      writeFileSync(join(root, "parent"), "not a directory");
    },
  ],
  [
    "the workspace link now leads to a file",
    ({ root }) => {
      const link = join(root, "link");
      rmSync(link);
      writeFileSync(join(root, "file"), "not a directory");
      symlinkSync(join(root, "file"), link);
    },
  ],
  [
    ".agents is now a file",
    ({ workspace }) => {
      renameSync(join(workspace, ".agents"), join(workspace, ".agents-moved"));
      writeFileSync(join(workspace, ".agents"), "not a directory");
    },
  ],
  [
    ".agents/skills is now a file",
    ({ workspace }) => {
      const skills = join(workspace, ".agents/skills");
      renameSync(skills, `${skills}-moved`);
      writeFileSync(skills, "not a directory");
    },
  ],
];

test.each(replacedByFile)("recovery withdraws an intent when %s", async (name, replace) => {
  const { db, add } = fixture();
  const root = project();
  const workspace = join(root, "parent", "workspace");
  mkdirSync(workspace, { recursive: true });
  // The link case records the write through a link to the workspace.
  const recorded = name.includes("link") ? join(root, "link") : workspace;
  if (recorded !== workspace) symlinkSync(workspace, recorded);
  const ref = add(9);
  const written = await writeSkill(recorded, "retry-playback", learnedSkill("Retry."), "absent");
  db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
    ref,
    recorded,
    written.sha256,
  );
  replace({ root, workspace });
  expect((await nextEvidence(db, "local"))?.sourceRef).toBe(ref);
  expect(intents(db)).toEqual([]);
  expect(receipts(db)).toEqual({ n: 0 });
});

test("recovery keeps an intent whose skill cannot be inspected, and acknowledges it once readable", async () => {
  const { db, add } = fixture();
  const workspace = project();
  const ref = add(9);
  const written = await writeSkill(workspace, "retry-playback", learnedSkill("Retry."), "absent");
  db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
    ref,
    workspace,
    written.sha256,
  );
  const skill = join(workspace, ".agents/skills/retry-playback");
  chmodSync(skill, 0o000);
  try {
    await expect(nextEvidence(db, "local")).rejects.toMatchObject({ code: "EACCES" });
  } finally {
    chmodSync(skill, 0o700);
  }
  expect(intents(db)).toEqual([{ sha256: written.sha256 }]);
  expect(await nextEvidence(db, "local")).toBeNull();
  expect(receipts(db)).toEqual({ n: 1 });
});

test.each(["a link", "a link and a parent step"])(
  "recovery acknowledges a write recorded through %s",
  async (through) => {
    const { db, add } = fixture();
    const root = project();
    const real = join(root, "parent", "real");
    mkdirSync(join(real, "child"), { recursive: true });
    const link = join(root, "link");
    symlinkSync(join(real, "child"), link);
    // A link resolves before a parent step, so `${link}/..` names `real`, not the root.
    const recorded = through === "a link" ? link : `${link}/..`;
    const ref = add(9);
    const written = await writeSkill(recorded, "retry-playback", learnedSkill("Retry."), "absent");
    db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
      ref,
      recorded,
      written.sha256,
    );
    expect(await nextEvidence(db, "local")).toBeNull();
    expect(intents(db)).toEqual([]);
    expect(receipts(db)).toEqual({ n: 1 });
  },
);

test.each([
  ["readable", 0o700],
  ["inaccessible", 0o000],
])(
  "recovery withdraws an intent whose skill directory links to another project's %s copy",
  async (_, mode) => {
    const { db, add } = fixture();
    const workspace = project();
    const ref = add(9);
    // The intent is recorded, but the write never published here.
    const content = learnedSkill("Retry.");
    db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
      ref,
      workspace,
      sha256(content),
    );
    const other = project();
    await writeSkill(other, "retry-playback", content, "absent");
    const copy = join(other, ".agents/skills/retry-playback");
    mkdirSync(join(workspace, ".agents/skills"), { recursive: true });
    symlinkSync(copy, join(workspace, ".agents/skills/retry-playback"));
    chmodSync(copy, mode);
    try {
      expect((await nextEvidence(db, "local"))?.sourceRef).toBe(ref);
    } finally {
      chmodSync(copy, 0o700);
    }
    expect(intents(db)).toEqual([]);
    expect(receipts(db)).toEqual({ n: 0 });
  },
);

/** An inaccessible skill outside the project, reached through a link or as the home directory. */
const sharedSkill = (root: string) => {
  const skill = join(root, ".agents/skills/retry-playback");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), learnedSkill("Retry."));
  chmodSync(skill, 0o000);
  return () => chmodSync(skill, 0o700);
};

test.each(["a linked skills directory", "the home directory"])(
  "recovery withdraws an intent whose skill is in %s without reading it",
  async (where) => {
    const { db, add } = fixture();
    const shared = project();
    const restore = sharedSkill(shared);
    let home: ReturnType<typeof spyOn> | undefined;
    try {
      let workspace = shared;
      if (where === "the home directory") home = spyOn(os, "homedir").mockReturnValue(shared);
      else {
        workspace = project();
        mkdirSync(join(workspace, ".agents"));
        symlinkSync(join(shared, ".agents/skills"), join(workspace, ".agents/skills"));
      }
      const ref = add(9);
      db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
        ref,
        workspace,
        sha256(learnedSkill("Retry.")),
      );
      expect((await nextEvidence(db, "local"))?.sourceRef).toBe(ref);
    } finally {
      home?.mockRestore();
      restore();
    }
    expect(intents(db)).toEqual([]);
    expect(receipts(db)).toEqual({ n: 0 });
  },
);

test.each([
  [".AGENTS", 0o000],
  [".agents/SKILLS", 0o000],
  [".agents/skills/RETRY-PLAYBACK", 0o700],
  [".agents/skills/RETRY-PLAYBACK", 0o000],
])(
  "recovery withdraws an intent whose skill path is now spelled %s (mode %o)",
  async (renamed, mode) => {
    const { db, add } = fixture();
    const workspace = project();
    const ref = add(9);
    const written = await writeSkill(workspace, "retry-playback", learnedSkill("Retry."), "absent");
    db.query("INSERT INTO skill_writes VALUES (?, ?, 'retry-playback', ?)").run(
      ref,
      workspace,
      written.sha256,
    );
    // On a case-insensitive file system the original spelling still finds the renamed directory.
    renameSync(join(workspace, renamed.toLowerCase()), join(workspace, renamed));
    // The skill's directory under its new spelling.
    const original = ".agents/skills/retry-playback";
    const skill = join(workspace, renamed + original.slice(renamed.length));
    chmodSync(skill, mode);
    try {
      expect((await nextEvidence(db, "local"))?.sourceRef).toBe(ref);
    } finally {
      chmodSync(skill, 0o700);
    }
    expect(intents(db)).toEqual([]);
    expect(receipts(db)).toEqual({ n: 0 });
  },
);

test("bounded context includes six preceding, two following and the separate root turn", async () => {
  const { db, add } = fixture();
  const refs = Array.from({ length: 12 }, (_, index) => add(index + 1));
  const target = refs[9]!;
  for (const ref of refs) if (ref !== target) db.query("INSERT INTO reviewed VALUES (?)").run(ref);
  const packet = await nextEvidence(db, "local");
  expect(packet?.sourceRef).toBe(target);
  expect(packet?.context?.root).toMatchObject({ sourceRef: refs[0], role: "root", sequence: 1 });
  expect(packet?.context?.preceding.map((turn) => turn.sourceRef)).toEqual(refs.slice(3, 9));
  expect(packet?.context?.preceding.every((turn) => turn.role === "preceding")).toBe(true);
  expect(packet?.context?.following.map((turn) => turn.sourceRef)).toEqual(refs.slice(10, 12));
  expect(packet?.context?.following.every((turn) => turn.role === "following")).toBe(true);
  expect(JSON.stringify(packet?.context)).not.toContain(target);
  expect(packet?.budget).toMatchObject({
    maxTokens: 24_000,
    candidateItems: 9,
    includedItems: 9,
    droppedItems: 0,
    truncated: false,
    sampled: false,
  });
});

test("context window never crosses session, history generation or reset context boundaries", async () => {
  const { db, add, ledger } = fixture();
  ledger.exec(
    "INSERT INTO operator_thread_bindings(voice_session_id, opencode_session_id, directory, context_start_sequence, status, agent) VALUES ('other','other-thread','project',0,'active','t3')",
  );
  const refs = Array.from({ length: 12 }, (_, index) => add(index + 1));
  const otherRefs = [add(101, "other"), add(102, "other")];
  const generationRef = add(20);
  ledger.exec(`
    UPDATE command_receipts SET history_generation=2 WHERE command_id='command-20';
    UPDATE session_events SET history_generation=2 WHERE command_id='command-20';
  `);
  const target = refs[9]!;
  for (const ref of [...refs, ...otherRefs, generationRef])
    if (ref !== target) db.query("INSERT INTO reviewed VALUES (?)").run(ref);
  const packet = await nextEvidence(db, "local");
  expect(packet?.sourceRef).toBe(target);
  const contextRefs = [
    packet?.context?.root?.sourceRef,
    ...(packet?.context?.preceding ?? []),
    ...(packet?.context?.following ?? []),
  ];
  expect(packet?.context?.root?.sourceRef).toBe(refs[0]);
  expect(packet?.context?.preceding.map((turn) => turn.sourceRef)).toEqual(refs.slice(3, 9));
  expect(packet?.context?.following.map((turn) => turn.sourceRef)).toEqual(refs.slice(10, 12));
  for (const foreign of [...otherRefs, generationRef]) {
    expect(contextRefs).not.toContain(foreign);
    expect(JSON.stringify(packet)).not.toContain(foreign);
  }

  // A reset's context_start_sequence hides turns before the boundary, including the old root.
  const reset = fixture();
  const resetRefs = Array.from({ length: 12 }, (_, index) => reset.add(index + 1));
  reset.ledger.exec("UPDATE operator_thread_bindings SET context_start_sequence=1");
  const resetTarget = resetRefs[9]!;
  for (const ref of resetRefs)
    if (ref !== resetTarget) reset.db.query("INSERT INTO reviewed VALUES (?)").run(ref);
  const resetPacket = await nextEvidence(reset.db, "local");
  expect(resetPacket?.sourceRef).toBe(resetTarget);
  expect(resetPacket?.context?.root?.sourceRef).toBe(resetRefs[1]);
  expect(JSON.stringify(resetPacket)).not.toContain(resetRefs[0]);
});

test("context window skips excluded and erased turns and never leaks deleted sessions", async () => {
  const { db, add, ledger } = fixture();
  const refs = Array.from({ length: 14 }, (_, index) => add(index + 1));
  const target = refs[11]!;
  for (const ref of refs) if (ref !== target) db.query("INSERT INTO reviewed VALUES (?)").run(ref);
  ledger.exec(`
    UPDATE session_events SET envelope_json=json_set(envelope_json,'$.ingestionPolicy','exclude') WHERE sequence=6;
    UPDATE command_receipts SET envelope_json=json_set(envelope_json,'$.ingestionPolicy','exclude') WHERE command_id='command-7';
    UPDATE command_receipts SET content_erased_at='2026-01-01T00:00:00.000Z', envelope_json=NULL WHERE command_id='command-8';
  `);
  const packet = await nextEvidence(db, "local");
  expect(packet?.sourceRef).toBe(target);
  expect(packet?.context?.root?.sourceRef).toBe(refs[0]);
  expect(packet?.context?.preceding.map((turn) => turn.sourceRef)).toEqual([
    refs[2]!,
    refs[3]!,
    refs[4]!,
    refs[8]!,
    refs[9]!,
    refs[10]!,
  ]);
  expect(packet?.context?.following.map((turn) => turn.sourceRef)).toEqual(refs.slice(12, 14));
  for (const hidden of refs.slice(5, 8)) {
    expect(JSON.stringify(packet?.context)).not.toContain(hidden);
    expect(JSON.stringify(packet)).not.toContain(hidden);
  }

  const deleted = fixture();
  deleted.add(1);
  deleted.ledger.exec("INSERT INTO deletion_operation_sessions VALUES('session')");
  expect(await nextEvidence(deleted.db, "local")).toBeNull();
});

test("overflow sampling is deterministic, preserves high-signal turns and stays under 24k tokens", async () => {
  const { db, add, ledger } = fixture();
  const refs = Array.from({ length: 12 }, (_, index) =>
    add(index + 1, "session", index + 1 === 11 ? "failed" : "completed"),
  );
  const failed = refs[10]!;
  const target = refs[11]!;
  for (const ref of refs) if (ref !== target) db.query("INSERT INTO reviewed VALUES (?)").run(ref);
  const huge = "x".repeat(24_000);
  for (let sequence = 1; sequence <= 11; sequence++) {
    if (sequence === 11) continue;
    ledger
      .query("UPDATE task_dispatches SET instruction=? WHERE command_id=?")
      .run(huge, `command-${sequence}`);
    ledger
      .query(
        "UPDATE session_events SET envelope_json=json_set(envelope_json,'$.payload.summary',?) WHERE sequence=?",
      )
      .run(huge, sequence);
  }
  ledger
    .query("UPDATE task_dispatches SET instruction=? WHERE command_id='command-11'")
    .run("No, I meant the current model");
  const packet = await nextEvidence(db, "local");
  expect(packet?.sourceRef).toBe(target);
  expect(estimateEvidenceTokens(packet)).toBeLessThanOrEqual(MAX_EVIDENCE_PACKET_TOKENS);
  expect(packet?.budget).toMatchObject({
    maxTokens: MAX_EVIDENCE_PACKET_TOKENS,
    truncated: true,
    sampled: true,
  });
  expect(packet?.budget?.droppedItems).toBeGreaterThan(0);
  expect(
    [
      packet?.context?.root,
      ...(packet?.context?.preceding ?? []),
      ...(packet?.context?.following ?? []),
    ].some((turn) => turn?.sourceRef === failed),
  ).toBe(true);
  const repeated = await nextEvidence(db, "local");
  expect(JSON.stringify(repeated)).toBe(JSON.stringify(packet));
});
