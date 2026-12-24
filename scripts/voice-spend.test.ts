import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dailyLimit, DEFAULT_DAILY_USD, liveUsd, reserveCall, spendByDay } from "./voice-spend.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function record() {
  const directory = mkdtempSync(join(tmpdir(), "voice-spend-"));
  directories.push(directory);
  return join(directory, "spend.sqlite");
}

const now = new Date("2026-12-24T12:00:00");
const call = (usd: number) => ({ harness: "test", line: "live" as const, usd });

test("a live minute costs five cents for each session, and a session at least 15 seconds", () => {
  expect(liveUsd(2, 60)).toBeCloseTo(0.1);
  expect(liveUsd(1, 60)).toBeCloseTo(0.05);
  expect(liveUsd(2, 1)).toBeCloseTo(0.025);
  expect(liveUsd(2, 0)).toBe(0);
});

test("calls that are still running count against the day, so parallel runs cannot pass it together", () => {
  const path = record();
  reserveCall(call(0.6), { path, limit: 1, now });
  expect(() => reserveCall(call(0.6), { path, limit: 1, now })).toThrow("today's $1.00");
  // The refused call left nothing behind.
  expect(spendByDay({ path })).toMatchObject([{ calls: 1, usd: 0.6 }]);
});

test("a finished call counts for what it cost, and a run that died keeps its reservation", () => {
  const path = record();
  const first = reserveCall(call(0.9), { path, limit: 1, now });
  first.settle({ usd: 0.1, seconds: 60 });
  reserveCall(call(0.8), { path, limit: 1, now });
  expect(() => reserveCall(call(0.2), { path, limit: 1, now })).toThrow();
  expect(spendByDay({ path })[0]!.usd).toBeCloseTo(0.9);
});

test("a rehearsal goes ahead when live calls no longer can", () => {
  const path = record();
  reserveCall(call(1), { path, limit: 1, now });
  expect(() => reserveCall(call(0.1), { path, limit: 1, now })).toThrow();
  reserveCall({ ...call(0.01), line: "rehearsal" }, { path, limit: 1, now });
  expect(spendByDay({ path }).map(({ line }) => line)).toEqual(["live", "rehearsal"]);
});

test("the next day starts from nothing", () => {
  const path = record();
  reserveCall(call(1), { path, limit: 1, now });
  const tomorrow = new Date(now.getTime() + 86_400_000);
  reserveCall(call(1), { path, limit: 1, now: tomorrow });
  expect(spendByDay({ path, since: "2026-12-25" })).toHaveLength(1);
});

test("the owner's limit replaces the default, and one that is not an amount stops the run", () => {
  expect(dailyLimit(undefined)).toBe(DEFAULT_DAILY_USD);
  expect(dailyLimit("")).toBe(DEFAULT_DAILY_USD);
  expect(dailyLimit("12.5")).toBe(12.5);
  expect(dailyLimit("0")).toBe(0);
  expect(() => dailyLimit("lots")).toThrow("amount in dollars");
});
