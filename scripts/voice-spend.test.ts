import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askModel } from "./voice-rehearsal.ts";
import { LimitReached, liveUsd, meterCalls, noteCall, spendByDay } from "./voice-spend.ts";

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
  expect(spendByDay({ path, since: new Date("2026-12-25T00:00") })).toHaveLength(1);
});

test("a call is filed under its thread and purpose, with what it spent besides the voices", () => {
  const path = record();
  const env = { T3CODE_THREAD_ID: "codes", OVERSEER_VOICE_PURPOSE: "final proof" };
  noteCall(call(1), { path, now, env }).settle({
    usd: 0.3,
    seconds: 180,
    openaiUsd: 0.04,
    otherUsd: 0.01,
  });
  noteCall(call(1), { path, now, env: {} });
  const [unnoted, codes] = spendByDay({ path, by: "thread" });
  expect(unnoted).toMatchObject({ of: "(not noted)", usd: 1 });
  expect(codes).toMatchObject({ of: "codes", voices: 0.3, openai: 0.04, other: 0.01 });
  expect(codes!.usd).toBeCloseTo(0.35);
  expect(spendByDay({ path, by: "purpose" }).map(({ of }) => of)).toContain("final proof");
});

test("a script's model calls are one line, noted as each answers", () => {
  const path = record();
  const meter = meterCalls({ harness: "probe", path, env: {} });
  expect(spendByDay({ path })).toEqual([]);
  meter.add("openai", 0.01);
  meter.add("fireworks", 0.02);
  // What `askModel` does with the response's usage.
  meter.openai.usd += 0.005;

  const [row, ...more] = spendByDay({ path });
  expect(more).toEqual([]);
  expect(row).toMatchObject({ of: "probe", line: "text", voices: 0 });
  expect(row!.openai).toBeCloseTo(0.015);
  expect(row!.other).toBeCloseTo(0.02);
  expect(meter.usd).toBeCloseTo(0.035);
  expect(meter.refusal()).toBeUndefined();
});

test("reported usage is priced, or taken at what the provider says it cost", () => {
  const meter = meterCalls({ path: record(), env: {} });
  // What a classifier or the Brain hands its `onUsage`, passed on its own.
  const { observe } = meter;
  observe({ provider: "openai", model: "gpt-6-luna", inputTokens: 1_000_000, outputTokens: 0 });
  observe({
    provider: "fireworks",
    model: "any",
    inputTokens: 1,
    outputTokens: 1,
    reportedCostUsd: 0.2,
  });
  expect(meter.openai.usd).toBeGreaterThan(0);
  expect(meter.usd - meter.openai.usd).toBeCloseTo(0.2);
});

test("a limit is for everything run for one purpose, and no call starts once it is spent", () => {
  const path = record();
  const env = { OVERSEER_VOICE_PURPOSE: "baseline" };
  const meter = meterCalls({ limitUsd: 1, path, env });
  noteCall(call(0.6), { path, env });
  noteCall(call(5), { path, env: { OVERSEER_VOICE_PURPOSE: "another" } });
  meter.add("openai", 0.3);
  expect(() => meter.allow()).not.toThrow();

  meter.add("fireworks", 0.1);
  expect(() => meter.allow()).toThrow('$1.000 is spent for "baseline"');

  const alone = meterCalls({ limitUsd: 0.5, path, env: {} });
  alone.add("openai", 0.4);
  expect(alone.refusal()).toBeUndefined();
  alone.add("openai", 0.1);
  expect(alone.refusal()).toContain("by this run");
  expect(() => meterCalls({ limitUsd: Number("two"), path })).toThrow("dollars");
});

test("calls started side by side hold their cost back, and cannot pass the limit together", async () => {
  const path = record();
  const env = { OVERSEER_VOICE_PURPOSE: "side by side" };
  const meter = meterCalls({ limitUsd: 0.03, path, env });
  const first = await meter.hold(0.02);
  const second = await meter.hold(0.02);
  let third: unknown = "waiting";
  const waiting = meter.hold(0.02).then((release) => (third = release));
  // What a run that dies now would leave behind, and what another script finds taken.
  expect(spendByDay({ path })[0]!.usd).toBeCloseTo(0.04);
  expect(meterCalls({ limitUsd: 0.03, path, env }).refusal()).toContain("$0.040");
  expect(third).toBe("waiting");

  // The first answers for a fraction of what was held for it, which makes room.
  meter.add("openai", 0.001);
  first!();
  await waiting;
  expect(third).toBeInstanceOf(Function);

  meter.add("openai", 0.03);
  second!();
  (third as () => void)();
  expect(await meter.hold(0.02)).toBeUndefined();
  expect(spendByDay({ path })[0]!.usd).toBeCloseTo(0.031);
});

test("a judge starts only if the most it can cost fits beside what is under way", async () => {
  const meter = meterCalls({ limitUsd: 0.03, path: record(), env: {} });
  // One that could pass the limit by itself does not start, though nothing is spent yet.
  await expect(meter.openai.hold(0.031)).rejects.toThrow("passes the $0.03 limit");

  const first = await meter.openai.hold(0.02);
  let second: unknown = "waiting";
  const waiting = meter.openai.hold(0.02).then((release) => (second = release));
  await Bun.sleep(0);
  expect(second).toBe("waiting");

  meter.add("openai", 0.001);
  first();
  await waiting;
  expect(second).toBeInstanceOf(Function);
});

test("no other run can write the record between a hold's look and its booking", async () => {
  const path = record();
  noteCall(call(0), { path, env: {} });
  using other = new Database(path);
  other.run("PRAGMA busy_timeout = 0");
  // Tried each time the meter reads what it runs for, which it does as it looks and as it books.
  const free: boolean[] = [];
  const env = {
    get OVERSEER_VOICE_PURPOSE() {
      try {
        other.run("BEGIN IMMEDIATE");
        other.run("ROLLBACK");
        free.push(true);
      } catch {
        free.push(false);
      }
      return "side by side";
    },
  };
  const meter = meterCalls({ limitUsd: 1, path, env });

  expect(await meter.hold(0.5)).toBeDefined();
  expect(free.length).toBeGreaterThan(0);
  expect(free).not.toContain(true);
});

test("a judge that got no answer stays in the books at the most it could cost", async () => {
  const path = record();
  const meter = meterCalls({ limitUsd: 1, path, env: {} });
  const request = { instructions: "Read", input: [], format: {} };
  const read = () => askModel("test", "gpt-6-luna", request, meter.openai);
  const network = spyOn(globalThis, "fetch").mockImplementation((async () => {
    throw new Error("The line dropped");
  }) as unknown as typeof fetch);
  try {
    await expect(read()).rejects.toThrow("The line dropped");
    // Its 1,500 tokens of answer alone, on a model at $0.50 a million of them.
    expect(spendByDay({ path })[0]!.usd).toBeGreaterThan(0.00075);
    const unanswered = meter.usd;

    // A request the service refuses is not billed.
    network.mockImplementation(
      (async () => new Response("No", { status: 500 })) as unknown as typeof fetch,
    );
    await expect(read()).rejects.toThrow("HTTP 500");
    expect(meter.usd).toBe(unanswered);
    expect(spendByDay({ path })[0]!.usd).toBeCloseTo(unanswered, 9);
  } finally {
    network.mockRestore();
  }
});

test("judges asked side by side start only while the limit has room", async () => {
  // Room for the most one of them can cost, and not for another beside what the first did cost.
  const meter = meterCalls({ limitUsd: 0.0008, path: record(), env: {} });
  const network = spyOn(globalThis, "fetch").mockImplementation((async () =>
    Response.json({
      output: [{ content: [{ type: "output_text", text: "read" }] }],
      usage: { input_tokens: 1_000, output_tokens: 100 },
    })) as unknown as typeof fetch);
  try {
    const read = () =>
      askModel("test", "gpt-6-luna", { instructions: "Read", input: [], format: {} }, meter.openai);
    const readings = await Promise.allSettled([read(), read(), read()]);

    expect(network).toHaveBeenCalledTimes(1);
    expect(readings.map(({ status }) => status)).toEqual(["fulfilled", "rejected", "rejected"]);
    expect((readings[1] as PromiseRejectedResult).reason).toBeInstanceOf(LimitReached);
  } finally {
    network.mockRestore();
  }
});

test("the awareness eval starts no conversation once its purpose has spent the limit", async () => {
  const home = mkdtempSync(join(tmpdir(), "voice-spend-"));
  directories.push(home);
  noteCall(call(0.5), {
    path: join(home, ".overseer", "voice-tests.sqlite"),
    env: { OVERSEER_VOICE_PURPOSE: "baseline" },
  });
  const started = Bun.spawn(
    ["bun", "--no-env-file", "live-awareness-eval.ts", "--scenario", "ten-jobs", "--limit", "0.5"],
    {
      cwd: import.meta.dir,
      env: { PATH: process.env.PATH!, HOME: home, OVERSEER_VOICE_PURPOSE: "baseline" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, said] = await Promise.all([started.exited, new Response(started.stderr).text()]);
  expect(said).toContain('$0.500 is spent for "baseline"');
  // Spoiled for the limit, and not a fault of the run.
  expect(code).toBe(2);
});

test("a record from before the columns were added is kept and extended", () => {
  const path = record();
  const old = new Database(path);
  old.run(`CREATE TABLE calls (
    id TEXT PRIMARY KEY, day TEXT NOT NULL, started_at TEXT NOT NULL, harness TEXT NOT NULL,
    line TEXT NOT NULL, reserved_usd REAL NOT NULL, usd REAL, seconds REAL) STRICT`);
  old.run(
    "INSERT INTO calls VALUES ('a', '2026-12-24', '2026-12-24T11:00:00Z', 'old', 'live', 1, 0.5, 60)",
  );
  old.close();
  noteCall(call(0.2), { path, now });
  expect(spendByDay({ path }).map(({ of, usd }) => [of, usd])).toEqual([
    ["old", 0.5],
    ["test", 0.2],
  ]);
});
