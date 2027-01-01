import { PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS } from "@overseer/protocol";
import { fingerprint } from "./portable-mcp-target.ts";
import type { Ledger } from "./ledger.ts";
import { inOneTransaction } from "./leg-reads.ts";
import { seenByOthers } from "./objective-changes.ts";
import { messageWake, type EventWakes } from "./event-wakes.ts";
import { notifyWhatsApp, type WhatsAppUpdate } from "./whatsapp-awareness.ts";

type Delivery = { update: WhatsAppUpdate; priority: boolean; expires: number };
type Candidate = { id: string };
type Waiting = { delivery: Delivery; candidates: Candidate[] };
/** Where a message goes that no goal took. */
type Inbox = Pick<EventWakes, "offer"> | undefined;
export type RouteReply = (
  update: WhatsAppUpdate,
  goals: ReturnType<ObjectiveReplies["goals"]>,
) => Promise<readonly string[]>;

/** Only replies shared by several goals need a separate judgment. Keep the rest of that
 * chat in order behind the judgment, even if the second reply has a single addressee. */
export class ObjectiveReplies {
  #resume?: () => void;
  readonly #draining = new Map<string, Promise<void>>();
  constructor(
    private readonly ledger: Ledger,
    private readonly enabled: () => boolean,
  ) {
    ledger.database.exec(`CREATE TABLE IF NOT EXISTS objective_reply_queue(
      item_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, payload TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS replies_by_chat ON objective_reply_queue(chat_id);
    CREATE INDEX IF NOT EXISTS delivered_replies ON objective_receipts(receipt_id)`);
  }

  take(update: WhatsAppUpdate, priority: boolean, expires: number) {
    const { whatsappMessage: incoming, chatKey, key, time } = update;
    // Goals write from the owner's own account.
    if (!incoming || incoming.account || !chatKey || !this.enabled()) return false;
    const { database, objectives } = this.ledger;
    if (database.query("SELECT 1 FROM objective_receipts WHERE receipt_id=?").get(key)) return true;
    const candidates = database
      .query<Candidate, [string, number, string, string, number]>(
        `SELECT DISTINCT objective_id AS id FROM objective_messages
       WHERE chat_id=? AND state<>'failed' AND (?=0 OR (body<>'' AND body=?) OR attempt IN
         (SELECT attempt FROM objective_redacted_messages WHERE digest=?)) AND started_ms<=?`,
      )
      .all(
        incoming.chatId,
        Number(!!update.quoted),
        update.sentText ?? "",
        fingerprint(update.sentText ?? ""),
        Date.parse(time),
      )
      .filter(({ id }) => !!objectives.grants.current(id));
    const delivery = { update, priority, expires };
    if (
      candidates.length < 2 &&
      !database.query("SELECT 1 FROM objective_reply_queue WHERE chat_id=?").get(incoming.chatId)
    ) {
      return candidates.length === 1 && this.#record(candidates[0]!.id, delivery);
    }
    database
      .query("INSERT OR IGNORE INTO objective_reply_queue VALUES(?,?,?)")
      .run(key, incoming.chatId, JSON.stringify({ delivery, candidates } satisfies Waiting));
    queueMicrotask(() => this.#resume?.());
    return true;
  }

  #record(id: string, delivery: Delivery, lead?: string) {
    const { update } = delivery;
    const incoming = update.whatsappMessage!;
    return this.ledger.objectives.recordReceipt(id, {
      receiptId: update.key,
      text: update.summary,
      at: update.time,
      reply: incoming,
      lead,
      fallback: JSON.stringify(delivery),
      sources: [{ kind: "whatsapp", ref: incoming.chatId }],
    });
  }

  goals(candidates: Candidate[]) {
    const { objectives } = this.ledger;
    const live = new Set<string>();
    for (let { id } of candidates) {
      for (let merged; (merged = objectives.readable(id)?.mergedInto);) id = merged;
      live.add(id);
    }
    return [...live].flatMap((id) => {
      if (!objectives.grants.current(id)) return [];
      const { title, goal, waitingFor, latest, revision } = seenByOthers(objectives.readable(id)!);
      return [{ id, title, goal, waitingFor, latest, revision }];
    });
  }

  resume(route: RouteReply, inbox: Inbox, signal: AbortSignal, onError?: (error: unknown) => void) {
    this.#resume = () => {
      if (!signal.aborted && this.enabled())
        void this.drain(route, inbox, signal, onError).catch((error) => {
          if (!signal.aborted) onError?.(error);
        });
    };
    this.#resume();
  }

  /** A slow or unreadable chat cannot hold up the others. */
  async drain(
    route: RouteReply,
    inbox: Inbox,
    signal: AbortSignal,
    onError?: (error: unknown) => void,
  ) {
    const chats = this.ledger.database
      .query<{ chat: string }, []>("SELECT DISTINCT chat_id AS chat FROM objective_reply_queue")
      .all();
    await Promise.all(
      chats.map(({ chat }) => {
        const running = this.#draining.get(chat);
        if (running) return running;
        const task = this.#drainChat(chat, route, inbox, signal, onError).finally(() =>
          this.#draining.delete(chat),
        );
        this.#draining.set(chat, task);
        return task;
      }),
    );
  }

  async #drainChat(
    chat: string,
    route: RouteReply,
    inbox: Inbox,
    signal: AbortSignal,
    onError?: (error: unknown) => void,
  ) {
    const { database } = this.ledger;
    while (!signal.aborted && this.enabled()) {
      const row = database
        .query<{ payload: string }, [string]>(
          "SELECT payload FROM objective_reply_queue WHERE chat_id=? ORDER BY rowid LIMIT 1",
        )
        .get(chat);
      if (!row) return;
      const { candidates, delivery } = JSON.parse(row.payload) as Waiting;
      const goals = this.goals(candidates);
      let chosen = goals.map((goal) => goal.id);
      if (goals.length && candidates.length > 1) {
        try {
          const selected = [...new Set(await route(delivery.update, goals))];
          if (signal.aborted || !this.enabled()) return;
          if (!Bun.deepEquals(goals, this.goals(candidates))) continue;
          if (selected.some((id) => !chosen.includes(id)))
            throw new Error("Unrecognized goal in the reply decision.");
          chosen = selected;
        } catch (error) {
          if (signal.aborted) return;
          onError?.(error);
          // No goal took this reply. Hand it to the ordinary inbox exactly once.
          chosen = [];
        }
      }
      if (signal.aborted || !this.enabled()) return;
      inOneTransaction(database, () => {
        if (
          !database
            .query("DELETE FROM objective_reply_queue WHERE item_id=?")
            .run(delivery.update.key).changes
        )
          return;
        if (!chosen.length) this.#ordinary(delivery, inbox);
        for (const id of chosen)
          this.#record(id, delivery, chosen.length > 1 ? chosen[0] : undefined);
      });
    }
  }

  pass(id: string, receiptId: string, inbox: Inbox) {
    const db = this.ledger.database;
    const row = db
      .query<{ fallback: string | null }, [string, string]>(
        "UPDATE objective_receipts SET passed=1 WHERE objective_id=? AND receipt_id=? AND pending=1 AND passed=0 RETURNING fallback",
      )
      .get(id, receiptId);
    if (!row?.fallback) return;
    const other = db
      .query<{ id: string }, [string]>(
        "SELECT objective_id AS id FROM objective_receipts WHERE receipt_id=? AND passed=0 ORDER BY pending,rowid LIMIT 1",
      )
      .get(receiptId);
    if (other) {
      db.query("UPDATE objective_receipts SET lead=? WHERE receipt_id=? AND lead=?").run(
        other.id,
        receiptId,
        id,
      );
      return;
    }
    this.#ordinary(JSON.parse(row.fallback) as Delivery, inbox);
  }

  #ordinary({ update, priority, expires }: Delivery, inbox: Inbox) {
    if (expires <= Date.now()) {
      expires = Date.now() + PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS;
      this.ledger.database
        .query(`INSERT INTO whatsapp_deliveries VALUES(?,?,?,?)
        ON CONFLICT(item_id) DO UPDATE SET expires_ms=excluded.expires_ms`)
        .run(update.key, update.chatKey ?? null, Date.parse(update.time), expires);
    }
    notifyWhatsApp(this.ledger, update, priority, expires);
    inbox?.offer(messageWake(update));
  }
}
