/**
 * What test calls and their judges cost on this machine.
 *
 *   bun scripts/voice-spend.ts                    the last seven days by harness
 *   bun scripts/voice-spend.ts --by thread        or by thread, branch or purpose
 *   bun scripts/voice-spend.ts --since 2026-12-24T05:35
 *
 * Agents place calls from worktrees that are gone afterwards, so the record lives outside them. A
 * call is noted with an estimate before it dials, and a run that dies keeps that estimate.
 * `OVERSEER_VOICE_PURPOSE` says what a run is for, e.g. "final proof of the new wording".
 *
 * Model calls outside a voice call, such as judges and probes, are noted through `meterCalls`,
 * which can also hold everything run for one purpose to a limit. Judges are noted this way also
 * when they grade a call, so what a call's line says for the voices is the voices alone.
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { priceLlmUsage, priceVoiceUsage } from "../apps/control/src/usage-pricing.ts";

/** Creating a session bills this much even if the call never gets going. */
const SESSION_MINIMUM_SECONDS = 15;

export type CallLine = "rehearsal" | "live";

export const liveUsd = (sessions: number, seconds: number) =>
  sessions && seconds
    ? sessions *
      priceVoiceUsage({
        activeSeconds: Math.max(seconds, SESSION_MINIMUM_SECONDS),
        pausedSeconds: 0,
      }).costUsd
    : 0;

const defaultPath = () => join(homedir(), ".overseer", "voice-tests.sqlite");

/** Added after the first version. Worktrees on older code still write rows without them. */
const LATER_COLUMNS = {
  thread: "TEXT",
  branch: "TEXT",
  purpose: "TEXT",
  // What the call spent besides the voices.
  openai_usd: "REAL",
  other_usd: "REAL",
};

/**
 * How long to wait for another run that is writing, which can take many seconds on a busy machine. A
 * run that gives up on its books is cut short.
 */
const PATIENCE_MS = 60_000;

// One connection to each record, kept: what is looked at and booked in one go is all on it.
const records = new Map<string, Database>();
/** Those that wait for no disk. */
const fast = new WeakSet<Database>();

function openRecord(path: string) {
  const open = records.get(path);
  if (open) {
    // Another run was in it as it was opened, and is out of it by now or has changed it itself.
    if (!fast.has(open) && !open.inTransaction) stopWaitingForTheDisk(open);
    return open;
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const database = new Database(path);
  // The first statement can already meet another run that is writing.
  database.run(`PRAGMA busy_timeout = ${PATIENCE_MS}`);
  database.run(`CREATE TABLE IF NOT EXISTS calls (
    id TEXT PRIMARY KEY, day TEXT NOT NULL, started_at TEXT NOT NULL, harness TEXT NOT NULL,
    line TEXT NOT NULL, reserved_usd REAL NOT NULL, usd REAL, seconds REAL) STRICT`);
  const columns = () =>
    new Set(
      database
        .query<{ name: string }, []>("PRAGMA table_info(calls)")
        .all()
        .map(({ name }) => name),
    );
  const missing = () => {
    const present = columns();
    return Object.entries(LATER_COLUMNS).filter(([name]) => !present.has(name));
  };
  if (missing().length)
    // Asked again inside the write lock: another run may be adding them too.
    database
      .transaction(() => {
        for (const [name, type] of missing())
          database.run(`ALTER TABLE calls ADD COLUMN ${name} ${type}`);
      })
      .immediate();
  stopWaitingForTheDisk(database);
  records.set(path, database);
  return database;
}

/**
 * Every lab books in one file, before and after each model call, and all the others stand still
 * while one writes. Synced to the disk that took 40 ms and more, so calls stalled for seconds. With
 * a write-ahead log and no sync for each write it takes less than one. A run that dies loses nothing
 * it has booked, and only a power cut can take the last entries. The file keeps the mode, and
 * worktrees on older code go along with it.
 */
function stopWaitingForTheDisk(database: Database) {
  const isLogged = () =>
    database.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode ===
    "wal";
  if (!isLogged()) {
    // It changes only while nobody else is in the file. Otherwise the next booking changes it.
    database.run("PRAGMA busy_timeout = 0");
    try {
      database.run("PRAGMA journal_mode = WAL");
    } catch (error) {
      if (!(error as { code?: string }).code?.startsWith("SQLITE_BUSY")) throw error;
    } finally {
      database.run(`PRAGMA busy_timeout = ${PATIENCE_MS}`);
    }
  }
  // Without the log this could lose more than the last entries.
  if (!isLogged()) return;
  database.run("PRAGMA synchronous = NORMAL");
  fast.add(database);
}

const dayOf = (at: Date) => at.toLocaleDateString("sv-SE");

function currentBranch() {
  const { success, stdout } = Bun.spawnSync(["git", "branch", "--show-current"], {
    cwd: import.meta.dir,
    stderr: "ignore",
  });
  return (success && stdout.toString().trim()) || null;
}

/** `usd` is the voices. The rest is the text, transcription and clips the call also paid for. */
export type CallCost = { usd: number; seconds: number; openaiUsd?: number; otherUsd?: number };
export type CallNote = { settle(actual: CallCost): void };

export function noteCall(
  /** `text` is a script's model calls with no voice call around them. */
  call: { harness?: string; line: CallLine | "text"; usd: number },
  { path = defaultPath(), now = new Date(), env = process.env } = {},
): CallNote {
  const id = crypto.randomUUID();
  const harness = call.harness ?? basename(Bun.main, ".ts");
  const day = dayOf(now);
  const database = openRecord(path);
  const { spent } = database
    .query<{ spent: number }, [string]>(
      `SELECT coalesce(sum(${TOTAL}), 0) AS spent FROM calls WHERE day = ?`,
    )
    .get(day)!;
  database.run(
    `INSERT INTO calls (id, day, started_at, harness, line, reserved_usd, thread, branch, purpose)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      day,
      now.toISOString(),
      harness,
      call.line,
      call.usd,
      env.T3CODE_THREAD_ID || null,
      currentBranch(),
      env.OVERSEER_VOICE_PURPOSE || null,
    ],
  );
  // For information. Nothing is refused over it.
  if (call.line === "live")
    console.error(
      `${harness}: up to $${call.usd.toFixed(2)} for the voices. Test calls today: $${spent.toFixed(2)}`,
    );
  return {
    settle({ usd, seconds, openaiUsd, otherUsd }) {
      openRecord(path).run(
        "UPDATE calls SET usd = ?, seconds = ?, openai_usd = ?, other_usd = ? WHERE id = ?",
        [usd, seconds, openaiUsd ?? null, otherUsd ?? null, id],
      );
    },
  };
}

const VOICES = "coalesce(usd, reserved_usd)";
const TOTAL = `(${VOICES} + coalesce(openai_usd, 0) + coalesce(other_usd, 0))`;

/** Everything noted for one purpose, with the estimates of calls still running. */
function spentFor(purpose: string, path: string) {
  const database = openRecord(path);
  return database
    .query<{ usd: number }, [string]>(
      `SELECT coalesce(sum(${TOTAL}), 0) AS usd FROM calls WHERE purpose = ?`,
    )
    .get(purpose)!.usd;
}

/**
 * What a model call adds its cost to. One with a limit first holds back the most the call can cost,
 * and is told on release whether the call got no answer, so that it may have been billed in full.
 */
export type Purse = { usd: number; hold?(usd: number): Promise<(unanswered?: boolean) => void> };

/** No call was started, because the limit leaves no room for one. */
export class LimitReached extends Error {}

/**
 * Notes a script's model calls as their answers report what they used. With a limit, `refusal` says
 * why no further call may start once the purpose has spent it, or this run alone without a purpose.
 * Calls made side by side `hold` what each may cost while under way, so that they cannot pass the
 * limit together. A judge holds the most it can cost, and starts only if that fits beside what is
 * spent and under way. What runs on by itself, such as a rehearsed call, asks `reached` as it goes
 * and stops there.
 */
export function meterCalls({
  limitUsd,
  harness,
  path = defaultPath(),
  env = process.env,
}: {
  limitUsd?: number;
  harness?: string;
  path?: string;
  env?: NodeJS.ProcessEnv;
} = {}) {
  if (limitUsd !== undefined && !(limitUsd >= 0)) throw new Error("A limit is a sum in dollars");
  const spent = { openaiUsd: 0, otherUsd: 0 };
  // What the calls under way may still cost.
  const holds = new Set<{ usd: number }>();
  const held = () => [...holds].reduce((sum, { usd }) => sum + usd, 0);
  let released = Promise.withResolvers<void>();
  let note: CallNote | undefined;
  /** What is held is noted with what is spent: other runs count it, and a run that dies keeps it. */
  const write = () => {
    note ??= noteCall({ harness, line: "text", usd: 0 }, { path, env });
    note.settle({ usd: 0, seconds: 0, ...spent, otherUsd: spent.otherUsd + held() });
  };
  const spentSoFar = (usd: number) => {
    const purpose = env.OVERSEER_VOICE_PURPOSE;
    return `$${usd.toFixed(3)} is spent ${purpose ? `for "${purpose}"` : "by this run"}`;
  };
  const meter = {
    limitUsd,
    /**
     * Runs `look` while no other run can write the record, so that what it finds left is still left
     * when it books what it takes of it.
     */
    alone: <T>(look: () => T): T => openRecord(path).transaction(look).immediate(),
    get usd() {
      return spent.openaiUsd + spent.otherUsd;
    },
    add(provider: string, usd: number) {
      spent[provider === "openai" ? "openaiUsd" : "otherUsd"] += usd;
      write();
    },
    /** For what reports the usage of its calls, as an `onUsage`. */
    observe(usage: Parameters<typeof priceLlmUsage>[0] & { reportedCostUsd?: number }) {
      meter.add(usage.provider, usage.reportedCostUsd ?? priceLlmUsage(usage).costUsd);
    },
    /**
     * Holds back what a call may cost before it starts. It waits while only calls under way are in
     * the way, whose real cost is soon known. Gives back how to release it, or nothing when the
     * limit leaves no room. A call whose `most` is known starts only if that fits.
     */
    async hold(usd: number, most = 0) {
      while (holds.size && meter.refusal(most)) await released.promise;
      const own = { usd };
      const room = meter.alone(() => {
        if (meter.refusal(most)) return false;
        holds.add(own);
        write();
        return true;
      });
      if (!room) return;
      return () => {
        if (!holds.delete(own)) return;
        write();
        released.resolve();
        released = Promise.withResolvers();
      };
    },
    /** What may still be spent under the limit. */
    left() {
      if (limitUsd === undefined) return Infinity;
      const purpose = env.OVERSEER_VOICE_PURPOSE;
      return limitUsd - (purpose ? spentFor(purpose, path) : meter.usd + held());
    },
    /** What is spent against the limit, once that leaves no more than `margin`. */
    reached(margin = 0) {
      if (limitUsd === undefined) return;
      const left = meter.left();
      if (left > margin) return;
      const where = left > 0 ? "too near" : "at or over";
      return `${spentSoFar(limitUsd - left)}, ${where} the $${limitUsd.toFixed(2)} limit`;
    },
    /** Why no call starts, one that can cost up to `needs` included. */
    refusal(needs = 0) {
      if (limitUsd === undefined) return;
      const reached = meter.reached();
      if (reached) return `${reached}, so no further call starts`;
      const left = meter.left();
      // A sum of floats can miss the limit by a hair, which is no money.
      if (needs <= left + 1e-9) return;
      const most = needs.toFixed(needs < 0.01 ? 4 : 2);
      return `${spentSoFar(limitUsd - left)}, and this call can cost $${most}, which passes the $${limitUsd.toFixed(2)} limit, so it does not start`;
    },
    allow() {
      const refused = meter.refusal();
      if (refused) throw new Error(refused);
    },
    /** What `askModel` adds its cost to. */
    openai: {
      get usd() {
        return spent.openaiUsd;
      },
      set usd(total: number) {
        meter.add("openai", total - spent.openaiUsd);
      },
      async hold(usd: number) {
        const release = await meter.hold(usd, usd);
        if (!release) throw new LimitReached(meter.refusal(usd));
        return (unanswered?: boolean) => {
          if (unanswered) meter.add("openai", usd);
          release();
        };
      },
    } satisfies Purse,
  };
  return meter;
}

export const GROUPS = ["harness", "thread", "branch", "purpose"] as const;
export type Group = (typeof GROUPS)[number];

export function spendByDay({
  path = defaultPath(),
  since = new Date(0),
  by = "harness" as Group,
} = {}) {
  const database = openRecord(path);
  return database
    .query<
      {
        day: string;
        of: string;
        line: string;
        calls: number;
        minutes: number;
        voices: number;
        openai: number;
        other: number;
        usd: number;
      },
      [string]
    >(
      `SELECT day, coalesce(${by}, '(not noted)') AS of, line, count(*) AS calls,
         coalesce(sum(seconds), 0) / 60 AS minutes, sum(${VOICES}) AS voices,
         coalesce(sum(openai_usd), 0) AS openai, coalesce(sum(other_usd), 0) AS other,
         sum(${TOTAL}) AS usd
       FROM calls WHERE started_at >= ? GROUP BY day, of, line ORDER BY day DESC, usd DESC`,
    )
    .all(since.toISOString());
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { by: { type: "string", default: "harness" }, since: { type: "string" } },
  });
  const by = GROUPS.find((group) => group === values.by);
  if (!by) throw new Error(`--by takes ${GROUPS.join(", ")}`);
  const since = values.since
    ? new Date(values.since)
    : new Date(`${dayOf(new Date(Date.now() - 6 * 86_400_000))}T00:00`);
  if (Number.isNaN(since.getTime())) throw new Error("--since takes a date, or a date and time");
  console.table(
    spendByDay({ since, by }).map(({ minutes, voices, openai, other, usd, ...row }) =>
      Object.assign(row, {
        minutes: minutes.toFixed(1),
        voices: voices.toFixed(3),
        openai: openai.toFixed(3),
        other: other.toFixed(3),
        usd: usd.toFixed(3),
      }),
    ),
  );
}
