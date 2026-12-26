/** What a sitting of the awareness eval pays, and where it is noted. No model is called. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { freshTestDirectory } from "../packages/brain-operator/src/testing/test-directory.ts";
import { run } from "./live-awareness-eval.ts";
import { meterCalls, noteCall, spendByDay } from "./voice-spend.ts";

const key = process.env.OPENAI_API_KEY;
/** Each answers one request to a judge. */
let judges: (() => Response)[] = [];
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

/** Plays the scene on a lab that only keeps what her own model cost. */
async function sitting(
  line: "live" | "rehearsal",
  {
    send = async () => ({ askedAt: Date.now(), outcome: "TaskCompleted", declined: [] }),
    programTool = false,
  } = {},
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
  };
  const opened: { programTool?: boolean | undefined }[] = [];
  const ran = run(
    "greeting",
    scene,
    {
      personaId: "sky",
      root: home,
      line,
      fresh: true,
      speechEagerness: undefined,
      programTool,
      meter: meterCalls({ harness: "judges", path, env: {} }),
    },
    {
      openLab: async (options) => {
        opened.push(options);
        const { evidence } = options;
        await mkdir(evidence, { recursive: true });
        return lab as never;
      },
      openLine: async () => ({ close: async () => {} }) as never,
      noteCall: (call) => noteCall({ ...call, harness: "voices" }, { path, env: {} }),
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
