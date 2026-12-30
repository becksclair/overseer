import type { Database } from "bun:sqlite";
import { PURCHASE_CARD_TOOL } from "@overseer/protocol";
import { inOneTransaction } from "./leg-reads.ts";
import type { OwnerCard } from "./plugin-approvals.ts";
import { noteWork } from "./requests.ts";
import { tableExists } from "./main-conversation.ts";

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
  addresses: string | null;
  is_own_tool: number;
  is_untracked: number;
  is_asked: number;
  cut_off: OwnerCard["cutOff"] | null;
  told: string | null;
  told_on_call: string | null;
};

/** Forgets the approvals of a session at a Reset. Safe before the tables exist. */
export function purgeApprovedCards(database: Database, sessionId: string): void {
  if (tableExists(database, "approved_cards"))
    database.query("DELETE FROM approved_cards WHERE voice_session_id = ?").run(sessionId);
}

/** What says which helper is still at work on what the owner approved. */
const WORK_TABLES = ["brain_subagents", "brain_worker_runs"];

/**
 * Notes that a message of the owner has come in, in the transaction that takes it, and marks what
 * they had approved and was settled by then: what came of it is known, and the helper's turn for
 * that request is over. Whatever a message leads to rests on how things stood when it came, however
 * late it is passed on.
 *
 * It counts from an earlier message if it sends that again, or if the ones before it in this thread
 * did not come to an end, since what it leads to can rest on those as well.
 */
export function noteOwnerWords(
  database: Database,
  words: { sessionId: string; taskId: string; lane: string; repeats?: string | undefined },
): void {
  if (!tableExists(database, "owner_words")) return;
  const { sessionId, taskId, lane, repeats = null } = words;
  const noted = database
    .query<{ seq: number }, [string, string]>(`
      INSERT INTO owner_words (task_id, voice_session_id) VALUES (?, ?)
      ON CONFLICT DO NOTHING RETURNING seq
    `)
    .get(taskId, sessionId);
  if (!noted) return;
  database
    .query(`
      WITH before AS NOT MATERIALIZED (
        SELECT words.seq, words.counts_from, asked.state FROM owner_words words
          JOIN task_dispatches asked
            ON asked.task_id = words.task_id AND asked.session_id = words.voice_session_id
        WHERE words.voice_session_id = ?2 AND asked.lane = ?3 AND words.seq < ?1
      )
      UPDATE owner_words SET counts_from = MIN(?1,
        COALESCE((SELECT MIN(counts_from) FROM before
          WHERE seq > COALESCE((SELECT seq FROM before WHERE state = 'completed' ORDER BY seq DESC LIMIT 1), 0)), ?1),
        COALESCE((SELECT counts_from FROM owner_words WHERE task_id = ?4), ?1))
      WHERE seq = ?1
    `)
    .run(noted.seq, sessionId, lane, repeats);
  if (!WORK_TABLES.every((table) => tableExists(database, table))) return;
  database
    .query(`
      UPDATE approved_cards SET settled_by = ?
      WHERE settled_by IS NULL AND state IN ('done', 'refused', 'not_run') AND NOT EXISTS (
        SELECT 1 FROM brain_subagents helper
          JOIN brain_subagent_events noted USING (agent_id)
          LEFT JOIN brain_worker_runs run
            ON run.agent_id = helper.agent_id AND run.state = 'running'
        WHERE helper.status = 'running' AND noted.event_type = 'owner_card'
          AND noted.detail_json ->> 'id' = approved_cards.approval_id
          AND (run.task_id IS NULL OR run.task_id = approved_cards.task_id)
      )
    `)
    .run(noted.seq);
}

/** What the owner approved in a task for a tool of Overseer's own, oldest first. */
export function ownCardsOf(database: Database, sessionId: string, taskId: string): OwnerCard[] {
  if (!tableExists(database, "approved_cards")) return [];
  return database
    .query<CardRow, [string, string]>(`
      SELECT card.* FROM approved_cards card JOIN operator_thread_bindings b
        ON b.voice_session_id = card.voice_session_id
          AND b.thread_generation = card.thread_generation AND b.status = 'active'
      WHERE card.voice_session_id = ? AND card.task_id = ? AND card.is_own_tool = 1
      ORDER BY card.approved_at, card.rowid
    `)
    .all(sessionId, taskId)
    .map(toCard);
}

/**
 * The cards that the owner approved, and the messages that went without one because they had asked for
 * exactly them, so that a restart of the daemon does not lose them. Of what was
 * approved it keeps whom a message is for in the clear, and otherwise only fingerprints that
 * recognize the same thing in a later card. They are plain SHA-256, so whoever can read the ledger
 * can confirm a guess at something short. The table is created here, without a new ledger schema
 * version, so an earlier build can still open the ledger, and it goes with its session.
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
        addresses TEXT,
        is_own_tool INTEGER NOT NULL,
        is_untracked INTEGER NOT NULL,
        is_asked INTEGER NOT NULL DEFAULT 0,
        cut_off TEXT,
        told TEXT,
        told_on_call TEXT,
        -- The first message of the owner that came once this was settled.
        settled_by INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS approved_cards_session ON approved_cards (voice_session_id);
      CREATE TABLE IF NOT EXISTS owner_words (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL UNIQUE,
        voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        -- The earliest message that what comes of this one can rest on.
        counts_from INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS owner_words_session ON owner_words (voice_session_id, seq);
    `);
    const has = database.query("SELECT 1 FROM pragma_table_info('approved_cards') WHERE name = ?");
    if (!has.get("addresses")) database.run("ALTER TABLE approved_cards ADD COLUMN addresses TEXT");
    if (!has.get("is_asked"))
      database.run("ALTER TABLE approved_cards ADD COLUMN is_asked INTEGER NOT NULL DEFAULT 0");
    if (!has.get("settled_by"))
      database.run("ALTER TABLE approved_cards ADD COLUMN settled_by INTEGER");
  }

  /**
   * What an earlier process left. A call that was under way when it ended can have gone through or
   * not, and nobody is left to hear of it.
   */
  restore(now: number): OwnerCard[] {
    const { database } = this;
    return database
      .transaction(() => {
        // A Reset has left these conversations behind.
        database.run(`
          DELETE FROM approved_cards WHERE NOT EXISTS (
            SELECT 1 FROM operator_thread_bindings b
            WHERE b.voice_session_id = approved_cards.voice_session_id
              AND b.thread_generation = approved_cards.thread_generation AND b.status = 'active')
        `);
        database.run(
          `UPDATE approved_cards SET state = 'unknown', since = ?
           WHERE state = 'approved' AND is_untracked = 0`,
          [now],
        );
        return database
          .query<CardRow, []>("SELECT * FROM approved_cards ORDER BY approved_at, rowid")
          .all()
          .map(toCard);
      })
      .immediate();
  }

  add(card: OwnerCard): void {
    inOneTransaction(this.database, () => {
      this.database
        .query(`
          INSERT INTO approved_cards (
            approval_id, voice_session_id, thread_generation, task_id, plugin, tool, sends_message,
            recipient, approved_at, state, since, matches, addresses, is_own_tool, is_untracked, is_asked,
            cut_off, told, told_on_call
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          card.addresses ? JSON.stringify(card.addresses) : null,
          Number(card.isOwnTool ?? false),
          Number(card.isUntracked ?? false),
          Number(card.isAsked ?? false),
          card.cutOff ?? null,
          toldJson(card),
          card.toldOnCall ? JSON.stringify(card.toldOnCall) : null,
        );
      noteWork(this.database, { kind: "card", id: card.approvalId });
    });
  }

  /**
   * Whether a call of this helper can be one that the owner approved, going out again, and they had
   * wanted, at any time, to see what it sends first. That is any call of the same tool of the same
   * plugin, whatever it says, as it can be the approved one in other words. An approval that was
   * settled before the message came that the call rests on is of no account any more. Without a
   * note of that message, every one counts.
   */
  showsNext({
    by,
    plugin,
    tool,
    taskId,
  }: {
    by: string;
    plugin: string;
    tool: string;
    taskId: string;
  }): boolean {
    return (
      this.database
        .query(`
          SELECT 1 FROM brain_subagent_events
          WHERE agent_id = ?1 AND event_type IN ('spawn', 'input') AND detail_json ->> 'seesFirst'
            AND (
              EXISTS (
                SELECT 1 FROM open_cards
                WHERE agent_id = ?1 AND state = 'approved'
                  AND shown ->> 'plugin' = ?2 AND shown ->> 'tool' = ?3
              )
              OR EXISTS (
                SELECT 1 FROM brain_subagent_events noted
                  JOIN approved_cards card ON card.approval_id = noted.detail_json ->> 'id'
                WHERE noted.agent_id = ?1 AND noted.event_type = 'owner_card' AND NOT card.is_asked
                  AND card.plugin = ?2 AND card.tool = ?3
                  AND NOT COALESCE(card.settled_by <=
                    (SELECT counts_from FROM owner_words WHERE task_id = ?4), 0)
              )
            )
          LIMIT 1
        `)
        .get(by, plugin, tool, taskId) !== null
    );
  }

  /** Does nothing for a card that a Reset or a deletion has taken since. */
  update(card: OwnerCard): void {
    this.database
      .query(`
        UPDATE approved_cards SET state = ?, since = ?, cut_off = ?, told = ?, told_on_call = ?
        WHERE approval_id = ?
      `)
      .run(
        card.state,
        card.since,
        card.cutOff ?? null,
        toldJson(card),
        card.toldOnCall ? JSON.stringify(card.toldOnCall) : null,
        card.approvalId,
      );
  }
}

const toldJson = ({ told }: OwnerCard) => (told ? JSON.stringify(told) : null);

/** Earlier builds kept only the last call, by its bare ID. */
const toldCalls = (saved: string): string[] =>
  saved.startsWith("[") ? (JSON.parse(saved) as string[]) : [saved];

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
  ...(row.addresses && { addresses: JSON.parse(row.addresses) as string[] }),
  ...(row.is_own_tool === 1 && { isOwnTool: true }),
  // A plugin can have a tool of this name too, and that one buys something itself.
  ...(row.is_own_tool === 1 && row.tool === PURCHASE_CARD_TOOL && { isPurchase: true }),
  ...(row.is_untracked === 1 && { isUntracked: true }),
  ...(row.is_asked === 1 && { isAsked: true }),
  ...(row.cut_off && { cutOff: row.cut_off }),
  ...(row.told_on_call !== null && { toldOnCall: toldCalls(row.told_on_call) }),
  ...(row.told !== null && { told: JSON.parse(row.told) as NonNullable<OwnerCard["told"]> }),
});
