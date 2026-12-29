import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openHistory } from "./history.ts";

/** Disposable SQLite ledgers with the subset of ledger tables the learning review reads, and workspaces. */
export const directories: string[] = [];
export const databases: Database[] = [];

export function cleanup() {
  for (const db of databases.splice(0)) db.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
}

/** With a rollback journal a writer can still keep everyone from reading the ledger. */
export function fixture(journal: "WAL" | "DELETE" = "WAL") {
  const base = mkdtempSync(join(tmpdir(), "overseer-learn-"));
  directories.push(base);
  const file = join(base, "ledger.sqlite");
  const ledger = new Database(file, { create: true });
  databases.push(ledger);
  ledger.exec(`PRAGMA journal_mode = ${journal}`);
  ledger.exec(`
    CREATE TABLE operator_thread_bindings(voice_session_id, opencode_session_id, directory, context_start_sequence, status, agent, thread_generation INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE session_events(event_id, session_id, event_type, created_at, sequence, command_id, envelope_json, history_generation INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE task_dispatches(command_id, session_id, task_id, instruction, transcript_tail_json);
    CREATE TABLE delegation_steers(session_id, task_id, state, instruction);
    CREATE TABLE command_receipts(command_id, command_type, envelope_json, history_generation INTEGER NOT NULL DEFAULT 1, content_erased_at TEXT);
    CREATE TABLE deletion_operation_sessions(session_id);
    INSERT INTO operator_thread_bindings(voice_session_id, opencode_session_id, directory, context_start_sequence, status, agent) VALUES ('session','thread','project',0,'active','t3');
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
      .query(
        "INSERT INTO command_receipts(command_id, command_type, envelope_json) VALUES (?, 'TaskSteer', ?)",
      )
      .run(command, JSON.stringify({ source: "desktop", ingestionPolicy: "eligible" }));
    ledger
      .query(
        "INSERT INTO session_events(event_id, session_id, event_type, created_at, sequence, command_id, envelope_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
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

export function recordStep(
  ledger: Database,
  sequence: number,
  eventId: string,
  payload: Record<string, unknown>,
  options: { command?: string; type?: string; policy?: string } = {},
) {
  const command = options.command ?? "command-9";
  ledger
    .query(
      "INSERT INTO session_events(event_id, session_id, event_type, created_at, sequence, command_id, envelope_json) VALUES (?, 'session', ?, ?, ?, ?, ?)",
    )
    .run(
      eventId,
      options.type ?? "TaskProgress",
      new Date().toISOString(),
      sequence,
      command,
      JSON.stringify({
        source: "operator",
        ingestionPolicy: options.policy ?? "eligible",
        taskId: command,
        payload: { message: "step", ...payload },
      }),
    );
}

export const learnedSkill = (step: string) =>
  `---\nname: retry-playback\ndescription: Use when playback fails.\nmetadata:\n  author: kate-learning\n---\n\n1. ${step}\n`;

export function project() {
  const workspace = mkdtempSync(join(tmpdir(), "overseer-learn-project-"));
  directories.push(workspace);
  return workspace;
}
