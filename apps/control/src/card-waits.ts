import type { Database } from "bun:sqlite";
import { tableExists } from "./main-conversation.ts";

/*
 * A request that waits with `wait_agent` for the owner's answer to the card of a message has more to
 * do once that is there. The answer can take longer than its run, which a restart ends as well. So
 * the wait is kept here, and the request goes on in its thread when the card is settled.
 */

/**
 * `waiting`: its run waits, or was told that the card stays. `parked`: the run is over, and the
 * request waits in the queue. `over`: the run goes on without it.
 */
type WaitState = "waiting" | "parked" | "over";
export type CardWait = {
  state: WaitState;
  agentIds: readonly string[];
  /** The prompt that last brought the request back, if nothing else has since. */
  prompt: string | undefined;
};

/**
 * Created without a new ledger schema version, so an earlier build can still open the ledger. That
 * knows nothing of these rows and takes a parked request for one that was never sent. It must not
 * send it, as the thread has it already. So a parked request also has the row of an action with its
 * own ID, which makes such a build end it as not sent.
 */
export function createCardWaits(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS card_waits (
      command_id TEXT PRIMARY KEY REFERENCES command_receipts(command_id) ON DELETE CASCADE,
      voice_session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      agents TEXT NOT NULL,
      state TEXT NOT NULL,
      prompt TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS card_waits_session ON card_waits (voice_session_id);
  `);
}

export function cardWaitOf(database: Database, commandId: string): CardWait | undefined {
  const row = database
    .query<{ agents: string; state: WaitState; prompt: string | null }, [string]>(
      "SELECT agents, state, prompt FROM card_waits WHERE command_id = ?",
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
  tableExists(database, "card_waits") && cardWaitOf(database, commandId)?.state === "parked";

/** The tasks that wait in the queue for the owner's answers to cards, of one session or of all. */
export const tasksOnCards = (database: Database, sessionId?: string): string[] =>
  database
    .query<{ task_id: string }, [string | null]>(`
      SELECT task.task_id FROM card_waits wait JOIN task_dispatches task USING (command_id)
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
  database
    .query(`
      INSERT INTO card_waits (command_id, voice_session_id, agents, state) VALUES (?, ?, ?, 'waiting')
      ON CONFLICT (command_id) DO UPDATE SET agents = excluded.agents, state = 'waiting'
    `)
    .run(commandId, sessionId, JSON.stringify(agentIds));
}

/** The run has what it waited for, or was given something else to go by. */
export function endCardWait(database: Database, commandId: string): void {
  database
    .query("UPDATE card_waits SET state = 'over' WHERE command_id = ? AND state = 'waiting'")
    .run(commandId);
}

/** Beside the move of the request into the queue. */
export function parkCardWait(database: Database, commandId: string): void {
  const now = new Date().toISOString();
  database
    .query("UPDATE card_waits SET state = 'parked', prompt = NULL WHERE command_id = ?")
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
  database
    .query("UPDATE card_waits SET state = 'over', prompt = ? WHERE command_id = ?")
    .run(prompt, commandId);
  database.query("DELETE FROM operator_actions WHERE command_id = ?").run(commandId);
  return prompt;
}

/** The request is over, or goes on with something else. */
export function forgetCardWait(database: Database, commandId: string): void {
  const wait = cardWaitOf(database, commandId);
  if (!wait) return;
  if (wait.state === "parked")
    database.query("DELETE FROM operator_actions WHERE command_id = ?").run(commandId);
  database.query("DELETE FROM card_waits WHERE command_id = ?").run(commandId);
}

export function purgeCardWaits(database: Database, sessionId: string): void {
  database.query("DELETE FROM card_waits WHERE voice_session_id = ?").run(sessionId);
}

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
