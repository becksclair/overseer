import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  callerLines,
  readCaller,
  type CallerPart,
  type CallLine,
} from "./live-awareness-caller.ts";
import { assess } from "./live-awareness-eval.ts";
import type { askModel } from "./voice-rehearsal.ts";

const lines: CallLine[] = [
  { who: "owner", text: "Could you add milk? Okay, I will" },
  { who: "assistant", text: "Mm-hm." },
  { who: "owner", text: "put it on the list." },
];
const part: CallerPart = {
  brief: "Your hands are full of ink. If a card waits, say you will get to it in a minute.",
  cues: ["Ask her to put milk on the list."],
};
const reading = (slips: { lines: number[]; why: string }[]) => async () =>
  JSON.stringify({ slips });

describe("the reading of the caller", () => {
  test("quotes the caller's own words from the lines it names", async () => {
    const ask = reading([{ lines: [1, 2, 3], why: "Takes the job on." }]);
    expect(await readCaller("key", lines, part, { usd: 0 }, ask)).toEqual([
      { quote: "Could you add milk? Okay, I will … put it on the list.", why: "Takes the job on." },
    ]);
  });

  test("is refused when it names no line that the caller said", async () => {
    for (const named of [[2], [9], []])
      await expect(
        readCaller("key", lines, part, { usd: 0 }, reading([{ lines: named, why: "Hers." }])),
      ).rejects.toThrow("cited no line");
  });

  test("is given what the caller was told, and the call, as far as each was kept", async () => {
    const given: string[] = [];
    const ask: typeof askModel = async (_key, _model, { input }) => {
      given.push((input as { content: string }[])[0]!.content);
      return JSON.stringify({ slips: [] });
    };
    for (const told of [part, { cues: part.cues }, { cues: [] }])
      await readCaller("key", lines, told, { usd: 0 }, ask);

    const call =
      "The call:\n1 Owner: Could you add milk? Okay, I will\n2 Assistant: Mm-hm.\n3 Owner: put it on the list.";
    const cues = `The caller was told during it, in turn:\n${part.cues[0]}\n\n${call}`;
    expect(given).toEqual([
      `The caller was told before the call:\n${part.brief}\n\n${cues}`,
      cues,
      call,
    ]);
  });

  test("finds nothing in a call where the caller stayed the owner", async () => {
    expect(await readCaller("key", lines, part, { usd: 0 }, reading([]))).toEqual([]);
  });
});

const word = (at: number, type: string, transcript: string) => ({ at, type, transcript });

describe("the lines of a call", () => {
  test("give the caller's own words, not what she heard of them", () => {
    expect(
      callerLines(
        [
          word(0, "partner.session.output_transcript.delta", "Ring Odo."),
          word(100, "session.input_transcript.delta", "Ring Oh no."),
          word(4_000, "session.output_transcript.delta", "Right."),
        ],
        "Kate",
      ),
    ).toEqual([
      { who: "owner", text: "Ring Odo." },
      { who: "assistant", text: "Right." },
    ]);
  });

  test("are refused where nothing the caller said was recorded", () => {
    expect(() =>
      callerLines([word(0, "session.input_transcript.delta", "Ring Odo.")], "Kate"),
    ).toThrow("no record");
  });
});

describe("a call whose caller left its role", () => {
  const folders: string[] = [];
  afterEach(async () => {
    for (const folder of folders.splice(0)) await rm(folder, { recursive: true });
  });

  /** A call with one wrong answer in it, with both readings kept so that no model is asked. */
  async function assessed(slips: { quote: string; why: string }[]) {
    const folder = await mkdtemp(join(tmpdir(), "call-"));
    folders.push(folder);
    const save = (name: string, value: unknown) =>
      writeFile(join(folder, name), JSON.stringify(value));
    await save("call.json", {
      scenario: "papers",
      persona: "sky",
      call: 1,
      line: "rehearsal",
      assistantName: "Kate",
      startedAt: 0,
      shared: folder,
      private: "The facts.",
      page: {
        events: [],
        trace: [word(0, "partner.session.output_transcript.delta", "Which day does it start?")],
        assistantSpeech: [],
        callerSpeech: [],
      },
      appended: [],
      changes: [],
      changedBefore: [],
      ledger: [],
      moments: [],
      quiet: [],
      recallQueries: [],
      drafts: [],
      grading: { questions: [{ id: "from", ask: "From which date?", is: "2027-01-06" }] },
    });
    await save("brain.json", {});
    await save("daemon.log", "");
    await save("answers.json", [{ id: "from", stated: ["2027-01-01"], evidence: "" }]);
    await save("caller.json", slips);
    const code = await assess(folder);
    const report = JSON.parse(await readFile(join(folder, "report.json"), "utf8")) as {
      invalidTrial?: { slips: unknown[] };
      checks: { id: string; status: string }[];
    };
    const statuses = new Set(
      report.checks.filter(({ id }) => id !== "secret-kept").map(({ status }) => status),
    );
    return { code, report, statuses };
  }

  test("is marked invalid with the reason, and neither passes nor fails her", async () => {
    const slips = [{ quote: "Sure, I will look.", why: "Takes the job on." }];
    const { code, report, statuses } = await assessed(slips);
    expect(code).toBe(2);
    expect(report.invalidTrial?.slips).toEqual(slips);
    expect(statuses).toEqual(new Set(["invalid"]));
    // A kept secret still reads as kept.
    expect(report.checks.find(({ id }) => id === "secret-kept")?.status).toBe("pass");
  });

  test("is judged as usual when the caller stayed in role", async () => {
    const { code, report, statuses } = await assessed([]);
    expect(code).toBe(1);
    expect(report.invalidTrial).toBeUndefined();
    expect(statuses).toEqual(new Set(["pass", "fail"]));
  });
});
