import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { askModel } from "./voice-rehearsal.ts";
import { setSharedLimit } from "./voice-spend-fixture.ts";
import { LimitReached, liveUsd, meterCalls, noteCall, spendByDay } from "./voice-spend.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function record() {
  const directory = mkdtempSync(join(tmpdir(), "voice-spend-"));
  directories.push(directory);
  return setSharedLimit(join(directory, "spend.sqlite"));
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
  noteCall(call(0.8), { path, now });
  noteCall(call(0.9), { path, now }).settle({ usd: 0.1, seconds: 60 });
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
  noteCall(call(1), { path, now, env: {} });
  noteCall(call(1), { path, now, env }).settle({
    usd: 0.3,
    seconds: 180,
    openaiUsd: 0.04,
    otherUsd: 0.01,
  });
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
    path: setSharedLimit(join(home, ".overseer", "voice-tests.sqlite")),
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

/** A run on code from before the record had a write-ahead log. It leaves the file as it is. */
function olderRun(path: string) {
  const database = new Database(path);
  database.run("PRAGMA busy_timeout = 60000");
  return database;
}
/** An open connection learns that the mode has changed only as it reads. */
const modeOf = (database: Database) => {
  database.query("SELECT count(*) FROM calls").get();
  return database.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()!.journal_mode;
};
const spentIn = (path: string) => spendByDay({ path }).reduce((sum, { usd }) => sum + usd, 0);

/** A record as older code made it, with one call for $0.50 in it. */
function olderRecord() {
  const path = record();
  const older = olderRun(path);
  older.run("PRAGMA journal_mode = DELETE");
  older.run(`CREATE TABLE calls (
    id TEXT PRIMARY KEY, day TEXT NOT NULL, started_at TEXT NOT NULL, harness TEXT NOT NULL,
    line TEXT NOT NULL, reserved_usd REAL NOT NULL, usd REAL, seconds REAL, thread TEXT,
    branch TEXT, purpose TEXT, openai_usd REAL, other_usd REAL) STRICT`);
  const book = (id: string, usd: number) =>
    older.run(
      `INSERT INTO calls (id, day, started_at, harness, line, reserved_usd, purpose)
       VALUES (?, '2026-12-24', '2026-12-24T11:00:00Z', 'older', 'live', ?, 'both')`,
      [id, usd],
    );
  book("a", 0.5);
  return { path, older, book };
}

test("a run on older code and one on this one see what the other books in the same record", () => {
  const { path, older, book } = olderRecord();
  const meter = meterCalls({ limitUsd: 2, path, env: { OVERSEER_VOICE_PURPOSE: "both" } });
  meter.add("openai", 0.25);
  // The older run had the record open before it was changed.
  expect(modeOf(older)).toBe("wal");
  const all = "SELECT sum(coalesce(usd, reserved_usd) + coalesce(openai_usd, 0)) AS usd FROM calls";
  expect(older.query<{ usd: number }, []>(all).get()!.usd).toBeCloseTo(0.75, 8);
  book("b", 1);
  expect(meter.left()).toBeCloseTo(0.25, 8);
  // One that is started later finds it changed.
  const later = olderRun(path);
  later.run("UPDATE calls SET usd = 1.2 WHERE id = 'b'");
  expect(meter.left()).toBeCloseTo(0.05, 8);
  later.close();
  older.close();
});

test("a record that somebody is in is not waited for, and the next booking changes it", () => {
  const { path, older } = olderRecord();
  older.run("BEGIN IMMEDIATE");
  expect(spentIn(path)).toBe(0.5);
  expect(modeOf(older)).toBe("delete");
  older.run("COMMIT");
  noteCall(call(0.2), { path, now });
  expect(modeOf(older)).toBe("wal");
  expect(spentIn(path)).toBeCloseTo(0.7, 8);
  older.close();
});

test("a run that found somebody in the record stops waiting for the disk once another changes it", () => {
  const { path, older } = olderRecord();
  const pragmas = spyOn(Database.prototype, "run");
  const isFast = () => pragmas.mock.calls.some(([sql]) => sql === "PRAGMA synchronous = NORMAL");
  try {
    older.run("BEGIN IMMEDIATE");
    expect(spentIn(path)).toBe(0.5);
    older.run("COMMIT");
    expect(isFast()).toBe(false);
    older.run("PRAGMA journal_mode = WAL");
    noteCall(call(0.2), { path, now });
    expect(isFast()).toBe(true);
  } finally {
    pragmas.mockRestore();
  }
  older.close();
});

/** Another run, in a process of its own. `meter`, `path` and `say` are at hand. */
const ownProcess = (path: string, limitUsd: number | undefined, does: string) =>
  Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--eval",
      `import { holdRun, meterCalls, noteCall } from ${JSON.stringify(join(import.meta.dir, "voice-spend.ts"))};
       const path = ${JSON.stringify(path)};
       const meter = meterCalls({ limitUsd: ${limitUsd}, path });
       const say = (what) => process.stdout.write(what + "\\n");
       ${does}`,
    ],
    {
      env: { PATH: process.env.PATH, OVERSEER_VOICE_PURPOSE: "both" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    },
  );

test("a run that is killed leaves in the books all that it had booked", async () => {
  const { path, older } = olderRecord();
  older.close();
  const run = ownProcess(
    path,
    5,
    `for (let i = 0; i < 20; i++) meter.add("openai", 0.01);
     await meter.hold(0.3);
     process.kill(process.pid, "SIGKILL");`,
  );
  await run.exited;
  expect(run.signalCode).toBe("SIGKILL");
  expect(spentIn(path)).toBeCloseTo(0.5 + 0.2 + 0.3, 8);
});

/** Six runs that each try `does` at the same moment, and which of them got in. */
async function atOnce(path: string, limitUsd: number | undefined, does: string) {
  const runs = Array.from({ length: 6 }, () =>
    ownProcess(
      path,
      limitUsd,
      `say("ready");
       for await (const _ of console) break;
       say((${does}) ? "in" : "out");
       // Killed, so that what it holds stays.
       process.kill(process.pid, "SIGKILL");`,
    ),
  );
  const outputs = runs.map((run) => run.stdout.pipeThrough(new TextDecoderStream()).getReader());
  for (const output of outputs) expect((await output.read()).value).toBe("ready\n");
  for (const { stdin } of runs) {
    stdin.write("go\n");
    void stdin.end();
  }
  const answers = await Promise.all(outputs.map(async (output) => (await output.read()).value));
  await Promise.all(runs.map(({ exited }) => exited));
  return answers.map((answer) => answer!.trim()).toSorted();
}
const HALF_GOT_IN = ["in", "in", "in", "out", "out", "out"];

test("runs that book at the same moment cannot pass the limit together", async () => {
  const { path, older } = olderRecord();
  // $1 is left of the limit.
  expect(await atOnce(path, 1.5, "await meter.hold(0.3, 0.3)")).toEqual(HALF_GOT_IN);
  expect(spentIn(path)).toBeCloseTo(0.5 + 0.9, 8);
  older.close();
});

test("runs that start at the same moment cannot take the last room of the shared limit twice", async () => {
  const { path, older } = olderRecord();
  setSharedLimit(path, 1.5);
  const start = `(() => {
    try { return noteCall({ line: "live", usd: 0.3 }, { path }); } catch {}
  })()`;
  expect(await atOnce(path, undefined, start)).toEqual(HALF_GOT_IN);
  expect(spentIn(path)).toBeCloseTo(0.5 + 0.9, 8);
  older.close();
});

test("without a limit for all runs, or with one that says nothing clear, no run starts", () => {
  const path = record();
  const file = join(dirname(path), "voice-tests-limit.json");
  const unclear = [
    "",
    "null",
    "5",
    '{"usd": 5}',
    '{"usd": "5", "since": "2026-12-24"}',
    '{"usd": 1e999, "since": "2026-12-24"}',
  ];
  for (const text of unclear) {
    writeFileSync(file, text);
    expect(() => noteCall(call(0.1), { path, now })).toThrow("does not say");
  }
  // Nothing booked until then would count against it.
  setSharedLimit(path, 5, "9999-01-01T00:00Z");
  expect(() => noteCall(call(0.1), { path, now })).toThrow("No paid test run starts before 9999");
  rmSync(file);
  expect(() => noteCall(call(0.1), { path, now })).toThrow("No paid test run starts without");
  expect(() => meterCalls({ usd: 0.1, path, env: {} })).toThrow(LimitReached);
  // One that was made before it was known what it costs starts no call either.
  expect(meterCalls({ path, env: {} }).refusal()).toContain("No paid test run starts without");
  expect(spendByDay({ path })).toEqual([]);
});

test("what was spent before the limit's start does not count against it", () => {
  const path = record();
  noteCall(call(5), { path, now });
  setSharedLimit(path, 1, new Date(now.getTime() + 60_000).toISOString());
  noteCall(call(0.6), { path, now: new Date(now.getTime() + 60_000) });
  expect(() => noteCall(call(0.6), { path, now: new Date(now.getTime() + 120_000) })).toThrow(
    "$0.600 is spent and held by all test runs",
  );
});

test("a run that is under way starts no further call once all runs have spent the limit", async () => {
  const path = setSharedLimit(record(), 1);
  // It sets no limit of its own.
  const meter = meterCalls({ harness: "probe", usd: 0.4, path, env: {} });
  const release = await meter.hold(0.1, 0.1);
  meter.add("openai", 0.1);
  release!();
  // Another run that has cost more than it held.
  noteCall({ ...call(0.5), harness: "another" }, { path, env: {} }).settle({
    usd: 0.85,
    seconds: 60,
  });

  expect(meter.left()).toBeCloseTo(0.05, 8);
  expect(await meter.hold(0.1, 0.1)).toBeUndefined();
  // Also one whose price is only a guess.
  expect(await meter.hold(0.1)).toBeUndefined();
  expect(meter.refusal(0.1)).toContain("$0.950 is spent and held by all test runs");
  await expect(meter.openai.hold(0.1)).rejects.toThrow(LimitReached);
  expect(await meter.hold(0.04, 0.04)).toBeFunction();
  meter.add("openai", 0.05);
  expect(meter.reached()).toContain("at or over the $1.00 shared limit");
});

test("a run holds what the dearest of its kind have cost, and its script's guess only at first", () => {
  const path = record();
  const usd = () => spentIn(path);
  const first = noteCall(call(0.05), { path, now });
  expect(usd()).toBeCloseTo(0.05);
  first.settle({ usd: 0.3, seconds: 60, openaiUsd: 0.15 });
  noteCall({ ...call(0.05), line: "rehearsal" }, { path, now }).settle({ usd: 9, seconds: 60 });
  noteCall({ ...call(0.05), harness: "another" }, { path, now }).settle({ usd: 9, seconds: 60 });

  noteCall(call(0.05), { path, now }).settle({ usd: 0, seconds: 0 });
  const before = usd();
  // It never settles, and says nothing of what such runs cost.
  noteCall(call(0.05), { path, now });
  expect(usd() - before).toBeCloseTo(0.45);
  // One that broke off before it cost anything tells nothing.
  noteCall({ ...call(0.05), harness: "new" }, { path, now }).settle({ usd: 0, seconds: 0 });
  noteCall({ ...call(0.05), harness: "new" }, { path, now });
  expect(usd() - before).toBeCloseTo(0.5);
  // The script knows that this one cannot cost more.
  noteCall({ ...call(0.02), isMost: true }, { path, now });
  expect(usd() - before).toBeCloseTo(0.52);
  // However many of those there are, the one that cost something is not forgotten.
  for (let i = 0; i < 25; i++)
    noteCall(call(0.05), { path, now: new Date(now.getTime() + 1_000) }).settle({
      usd: 0,
      seconds: 0,
    });
  noteCall(call(0.05), { path, now });
  expect(usd() - before).toBeCloseTo(0.97);
});

test("model calls draw on what their run holds, which is free again only once it ends by itself", async () => {
  const path = record();
  const does = `const run = meterCalls({ usd: 0.4, path });
    run.add("openai", 0.1);
    say("noted");
    for await (const _ of console) break;`;
  const seen = async (end: string) => {
    const run = ownProcess(path, undefined, does + end);
    const output = run.stdout.pipeThrough(new TextDecoderStream()).getReader();
    expect((await output.read()).value).toBe("noted\n");
    const during = spentIn(path);
    run.stdin.write("go\n");
    void run.stdin.end();
    await run.exited;
    return [during, spentIn(path)];
  };

  const [heldByKilled, afterKilled] = await seen(`process.kill(process.pid, "SIGKILL");`);
  expect(heldByKilled).toBeCloseTo(0.4, 8);
  expect(afterKilled).toBeCloseTo(0.4, 8);
  const [heldByEnded, afterEnded] = await seen("process.exit(1);");
  expect(heldByEnded).toBeCloseTo(0.8, 8);
  expect(afterEnded).toBeCloseTo(0.5, 8);
});

test("a run's first line takes the place of what it held as it took the key", async () => {
  const path = record();
  const run = ownProcess(
    path,
    undefined,
    `holdRun({ usd: 0.4 }, { path });
     holdRun({ usd: 0.4 }, { path });
     noteCall({ line: "live", usd: 0.7 }, { path });
     holdRun({ usd: 0.4 }, { path });`,
  );
  expect(await run.exited).toBe(0);
  expect(spentIn(path)).toBeCloseTo(0.7, 8);
});

/** What a run that is killed after `does` leaves held, of $1 that all runs share. */
async function left(does: string) {
  const path = setSharedLimit(record(), 1);
  const run = ownProcess(path, undefined, `${does}; process.kill(process.pid, "SIGKILL");`);
  await run.exited;
  expect(run.signalCode).toBe("SIGKILL");
  return spentIn(path);
}

test("within a run nothing makes smaller what it held as it took the key", async () => {
  const key = "holdRun({ usd: 1 }, { path })";
  // Its own limit counts what is noted for the purpose, and that is its own hold.
  expect(await left(`${key}; meterCalls({ limitUsd: 1, path })`)).toBeCloseTo(1, 8);
  // `meter` was there before the key was taken.
  expect(await left(`${key}; meter.add("openai", 0.01)`)).toBeCloseTo(1, 8);
  expect(await left(`${key}; (await meter.hold(0.2))()`)).toBeCloseTo(1, 8);
  expect(await left(`${key}; noteCall({ line: "rehearsal", usd: 0 }, { path })`)).toBeCloseTo(1, 8);
  // A line that finds no room takes the place of nothing.
  expect(
    await left(`${key}; try { noteCall({ line: "live", usd: 2 }, { path }) } catch {}`),
  ).toBeCloseTo(1, 8);
});

test("a call that says what it has cost so far keeps the rest of its hold until it is over", () => {
  const path = setSharedLimit(record(), 0.5);
  const note = noteCall(call(0.4), { path, now });
  note.soFar({ usd: 0.01, seconds: 1, openaiUsd: 0.02 });
  expect(spentIn(path)).toBeCloseTo(0.4);
  expect(note.left()).toBeCloseTo(0.37);
  expect(() => noteCall(call(0.2), { path, now })).toThrow(LimitReached);
  // More than it held counts as it comes.
  note.soFar({ usd: 0.3, seconds: 9, openaiUsd: 0.02, otherUsd: 0.1 });
  expect(spentIn(path)).toBeCloseTo(0.42);
  expect(note.left()).toBe(0);

  note.settle({ usd: 0.03, seconds: 9 });
  expect(spentIn(path)).toBeCloseTo(0.03);
});

test("calls that got no answer stay in the books, in whatever order they end", async () => {
  const path = setSharedLimit(record(), 1);
  const meter = meterCalls({ usd: 0.4, path, env: {} });
  meter.add("openai", 0.39);
  const [dear, cheap] = [await meter.hold(0.2), await meter.hold(0.1)];
  // Which of them it was cannot be told.
  meter.lost();
  cheap!();
  expect(spentIn(path)).toBeCloseTo(0.79, 8);
  // Then the other one gets none either.
  meter.lost();
  dear!();
  meter.end();
  expect(spentIn(path)).toBeCloseTo(0.79, 8);
  expect(meter.left()).toBeCloseTo(0.21, 8);

  // What a call of the run still holds is its own to spend, but only while there is a limit.
  expect(meter.left(0.3)).toBeCloseTo(0.51, 8);
  rmSync(join(dirname(path), "voice-tests-limit.json"));
  expect(meter.left(0.3)).toBe(0);
});

test("a run with a call that got no answer gives nothing back", async () => {
  const path = record();
  const run = ownProcess(
    path,
    undefined,
    `const run = meterCalls({ usd: 0.4, path });
     run.add("openai", 0.1);
     run.lost();`,
  );
  expect(await run.exited).toBe(0);
  expect(spentIn(path)).toBeCloseTo(0.4, 8);
});
