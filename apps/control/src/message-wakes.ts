import type { Database } from "bun:sqlite";
import { note } from "./diagnostic-note.ts";
import type { WhatsAppUpdate } from "./whatsapp-awareness.ts";

export type Incoming = Pick<WhatsAppUpdate, "key" | "title" | "summary" | "time">;

const BURST_MS = 5_000;
const RETRY_MS = 30_000;

type Post = { save: () => (() => void) | undefined };

/**
 * The delivery owns deduplication. Keep the full text until a decision commits,
 * since the inbox preview may have been shortened. One burst runs at a time.
 * Later arrivals stay at zero attempts until the current burst settles.
 */
export class MessageWakes {
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running: AbortController | undefined;
  #closed = false;
  #waiting = false;

  constructor(
    private readonly database: Database,
    private readonly options: {
      available: () => boolean;
      busy: () => boolean;
      run: (messages: Incoming[], signal: AbortSignal) => Promise<Post | void>;
      onError: (error: unknown) => void;
    },
  ) {
    database.exec(`CREATE TABLE IF NOT EXISTS pending_message_wakes (
      item_id TEXT PRIMARY KEY REFERENCES whatsapp_deliveries(item_id) ON DELETE CASCADE,
      title TEXT NOT NULL, summary TEXT NOT NULL, time TEXT NOT NULL, due_ms INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    ) STRICT`);
    this.#schedule();
  }

  /** Inside recordWhatsApp, after a new direct message has been accepted. */
  offer({ key, title, summary, time, chatKey, whatsappMessage }: WhatsAppUpdate) {
    if (!chatKey || !whatsappMessage || this.#closed || !this.options.available()) return;
    this.database
      .query(
        "INSERT INTO pending_message_wakes (item_id,title,summary,time,due_ms) VALUES (?, ?, ?, ?, ?)",
      )
      .run(key, title, summary, time, Date.now() + BURST_MS);
    this.#schedule();
  }

  /** Called as the owner's queues drain, including when a turn stops at a card. */
  resume() {
    if (this.#waiting) this.#schedule();
  }

  /** The owner interrupted one turn. Messages that were not in it still get their turn. */
  interrupt() {
    if (!this.#running) return;
    this.#running.abort();
    this.database.run("DELETE FROM pending_message_wakes WHERE attempts>0");
  }

  clear() {
    this.#running?.abort();
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#waiting = false;
    this.database.run("DELETE FROM pending_message_wakes");
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#running?.abort();
  }

  #schedule() {
    if (this.#closed || this.#running) return;
    this.#waiting = false;
    clearTimeout(this.#timer);
    // A restart in the middle of the second attempt also exhausts the retry.
    const exhausted = this.database.run(
      "DELETE FROM pending_message_wakes WHERE attempts=2",
    ).changes;
    if (exhausted) note("message_wake.exhausted", { count: exhausted });
    const next = this.database
      .query<{ attempts: number; due: number }, []>(
        "SELECT attempts, max(due_ms) AS due FROM pending_message_wakes GROUP BY attempts ORDER BY attempts DESC LIMIT 1",
      )
      .get();
    if (next)
      this.#timer = setTimeout(
        () => void this.#wake(next.attempts).catch(this.options.onError),
        Math.max(0, next.due - Date.now()),
      );
  }

  async #wake(attempts: number) {
    if (!this.options.available()) return this.clear();
    this.#timer = undefined;
    if (this.options.busy()) {
      this.#waiting = true;
      return;
    }
    const messages = this.database
      .query<Incoming, [number, number]>(
        `UPDATE pending_message_wakes SET attempts=attempts+1, due_ms=?
         WHERE attempts=? RETURNING item_id AS key, title, summary, time`,
      )
      .all(Date.now() + RETRY_MS, attempts);
    if (!messages.length) return this.#schedule();
    this.#running = new AbortController();
    const { signal } = this.#running;
    try {
      const post = await this.options.run(
        messages.toSorted((a, b) => Date.parse(a.time) - Date.parse(b.time)),
        signal,
      );
      if (signal.aborted) return;
      const publish = this.database.transaction(() => {
        this.database.run("DELETE FROM pending_message_wakes WHERE attempts>0");
        return post?.save();
      })();
      publish?.();
    } catch (error) {
      if (!signal.aborted) {
        if (attempts === 0)
          this.database
            .query("UPDATE pending_message_wakes SET due_ms=? WHERE attempts=1")
            .run(Date.now() + RETRY_MS);
        note("message_wake.failed", { attempt: attempts + 1 });
        throw error;
      }
    } finally {
      this.#running = undefined;
      this.#schedule();
    }
  }
}
