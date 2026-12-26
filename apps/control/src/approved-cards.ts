import type { Database } from "bun:sqlite";
import type { OwnerCard } from "./plugin-approvals.ts";
import { tableExists } from "./main-conversation.ts";

type Work = { sessionId: string; threadGeneration: number; taskId: string };

/** Names the work of one task in one conversation. */
export const workKey = ({ sessionId, threadGeneration, taskId }: Work) =>
  JSON.stringify([sessionId, threadGeneration, taskId]);

/** Work that ended before the operator had read all of it. */
export type CutOffWork = Work & {
  /** From when on it may not have read what the work did, in milliseconds. */
  since: number;
  /**
   * A new message ended Overseer's own check of a reply, somebody cancelled the work, or the daemon
   * stopped in it and the thread goes on with it.
   */
  cause: "check" | "cancel" | "stop";
  at: string;
  /** What a check had called. */
  checkCalls: readonly { name: string; hasEnded: boolean }[];
};

type CardRow = {
  approval_id: string;
  voice_session_id: string;
  thread_generation: number;
  task_id: string;
  plugin: string;
  tool: string;
  sends_message: number;
  recipient: string | null;
  approved_at: number;
  state: OwnerCard["state"];
  since: number;
  matches: string;
  is_own_tool: number;
  is_untracked: number;
  told: string | null;
};

type WorkRow = {
  voice_session_id: string;
  thread_generation: number;
  task_id: string;
  since: number;
  cause: CutOffWork["cause"];
  at: string;
  check_calls: string;
};

/** The conversations that a Reset has not left behind. */
const IS_CURRENT = (table: string) => `EXISTS (SELECT 1 FROM operator_thread_bindings b
  WHERE b.voice_session_id = ${table}.voice_session_id
    AND b.thread_generation = ${table}.thread_generation AND b.status = 'active')`;

/** Forgets the approvals of a session at a Reset. Safe before the tables exist. */
export function purgeApprovedCards(database: Database, sessionId: string): void {
  for (const table of ["approved_cards", "cut_off_work"])
    if (tableExists(database, table))
      database.query(`DELETE FROM ${table} WHERE voice_session_id = ?`).run(sessionId);
}

/**
 * The cards that the owner approved, and the work that was cut off, so that a restart of the daemon
 * loses neither. Of what was approved it keeps no words, only fingerprints that recognize the same
 * thing in a later card. The tables are created here, without a new ledger schema version, so an
 * earlier build can still open the ledger, and they go with their session.
 */
export class ApprovedCardStore {
  constructor(private readonly database: Database) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS approved_cards (
        approval_id TEXT PRIMARY KEY,
        voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        thread_generation INTEGER NOT NULL,
        task_id TEXT NOT NULL,
        plugin TEXT NOT NULL,
        tool TEXT NOT NULL,
        sends_message INTEGER NOT NULL,
        recipient TEXT,
        approved_at INTEGER NOT NULL,
        state TEXT NOT NULL,
        since INTEGER NOT NULL,
        matches TEXT NOT NULL,
        is_own_tool INTEGER NOT NULL,
        is_untracked INTEGER NOT NULL,
        told TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS approved_cards_session ON approved_cards (voice_session_id);
      CREATE TABLE IF NOT EXISTS cut_off_work (
        voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        thread_generation INTEGER NOT NULL,
        task_id TEXT NOT NULL,
        since INTEGER NOT NULL,
        cause TEXT NOT NULL,
        at TEXT NOT NULL,
        check_calls TEXT NOT NULL,
        PRIMARY KEY (voice_session_id, thread_generation, task_id)
      ) STRICT;
    `);
  }

  /**
   * What an earlier process left. A call that was under way when it ended can have gone through or
   * not, and nobody is left to hear of it.
   */
  restore(now: number): { cards: OwnerCard[]; cutOff: CutOffWork[] } {
    const { database } = this;
    return database
      .transaction(() => {
        for (const table of ["approved_cards", "cut_off_work"])
          database.run(`DELETE FROM ${table} WHERE NOT ${IS_CURRENT(table)}`);
        database.run(
          `UPDATE approved_cards SET state = 'unknown', since = ?
           WHERE state = 'approved' AND is_untracked = 0`,
          [now],
        );
        return {
          cards: database
            .query<CardRow, []>("SELECT * FROM approved_cards ORDER BY approved_at, rowid")
            .all()
            .map(toCard),
          cutOff: database
            .query<WorkRow, []>("SELECT * FROM cut_off_work ORDER BY at, rowid")
            .all()
            .map(toWork),
        };
      })
      .immediate();
  }

  add(card: OwnerCard): void {
    this.database
      .query(`
        INSERT INTO approved_cards (
          approval_id, voice_session_id, thread_generation, task_id, plugin, tool, sends_message,
          recipient, approved_at, state, since, matches, is_own_tool, is_untracked, told
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        card.approvalId,
        card.sessionId,
        card.threadGeneration,
        card.taskId,
        card.plugin,
        card.tool,
        Number(card.sendsMessage),
        card.to ?? null,
        card.at,
        card.state,
        card.since,
        JSON.stringify(card.matches),
        Number(card.isOwnTool ?? false),
        Number(card.isUntracked ?? false),
        toldJson(card),
      );
  }

  /** Does nothing for a card that a Reset or a deletion has taken since. */
  update(card: OwnerCard): void {
    this.database
      .query("UPDATE approved_cards SET state = ?, since = ?, told = ? WHERE approval_id = ?")
      .run(card.state, card.since, toldJson(card), card.approvalId);
  }

  saveCutOff({ sessionId, threadGeneration, taskId, ...work }: CutOffWork): void {
    this.database
      .query(`
        INSERT OR REPLACE INTO cut_off_work (
          voice_session_id, thread_generation, task_id, since, cause, at, check_calls
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        sessionId,
        threadGeneration,
        taskId,
        work.since,
        work.cause,
        work.at,
        JSON.stringify(work.checkCalls),
      );
  }

  /** Whether the conversation goes on, instead of a new one after a Reset. */
  isCurrent({ sessionId, threadGeneration }: Work): boolean {
    return (
      this.database
        .query(
          `SELECT 1 FROM operator_thread_bindings
           WHERE voice_session_id = ? AND thread_generation = ? AND status = 'active'`,
        )
        .get(sessionId, threadGeneration) !== null
    );
  }
}

const toldJson = ({ told }: OwnerCard) => (told ? JSON.stringify(told) : null);

const toCard = (row: CardRow): OwnerCard => ({
  approvalId: row.approval_id,
  sessionId: row.voice_session_id,
  threadGeneration: row.thread_generation,
  taskId: row.task_id,
  plugin: row.plugin,
  tool: row.tool,
  sendsMessage: row.sends_message === 1,
  ...(row.recipient !== null && { to: row.recipient }),
  at: row.approved_at,
  state: row.state,
  since: row.since,
  matches: JSON.parse(row.matches) as string[],
  ...(row.is_own_tool === 1 && { isOwnTool: true }),
  ...(row.is_untracked === 1 && { isUntracked: true }),
  ...(row.told !== null && { told: JSON.parse(row.told) as NonNullable<OwnerCard["told"]> }),
});

const toWork = (row: WorkRow): CutOffWork => ({
  sessionId: row.voice_session_id,
  threadGeneration: row.thread_generation,
  taskId: row.task_id,
  since: row.since,
  cause: row.cause,
  at: row.at,
  checkCalls: JSON.parse(row.check_calls) as CutOffWork["checkCalls"],
});
