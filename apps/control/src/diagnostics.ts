import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  addDiagnosticSink,
  type DiagnosticFields,
  type DiagnosticScope,
} from "./diagnostic-note.ts";
import { environmentSecrets, sanitize } from "./diagnostic-sanitize.ts";

const DAY_MS = 24 * 60 * 60_000;
export const diagnosticsFile = /^diagnostics-\d{8}T\d{6}Z-\d+-\d+\.jsonl$/u;
export const diagnosticsLimits = {
  keepMs: 14 * DAY_MS,
  totalBytes: 200 * 1024 * 1024,
  fileBytes: 16 * 1024 * 1024,
  /** Text waiting for a slow disk. Past it, events are counted instead of kept. */
  pendingBytes: 32 * 1024 * 1024,
  retryMs: 30_000,
};
type Limits = typeof diagnosticsLimits;

type Options = {
  ledgerPath: string;
  environment: NodeJS.ProcessEnv;
  /** Whether the Mac app started this daemon for its own window, on this Mac. */
  macApp: boolean;
  version: string;
  limits?: Partial<Limits>;
  now?: () => number;
  report?: (message: string) => void;
};

/**
 * The private log that explains a failed call afterwards. On by default only in the daemon the Mac
 * app owns: a server daemon serves other surfaces and never starts it by itself.
 */
export function openDiagnostics(options: Options): DiagnosticLog | undefined {
  const { environment, ledgerPath, macApp } = options;
  const choice = environment.OVERSEER_DIAGNOSTICS?.trim();
  if (ledgerPath === ":memory:") return;
  const directory = join(dirname(ledgerPath), "diagnostics");
  if (choice === "0") {
    // Nothing new is written, and what is already there still expires.
    if (macApp) void prune(directory, { ...diagnosticsLimits, ...options.limits }, options.now);
    return;
  }
  if (choice !== "1" && (!macApp || environment.NODE_ENV === "test")) return;
  return new DiagnosticLog(directory, options);
}

export class DiagnosticLog {
  readonly #limits: Limits;
  readonly #now: () => number;
  readonly #run = randomUUID().slice(0, 8);
  readonly #secrets: Set<string>;
  readonly #tasks = new Map<string, DiagnosticScope>();
  readonly #detach: () => void;
  #queue: string[] = [];
  #queued = 0;
  #seq = 0;
  #dropped = 0;
  #failures = 0;
  #file: { handle: FileHandle; bytes: number; day: number; path: string } | undefined;
  #files = 0;
  #writing: Promise<void> | undefined;
  #retryAt = 0;
  #closed = false;

  constructor(
    readonly directory: string,
    readonly options: Options,
  ) {
    this.#limits = { ...diagnosticsLimits, ...options.limits };
    this.#now = options.now ?? Date.now;
    this.#secrets = new Set(environmentSecrets(options.environment));
    this.#detach = addDiagnosticSink(this);
    this.record("log.start", { pid: process.pid, platform: process.platform });
  }

  get failures() {
    return this.#failures;
  }

  /** Text that a protected field received. It is removed from everything recorded later. */
  protect(text: string) {
    if (text.trim().length >= 4) this.#secrets.add(text);
  }

  record(type: string, { session, task, step, ...fields }: DiagnosticFields = {}): void {
    if (this.#closed) return;
    try {
      const known = task === undefined ? undefined : this.#tasks.get(task);
      if (task !== undefined && session !== undefined && known?.session !== session) {
        this.#tasks.set(task, { session });
        if (this.#tasks.size > 500) this.#tasks.delete(this.#tasks.keys().next().value!);
      }
      const line =
        JSON.stringify({
          at: new Date(this.#now()).toISOString(),
          t: Math.round(performance.now()),
          run: this.#run,
          seq: this.#seq++,
          v: this.options.version,
          type,
          session: session ?? known?.session,
          task,
          step,
          ...sanitize(fields, this.#secrets),
        }) + "\n";
      if (this.#queued + line.length > this.#limits.pendingBytes) {
        this.#dropped++;
      } else {
        this.#queue.push(line);
        this.#queued += line.length;
      }
      // Also when full: only a write that succeeds makes room again.
      this.#write();
    } catch (error) {
      this.#dropped++;
      this.#failed(error);
    }
  }

  /** Writes what is waiting, once, and stops recording. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.record("log.end");
    this.#closed = true;
    this.#detach();
    await this.#writing;
    if (this.#queue.length) await this.#drain();
    await this.#file?.handle.close().catch(() => {});
    this.#file = undefined;
  }

  /** Settles once everything recorded so far is on disk or has failed. */
  async flushed(): Promise<void> {
    while (this.#writing) await this.#writing;
  }

  #write() {
    if (this.#writing || this.#now() < this.#retryAt) return;
    this.#writing = this.#drain().finally(() => (this.#writing = undefined));
  }

  async #drain() {
    while (this.#queue.length) {
      const lines = this.#nextBatch();
      try {
        const missed = this.#dropped;
        const batch = Buffer.from(lines.join("") + (missed ? this.#missedLine(missed) : ""));
        const file = await this.#current(batch.length);
        for (let sent = 0; sent < batch.length;) {
          const { bytesWritten } = await file.handle.write(batch, sent);
          sent += bytesWritten;
          file.bytes += bytesWritten;
        }
        this.#dropped -= missed;
        this.#queued -= lines.reduce((sum, line) => sum + line.length, 0);
        this.#retryAt = 0;
      } catch (error) {
        // A cut line must stay the last one of its file, so the retry starts another file.
        this.#queue = [...lines, ...this.#queue];
        this.#retryAt = this.#now() + this.#limits.retryMs;
        const broken = this.#file;
        this.#file = undefined;
        this.#failed(error);
        await broken?.handle.close().catch(() => {});
        return;
      }
    }
  }

  /** Takes what fits in one file, as much may be waiting once a full disk has room again. */
  #nextBatch() {
    let bytes = 0;
    let count = 0;
    for (const line of this.#queue) {
      bytes += Buffer.byteLength(line);
      if (count && bytes > this.#limits.fileBytes) break;
      count++;
    }
    return this.#queue.splice(0, count);
  }

  #missedLine(count: number) {
    const at = new Date(this.#now()).toISOString();
    const t = Math.round(performance.now());
    const row = { at, t, run: this.#run, seq: this.#seq++, v: this.options.version };
    return JSON.stringify({ ...row, type: "log.dropped", count, failures: this.#failures }) + "\n";
  }

  async #current(incoming: number) {
    const now = this.#now();
    const day = Math.floor(now / DAY_MS);
    const file = this.#file;
    if (file) {
      const full = file.bytes > 0 && file.bytes + incoming > this.#limits.fileBytes;
      // A file removed while open would swallow every later event.
      if (file.day === day && !full && (await file.handle.stat()).nlink > 0) return file;
      this.#file = undefined;
      await file.handle.close();
    }
    await this.#secureDirectory();
    const stamp = new Date(now).toISOString().replace(/[-:]|\.\d+/gu, "");
    const { O_APPEND, O_CREAT, O_EXCL, O_NOFOLLOW, O_WRONLY } = constants;
    for (;;) {
      const path = join(
        this.directory,
        `diagnostics-${stamp}-${process.pid}-${this.#files++}.jsonl`,
      );
      try {
        const flags = O_APPEND | O_CREAT | O_EXCL | O_NOFOLLOW | O_WRONLY;
        this.#file = { handle: await open(path, flags, 0o600), bytes: 0, day, path };
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    await prune(this.directory, this.#limits, this.#now, this.#file.path);
    return this.#file;
  }

  async #secureDirectory() {
    await mkdir(this.directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const found = await lstat(this.directory);
    if (!found.isDirectory() || found.uid !== process.getuid?.())
      throw Object.assign(new Error("Unsafe diagnostics folder"), { code: "EUNSAFE" });
    if (found.mode & 0o077) await chmod(this.directory, 0o700);
  }

  #failed(error: unknown) {
    if (this.#failures++) return;
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown";
    (this.options.report ?? console.error)(
      `The local diagnostics log could not be written (${code})`,
    );
  }
}

/** Removes only this log's own files: first the expired ones, then the oldest over the limit. */
async function prune(
  directory: string,
  { keepMs, totalBytes, fileBytes }: Limits,
  now: () => number = Date.now,
  active?: string,
) {
  try {
    // A link in place of the folder would turn this into deleting somewhere else.
    if (!(await lstat(directory)).isDirectory()) return;
    const files = [];
    for (const name of await readdir(directory)) {
      const path = join(directory, name);
      if (!diagnosticsFile.test(name) || path === active) continue;
      const found = await lstat(path).catch(() => undefined);
      if (found?.isFile() && found.uid === process.getuid?.())
        files.push({ path, size: found.size, changed: found.mtimeMs });
    }
    files.sort((a, b) => b.changed - a.changed);
    // Leave room for the active file to fill up.
    let room = totalBytes - (active ? fileBytes : 0);
    for (const { path, size, changed } of files) {
      room -= size;
      if (room < 0 || now() - changed > keepMs) await unlink(path).catch(() => {});
    }
  } catch {
    // Old files stay until the next attempt.
  }
}
