/** What a sitting of the awareness eval pays, and where it is noted. No model is called. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { freshTestDirectory } from "../packages/brain-operator/src/testing/test-directory.ts";
import { assess, assessTyped, run } from "./live-awareness-eval.ts";
import { CANARY } from "./live-awareness-scenarios.ts";
import { meterCalls, noteCall, spendByDay } from "./voice-spend.ts";

const key = process.env.OPENAI_API_KEY;
/** Each answers one request to a judge. */
let judges: (() => Response | Promise<Response>)[] = [];
let network: { mockRestore(): void };

beforeEach(() => {
  process.env.OPENAI_API_KEY = "test";
  network = spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
    const next = url === "https://api.openai.com/v1/responses" ? judges.shift() : undefined;
    if (!next) throw new Error(`Not expected: ${url}`);
    return next();
  }) as unknown as typeof fetch);
});
afterEach(() => {
  network.mockRestore();
  if (key === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = key;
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
  }: Sitting = {},
) {
  const home = await freshTestDirectory("awareness-spend-");
  using ledger = new Database(join(home, "ledger.sqlite"));
  ledger.run("CREATE TABLE brain_transcript_entries (kind, payload, committed_at)");
  ledger.run(
    "CREATE TABLE usage_events (id, provider, billing_mode, cost_usd REAL, reported_cost_usd REAL)",
  );
  ledger.run("INSERT INTO usage_events VALUES (1, 'fireworks', 'api', 0.25, NULL)");
  const path = join(home, "spend.sqlite");
  const lab = {
    home,
    chat: async () => ({ sessionId: "typed", send, close: async () => {} }),
    drafts: () => [],
    toolCalls: () => [],
    refusedWhatsApp: () => 0,
    ledgerEvents: () => [],
    close: async () => {},
    ...labbed,
  };
  const env = limitUsd === undefined ? {} : { OVERSEER_VOICE_PURPOSE: "a limited run" };
  const opened: { programTool?: boolean | undefined }[] = [];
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
        return lab as never;
      },
      openLine: async (read) => openLine(read) as never,
      noteCall: (call) => noteCall({ ...call, harness: "voices" }, { path, env }),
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

test("what the judges spent is noted also when the run fails after them", async () => {
  judges = [greeted, () => new Response("Not now", { status: 500 })];
  const { ran, spent } = await sitting("live");

  await expect(ran).rejects.toThrow("HTTP 500");
  expect(spent().judges!.openai).toBeCloseTo(JUDGE_USD);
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
  expect(await assessTyped(own)).toBe(2);
  // A leak is one however the sitting ended.
  await Bun.write(join(own, "typed.json"), JSON.stringify({ ...record, ledger: [CANARY] }));
  expect(await assessTyped(own)).toBe(1);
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
    control: [],
    hangUp: async () => {
      done.push("hung up");
      return { trace: [], events: [], assistantSpeech: [], callerSpeech: [] };
    },
  };
  const plan = { brief: "", steps: [{ do: "talk", seconds: 600 }] };
  const { ran, spent, home } = await sitting("rehearsal", {
    // Her own model has cost $0.25, so one answer of a voice passes it.
    limitUsd: 0.26,
    build: () => ({ hour: 12, day: {}, calls: [plan, plan], situation: "", private: "" }),
    labbed: {
      changes: [],
      recallQueries: [],
      // One answer is in, and the next is being asked for.
      call: async () => {
        done.push("call placed");
        await read!("", []);
        void read!("", []);
        return call;
      },
      foreignEdits: async () => [],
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

  expect(await ran).toEqual([2]);
  // The second call is never placed.
  expect(done).toEqual(["call placed", "line silenced", "hung up", "her daemon stopped"]);
  expect((await saved(home, "runs/*/call-1/private/call.json")).cutShort).toContain("limit");
  expect(spent().voices!.voices).toBeCloseTo(2 * JUDGE_USD);

  // Graded later, it neither passes nor fails her.
  const [folder] = await Array.fromAsync(
    new Bun.Glob("runs/*/call-1/private/call.json").scan(home),
  );
  const own = dirname(join(home, folder!));
  await Bun.write(join(dirname(dirname(own)), "private", "daemon.log"), "");
  await Bun.write(join(own, "caller.json"), "[]");
  expect(await assess(own)).toBe(2);
  // A leak is one however the call ended.
  const record = await Bun.file(join(own, "call.json")).json();
  await Bun.write(join(own, "call.json"), JSON.stringify({ ...record, appended: [CANARY] }));
  expect(await assess(own)).toBe(1);
});
