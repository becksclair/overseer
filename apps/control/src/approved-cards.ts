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
        told_on_call TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS approved_cards_session ON approved_cards (voice_session_id);
    `);
    const has = database.query("SELECT 1 FROM pragma_table_info('approved_cards') WHERE name = ?");
    if (!has.get("addresses")) database.run("ALTER TABLE approved_cards ADD COLUMN addresses TEXT");
    if (!has.get("is_asked"))
      database.run("ALTER TABLE approved_cards ADD COLUMN is_asked INTEGER NOT NULL DEFAULT 0");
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
   * Whether the owner has approved a card of this helper and had wanted, at any time, to see what it
   * sends first. What came of that yes does not matter, nor since when: it is written with the yes.
   */
  showsNext(agentId: string): boolean {
    return (
      this.database
        .query(`
          SELECT 1 FROM brain_subagent_events
          WHERE agent_id = ?1 AND event_type IN ('spawn', 'input') AND detail_json ->> 'seesFirst'
            AND (
              EXISTS (SELECT 1 FROM open_cards WHERE agent_id = ?1 AND state = 'approved')
              OR EXISTS (
                SELECT 1 FROM brain_subagent_events noted
                  JOIN approved_cards card ON card.approval_id = noted.detail_json ->> 'id'
                WHERE noted.agent_id = ?1 AND noted.event_type = 'owner_card' AND NOT card.is_asked
              )
            )
          LIMIT 1
        `)
        .get(agentId) !== null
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
