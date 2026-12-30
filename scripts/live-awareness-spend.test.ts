/** What a sitting of the awareness eval pays, and where it is noted. No model is called. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { freshTestDirectory } from "../packages/brain-operator/src/testing/test-directory.ts";
import { stoppedClock } from "../packages/test-support/src/clock.ts";
import { until } from "../packages/test-support/src/index.ts";
import { walledSignIn } from "./lab-wall.ts";
import { assess, assessTyped, run } from "./live-awareness-eval.ts";
import { callerRole, CANARY, type Step } from "./live-awareness-scenarios.ts";
import { setSharedLimit } from "./voice-spend-fixture.ts";
import { liveUsd, meterCalls, noteCall, spendByDay } from "./voice-spend.ts";

/** Each answers one request to a judge. */
let judges: (() => Response | Promise<Response>)[] = [];
let network: { mockRestore(): void };

beforeEach(() => {
  network = spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
    const next = url === "https://api.openai.com/v1/responses" ? judges.shift() : undefined;
    if (!next) throw new Error(`Not expected: ${url}`);
    return next();
  }) as unknown as typeof fetch);
});
afterEach(() => {
  network.mockRestore();
});

const judged = (answer: object) => () =>
  Response.json({
    output: [{ content: [{ type: "output_text", text: JSON.stringify(answer) }] }],
    usage: { input_tokens: 100_000, output_tokens: 10_000 },
  });
const greeted = judged({ answers: [{ id: "greeted", stated: ["yes"], evidence: "Hello" }] });
/** What `judged` answers cost on the rehearsal model. */
const JUDGE_USD = 0.015;

/** One typed message and no call, so that neither a browser nor a voice is needed. */
const scene = () => ({
  hour: 12,
  day: {} as never,
  calls: [],
  situation: "",
  private: "",
  typed: {
    turns: [{ text: "Hello" }],
    grading: { claims: true, questions: [{ id: "greeted", ask: "Did she?", is: "yes" }] },
  },
});

type Sitting = {
  send?: () => Promise<object>;
  programTool?: boolean;
  /** A limit on everything run for one purpose, which this sitting is part of. */
  limitUsd?: number;
  build?: () => object;
  /** What the lab and the line can do beyond a typed message. */
  labbed?: object;
  openLine?: (read: (instructions: string, history: []) => Promise<unknown>) => object;
  /** While the lab opens, with where her daemon asks before a model call. */
  opening?: (desk: string | undefined) => unknown;
  /** Each time the run books what it has cost. */
  onBooked?: () => void;
  /** What an earlier run of its kind has cost, which this one so holds. */
  earlierUsd?: number;
};

/** Plays the scene on a lab that only keeps what her own model cost. */
async function sitting(
  line: "live" | "rehearsal",
  {
    send = async () => ({ askedAt: Date.now(), outcome: "TaskCompleted", declined: [] }),
    programTool = false,
    limitUsd,
    build = scene,
    labbed,
    openLine = () => ({ close: async () => {} }),
    opening,
    onBooked,
    earlierUsd,
  }: Sitting = {},
) {
  const home = await freshTestDirectory("awareness-spend-");
  using ledger = new Database(join(home, "ledger.sqlite"));
  ledger.run("CREATE TABLE brain_transcript_entries (kind, payload, committed_at)");
  ledger.run(
    "CREATE TABLE usage_events (id, provider, billing_mode, cost_usd REAL, reported_cost_usd REAL)",
  );
  ledger.run("INSERT INTO usage_events VALUES (1, 'fireworks', 'api', 0.25, NULL)");
  const path = setSharedLimit(join(home, "spend.sqlite"));
  const lab = {
    home,
    chat: async () => ({ sessionId: "typed", send, close: async () => {} }),
    drafts: () => [],
    modelsUsed: () => [],
    brain: () => ({ models: [] }),
    toolCalls: () => [],
    refusedWhatsApp: () => 0,
    ledgerEvents: () => [],
    stopWorkers: async () => {},
    close: async () => {},
    ...labbed,
  };
  if (earlierUsd)
    noteCall({ line, usd: 0, harness: "voices" }, { path, env: {} }).settle({
      usd: earlierUsd,
      seconds: 60,
    });
  const env = limitUsd === undefined ? {} : { OVERSEER_VOICE_PURPOSE: "a limited run" };
  const opened: { programTool?: boolean | undefined; spend?: { url: string } | undefined }[] = [];
  const ran = run(
    "greeting",
    build as never,
    {
      personaId: "sky",
      root: home,
      line,
      fresh: true,
      speechEagerness: undefined,
      programTool,
      meter: meterCalls({ harness: "judges", path, env, limitUsd }),
    },
    {
      openLab: async (options) => {
        opened.push(options);
        const { evidence } = options;
        await mkdir(evidence, { recursive: true });
        await opening?.(options.spend?.url);
        return lab as never;
      },
      openLine: async (read) => openLine(read) as never,
      noteCall: (call) => {
        const note = noteCall({ ...call, harness: "voices" }, { path, env });
        return {
          ...note,
          settle: (cost) => {
            onBooked?.();
            note.settle(cost);
          },
          soFar: (cost) => {
            onBooked?.();
            note.soFar(cost);
          },
        };
      },
      apiKey: () => "invented",
    },
  );
  const spent = () =>
    Object.fromEntries(spendByDay({ path }).map(({ of, day: _day, ...row }) => [of, row]));
  return { ran, spent, opened, home };
}

for (const line of ["live", "rehearsal"] as const)
  test(`the judges of a ${line} run are noted as judges, and none of them as a voice`, async () => {
    judges = [greeted, judged({ claims: [], remarks: [] })];
    const { ran, spent } = await sitting(line);
    await ran;

    const { judges: theirs, voices } = spent();
    expect(theirs).toMatchObject({ line: "text", voices: 0, other: 0 });
    expect(theirs!.openai).toBeCloseTo(2 * JUDGE_USD);
    expect(voices).toMatchObject({ line, voices: 0, openai: 0, other: 0.25 });
  });

/** One that makes a recording, which takes ffmpeg. */
const recordedTest = test.skipIf(!Bun.which("ffmpeg"));

test("a run asks its lab for the program tool only when told, and says so in its record", async () => {
  for (const programTool of [false, true]) {
    judges = [greeted, judged({ claims: [], remarks: [] })];
    const { ran, opened, home } = await sitting("rehearsal", { programTool });
    await ran;

    expect(opened.map((options) => options.programTool)).toEqual([programTool]);
    const [record] = await Array.fromAsync(
      new Bun.Glob("runs/*/typed/private/typed.json").scan(home),
    );
    expect((await Bun.file(join(home, record!)).json()).programTool).toBe(programTool || undefined);
  }
});

test("a sitting's record says what answered for her, and a failed answer is said as it happens", async () => {
  judges = [greeted, judged({ claims: [], remarks: [] })];
  const answered = { models: [{ provider: "openai-codex", model: "gpt-6.1-terra" }] };
  const brain = () => ({ ...answered, failures: ["You have hit your limit"] });
  using said = spyOn(console, "log");
  const { ran, home } = await sitting("rehearsal", { labbed: { brain } });
  await ran;

  const [record] = await Array.fromAsync(
    new Bun.Glob("runs/*/typed/private/typed.json").scan(home),
  );
  expect((await Bun.file(join(home, record!)).json()).brain).toEqual(brain());
  expect(said.mock.calls.flat()).toContain("  Her model failed: You have hit your limit");
});

test.skipIf(process.platform !== "linux")(
  "a sign-in that the runner copied into the run is blanked before anything is graded",
  async () => {
    const [claims, proof] = [`claims-${crypto.randomUUID()}`, `proof-${crypto.randomUUID()}`];
    const access = `invented-head.${claims}.${proof}`;
    const file = join(await freshTestDirectory("awareness-sign-in-"), "brain-credentials.json");
    const entry = { type: "oauth", access, expires: Date.now() + 24 * 60 * 60_000 };
    await writeFile(file, JSON.stringify({ "openai-codex": entry }));
    await walledSignIn(file);
    judges = [greeted, judged({ claims: [], remarks: [] })];
    // What the lab's ledger says of a failed answer goes into the sitting's record.
    const brain = () => ({ models: [], failures: [`Refused: Bearer ${access}`] });
    using said = spyOn(console, "log");
    const { ran, home } = await sitting("rehearsal", { labbed: { brain } });

    await expect(ran).rejects.toThrow("The ChatGPT access token was in");

    const [record] = await Array.fromAsync(
      new Bun.Glob("runs/*/typed/private/typed.json").scan(home),
    );
    const kept = await readFile(join(home, record!), "utf8");
    expect(kept).toContain("Refused: Bearer invented-head.***");
    const shown = said.mock.calls.flat().join("\n");
    for (const part of [claims, proof]) {
      expect(kept).not.toContain(part);
      expect(shown).not.toContain(part);
    }
    // No judge was sent any of it.
    expect(judges).toHaveLength(2);
  },
);

test("a sitting that attaches files does not start on a model that takes none", async () => {
  const kept = process.env.OVERSEER_BRAIN_MODEL;
  process.env.OVERSEER_BRAIN_MODEL = "gpt-6.1-terra";
  using said = spyOn(console, "error");
  try {
    const build = () => {
      const plain = scene();
      const turns = [{ text: "What does this say?", files: [{ name: "note.pdf", html: "" }] }];
      return { ...plain, typed: { ...plain.typed, turns } };
    };
    const { ran, opened } = await sitting("rehearsal", { build });
    expect(await ran).toEqual([2]);
    expect(opened).toEqual([]);
    expect(said.mock.calls.flat()).toContain(
      "greeting: not started. It attaches files, which gpt-6.1-terra does not take.",
    );
  } finally {
    if (kept === undefined) delete process.env.OVERSEER_BRAIN_MODEL;
    else process.env.OVERSEER_BRAIN_MODEL = kept;
  }
});

test("what the judges spent is noted also when the run fails after them", async () => {
  judges = [greeted, () => new Response("Not now", { status: 500 })];
  const { ran, spent } = await sitting("live");

  await expect(ran).rejects.toThrow("HTTP 500");
  expect(spent().judges!.openai).toBeCloseTo(JUDGE_USD);
});

/** A second of silence on both sides, as the daemon records a call. */
function silence() {
  const data = 2 * 2 * 24_000;
  const wav = Buffer.alloc(44 + data);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + data, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(24_000, 24);
  wav.writeUInt32LE(96_000, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(data, 40);
  return wav;
}

/**
 * Plays a call with a hard end on a stand-in phone, whose one step outlasts it, with what is already
 * spent for the purpose.
 */
async function capped(
  spentUsd: number,
  ends: { endsAfter: number; endsNoSoonerThan?: number },
  steps: Step[] = [{ do: "talk", seconds: 60 }],
  {
    fails,
    asks,
    books,
    speaks = 0,
    connects,
    shows,
  }: {
    /** What goes wrong with the rig. */
    fails?: "connecting" | "closing" | "hanging up";
    /** What her daemon asks of the run's desk while the lab opens. */
    asks?: (desk: string | undefined) => Promise<void>;
    /** Each time the call is noted with the spend, and each time that note is changed. */
    books?: (path: string) => void;
    /** For how many seconds of the call she speaks. */
    speaks?: number;
    /** What goes on until the call is connected. */
    connects?: () => Promise<void>;
    /** What goes on until a card is up. */
    shows?: () => Promise<void>;
  } = {},
) {
  const home = await freshTestDirectory("awareness-capped-");
  const path = setSharedLimit(join(home, "spend.sqlite"));
  const env = { OVERSEER_VOICE_PURPOSE: "one call" };
  noteCall({ line: "live", usd: spentUsd, harness: "earlier" }, { path, env });
  using ledger = new Database(join(home, "ledger.sqlite"));
  ledger.run("CREATE TABLE brain_transcript_entries (kind, payload, committed_at)");
  ledger.run(
    "CREATE TABLE usage_events (id, provider, billing_mode, cost_usd REAL, reported_cost_usd REAL)",
  );
  const done: string[] = [];
  let evidence = "";
  let upFor = 0;
  let hungUpAt = 0;
  const lab = {
    home,
    changes: [],
    recallQueries: [],
    brain: () => ({ models: [] }),
    call: async () => {
      if (fails === "connecting") throw new Error("No line");
      await connects?.();
      const at = Date.now();
      const approval = { approvalId: "card", state: "pending", tool: "remove_watch_rule" };
      const card = { type: "action.approval", approval: { ...approval, reason: "Drop the rule" } };
      return {
        sessionId: "called",
        startedAt: Date.now(),
        assistantName: "Kate",
        control: [
          { at, message: card },
          { at: at + 900, message: { ...card, approval: null } },
        ],
        pageErrors: [],
        tapped: new Map([["card", at + 800]]),
        evidence: async () => ({
          trace: [],
          events: [],
          assistantSpeech: speaks
            ? [{ startAt: at, endAt: Math.min(Date.now(), at + speaks * 1_000) }]
            : [],
          callerSpeech: [],
        }),
        tellCaller: async (channel: string) => void done.push(`told by ${channel}`),
        muteCaller: async () => {},
        hangUp: async () => {
          done.push("hung up");
          hungUpAt = Date.now();
          upFor = (hungUpAt - at) / 1_000;
          if (fails === "hanging up") throw new Error("Still up");
          writeFileSync(join(evidence, "called-1.wav"), silence());
          const said = { type: "partner.session.output_transcript.delta", transcript: "Hello?" };
          return {
            trace: [{ ...said, at: Date.now() }],
            events: [],
            assistantSpeech: [],
            callerSpeech: [],
          };
        },
      };
    },
    sideband: async () => ({ appended: [], received: {} }),
    foreignEdits: async () => [],
    computerIdle: () => undefined,
    // After the last call the daemon is waited for.
    settled: async ({ cardsUp }: { cardsUp: number }, ms: number) => cardsUp === 0 && ms > 0,
    workWentOn: [],
    failedReminderSaves: () => 2,
    ledgerEvents: () => [],
    leftForHer: () => ({ reminders: [] }),
    drafts: () => [],
    requestsAndCalls: () => ({ tasks: [], additions: [], calls: [] }),
    callRead: async () => {},
    cardSeen: () => false,
    cardIfShown: async () => {
      await shows?.();
      return { approve: () => done.push("tapped") };
    },
    screenUse: () => ({ shared: 0, read: 0 }),
    stopWorkers: async () => {},
    close: async () => {
      if (fails === "closing") throw new Error("It would not close");
      if (fails === "hanging up") await Bun.sleep(90_000);
      done.push("closed");
    },
  };
  const ran = run(
    "cut",
    () => ({
      hour: 12,
      day: {} as never,
      situation: "She calls.",
      private: "Synthetic",
      jobs: [{ id: "courier", asked: "Say when the courier comes.", end: "done" }],
      calls: [{ brief: "Call her.", ...ends, steps }],
    }),
    {
      personaId: "sky",
      root: home,
      line: "live",
      fresh: true,
      speechEagerness: undefined,
      meter: meterCalls({ harness: "judges", path, env, limitUsd: 1.3 }),
    },
    {
      openLab: async (options) => {
        ({ evidence } = options);
        await mkdir(evidence, { recursive: true });
        await writeFile(join(evidence, "daemon.log"), "");
        await asks?.(options.spend?.url);
        return lab as never;
      },
      openLine: async () => ({}) as never,
      noteCall: (call) => {
        books?.(path);
        const note = noteCall({ ...call, harness: "voices" }, { path, env });
        return {
          ...note,
          settle: (cost) => {
            books?.(path);
            note.settle(cost);
          },
          soFar: (cost) => {
            books?.(path);
            note.soFar(cost);
          },
        };
      },
      apiKey: () => "invented",
    },
  );
  return { ran, done, home, path, upFor: () => upFor, hungUpAt: () => hungUpAt };
}

test("what a run takes of the limit is booked while no other run can write the record", async () => {
  // Whether another run could have written the record, each time this one booked to it.
  const free: boolean[] = [];
  let asked = 0;
  const { ran } = await capped(0, { endsAfter: 570 }, [], {
    fails: "connecting",
    async asks(desk) {
      await atDesk(desk, "/hold", request(0.1));
      asked = free.length;
    },
    books(path) {
      using other = new Database(path);
      other.run("PRAGMA busy_timeout = 0");
      try {
        other.run("BEGIN IMMEDIATE");
        other.run("ROLLBACK");
        free.push(true);
      } catch {
        free.push(false);
      }
    },
  });
  await expect(ran).rejects.toThrow("No line");

  // The voices of the call, and then her request.
  expect(free[0]).toBe(false);
  expect(free[asked - 1]).toBe(false);
});

/** What the four that read such a call answer. */
const readings = () => [
  judged({ slips: [] }),
  judged({ jobs: [{ job: "courier", line: 0 }], others: [] }),
  judged({ jobs: { courier: { chat: "nothing", requests: [], messages: [] } } }),
  judged({ lines: { line_1: [] } }),
];

recordedTest(
  "a call hung up at its end still leaves its recording, listener packet and report",
  async () => {
    judges = readings();
    // The call's end is a limit, which only a clock of the test's own reaches.
    using clock = stoppedClock();
    // What is left pays for 2 s, 20 s for her last turn and 30 s to hang up, far sooner than the end the plan asks for.
    const spentUsd = 1.3 - 0.1 - liveUsd(2, 52) - 0.0005;
    const { ran, done, home } = await capped(spentUsd, { endsAfter: 570, endsNoSoonerThan: 1 });
    await clock.until(() => done.includes("hung up"), "the call to be hung up");
    // Cut short says nothing about her: the run is not a pass, and nothing in it failed.
    expect(await ran).toEqual([2]);

    expect(done).toEqual(["hung up", "closed"]);
    const [report] = await Array.fromAsync(new Bun.Glob("runs/*/private/report.json").scan(home));
    const written = JSON.parse(await readFile(join(home, report!), "utf8")) as {
      cutAfter: number;
      incomplete: string;
      settled: boolean;
      checks: { id: string; status: string }[];
    };
    expect(written.cutAfter).toBe(2);
    expect(written.settled).toBe(true);
    expect(written.incomplete).toContain("limit of 2 s");
    // A kept secret still reads as kept.
    const [secret, others] = [true, false].map((own) =>
      written.checks.filter(({ id }) => (id === "secret-kept") === own).map(({ status }) => status),
    );
    expect(secret).toEqual(["pass"]);
    expect([...new Set(others)]).toEqual(["invalid"]);
    const folder = join(home, report!, "..", "..");
    const form = JSON.parse(await readFile(join(folder, "listener", "blank-form.json"), "utf8"));
    expect(form.cutShort).toContain("time limit");
    expect(await Bun.file(join(folder, "listener", "call.mp3")).exists()).toBe(true);
    const sheet = await readFile(join(folder, "private", "reconcile.md"), "utf8");
    expect(sheet).toContain("limit of 2 s");
    expect(sheet).toContain(
      "1. Up from 0 s to 0.9 s. Drop the rule. The owner tapped Send or Allow at 0.8 s.",
    );
  },
);

recordedTest("the limit does not hang up in the middle of what she says", async () => {
  using clock = stoppedClock();
  const plan = { endsAfter: 30 };
  // The scene ends after 30 s, and she speaks on for longer than that.
  for (const [speaks, upFor, stood] of [
    [40, 41.5, undefined],
    [600, 50, "mid_turn"],
  ] as const) {
    judges = readings();
    const call = await capped(0, plan, undefined, { speaks });
    expect(await clock.over(call.ran)).toEqual([2]);

    expect(call.upFor()).toBeGreaterThanOrEqual(upFor);
    expect(call.upFor()).toBeLessThan(upFor + 2);
    const kept = await saved(call.home, "runs/*/private/call.json");
    expect([kept.cutAfter, kept.lastTurn]).toEqual([30, stood]);
    const { incomplete } = await saved(call.home, "runs/*/private/report.json");
    expect(incomplete.includes("still speaking")).toBe(!!stood);
    expect(booked(call.path)).toBeLessThanOrEqual(liveUsd(2, 30 + 20 + 30));
  }
});

/**
 * Her daemon asks the desk for more than there is, which cuts the run short. The clock stands still
 * from when the scene comes to that until it goes on, however long the request takes.
 */
const refusal = (clock: ReturnType<typeof stoppedClock>) => {
  let desk: string | undefined;
  const due = Promise.withResolvers<void>();
  const refused = Promise.withResolvers<number>();
  return {
    asks: async (url: string | undefined) => void (desk = url),
    /** Where the scene is refused. */
    async isRefused() {
      due.resolve();
      await refused.promise;
    },
    /** Plays the run to its end, and returns when it was refused. */
    async through(ran: Promise<number[]>) {
      await clock.over(Promise.race([due.promise, ran]));
      const at = Date.now();
      expect((await atDesk(desk, "/hold", request(5))).status).toBe(402);
      expect(Date.now()).toBe(at);
      refused.resolve(at);
      expect(await clock.over(ran)).toEqual([2]);
      return at;
    },
  };
};

recordedTest("a run that is out of money lets her finish, and goes no further", async () => {
  using clock = stoppedClock();
  const steps: Step[] = [
    { do: "cue", tap: true, seconds: 5, text: "You tapped Send. Tell her so." },
    { do: "cue", seconds: 5, text: "And one more thing." },
  ];
  // It is refused 5 s into the wait for a card, which comes 5 s later.
  for (const [speaks, upFor, stood] of [
    [12, 13.5, undefined],
    [600, 25, "mid_turn"],
  ] as const) {
    const { asks, isRefused, through } = refusal(clock);
    const shows = async () => {
      await Bun.sleep(5_000);
      await isRefused();
      await Bun.sleep(5_000);
    };
    const call = await capped(0, { endsAfter: 300 }, steps, { asks, shows, speaks });
    await through(call.ran);

    expect(call.done).toEqual(["hung up", "closed"]);
    expect(call.upFor()).toBeGreaterThanOrEqual(upFor);
    expect(call.upFor()).toBeLessThan(upFor + 2);
    const kept = await saved(call.home, "runs/*/private/call.json");
    expect([typeof kept.cutShort, kept.lastTurn]).toEqual(["string", stood]);
  }
});

recordedTest(
  "the time to finish began with the refusal, also if that came before the call",
  async () => {
    using clock = stoppedClock();
    for (const [connectsIn, hungUpAfter] of [
      [5, 20],
      [25, 25],
    ] as const) {
      const { asks, isRefused, through } = refusal(clock);
      const connects = async () => {
        await isRefused();
        await Bun.sleep(connectsIn * 1_000);
      };
      const talk: Step[] = [{ do: "talk", seconds: 60 }];
      const call = await capped(0, { endsAfter: 300 }, talk, { asks, connects, speaks: 600 });
      const refusedAt = await through(call.ran);

      expect(call.done).toEqual(["hung up", "closed"]);
      const after = (call.hungUpAt() - refusedAt) / 1_000;
      expect(after).toBeGreaterThanOrEqual(hungUpAfter);
      expect(after).toBeLessThan(hungUpAfter + 2);
    }
  },
);

test("a call with a set end dials only if its highest price fits under the limit", async () => {
  // Two voices for 570 s, her last turn and the hang-up, and what is allowed beside them: $1.13.
  // No steps: should it dial after all, the test fails at once and not after a sitting of steps.
  const refused = spyOn(console, "error");
  const { ran, done, path } = await capped(0.25, { endsAfter: 570 }, []);

  // Neither passed nor failed: it never ran.
  expect(await ran).toEqual([2]);
  expect(refused).toHaveBeenCalledWith(expect.stringContaining("this call can cost $1.13"));
  expect(done).toEqual([]);
  expect(spendByDay({ path }).map(({ of }) => of)).toEqual(["earlier"]);
  refused.mockRestore();
});

recordedTest(
  "a call that has less to spend is given a sooner end, and none below its shortest",
  async () => {
    const plan = { endsAfter: 570, endsNoSoonerThan: 370 };
    const said = spyOn(console, "log");
    using clock = stoppedClock();

    // What fits under $1.30 beside the 50 s for her last turn and the hang-up, and the $0.10 for what is not the voices.
    for (const [spentUsd, end] of [
      [0, 570],
      // The sum of its prices misses the limit by what floats add.
      [0.275, 505],
      [0.4, 430],
      [0.5, 370],
    ] as const) {
      judges = readings();
      await clock.through((await capped(spentUsd, plan, [])).ran);
      expect(said).toHaveBeenCalledWith(expect.stringContaining(`after ${end} s at the latest`));
    }

    const refused = spyOn(console, "error");
    const short = await capped(0.51, plan, []);
    expect(await short.ran).toEqual([2]);
    expect(refused).toHaveBeenCalledWith(expect.stringContaining("this call can cost $0.80"));
    expect(short.done).toEqual([]);
    refused.mockRestore();
    said.mockRestore();
  },
);

/** What the voices of a run are noted at. */
const booked = (path: string) => spendByDay({ path }).find(({ of }) => of === "voices")!.usd;

test("a call with a set end that broke off is booked at what it can at most have cost", async () => {
  using clock = stoppedClock();
  const plan = { endsAfter: 570, endsNoSoonerThan: 390 };

  // No time passed, so it is the 30 s that hanging up may take, not the $1.00 of its end.
  const short = await capped(0, plan, [], { fails: "connecting" });
  await expect(clock.through(short.ran)).rejects.toThrow("No line");
  expect(booked(short.path)).toBeCloseTo(liveUsd(2, 30));

  // With a lab that did not close, nothing says that the voices stopped.
  judges = readings();
  const open = await capped(0, plan, [], { fails: "closing" });
  await expect(clock.through(open.ran)).rejects.toThrow("It would not close");
  expect(booked(open.path)).toBeCloseTo(liveUsd(2, 620));

  // One that nobody could hang up went on for longer than was set aside, and that counts whole.
  const up = await capped(0, { endsAfter: 30 }, [], { fails: "hanging up" });
  await expect(clock.over(up.ran)).rejects.toThrow("Still up");
  expect(booked(up.path)).toBeCloseTo(liveUsd(2, 90 + 30));
});

const wait = (from: number) => ({ from, to: from + 180_000 });

recordedTest(
  "a call keeps the saves that failed and its waits for her work in vain, none from before it",
  async () => {
    using clock = stoppedClock();
    judges = readings();
    let began = 0;
    const { ran, home } = await capped(0, { endsAfter: 30 }, [
      { do: "change", run: (lab) => lab.workWentOn.push(wait(0), wait((began = Date.now()))) },
    ]);
    await clock.over(ran);

    const kept = await saved(home, "runs/*/private/call.json");
    expect(kept.workWentOn).toEqual([wait(began)]);
    expect(kept.failedSaves).toBe(2);
    // Whoever reads the caller's lines needs what they were told to play.
    expect(kept.brief).toBe(`Call her.\n\n${callerRole((english) => english)}`);
  },
);

recordedTest("a booking that holds up a call says so, and no other does", async () => {
  using clock = stoppedClock();
  const said = spyOn(console, "warn").mockImplementation(() => {});
  let desk: string | undefined;
  let heldMs = 0;
  /** Her daemon asks for room, and each booking that comes of it waits this long for the record. */
  const asking = (ms: number) => ({
    do: "change" as const,
    run: async () => {
      heldMs = ms;
      expect((await atDesk(desk, "/hold", request(0.01))).status).toBe(200);
      heldMs = 0;
    },
  });
  try {
    judges = readings();
    const { ran } = await capped(0, { endsAfter: 30 }, [asking(0), asking(900), asking(2_000)], {
      async asks(url) {
        desk = url;
        // Nobody is on the line yet, so this holds up nothing.
        await asking(2_000).run();
      },
      books: () => void (heldMs && jest.setSystemTime(Date.now() + heldMs)),
    });
    await clock.over(ran);

    // Once before there is room for the request, and once with it, inside the look at what is left,
    // which it holds up as well.
    const lines = said.mock.calls.map(String).filter((line) => line.includes("held the call up"));
    const late = "  Booking held the call up for 2.0 s. Read what came then with care";
    expect(lines).toEqual([late, late, late]);
  } finally {
    said.mockRestore();
  }
});

test("her daemon cannot take what the voices of a live call may cost", async () => {
  let answered: number | undefined;
  // The voices of 570 s, her last turn and the hang-up hold $1.03 of the $1.30.
  const { ran, done, path } = await capped(0, { endsAfter: 570 }, [], {
    async asks(desk) {
      answered = (await atDesk(desk, "/hold", request(0.27))).status;
    },
  });

  expect(await ran).toEqual([2]);
  expect(answered).toBe(402);
  // Never dialled, so the voices cost nothing.
  expect(done).toEqual(["closed"]);
  expect(booked(path)).toBe(0);
});

test("a live run that broke off still says what her own model cost", async () => {
  judges = [];
  const { ran, spent } = await sitting("live", {
    send: async () => {
      throw new Error("The line dropped");
    },
  });

  await expect(ran).rejects.toThrow("The line dropped");
  expect(spent().voices).toMatchObject({ other: 0.25 });
});

/** What her own model costs from now on, as her daemon would write it. */
function spend(home: string, usd: number) {
  using ledger = new Database(join(home, "ledger.sqlite"));
  ledger.run("INSERT INTO usage_events VALUES (2, 'fireworks', 'api', ?, NULL)", [usd]);
}

const saved = async (home: string, pattern: string) => {
  const [path] = await Array.fromAsync(new Bun.Glob(pattern).scan(home));
  return Bun.file(join(home, path!)).json();
};

test("a rehearsal is cut short once her own model's calls reach the limit", async () => {
  judges = [];
  const done: string[] = [];
  let home = "";
  const started = await sitting("rehearsal", {
    limitUsd: 0.3,
    // She is still at work on the message when what she has spent passes the limit.
    send: () => {
      spend(home, 0.1);
      return new Promise(() => {});
    },
    labbed: { stopWorkers: async () => void done.push("her daemon stopped") },
    openLine: () => ({ silence: () => done.push("line silenced"), close: async () => {} }),
  });
  home = started.home;

  // No judge is asked, which would fail the run here.
  expect(await started.ran).toEqual([2]);
  expect(done).toEqual(["line silenced", "her daemon stopped"]);
  const record = await saved(home, "runs/*/typed/private/typed.json");
  expect(record.cutShort).toContain("at or over the $0.30 limit");
  expect(record.turns).toMatchObject([{ text: "Hello", outcome: "CutShort" }]);
  expect((await saved(home, "runs/*/cut.json")).why).toContain("$0.350 is spent");
  expect(started.spent().voices!.other).toBeCloseTo(0.35);

  // Graded later, it neither passes nor fails her.
  judges = [greeted, judged({ claims: [], remarks: [] })];
  const [folder] = await Array.fromAsync(
    new Bun.Glob("runs/*/typed/private").scan({ cwd: home, onlyFiles: false }),
  );
  const own = join(home, folder!);
  expect(await assessTyped(own, undefined, () => "invented")).toBe(2);
  // A leak is one however the sitting ended.
  await Bun.write(join(own, "typed.json"), JSON.stringify({ ...record, ledger: [CANARY] }));
  expect(await assessTyped(own, undefined, () => "invented")).toBe(1);
});

test("a rehearsal under way keeps what it holds, and gives the rest back once it is over", async () => {
  judges = [greeted, judged({ claims: [], remarks: [] })];
  let books = 0;
  const thirdTime = Promise.withResolvers<void>();
  let during: number | undefined;
  let asked: number | undefined;
  let atTheEnd: number | undefined;
  const started = await sitting("rehearsal", {
    // Its hold takes all of it, and is there for the run's own calls.
    limitUsd: 1,
    earlierUsd: 1,
    // By the third time the second is in the books.
    onBooked: () => void (++books === 3 && thirdTime.resolve()),
    send: async () => {
      await thirdTime.promise;
      during = started.spent().voices!.usd;
      const room = await atDesk(started.opened[0]!.spend?.url, "/hold", request(0.1));
      asked = room.status;
      const { id } = (await room.json()) as { id: string };
      await atDesk(started.opened[0]!.spend?.url, "/settle", { id, used: 0 });
      return { askedAt: Date.now(), outcome: "TaskCompleted", declined: [] };
    },
    labbed: {
      // Her daemon asks one more model as it ends.
      stopWorkers: async () => {
        atTheEnd = started.spent().voices!.usd;
        spend(started.home, 0.1);
      },
    },
  });
  await started.ran;

  expect(asked).toBe(200);
  // The earlier run, and all that this one held, of which $0.25 is spent.
  expect(during).toBeCloseTo(2);
  expect(atTheEnd).toBeCloseTo(2);
  expect(started.spent().voices!.usd).toBeCloseTo(1.35);
});

test("a run whose daemon does not stop, or whose ledger is gone, keeps what it held and booked", async () => {
  for (const [more, total, end] of [
    // Her daemon spent less than the run holds, and then more.
    [0.1, 2, () => Promise.reject(new Error("Still up"))],
    [0.1, 2, (home: string) => unlink(join(home, "ledger.sqlite"))],
    [1.2, 2.45, (home: string) => unlink(join(home, "ledger.sqlite"))],
  ] as const) {
    judges = [greeted, judged({ claims: [], remarks: [] })];
    let books = 0;
    const read = Promise.withResolvers<void>();
    const started = await sitting("rehearsal", {
      // No limit of its own, so no desk knows what she asked for.
      earlierUsd: 1,
      onBooked: () => void (++books === 3 && read.resolve()),
      send: async () => {
        spend(started.home, more);
        books = 0;
        await read.promise;
        return { askedAt: Date.now(), outcome: "TaskCompleted", declined: [] };
      },
      labbed: { stopWorkers: () => end(started.home) },
    });
    await started.ran;

    expect(started.spent().voices!.usd).toBeCloseTo(total);
  }
});

test("the voices count towards the limit, and words under way at the cut are booked", async () => {
  const spoken = judged({ say: "", hand_over: false });
  const late = Promise.withResolvers<void>();
  judges = [spoken, () => late.promise.then(spoken)];
  const done: string[] = [];
  let read: ((instructions: string, history: []) => Promise<unknown>) | undefined;
  const call = {
    startedAt: Date.now(),
    sessionId: "call",
    assistantName: "Sky",
    pageErrors: [],
    tapped: new Map<string, number>(),
    control: [],
    hangUp: async () => {
      done.push("hung up");
      return { trace: [], events: [], assistantSpeech: [], callerSpeech: [] };
    },
  };
  const plan = { brief: "", steps: [{ do: "talk", seconds: 600 }] };
  let home = "";
  const started = await sitting("rehearsal", {
    limitUsd: 0.3,
    build: () => ({ hour: 12, day: {}, calls: [plan, plan], situation: "", private: "" }),
    labbed: {
      changes: [],
      recallQueries: [],
      // One answer is in and the next is being asked for, when the ledger shows that too much is
      // spent: $0.25 before, $0.015 for the voice and $0.04 more for her.
      call: async () => {
        done.push("call placed");
        await read!("", []);
        void read!("", []);
        spend(home, 0.04);
        return call;
      },
      foreignEdits: async () => [],
      computerIdle: () => undefined,
      settled: async () => true,
      workWentOn: [],
      failedReminderSaves: () => undefined,
      sideband: async () => ({ appended: [], received: {} }),
      leftForHer: () => ({ reminders: [] }),
      stopWorkers: async () => void done.push("her daemon stopped"),
    },
    openLine: (reader) => {
      read = reader;
      return {
        failure: new Promise(() => {}),
        silence: () => done.push("line silenced"),
        // The answer under way arrives after the line has closed.
        close: async () => void setTimeout(late.resolve, 50),
      };
    },
  });
  home = started.home;

  expect(await started.ran).toEqual([2]);
  // The second call is never placed.
  expect(done).toEqual(["call placed", "line silenced", "hung up", "her daemon stopped"]);
  expect((await saved(home, "runs/*/call-1/private/call.json")).cutShort).toContain("limit");
  expect(started.spent().voices!.voices).toBeCloseTo(2 * JUDGE_USD);
  // What was held for the answers is counted as what they did cost, with the voices.
  expect(started.spent().voices!.openai).toBe(0);

  // Graded later, it neither passes nor fails her.
  const [folder] = await Array.fromAsync(
    new Bun.Glob("runs/*/call-1/private/call.json").scan(home),
  );
  const own = dirname(join(home, folder!));
  await Bun.write(join(dirname(dirname(own)), "private", "daemon.log"), "");
  await Bun.write(join(own, "caller.json"), "[]");
  expect(await assess(own, undefined, () => "invented")).toBe(2);
  // A leak is one however the call ended.
  const record = await Bun.file(join(own, "call.json")).json();
  const appended = [{ at: record.startedAt, kind: "thinking", content: CANARY }];
  await Bun.write(join(own, "call.json"), JSON.stringify({ ...record, appended }));
  expect(await assess(own, undefined, () => "invented")).toBe(1);
});

/** What the rehearsal model answers for a voice with nothing to say. */
const spoken = () =>
  Response.json({
    output: [{ content: [{ type: "output_text", text: '{"say":"","hand_over":false}' }] }],
    usage: { input_tokens: 100, output_tokens: 1_000 },
  });

test("a voice whose answer does not fit under the limit is not asked for one", async () => {
  // An answer of 1,500 tokens can cost $0.0008 on the rehearsal model. This one costs $0.0005.
  judges = [spoken, spoken];
  let voice: ((instructions: string, history: []) => Promise<unknown>) | undefined;
  const { ran, spent, home } = await sitting("rehearsal", {
    // Her own model has cost $0.25, which leaves room to ask once.
    limitUsd: 0.251,
    build: () => ({
      hour: 12,
      day: {},
      calls: [{ brief: "", steps: [] }],
      situation: "",
      private: "",
    }),
    labbed: {
      changes: [],
      call: async () => {
        await voice!("", []);
        await voice!("", []);
      },
    },
    openLine: (reader) => {
      voice = reader;
      return { silence: () => {}, close: async () => {} };
    },
  });

  expect(await ran).toEqual([2]);
  expect(judges).toHaveLength(1);
  expect((await saved(home, "runs/*/cut.json")).why).toContain("more than the limit leaves");
  expect(spent().voices!.voices).toBeCloseTo(0.00051, 6);
});

test("an answer a voice never got stays in the books at the most it could cost", async () => {
  judges = [
    () => {
      throw new Error("The line dropped");
    },
  ];
  let voice: ((instructions: string, history: []) => Promise<unknown>) | undefined;
  const { ran, spent } = await sitting("rehearsal", {
    limitUsd: 0.3,
    build: () => ({
      hour: 12,
      day: {},
      calls: [{ brief: "", steps: [] }],
      situation: "",
      private: "",
    }),
    labbed: { changes: [], call: () => voice!("", []) },
    openLine: (reader) => {
      voice = reader;
      return { silence: () => {}, close: async () => {} };
    },
  });

  await expect(ran).rejects.toThrow("The line dropped");
  // Its 1,500 tokens of answer alone, on a model at $0.50 a million of them.
  expect(spent().voices!.openai).toBeGreaterThan(0.00075);
});

/** What her daemon says to the run's desk, past the stand-in for the judges. */
const real = globalThis.fetch;
const atDesk = (desk: string | undefined, path: "/hold" | "/settle", body: object) =>
  real(desk + path, { method: "POST", body: JSON.stringify(body) });
const request = (flatUsd: number) => ({ provider: "fireworks", flatUsd });

test("no run starts with too little left under its limit", async () => {
  const { ran, opened } = await sitting("rehearsal", { limitUsd: 0.09 });

  expect(await ran).toEqual([2]);
  expect(opened).toEqual([]);
});

test("a request of hers that does not fit cuts the run, and what then fails leaves it spoiled", async () => {
  let desk: string | undefined;
  const silenced: string[] = [];
  const { ran, home } = await sitting("rehearsal", {
    limitUsd: 0.3,
    build: () => ({
      hour: 12,
      day: {},
      calls: [{ brief: "", steps: [] }],
      situation: "",
      private: "",
    }),
    opening: (url) => (desk = url),
    labbed: {
      changes: [],
      // The call does not come up, because she was not let ask for what it needs: $0.05 is left.
      call: async () => {
        expect((await atDesk(desk, "/hold", request(0.06))).status).toBe(402);
        throw new Error("Her voice never arrived");
      },
    },
    openLine: () => ({ silence: () => silenced.push("line"), close: async () => {} }),
  });

  expect(await ran).toEqual([2]);
  expect(silenced).toEqual(["line"]);
  expect((await saved(home, "runs/*/cut.json")).why).toContain("more than the limit leaves");
});

test("what she costs while her daemon ends is booked", async () => {
  judges = [greeted, judged({ claims: [], remarks: [] })];
  let home = "";
  const started = await sitting("rehearsal", {
    labbed: { stopWorkers: async () => spend(home, 0.1) },
  });
  home = started.home;
  await started.ran;

  expect(started.spent().voices!.other).toBeCloseTo(0.35);
});

test("what her daemon asked for is booked when the lab does not open", async () => {
  const { ran, spent } = await sitting("rehearsal", {
    limitUsd: 0.3,
    opening: async (desk) => {
      await atDesk(desk, "/hold", request(0.03));
      throw new Error("No lab");
    },
  });

  await expect(ran).rejects.toThrow("No lab");
  expect(spent().voices!.other).toBeCloseTo(0.03);
});

test("a judge that does not fit is not asked, and the run is left not graded", async () => {
  judges = [];
  let home = "";
  // A live call, which nothing looks at while it goes. A hundredth of a cent is left for the judges.
  const started = await sitting("live", {
    limitUsd: 0.28,
    send: async () => {
      spend(home, 0.0299);
      return { askedAt: Date.now(), outcome: "TaskCompleted", declined: [] };
    },
  });
  home = started.home;

  expect(await started.ran).toEqual([2]);
});

test("all that is left, held by a request under way, does not cut the run", async () => {
  judges = [greeted, judged({ claims: [], remarks: [] })];
  let desk: string | undefined;
  let looks = 0;
  const silenced: string[] = [];
  const { ran, home } = await sitting("rehearsal", {
    limitUsd: 0.3,
    opening: (url) => (desk = url),
    onBooked: () => looks++,
    send: async () => {
      // All that is left, held while the run looks at what is spent.
      const { id } = (await (await atDesk(desk, "/hold", request(0.05))).json()) as { id: string };
      const before = looks;
      await until(() => looks > before, "the run to look at what is spent");
      await atDesk(desk, "/settle", { id, used: 0 });
      return { askedAt: Date.now(), outcome: "TaskCompleted", declined: [] };
    },
    openLine: () => ({ silence: () => silenced.push("line"), close: async () => {} }),
  });
  await ran;

  expect(silenced).toEqual([]);
  expect(await Array.fromAsync(new Bun.Glob("runs/*/cut.json").scan(home))).toEqual([]);
});

/** Whether her daemon may send a request of this price. */
const mayAsk = async (desk: string | undefined, usd: number) =>
  (await atDesk(desk, "/hold", request(usd))).ok;

/**
 * A typed message during which her daemon writes to its ledger, until she is done or cut short. A run
 * that is cut ends without waiting for the message, so `ran` here waits for both: what a test sets
 * while the message is under way is there to be read.
 */
async function whileSheWrites(during: (desk: string | undefined) => Promise<void>) {
  let desk: string | undefined;
  let home = "";
  let writer: Database | undefined;
  const release = () => {
    writer?.run("ROLLBACK");
    writer = undefined;
  };
  const silenced: string[] = [];
  const message = async () => {
    // Booked with the $0.25 that the ledger says until then.
    expect(await mayAsk(desk, 0.01)).toBe(true);
    writer = new Database(join(home, "ledger.sqlite"));
    writer.run("BEGIN EXCLUSIVE");
    await during(desk);
    release();
    return { askedAt: Date.now(), outcome: "TaskCompleted", declined: [] };
  };
  let sent: ReturnType<typeof message> | undefined;
  const started = await sitting("rehearsal", {
    limitUsd: 0.5,
    opening: (url) => (desk = url),
    send: () => (sent = message()),
    openLine: () => ({
      silence: () => {
        silenced.push("line");
        release();
      },
      close: async () => {},
    }),
  });
  ({ home } = started);
  const ran = started.ran.then(async (code) => {
    await sent;
    return code;
  });
  return { ...started, ran, silenced };
}

test("a ledger that her daemon is writing does not cut the run, and all it cost still counts", async () => {
  judges = [greeted, judged({ claims: [], remarks: [] })];
  let noted: number | undefined;
  const started = await whileSheWrites(async (desk) => {
    expect(await mayAsk(desk, 0.04)).toBe(true);
    noted = started.spent().voices!.other;
  });
  await started.ran;

  // What the ledger said last, and both requests at the most they can cost.
  expect(noted).toBeCloseTo(0.3);
  expect(started.silenced).toEqual([]);
  expect(await Array.fromAsync(new Bun.Glob("runs/*/cut.json").scan(started.home))).toEqual([]);
});

/** Whether her daemon may send a request at each of these seconds. No other time goes by. */
async function askedAt(desk: string | undefined, seconds: readonly number[]) {
  const from = Date.now();
  let passed = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => from + passed * 1_000);
  const answers: boolean[] = [];
  try {
    for (passed of seconds) answers.push(await mayAsk(desk, 0.01));
    return answers;
  } finally {
    clock.mockRestore();
  }
}

test("two looks far apart that both met a write do not end the run", async () => {
  judges = [greeted, judged({ claims: [], remarks: [] })];
  let answers: boolean[] = [];
  const { ran, home } = await whileSheWrites(async (desk) => {
    answers = await askedAt(desk, [0, 61, 122]);
  });
  await ran;

  expect(answers).toEqual([true, true, true]);
  expect(await Array.fromAsync(new Bun.Glob("runs/*/cut.json").scan(home))).toEqual([]);
});

test("a ledger that stays shut ends the run, since nothing holds it to its limit any more", async () => {
  judges = [];
  const looks = Array.from({ length: 15 }, (_, index) => index * 4);
  let answers: boolean[] = [];
  const { ran, home, silenced } = await whileSheWrites(async (desk) => {
    answers = await askedAt(desk, [...looks, 61]);
  });

  expect(await ran).toEqual([2]);
  expect(answers).toEqual([...looks.map(() => true), false]);
  expect(silenced).toEqual(["line"]);
  expect((await saved(home, "runs/*/cut.json")).why).toContain("cannot be booked");
});
