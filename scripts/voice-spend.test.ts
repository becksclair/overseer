import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveUsd, noteCall, spendByDay } from "./voice-spend.ts";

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

test("a finished call counts for what it cost, and a run that died keeps its estimate", () => {
  const path = record();
  noteCall(call(0.9), { path, now }).settle({ usd: 0.1, seconds: 60 });
  noteCall(call(0.8), { path, now });
  const [day] = spendByDay({ path });
  expect(day).toMatchObject({ calls: 2, minutes: 1 });
  expect(day!.usd).toBeCloseTo(0.9);
});

test("days and lines are listed apart", () => {
  const path = record();
  noteCall(call(1), { path, now });
  noteCall({ ...call(0.01), line: "rehearsal" }, { path, now });
  noteCall(call(1), { path, now: new Date(now.getTime() + 86_400_000) });
  expect(spendByDay({ path }).map(({ day, line }) => `${day} ${line}`)).toEqual([
    "2026-12-25 live",
    "2026-12-24 live",
    "2026-12-24 rehearsal",
  ]);
  expect(spendByDay({ path, since: "2026-12-25" })).toHaveLength(1);
});
