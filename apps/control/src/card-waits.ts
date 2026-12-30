import type { Database } from "bun:sqlite";
import { PURCHASE_CARD_TOOL } from "@overseer/protocol";
import { tableExists } from "./main-conversation.ts";
import { type CardClosed, ownWorker } from "./open-cards.ts";
import type { OwnCards } from "./plugin-approvals.ts";
import { ORDER_AGAIN } from "./purchase-order.ts";

/*
 * A request that waits with `wait_agent` for the owner's answer to a helper's card has more to do
 * once that is there, and so has one that asks on a card itself. The answer can take longer than its
 * run, which a restart ends as well. So the wait is kept here, and the request goes on in its thread
 * when the card is settled.
 */

/**
 * `waiting`: its run waits, or was told that the card stays. `parked`: the run is over, and the
 * request waits in the queue. `over`: the run goes on without it.
 */
type WaitState = "waiting" | "parked" | "over";
export type CardWait = {
  state: WaitState;
  /** The helpers, `ownWorker` for cards of the request itself, and maybe `UNASKED`. */
  agentIds: readonly string[];
  /** The prompt that last brought the request back, if nothing else has since. */
  prompt: string | undefined;
};

/**
 * Beside the helpers of a wait: Overseer went on by itself, and the owner had said nothing since. A
 * request that comes back goes on like that, unless they have added something.
 */
export const UNASKED = "unasked";

// A release that knows only helper waits must never ask a helper for a request's own answer.
const tables = ["card_waits", "own_card_waits"] as const;
export const allCardWaits = "(SELECT * FROM card_waits UNION ALL SELECT * FROM own_card_waits)";
const tableFor = (commandId: string, agentIds: readonly string[]) =>
  agentIds.includes(ownWorker(commandId)) || agentIds.includes(UNASKED)
    ? "own_card_waits"
    : "card_waits";

/** The completed action in parkCardWait keeps earlier releases from sending a request twice. */
export function createCardWaits(database: Database): void {
  for (const table of tables)
    database.exec(`
      CREATE TABLE IF NOT EXISTS ${table} (
        command_id TEXT PRIMARY KEY REFERENCES command_receipts(command_id) ON DELETE CASCADE,
        voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        agents TEXT NOT NULL,
        state TEXT NOT NULL,
        prompt TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS ${table}_session ON ${table} (voice_session_id);
    `);
}

export function cardWaitOf(database: Database, commandId: string): CardWait | undefined {
  const row = database
    .query<{ agents: string; state: WaitState; prompt: string | null }, [string]>(
      `SELECT agents, state, prompt FROM ${allCardWaits} WHERE command_id = ?`,
    )
    .get(commandId);
  return row
    ? {
        state: row.state,
        agentIds: JSON.parse(row.agents) as string[],
        prompt: row.prompt ?? undefined,
      }
    : undefined;
}

/** Whether a request waits in the queue for the owner's answer to a card. Safe before the table exists. */
export const waitsOnCard = (database: Database, commandId: string) =>
  tables.some(
    (table) =>
      tableExists(database, table) &&
      database
        .query(`SELECT 1 FROM ${table} WHERE command_id = ? AND state = 'parked'`)
        .get(commandId) !== null,
  );

/** The tasks that wait in the queue for the owner's answers to cards, of one session or of all. */
export const tasksOnCards = (database: Database, sessionId?: string): string[] =>
  database
    .query<{ task_id: string }, [string | null]>(`
      SELECT task.task_id FROM ${allCardWaits} wait JOIN task_dispatches task USING (command_id)
      WHERE wait.state = 'parked' AND task.state = 'queued'
        AND wait.voice_session_id = ifnull(?, wait.voice_session_id)
    `)
    .all(sessionId ?? null)
    .map((row) => row.task_id);

export function beginCardWait(
  database: Database,
  { commandId, sessionId }: { commandId: string; sessionId: string },
  agentIds: readonly string[],
): void {
  // Helpers may join or leave a wait. Carry the in-flight prompt across that change, even
  // when this is the first card of the request itself.
  const table = tableFor(commandId, agentIds);
  database
    .transaction(() => {
      const other = table === "card_waits" ? "own_card_waits" : "card_waits";
      const previous = database
        .query<{ prompt: string | null }, [string]>(
          `DELETE FROM ${other} WHERE command_id = ? RETURNING prompt`,
        )
        .get(commandId);
      database
        .query(`
          INSERT INTO ${table} (command_id, voice_session_id, agents, state, prompt)
          VALUES (?, ?, ?, 'waiting', ?)
          ON CONFLICT (command_id) DO UPDATE SET agents = excluded.agents, state = 'waiting'
        `)
        .run(commandId, sessionId, JSON.stringify(agentIds), previous?.prompt ?? null);
    })
    .immediate();
}

/** The owner has said something, so what the request does from here on is no longer unasked. */
export function noteOwnerSpoke(database: Database, commandId: string): void {
  const wait = cardWaitOf(database, commandId);
  if (!wait?.agentIds.includes(UNASKED)) return;
  database
    .query("UPDATE own_card_waits SET agents = ? WHERE command_id = ?")
    .run(JSON.stringify(wait.agentIds.filter((id) => id !== UNASKED)), commandId);
}

/** The run has what it waited for, or was given something else to go by. */
export function endCardWait(database: Database, commandId: string): void {
  for (const table of tables)
    database
      .query(`UPDATE ${table} SET state = 'over' WHERE command_id = ? AND state = 'waiting'`)
      .run(commandId);
}

/** Beside the move of the request into the queue. */
export function parkCardWait(database: Database, commandId: string): void {
  const now = new Date().toISOString();
  for (const table of tables)
    database
      .query(`UPDATE ${table} SET state = 'parked', prompt = NULL WHERE command_id = ?`)
      .run(commandId);
  database
    .query(`
      INSERT OR IGNORE INTO operator_actions (command_id, session_id, task_id, kind, state, created_at,
        updated_at, completed_at)
      SELECT command_id, session_id, task_id, 'question_reply', 'completed', ?1, ?1, ?1
      FROM task_dispatches WHERE command_id = ?2
    `)
    .run(now, commandId);
}

/**
 * Beside the claim of the request. Returns the ID of the prompt that it comes back with, as the
 * operator has a receipt for the request itself. Each one is new, or the operator would take it for
 * the last.
 */
export function resumeCardWait(database: Database, commandId: string): string | undefined {
  if (cardWaitOf(database, commandId)?.state !== "parked") return;
  const prompt = `resumed:${crypto.randomUUID()}`;
  for (const table of tables)
    database
      .query(`UPDATE ${table} SET state = 'over', prompt = ? WHERE command_id = ?`)
      .run(prompt, commandId);
  database.query("DELETE FROM operator_actions WHERE command_id = ?").run(commandId);
  return prompt;
}

/** The question decides when to come back. Its answer must carry any cards of the request too. */
export function waitWithQuestion(database: Database, commandId: string): void {
  const wait = cardWaitOf(database, commandId);
  if (wait?.state === "waiting" && wait.agentIds.includes(ownWorker(commandId)))
    database.query("UPDATE own_card_waits SET prompt = NULL WHERE command_id = ?").run(commandId);
  else forgetCardWait(database, commandId);
}

/** The request is over, or goes on with something else. */
export function forgetCardWait(database: Database, commandId: string): void {
  const wait = cardWaitOf(database, commandId);
  if (!wait) return;
  if (wait.state === "parked")
    database.query("DELETE FROM operator_actions WHERE command_id = ?").run(commandId);
  for (const table of tables)
    database.query(`DELETE FROM ${table} WHERE command_id = ?`).run(commandId);
}

export function purgeCardWaits(database: Database, sessionId: string): void {
  for (const table of tables)
    database.query(`DELETE FROM ${table} WHERE voice_session_id = ?`).run(sessionId);
}

/** Why a card of the request's own closed without a yes that it can act on, for the request. */
const OWN_CLOSED: Record<CardClosed, string> = {
  declined: "the owner declined it, and that stands until they ask for it again",
  withdrawn: "it was closed because the owner had said something more or the request had changed",
  replaced: "a newer card asks for the same",
  sent: "exactly this was done another way meanwhile",
  changed: "what would have been done was not what they had approved",
  account: "it could not be made with what they had approved any more",
  unrepeatable: "it could not be kept open",
  file: "a file that it needs is not there any more",
  unused: "they approved it, and the call was not made",
};

/** Closed cards as a request that put them up itself is told of them. Nothing was done on them. */
const closedCards = (closed: OwnCards["closed"]) =>
  closed.map(({ approvalId, tool, because }) => `${tool} (${approvalId}): ${OWN_CLOSED[because]}`);

/** Beside what the owner adds to a request that waits with cards of its own. */
export const ownCardsWithdrawn = ({ closed }: OwnCards) =>
  `Cards of this request are closed, and nothing was done on them: ${closedCards(closed).join("; ")}. Go by what the owner says now.`;

const listed = (calls: OwnCards["approved"]) =>
  calls.map(({ tool, args }) => `${tool} ${JSON.stringify(args)}`).join("; ");

/** What a request reads that asked on cards itself. No person wrote it. */
export const ownResumedPrompt = (
  request: string,
  { approved, closed }: OwnCards,
  /** Helpers whose cards are settled as well. */
  settled: readonly string[],
  { hasAdded, waitsOn }: { hasAdded: boolean; waitsOn: boolean },
) => {
  const orders = approved.filter(({ tool }) => tool === PURCHASE_CARD_TOOL);
  const calls = approved.filter(({ tool }) => tool !== PURCHASE_CARD_TOOL);
  return [
    `${hasAdded ? "The owner has added something to a request of theirs that waited for their answer to a card" : "A card that this request waited for is answered or closed"}. No person wrote this message.`,
    calls.length &&
      `The owner approved ${calls.length === 1 ? "this call. Make it" : "these calls. Make each"} once now, with exactly these arguments, and it runs on that approval: ${listed(calls)}.`,
    orders.length &&
      `The owner approved ${orders.length === 1 ? "this order" : "these orders, each"} for one click, which has not been made: ${listed(orders)}. ${ORDER_AGAIN}`,
    closed.length && `Closed, with nothing done: ${closedCards(closed).join("; ")}.`,
    settled.length &&
      `wait_agent on ${settled.join(", ")} returns at once what came of the card of that worker.`,
    waitsOn &&
      "Another card of this request is still open. You are called back again once that is answered.",
    hasAdded && "Read what they added beside this, and go by that.",
    `Then go on with what is left of the request that it was part of: ${JSON.stringify(request)}. Do nothing again that is done already. Your reply to this is what the owner reads as the result of the request.`,
  ]
    .filter(Boolean)
    .join(" ");
};

/** What the request reads when it comes back. No person wrote it. */
export const resumedPrompt = (request: string, agentIds: readonly string[], isSettled: boolean) =>
  `${
    isSettled
      ? "The card that you waited for is settled. No person wrote this message, and what came of the card is not in it"
      : "The owner has added something to a request of theirs that waits for their answer to a card. The card is still open. How it stands is not in this message"
  }: wait_agent on ${agentIds.join(", ")} returns that at once. ${
    isSettled
      ? "Then go on with what is left of the request that it was part of"
      : "Read what they added beside this, and go by that with the request"
  }: ${JSON.stringify(request)}. Do nothing again that is done already. Your reply to this is what the owner reads as the result of the request.`;
