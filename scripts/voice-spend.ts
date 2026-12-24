/**
 * What test calls cost on this machine.
 *
 *   bun scripts/voice-spend.ts           the last seven days by harness
 *
 * Agents place calls from worktrees that are gone afterwards, so the record lives outside them. A
 * call is noted with an estimate before it dials, and a run that dies keeps that estimate.
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { priceVoiceUsage } from "../apps/control/src/usage-pricing.ts";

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
  // The first statement can already meet another run that is writing.
  database.run("PRAGMA busy_timeout = 10000");
  database.run(`CREATE TABLE IF NOT EXISTS calls (
    id TEXT PRIMARY KEY, day TEXT NOT NULL, started_at TEXT NOT NULL, harness TEXT NOT NULL,
    line TEXT NOT NULL, reserved_usd REAL NOT NULL, usd REAL, seconds REAL) STRICT`);
  return database;
}

const dayOf = (at: Date) => at.toLocaleDateString("sv-SE");

export type CallNote = { settle(actual: { usd: number; seconds: number }): void };

export function noteCall(
  call: { harness?: string; line: CallLine; usd: number },
  { path = defaultPath(), now = new Date() } = {},
): CallNote {
  const id = crypto.randomUUID();
  const harness = call.harness ?? basename(Bun.main, ".ts");
  using database = openRecord(path);
  database.run(
    "INSERT INTO calls (id, day, started_at, harness, line, reserved_usd) VALUES (?, ?, ?, ?, ?, ?)",
    [id, dayOf(now), now.toISOString(), harness, call.line, call.usd],
  );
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
}
