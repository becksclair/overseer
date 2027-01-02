import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_SUBAGENT_SCRATCHPAD_BYTES,
  migrateBrainSubagents,
  sweepInterruptedOnStartup,
  type WorkerCard,
} from "./brain-subagent-store.ts";
import { Ledger } from "./ledger.ts";

function withSession() {
  const dir = mkdtempSync(join(tmpdir(), "overseer-subagent-store-"));
  const path = join(dir, "ledger.sqlite");
  const ledger = new Ledger(path);
  const sessionId = "session-subagent-1";
  ledger.startSessionConnection(sessionId, "openai", "desktop");
  return {
    get ledger() {
      return ledger;
    },
    path,
    sessionId,
    [Symbol.dispose]() {
      try {
        ledger.close();
      } catch {
        // Already closed by a test that reopened the file.
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("persists subagent metadata, isolated transcripts, skills, and structured events with cascade delete", () => {
  using ctx = withSession();
  const store = ctx.ledger.subagents;

  const created = store.create({
    agentId: "ag_test1",
    voiceSessionId: ctx.sessionId,
    threadGeneration: 1,
    agentType: "plugin",
    taskName: "Check TV playback",
    plugins: ["sky-bifrost-mcp"],
    model: {
      instanceId: "fireworks",
      model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
      options: [{ id: "reasoningEffort", value: "high" }],
    },
  });
  expect(created.status).toBe("idle");
  expect(created.plugins).toEqual(["sky-bifrost-mcp"]);

  store.recordLoadedSkill("ag_test1", "sky-bifrost-mcp/bex-tv");
  store.recordLoadedSkill("ag_test1", "sky-bifrost-mcp/bex-tv");
  expect(store.get("ag_test1")?.loadedSkills).toEqual(["sky-bifrost-mcp/bex-tv"]);

  store.transcripts.commit("subagent:ag_test1", {
    kind: "message",
    payload: JSON.stringify({
      message: { role: "user", content: [{ type: "text", text: "What is playing on Bex TV?" }] },
    }),
  });
  store.transcripts.commit("subagent:ag_test1", {
    kind: "message",
    payload: JSON.stringify({
      message: { role: "assistant", content: [{ type: "text", text: "Blade Runner is playing." }] },
    }),
    capture: { role: "assistant", text: "Blade Runner is playing.", sources: [] },
  });

  expect(store.transcripts.load("subagent:ag_test1")).toHaveLength(2);
  expect(store.readTranscriptTurns("ag_test1").map((t) => [t.role, t.text])).toEqual([
    ["user", "What is playing on Bex TV?"],
    ["assistant", "Blade Runner is playing."],
  ]);

  // Isolated from main session brain_transcript_entries so Hindsight never captures raw subagent output.
  expect(ctx.ledger.brainTranscripts.transcripts.load(`${ctx.sessionId}/1`)).toEqual([]);

  store.appendEvent("ag_test1", ctx.sessionId, "mcp_call", {
    plugin: "sky-bifrost-mcp",
    server: "sky-bifrost",
    tool: "now_playing",
    durationMs: 42,
  });
  store.updateStatus("ag_test1", "completed", { summary: "Blade Runner on living room TV." });

  const events = store.listEvents("ag_test1");
  expect(events).toHaveLength(1);
  expect(events[0]?.eventType).toBe("mcp_call");
  expect(events[0]?.detail.tool).toBe("now_playing");
  expect(store.listForSession(ctx.sessionId, { threadGeneration: 1 })[0]?.summary).toBe(
    "Blade Runner on living room TV.",
  );

  // Deleting the parent session cascades all subagent records, entries, and events.
  ctx.ledger.database.run("DELETE FROM sessions WHERE session_id = ?", [ctx.sessionId]);
  expect(store.get("ag_test1")).toBeUndefined();
  expect(store.listEvents("ag_test1")).toEqual([]);
  expect(store.transcripts.load("subagent:ag_test1")).toEqual([]);
});

/** The schema 59 tables exactly as that release created them. */
const SCHEMA_59_SQL = `
  CREATE TABLE brain_subagents (
    agent_id TEXT PRIMARY KEY,
    voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    thread_generation INTEGER NOT NULL CHECK (thread_generation > 0),
    agent_type TEXT NOT NULL CHECK (agent_type IN ('plugin', 'general')),
    task_name TEXT NOT NULL,
    plugins_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL
      CHECK (status IN ('idle', 'running', 'completed', 'failed', 'cancelled', 'closed')),
    model_json TEXT NOT NULL,
    summary TEXT,
    last_error TEXT,
    loaded_skills_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT
  ) STRICT;
  CREATE INDEX brain_subagents_session_gen
    ON brain_subagents (voice_session_id, thread_generation, updated_at DESC);
  CREATE TABLE brain_subagent_entries (
    agent_id TEXT NOT NULL REFERENCES brain_subagents(agent_id) ON DELETE CASCADE,
    sequence INTEGER NOT NULL CHECK (sequence > 0),
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    capture_role TEXT CHECK (capture_role IN ('user', 'assistant')),
    capture_text TEXT,
    committed_at TEXT NOT NULL,
    PRIMARY KEY (agent_id, sequence),
    CHECK ((capture_role IS NULL) = (capture_text IS NULL))
  ) STRICT;
  CREATE TABLE brain_subagent_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES brain_subagents(agent_id) ON DELETE CASCADE,
    voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    detail_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX brain_subagent_events_agent ON brain_subagent_events (agent_id, seq);
  CREATE INDEX brain_subagent_events_session ON brain_subagent_events (voice_session_id, seq);
`;

const MODEL = { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] };

/** Replaces the current tables with populated schema 59 ones, as an existing install has them. */
function seedSchema59(database: Database, sessionId: string) {
  database.exec("PRAGMA foreign_keys = OFF");
  database.exec(`
    DROP TABLE brain_subagent_entries;
    DROP TABLE brain_subagent_events;
    DROP TABLE brain_subagents;
    ${SCHEMA_59_SQL}
  `);
  database.exec("PRAGMA foreign_keys = ON");
  const at = "2026-12-01T00:00:00.000Z";
  for (const [agentId, status] of [
    ["ag_running", "running"],
    ["ag_idle", "idle"],
    ["ag_done", "completed"],
  ] as const) {
    database.run(
      `INSERT INTO brain_subagents (agent_id, voice_session_id, thread_generation, agent_type,
         task_name, plugins_json, status, model_json, summary, loaded_skills_json, created_at, updated_at)
       VALUES (?, ?, 1, 'plugin', ?, '["media-mcp"]', ?, ?, ?, '["media-mcp/watch"]', ?, ?)`,
      [
        agentId,
        sessionId,
        `Task ${agentId}`,
        status,
        JSON.stringify(MODEL),
        `${status} summary`,
        at,
        at,
      ],
    );
    for (const sequence of [1, 2])
      database.run(
        `INSERT INTO brain_subagent_entries (agent_id, sequence, kind, payload, committed_at)
         VALUES (?, ?, 'message', ?, ?)`,
        [agentId, sequence, JSON.stringify({ message: { role: "user", content: "hi" } }), at],
      );
  }
  // Leave a gap so a lost AUTOINCREMENT high-water mark would show up as a reused seq.
  for (const seq of [5, 9])
    database.run(
      `INSERT INTO brain_subagent_events (seq, agent_id, voice_session_id, event_type, detail_json, created_at)
       VALUES (?, 'ag_running', ?, 'spawn', '{}', ?)`,
      [seq, sessionId, at],
    );
}

function snapshot(database: Database) {
  return {
    agents: database
      .query(`SELECT ${SCHEMA_59_COLUMNS} FROM brain_subagents ORDER BY agent_id`)
      .all(),
    entries: database
      .query("SELECT * FROM brain_subagent_entries ORDER BY agent_id, sequence")
      .all(),
    events: database.query("SELECT * FROM brain_subagent_events ORDER BY seq").all(),
  };
}

const SCHEMA_59_COLUMNS =
  "agent_id, voice_session_id, thread_generation, agent_type, task_name, plugins_json, status, model_json, summary, last_error, loaded_skills_json, created_at, updated_at, closed_at";

function expectUpgraded(database: Database) {
  const sql = database
    .query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name = 'brain_subagents'")
    .get()!.sql;
  expect(sql).toContain("'interrupted'");
  expect(sql).toContain("scratchpad_json");
  expect(database.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  expect(database.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(database.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  expect(
    database
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'brain_subagent%' ORDER BY name",
      )
      .all(),
  ).toEqual([
    { name: "brain_subagent_events_agent" },
    { name: "brain_subagent_events_session" },
    { name: "brain_subagents_session_gen" },
  ]);
}

test("a list has every worker at work, and the latest of the others", () => {
  using ctx = withSession();
  const store = ctx.ledger.subagents;
  const start = (agentId: string, threadGeneration = 1) => {
    store.create({
      agentId,
      voiceSessionId: ctx.sessionId,
      threadGeneration,
      agentType: "general",
      taskName: agentId,
      plugins: [],
      model: { instanceId: "fireworks", model: "fixture", options: [] },
    });
    store.updateStatus(agentId, "running");
  };
  const atWork = Array.from({ length: 8 }, (_, i) => `at-work-${i}`);
  for (const agentId of atWork) start(agentId);
  start("of-another-thread", 2);
  const done = Array.from({ length: 31 }, (_, i) => `done-${i}`);
  for (const agentId of done) {
    start(agentId);
    store.updateStatus(agentId, "completed");
  }
  // In one millisecond all have the same time, and then nothing says which is the latest.
  const database = ctx.ledger.database;
  for (const [i, agentId] of [...atWork, ...done].entries())
    database.run("UPDATE brain_subagents SET updated_at = ? WHERE agent_id = ?", [
      new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      agentId,
    ]);

  const listed = store.listForSession(ctx.sessionId, { threadGeneration: 1 });
  expect(listed.map(({ agentId }) => agentId)).toEqual([
    ...done.slice(1).toReversed(),
    ...atWork.toReversed(),
  ]);
});

test("a populated schema 59 ledger upgrades on first use without losing a row or cascading", () => {
  using ctx = withSession();
  seedSchema59(ctx.ledger.database, ctx.sessionId);
  const before = snapshot(ctx.ledger.database);
  expect(before.entries).toHaveLength(6);
  ctx.ledger.close();

  // The ledger is already at its schema version, so only the store's own check can upgrade it.
  const reopened = new Ledger(ctx.path);
  try {
    expect(reopened.subagents.get("ag_idle")).toMatchObject({
      status: "idle",
      plugins: ["media-mcp"],
    });
    expectUpgraded(reopened.database);
    expect(snapshot(reopened.database)).toEqual(before);
    expect(reopened.subagents.getScratchpad("ag_idle")).toEqual({});

    // The AUTOINCREMENT high-water mark survives, so a new event never reuses an old seq.
    reopened.subagents.appendEvent("ag_idle", ctx.sessionId, "input", {});
    expect(reopened.subagents.listEvents("ag_idle").at(-1)?.seq).toBe(10);

    // Child rows still belong to their parent and still cascade from it.
    reopened.database.run("DELETE FROM brain_subagents WHERE agent_id = 'ag_done'");
    expect(reopened.subagents.transcripts.load("subagent:ag_done")).toEqual([]);
    expect(reopened.subagents.transcripts.load("subagent:ag_idle")).toHaveLength(2);
  } finally {
    reopened.close();
  }
});

test("the schema 60 migration step keeps child rows inside a transaction with foreign keys on", () => {
  using ctx = withSession();
  const database = ctx.ledger.database;
  seedSchema59(database, ctx.sessionId);
  const before = snapshot(database);
  // Ledger migration steps run inside a transaction, where PRAGMA foreign_keys can't be changed.
  database.transaction(() => {
    migrateBrainSubagents(database);
    migrateBrainSubagents(database);
  })();
  expectUpgraded(database);
  expect(snapshot(database)).toEqual(before);
});

test("the startup sweep interrupts only running subagents and records why", () => {
  using ctx = withSession();
  const store = ctx.ledger.subagents;
  for (const agentId of ["ag_run", "ag_idle", "ag_done", "ag_closed"])
    store.create({
      agentId,
      voiceSessionId: ctx.sessionId,
      threadGeneration: 1,
      agentType: "general",
      taskName: agentId,
      plugins: [],
      model: MODEL,
    });
  store.updateStatus("ag_run", "running");
  store.updateStatus("ag_done", "completed", { summary: "Done." });
  store.updateStatus("ag_closed", "closed");

  const now = "2026-12-17T00:00:00.000Z";
  expect(sweepInterruptedOnStartup(store, now)).toBe(1);
  expect(store.abandonUnsettled(now)).toBe(0);
  expect(store.get("ag_run")).toMatchObject({
    status: "interrupted",
    lastError: "Daemon restarted while subagent was running.",
    updatedAt: now,
  });
  expect(store.get("ag_idle")?.status).toBe("idle");
  expect(store.get("ag_done")).toMatchObject({ status: "completed", summary: "Done." });
  expect(store.get("ag_closed")?.status).toBe("closed");
  expect(store.listEvents("ag_run").map((e) => [e.eventType, e.detail])).toEqual([
    ["interrupted", { reason: "daemon_restart" }],
  ]);
  expect(store.listEvents("ag_idle")).toEqual([]);
});

const card = (id: string, state: WorkerCard["state"]): WorkerCard => ({
  id,
  plugin: "messenger",
  tool: "send",
  sendsMessage: true,
  to: "Nora",
  at: "2026-12-17T00:00:00.000Z",
  state,
});

test("the startup sweep leaves no approved call under way, whatever became of its worker", () => {
  using ctx = withSession();
  const store = ctx.ledger.subagents;
  for (const agentId of ["ag_run", "ag_cancelled"]) {
    store.create({
      agentId,
      voiceSessionId: ctx.sessionId,
      threadGeneration: 1,
      agentType: "plugin",
      taskName: agentId,
      plugins: ["messenger"],
      model: MODEL,
    });
    for (const noted of [
      card("sent", "approved"),
      card("declined", "declined"),
      card("open", "approved"),
      card("sent", "done"),
    ])
      store.noteOwnerCard(agentId, ctx.sessionId, noted);
  }
  store.updateStatus("ag_run", "running");
  store.updateStatus("ag_cancelled", "cancelled");

  store.abandonUnsettled();
  store.abandonUnsettled();
  for (const agentId of ["ag_run", "ag_cancelled"]) {
    const cards = store.listEvents(agentId).filter(({ eventType }) => eventType === "owner_card");
    expect(cards.slice(4).map(({ detail }) => detail)).toEqual([card("open", "unknown")]);
  }
});

test("only cards that were taken away unanswered make it certain that nothing went out on them", () => {
  using ctx = withSession();
  const store = ctx.ledger.subagents;
  store.create({
    agentId: "ag_cards",
    voiceSessionId: ctx.sessionId,
    threadGeneration: 1,
    agentType: "plugin",
    taskName: "Write to Nora",
    plugins: ["messenger"],
    model: MODEL,
  });
  const about = { plugin: "messenger", tool: "send_message", sendsMessage: true };
  const at = "2030-01-01T10:00:00.000Z";
  for (const [id, state] of [
    ["taken", "withdrawn"],
    ["sent", "done"],
  ] as const)
    store.noteOwnerCard("ag_cards", ctx.sessionId, { ...about, id, at, state });
  const isCertain = (ids: string[]) =>
    store.noteReplaced("ag_cards", ctx.sessionId, ids, "task-next");
  expect(isCertain(["taken"])).toBe(true);
  expect(isCertain(["taken", "sent"])).toBe(false);
  expect(isCertain([])).toBe(false);
});

test("a scratchpad persists, refuses oversize writes whole, and never keeps a secret", () => {
  using ctx = withSession();
  const store = ctx.ledger.subagents;
  store.create({
    agentId: "ag_pad",
    voiceSessionId: ctx.sessionId,
    threadGeneration: 1,
    agentType: "plugin",
    taskName: "Paginate",
    plugins: [],
    model: MODEL,
  });
  const secret = "w1c-fixture-secret-value-0123456789";
  const previous = process.env.W1C_FIXTURE_API_KEY;
  process.env.W1C_FIXTURE_API_KEY = secret;
  try {
    const kept = store.setScratchpad("ag_pad", {
      nextPageToken: "cursor-2",
      page: { items: [1, 2, 3], note: `leaked ${secret}` },
      header: "Authorization: Bearer abcdefghijklmnop",
    });
    const expected = {
      nextPageToken: "cursor-2",
      page: { items: [1, 2, 3], note: "leaked [redacted]" },
      header: "Authorization: [redacted]",
    };
    expect(kept).toEqual(expected);
    expect(store.getScratchpad("ag_pad")).toEqual(expected);
    const raw = ctx.ledger.database
      .query<{ scratchpad_json: string }, []>("SELECT scratchpad_json FROM brain_subagents")
      .get()!.scratchpad_json;
    expect(raw).not.toContain(secret);

    expect(() =>
      store.setScratchpad("ag_pad", { big: "x".repeat(MAX_SUBAGENT_SCRATCHPAD_BYTES) }),
    ).toThrow(/limit is 262144 bytes/);
    expect(store.getScratchpad("ag_pad")).toEqual(expected);
    expect(() => store.setScratchpad("ag_missing", {})).toThrow(/does not exist/);
    expect(store.getScratchpad("ag_missing")).toEqual({});
  } finally {
    if (previous === undefined) delete process.env.W1C_FIXTURE_API_KEY;
    else process.env.W1C_FIXTURE_API_KEY = previous;
  }
});
