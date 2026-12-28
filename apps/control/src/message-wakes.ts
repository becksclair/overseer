import type { Database } from "bun:sqlite";
import type { WhatsAppUpdate } from "./whatsapp-awareness.ts";

export type Incoming = Pick<WhatsAppUpdate, "key" | "title" | "summary" | "time">;

const BURST_MS = 5_000;

/**
 * The delivery owns deduplication. Only the interval between accepting a message and
 * starting to think needs another record. Keep the full text here since the inbox preview
 * may have been shortened. Claim a whole burst before dispatch, including on restart.
 */
export class MessageWakes {
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running: AbortController | undefined;
  #closed = false;

  constructor(
    private readonly database: Database,
    private readonly options: {
      available: () => boolean;
      run: (messages: Incoming[], signal: AbortSignal) => Promise<void>;
      onError: (error: unknown) => void;
    },
  ) {
    database.exec(`CREATE TABLE IF NOT EXISTS pending_message_wakes (
      item_id TEXT PRIMARY KEY REFERENCES whatsapp_deliveries(item_id) ON DELETE CASCADE,
      title TEXT NOT NULL, summary TEXT NOT NULL, time TEXT NOT NULL, due_ms INTEGER NOT NULL
    ) STRICT`);
    this.#schedule();
  }

  /** Inside recordWhatsApp, after a new direct message has been accepted. */
  offer({ key, title, summary, time, chatKey, whatsappMessage }: WhatsAppUpdate) {
    // Only search_messages on a confirmed incoming direct message supplies both.
    if (!chatKey || !whatsappMessage || this.#closed || !this.options.available()) return;
    this.database
      .query("INSERT INTO pending_message_wakes VALUES (?, ?, ?, ?, ?)")
      .run(key, title, summary, time, Date.now() + BURST_MS);
    this.#schedule();
  }

  interrupt() {
    if (!this.#timer && !this.#running) return;
    this.#running?.abort();
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.database.run("DELETE FROM pending_message_wakes");
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#running?.abort();
  }

  #schedule() {
    if (this.#closed || this.#running) return;
    clearTimeout(this.#timer);
    const due = this.database
      .query<{ due: number | null }, []>("SELECT max(due_ms) AS due FROM pending_message_wakes")
      .get()?.due;
    if (due != null)
      this.#timer = setTimeout(
        () => void this.#wake().catch(this.options.onError),
        Math.max(0, due - Date.now()),
      );
  }

  async #wake() {
    this.#timer = undefined;
    const messages = this.database
      .query<Incoming, []>(
        "DELETE FROM pending_message_wakes RETURNING item_id AS key, title, summary, time",
      )
      .all();
    if (!messages.length || !this.options.available()) return;
    this.#running = new AbortController();
    try {
      await this.options.run(
        messages.toSorted((a, b) => Date.parse(a.time) - Date.parse(b.time)),
        this.#running.signal,
      );
    } catch (error) {
      if (!this.#running.signal.aborted) throw error;
    } finally {
      this.#running = undefined;
      this.#schedule();
    }
  }
}
