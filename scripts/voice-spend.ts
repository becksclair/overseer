/**
 * What test calls cost on this machine, and a daily limit they cannot pass together.
 *
 *   bun scripts/voice-spend.ts           the last seven days by harness
 *
 * GPT-Live bills by the minute for each session, so a call between two of them costs twice. Agents
 * place calls in parallel from worktrees that are gone afterwards. The record therefore lives
 * outside them, and a call reserves its cost before it dials. A run that dies keeps its reservation.
 *
 * `OVERSEER_VOICE_TEST_DAILY_USD` changes the limit. It is the owner's to raise.
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { priceVoiceUsage } from "../apps/control/src/usage-pricing.ts";

export const DEFAULT_DAILY_USD = 5;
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

function openRecord(path: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const database = new Database(path);
  // The first statement can already meet another run that is reserving.
  database.run("PRAGMA busy_timeout = 10000");
  database.run(`CREATE TABLE IF NOT EXISTS calls (
    id TEXT PRIMARY KEY, day TEXT NOT NULL, started_at TEXT NOT NULL, harness TEXT NOT NULL,
    line TEXT NOT NULL, reserved_usd REAL NOT NULL, usd REAL, seconds REAL) STRICT`);
  return database;
}

const dayOf = (at: Date) => at.toLocaleDateString("sv-SE");

export function dailyLimit(value = process.env.OVERSEER_VOICE_TEST_DAILY_USD) {
  if (value === undefined || !value.trim()) return DEFAULT_DAILY_USD;
  const limit = Number(value);
  if (!Number.isFinite(limit) || limit < 0)
    throw new Error("OVERSEER_VOICE_TEST_DAILY_USD must be an amount in dollars");
  return limit;
}

export type Reservation = { settle(actual: { usd: number; seconds: number }): void };

/** Throws before a live call is dialed when the day's calls would pass the limit. */
export function reserveCall(
  call: { harness?: string; line: CallLine; usd: number },
  { path = defaultPath(), limit = dailyLimit(), now = new Date() } = {},
): Reservation {
  const id = crypto.randomUUID();
  const day = dayOf(now);
  const harness = call.harness ?? basename(Bun.main, ".ts");
  using database = openRecord(path);
  database
    .transaction(() => {
      const { spent } = database
        .query<{ spent: number }, [string]>(
          "SELECT coalesce(sum(coalesce(usd, reserved_usd)), 0) AS spent FROM calls WHERE day = ?",
        )
        .get(day)!;
      // A rehearsal costs a fraction of a cent and is what a refused live call falls back to.
      if (call.line === "live" && spent + call.usd > limit)
        throw new Error(
          `This live call could cost $${call.usd.toFixed(2)}. Test calls have used or reserved $${spent.toFixed(2)} of today's $${limit.toFixed(2)}. ` +
            "Iterate on a rehearsal and keep live calls for what only a voice can show. " +
            "Only the owner raises OVERSEER_VOICE_TEST_DAILY_USD.",
        );
      database.run(
        "INSERT INTO calls (id, day, started_at, harness, line, reserved_usd) VALUES (?, ?, ?, ?, ?, ?)",
        [id, day, now.toISOString(), harness, call.line, call.usd],
      );
    })
    .immediate();
  return {
    settle({ usd, seconds }) {
      using record = openRecord(path);
      record.run("UPDATE calls SET usd = ?, seconds = ? WHERE id = ?", [usd, seconds, id]);
    },
  };
}

export function spendByDay({ path = defaultPath(), since = "" } = {}) {
  using database = openRecord(path);
  return database
    .query<
      { day: string; harness: string; line: string; calls: number; minutes: number; usd: number },
      [string]
    >(
      `SELECT day, harness, line, count(*) AS calls, coalesce(sum(seconds), 0) / 60 AS minutes,
         sum(coalesce(usd, reserved_usd)) AS usd
       FROM calls WHERE day >= ? GROUP BY day, harness, line ORDER BY day DESC, usd DESC`,
    )
    .all(since);
}

if (import.meta.main) {
  const since = dayOf(new Date(Date.now() - 6 * 86_400_000));
  console.table(
    spendByDay({ since }).map(({ minutes, usd, ...row }) =>
      Object.assign(row, { minutes: minutes.toFixed(1), usd: usd.toFixed(3) }),
    ),
  );
  console.log(`Daily limit: $${dailyLimit().toFixed(2)}`);
}
