import type { Database } from "bun:sqlite";
import { mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RecordingRequest, RecordingResult } from "@overseer/protocol";

type Part = {
  id: string;
  session: string;
  provider: string;
  started: number;
  state: "pending" | "ready" | "failed";
};

/** One provider session per media connection. Inbox expiry has no effect on these files. */
export class PhoneRecordings {
  readonly #downloads = new Map<string, AbortController>();

  constructor(
    private readonly db: Database,
    private readonly folder: string,
    private readonly download: (provider: string, signal: AbortSignal) => Promise<Uint8Array>,
    private readonly onError: (error: unknown) => void,
    private readonly lab?: (part: Part, wav: Uint8Array) => Promise<void>,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS phone_recordings (
      id TEXT PRIMARY KEY, session TEXT NOT NULL, provider TEXT UNIQUE NOT NULL,
      started INTEGER NOT NULL, state TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS phone_recordings_session ON phone_recordings(session, started)`);
  }

  start(session: string, provider: string, started: number) {
    this.db
      .query("INSERT INTO phone_recordings VALUES (?, ?, ?, ?, 'pending')")
      .run(crypto.randomUUID(), session, provider, started);
  }

  async resume(zeroDataRetention = false) {
    if (zeroDataRetention) {
      this.db.query("UPDATE phone_recordings SET state = 'failed' WHERE state = 'pending'").run();
      return;
    }
    // Live retains stored sessions for 30 days, even if the first download failed.
    this.db
      .query("UPDATE phone_recordings SET state = 'pending' WHERE state = 'failed' AND started > ?")
      .run(Date.now() - 30 * 86_400_000);
    const pending = this.db
      .query<Part, []>("SELECT * FROM phone_recordings WHERE state = 'pending'")
      .all();
    for (const part of pending) await this.finish(part.provider);
  }

  close() {
    for (const controller of this.#downloads.values()) controller.abort();
  }

  async finish(provider: string) {
    const part = this.db
      .query<Part, [string]>(
        "SELECT * FROM phone_recordings WHERE provider = ? AND state = 'pending'",
      )
      .get(provider);
    if (!part || this.#downloads.has(part.id)) return;
    const controller = new AbortController();
    const { signal } = controller;
    this.#downloads.set(part.id, controller);
    const path = join(this.folder, part.id + ".mp3");
    const temporary = path + ".tmp";
    try {
      const wav = await this.download(provider, signal);
      signal.throwIfAborted();
      mkdirSync(this.folder, { recursive: true, mode: 0o700 });
      // Mix caller (left) and assistant (right). Identical, headerless CBR streams can be
      // concatenated in start order, even when later sessions finish downloading first.
      const encoder = Bun.spawn(
        [
          "ffmpeg",
          "-v",
          "error",
          "-xerror",
          "-f",
          "wav",
          "-i",
          "pipe:0",
          "-ac",
          "1",
          "-ar",
          "24000",
          "-c:a",
          "libmp3lame",
          "-b:a",
          "64k",
          "-write_xing",
          "0",
          "-id3v2_version",
          "0",
          "-f",
          "mp3",
          "pipe:1",
        ],
        { stdin: wav, stdout: "pipe", stderr: "ignore", signal },
      );
      const bytes = await new Response(encoder.stdout).bytes();
      if ((await encoder.exited) || !bytes.length)
        throw new Error("Could not encode phone recording");
      await writeFile(temporary, bytes, { mode: 0o600 });
      signal.throwIfAborted();
      renameSync(temporary, path);
      this.db.query("UPDATE phone_recordings SET state = 'ready' WHERE id = ?").run(part.id);
      await this.lab?.(part, wav).catch(this.onError);
    } catch (error) {
      if (!signal.aborted) {
        this.db.query("UPDATE phone_recordings SET state = 'failed' WHERE id = ?").run(part.id);
        this.onError(error);
      }
    } finally {
      this.#downloads.delete(part.id);
      rmSync(temporary, { force: true });
    }
  }

  async request(command: RecordingRequest): Promise<RecordingResult> {
    if (command.kind === "list") {
      const calls = this.db
        .query<{ session: string; started: number }, [number]>(
          "SELECT session, min(started) AS started FROM phone_recordings GROUP BY session ORDER BY started DESC, session LIMIT 50 OFFSET ?",
        )
        .all(command.offset);
      return { status: "list", calls };
    }
    const parts = this.db
      .query<Part, [string]>(
        "SELECT * FROM phone_recordings WHERE session = ? ORDER BY started, rowid",
      )
      .all(command.session);
    if (command.kind === "delete") {
      for (const part of parts) {
        this.#downloads.get(part.id)?.abort();
        rmSync(join(this.folder, part.id + ".mp3"), { force: true });
      }
      this.db.query("DELETE FROM phone_recordings WHERE session = ?").run(command.session);
      return { status: "absent" };
    }
    if (!parts.length) return { status: "absent" };
    if (parts.some((part) => part.state === "pending")) return { status: "pending" };
    const ready = parts.filter((part) => part.state === "ready");
    if (!ready.length) return { status: "failed" };
    try {
      let offset = command.offset;
      for (const [index, part] of ready.entries()) {
        const path = join(this.folder, part.id + ".mp3");
        const size = statSync(path).size;
        if (offset >= size) {
          offset -= size;
          continue;
        }
        // Keep each response within the Android control socket's frame and ping budget.
        const end = Math.min(offset + 30_000, size);
        const data = await Bun.file(path).slice(offset, end).arrayBuffer();
        if (data.byteLength !== end - offset) return { status: "failed" };
        const more = end < size || index + 1 < ready.length;
        return {
          status: "ready",
          data: Buffer.from(data).toString("base64"),
          more,
          ...(ready.length !== parts.length && { incomplete: true }),
        };
      }
    } catch (error) {
      this.onError(error);
    }
    return { status: "failed" };
  }
}
