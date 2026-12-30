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
 *
 * All runs share one limit, which only the coordinator sets, in `voice-tests-limit.json` beside the
 * record: `{"usd": 5, "since": "2026-12-30T20:00"}`. What was spent and is held since then counts,
 * and without the file or without room no run gets the project's key.
 */
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { priceLlmUsage, priceVoiceUsage } from "../apps/control/src/usage-pricing.ts";
import { realNow } from "./lab-clock.ts";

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

const VOICES = "coalesce(usd, reserved_usd)";
const TOTAL = `(${VOICES} + coalesce(openai_usd, 0) + coalesce(other_usd, 0))`;

/** No call was started, because the limit leaves no room for one. */
export class LimitReached extends Error {}

/** How much there is, what of it is gone but for the line `mine`, and how to say so. */
type Limit = { usd: number; gone: number; spent(usd: number): string; name: string };

const isSum = (usd: unknown): usd is number => Number.isFinite(usd) && (usd as number) >= 0;

/** The limit of all runs, or why there is none to spend under. */
function sharedLimit(path: string, mine?: string): Limit | { why: string } {
  const file = join(dirname(path), "voice-tests-limit.json");
  const form = '{"usd": <dollars>, "since": "<date and time>"}';
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { why: `No paid test run starts without ${file}, where the coordinator puts ${form}` };
  }
  let set: { usd?: unknown; since?: unknown } | null = null;
  try {
    set = JSON.parse(text);
  } catch {}
  const since = new Date(typeof set?.since === "string" ? set.since : Number.NaN);
  if (!set || !isSum(set.usd) || Number.isNaN(since.getTime()))
    return { why: `No paid test run starts, because ${file} does not say ${form}` };
  // Until then nothing would count against it.
  if (since.getTime() > realNow())
    return { why: `No paid test run starts before ${set.since}, which ${file} gives as its start` };
  const { gone } = openRecord(path)
    .query<{ gone: number }, [string, string]>(
      `SELECT coalesce(sum(${TOTAL}), 0) AS gone FROM calls WHERE started_at >= ? AND id <> ?`,
    )
    .get(since.toISOString(), mine ?? "")!;
  return {
    usd: set.usd,
    gone,
    spent: (usd) => `$${usd.toFixed(3)} is spent and held by all test runs since ${set.since}`,
    name: "shared limit",
  };
}

// A sum of floats can miss the limit by a hair, which is no money.
const HAIR_USD = 1e-9;

/** Why something that can cost `needs` does not start, or nothing. */
function refusalUnder(limit: Limit | { why: string }, needs: number, of: "run" | "call") {
  if ("why" in limit) return limit.why;
  const { usd, gone, spent, name } = limit;
  if (gone >= usd)
    return `${spent(gone)}, at or over the $${usd.toFixed(2)} ${name}, so no further ${of} starts`;
  if (needs <= usd - gone + HAIR_USD) return;
  const most = needs.toFixed(needs < 0.01 ? 4 : 2);
  return `${spent(gone)}, and this ${of} can cost $${most}, which passes the $${usd.toFixed(2)} ${name}, so it does not start`;
}

const LINES = ["text", "rehearsal", "live"] as const;
type Line = (typeof LINES)[number];

/**
 * The dearest of the last runs of a harness that said what they cost. One that cost nothing, because
 * it broke off or was refused, does not tell what the next one takes.
 */
const dearest = (path: string, harness: string, line: Line) =>
  openRecord(path)
    .query<{ usd: number | null }, [string, Line]>(
      `SELECT max(usd) AS usd FROM (SELECT ${TOTAL} AS usd FROM calls
         WHERE harness = ? AND line = ? AND calls.usd IS NOT NULL AND ${TOTAL} > 0
         ORDER BY started_at DESC LIMIT 20)`,
    )
    .get(harness, line)?.usd ?? undefined;

const thisHarness = () => basename(Bun.main, ".ts");

/**
 * What this process held as it took the key. Its first own line takes the place of it and holds no
 * less, and in a run that notes none it stays in the books.
 */
let taken: { id: string; path: string; usd: number } | undefined;
let hasBooked = false;
const takenAt = (path: string) => (taken?.path === path ? taken : undefined);

type Where = { path?: string; now?: Date; env?: NodeJS.ProcessEnv };
type Entry = { harness: string; line: Line; usd: number };

/**
 * Books a line, and says what it holds. With `spent`, the money is gone already, and nothing is asked
 * about the limit.
 */
function book(
  { harness, line, usd: needs }: Entry,
  { path, now, env }: Required<Where>,
  spent = false,
) {
  const id = crypto.randomUUID();
  const branch = currentBranch();
  const database = openRecord(path);
  const before = takenAt(path);
  const usd = Math.max(needs, before?.usd ?? 0);
  // Looked at and booked at once, so that two runs cannot both take the last room.
  const why = database
    .transaction(() => {
      const refused = spent ? undefined : refusalUnder(sharedLimit(path, before?.id), usd, "run");
      if (refused) return refused;
      if (before) database.run("DELETE FROM calls WHERE id = ?", [before.id]);
      database.run(
        `INSERT INTO calls (id, day, started_at, harness, line, reserved_usd, thread, branch, purpose)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          dayOf(now),
          now.toISOString(),
          harness,
          line,
          usd,
          env.T3CODE_THREAD_ID || null,
          branch,
          env.OVERSEER_VOICE_PURPOSE || null,
        ],
      );
    })
    .immediate();
  if (why) throw new LimitReached(`${harness}: ${why}`);
  if (before) taken = undefined;
  hasBooked = true;
  return { id, usd };
}

/**
 * Holds what this run may cost as it takes the project's key, or throws `LimitReached`. That is what
 * runs of its harness have cost, or else what the script or `OVERSEER_VOICE_USD` says. Of a harness
 * with several lines it is the cheapest, and the line it then notes holds its own.
 */
export function holdRun(
  { usd }: { usd?: number | undefined } = {},
  { path = defaultPath(), now = new Date(realNow()), env = process.env }: Where = {},
) {
  if (hasBooked) return;
  const harness = thisHarness();
  const known = LINES.map((line) => dearest(path, harness, line)).filter((of) => of !== undefined);
  const said = env.OVERSEER_VOICE_USD ? Number(env.OVERSEER_VOICE_USD) : undefined;
  const most = known.length ? Math.min(...known) : (usd ?? said);
  if (most === undefined || !(most >= 0))
    throw new LimitReached(
      `${harness}: no run of it is in the books, so say what this one can cost in dollars: set OVERSEER_VOICE_USD`,
    );
  taken = { ...book({ harness, line: "text", usd: most }, { path, now, env }), path };
}

/** `usd` is the voices. The rest is the text, transcription and clips the call also paid for. */
export type CallCost = { usd: number; seconds: number; openaiUsd?: number; otherUsd?: number };
export type CallNote = {
  /** What it has cost, once it is over. Only now is the rest of what it held free again. */
  settle(actual: CallCost): void;
  /** What it has cost so far. The rest of what it held stays held. */
  soFar(actual: CallCost): void;
  /** The rest of what it holds, which is its own to spend. */
  left(): number;
};

/**
 * Notes a call before it dials, or throws `LimitReached`. It holds what such calls have cost, and
 * `usd` where none is in the books or where the script knows that it is the most.
 */
export function noteCall(
  /** `text` is a script's model calls with no voice call around them. */
  call: { harness?: string; line: Line; usd: number; isMost?: boolean },
  { path = defaultPath(), now = new Date(realNow()), env = process.env }: Where = {},
): CallNote {
  const { harness = thisHarness(), line } = call;
  const usd = (call.isMost ? undefined : dearest(path, harness, line)) ?? call.usd;
  const { spent } = openRecord(path)
    .query<{ spent: number }, [string]>(
      `SELECT coalesce(sum(${TOTAL}), 0) AS spent FROM calls WHERE day = ?`,
    )
    .get(dayOf(now))!;
  const { id, usd: held } = book({ harness, line, usd }, { path, now, env });
  let left = held;
  if (line === "live")
    console.error(
      `${harness}: up to $${held.toFixed(2)} for the voices. Test calls today: $${spent.toFixed(2)}`,
    );
  return {
    settle({ usd: voices, seconds, openaiUsd, otherUsd }) {
      left = 0;
      openRecord(path).run(
        "UPDATE calls SET usd = ?, seconds = ?, openai_usd = ?, other_usd = ? WHERE id = ?",
        [voices, seconds, openaiUsd ?? null, otherUsd ?? null, id],
      );
    },
    soFar({ usd: voices, seconds, openaiUsd = 0, otherUsd = 0 }) {
      left = Math.max(0, held - voices - openaiUsd - otherUsd);
      openRecord(path).run(
        "UPDATE calls SET reserved_usd = ?, seconds = ?, openai_usd = ?, other_usd = ? WHERE id = ?",
        [voices + left, seconds, openaiUsd, otherUsd, id],
      );
    },
    left: () => left,
  };
}

/** Everything noted for one purpose but for the line `mine`, with what runs under way hold. */
function spentFor(purpose: string, path: string, mine?: string) {
  const database = openRecord(path);
  return database
    .query<{ usd: number }, [string, string]>(
      `SELECT coalesce(sum(${TOTAL}), 0) AS usd FROM calls WHERE purpose = ? AND id <> ?`,
    )
    .get(purpose, mine ?? "")!.usd;
}

/**
 * What a model call adds its cost to. One with a limit first holds back the most the call can cost,
 * and is told on release whether the call got no answer, so that it may have been billed in full.
 */
export type Purse = { usd: number; hold?(usd: number): Promise<(unanswered?: boolean) => void> };

/** Meters whose run is not over. One that ends by itself says so, and one that is killed cannot. */
const running = new Set<{ end(): void }>();
function endAll() {
  for (const meter of running)
    try {
      meter.end();
    } catch {
      // Unsettled, so what it held stays counted.
    }
}

/**
 * Notes a script's model calls as their answers report what they used. With a limit, `refusal` says
 * why no further call may start once the purpose has spent it, or this run alone without a purpose.
 * The limit of all runs counts beside it, and by itself where a script sets none.
 *
 * Calls made side by side `hold` what each may cost while under way, so that they cannot pass a
 * limit together. A judge holds the most it can cost, and starts only if that fits beside what is
 * spent and under way. What runs on by itself, such as a rehearsed call, asks `reached` as it goes
 * and stops there.
 *
 * Until it ends, the run holds what such runs have cost, or `usd` where none is in the books.
 */
export function meterCalls({
  limitUsd,
  usd: guess,
  harness = thisHarness(),
  path = defaultPath(),
  env = process.env,
}: {
  limitUsd?: number | undefined;
  usd?: number;
  harness?: string;
  path?: string;
  env?: NodeJS.ProcessEnv;
} = {}) {
  if (limitUsd !== undefined && !(limitUsd >= 0)) throw new Error("A limit is a sum in dollars");
  const spent = { openaiUsd: 0, otherUsd: 0 };
  // What the calls under way may still cost.
  const holds = new Set<{ usd: number; isLost?: boolean }>();
  const held = () => [...holds].reduce((sum, { usd }) => sum + usd, 0);
  let released = Promise.withResolvers<void>();
  /** Its line in the record. */
  let id: string | undefined;
  /** What the run holds from its start. It is its own to spend, so it counts against others only. */
  let ahead = 0;
  let isWhole = true;
  const mine = () => id ?? takenAt(path)?.id;

  const ownLimit = (): Limit | undefined => {
    if (limitUsd === undefined) return;
    const purpose = env.OVERSEER_VOICE_PURPOSE;
    return {
      usd: limitUsd,
      gone: meter.usd + held() + (purpose ? spentFor(purpose, path, mine()) : 0),
      spent: (usd) => `$${usd.toFixed(3)} is spent ${purpose ? `for "${purpose}"` : "by this run"}`,
      name: "limit",
    };
  };
  const limits = () => {
    const own = ownLimit();
    const shared = sharedLimit(path, mine());
    if (!("why" in shared)) shared.gone += meter.usd + held();
    return own ? [own, shared] : [shared];
  };

  const start = (usd: number, isSpent = false) => {
    if (!running.size) process.once("exit", endAll);
    const line = book(
      { harness, line: "text", usd },
      { path, now: new Date(realNow()), env },
      isSpent,
    );
    running.add(meter);
    ahead = line.usd;
    return line.id;
  };
  /** What is held is noted with what is spent: other runs count it, and a run that dies keeps it. */
  const write = () => {
    id ??= start(0, true);
    openRecord(path).run(
      "UPDATE calls SET reserved_usd = ?, openai_usd = ?, other_usd = ? WHERE id = ?",
      [Math.max(held(), ahead - meter.usd), spent.openaiUsd, spent.otherUsd, id],
    );
  };
  const meter = {
    limitUsd,
    /**
     * A call got no answer, so what it cost is not known. The run never gives back what it holds. Which
     * of the calls under way it was is not known either, so the dearest is never given back.
     */
    lost() {
      isWhole = false;
      const [largest] = [...holds]
        .filter(({ isLost }) => !isLost)
        .toSorted((one, other) => other.usd - one.usd);
      if (largest) largest.isLost = true;
    },
    /** The run is over, and has cost what it noted. What is still under way counts in full. */
    end() {
      running.delete(meter);
      if (!id || !isWhole) return;
      openRecord(path).run("UPDATE calls SET usd = 0, seconds = 0, other_usd = ? WHERE id = ?", [
        spent.otherUsd + held(),
        id,
      ]);
    },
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
     * limit leaves no room. A call whose `most` is known starts only if that fits, and under the limit
     * of all runs any call does only if what it holds fits.
     */
    async hold(usd: number, most = 0) {
      const refused = () => meter.refusal(most, Math.max(usd, most));
      while (holds.size && refused()) await released.promise;
      const own: { usd: number; isLost?: boolean } = { usd };
      const room = meter.alone(() => {
        if (refused()) return false;
        holds.add(own);
        write();
        return true;
      });
      if (!room) return;
      return () => {
        if (!holds.delete(own)) return;
        if (own.isLost) spent.otherUsd += usd;
        write();
        released.resolve();
        released = Promise.withResolvers();
      };
    },
    /** What may still be spent under the limits, beside `kept`, which the run still holds for it. */
    left: (kept = 0) =>
      Math.min(
        // Without a limit for all runs that is no leave to spend it either.
        ...limits().map((limit) => ("why" in limit ? 0 : limit.usd - limit.gone + kept)),
      ),
    /** What is spent against a limit, once that leaves no more than `margin`. */
    reached(margin = 0) {
      for (const limit of limits()) {
        if ("why" in limit) return limit.why;
        const left = limit.usd - limit.gone;
        if (left > margin) continue;
        const where = left > 0 ? "too near" : "at or over";
        return `${limit.spent(limit.gone)}, ${where} the $${limit.usd.toFixed(2)} ${limit.name}`;
      }
    },
    /** Why no call starts, one that can cost up to `needs` included, or `ofAll` under the shared limit. */
    refusal(needs = 0, ofAll = needs) {
      const all = limits();
      for (const limit of all) {
        const refused = refusalUnder(limit, limit === all.at(-1) ? ofAll : needs, "call");
        if (refused) return refused;
      }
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

  const known = dearest(path, harness, "text") ?? guess ?? taken?.usd;
  if (known !== undefined) {
    // Its own limit can leave it less than such runs have cost.
    const own = ownLimit();
    id = start(own ? Math.max(0, Math.min(known, own.usd - own.gone)) : known);
  }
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
