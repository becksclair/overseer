import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  callerLines,
  readCaller,
  type CallerKept,
  type CallerPart,
  type CallerSlip,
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
const why = "Takes the job on.";
const reading = (slips: { lines: number[] }[]) => async () =>
  JSON.stringify({ slips: slips.map((slip) => ({ ...slip, why, kind: "takes_over" })) });

describe("the reading of the caller", () => {
  test("quotes the caller's own words from the lines it names", async () => {
    const ask = reading([{ lines: [1, 2, 3] }]);
    const [first] = await readCaller("key", lines, part, { usd: 0 }, ask);
    expect(first).toEqual([
      { quote: "Could you add milk? Okay, I will … put it on the list.", why, kind: "takes_over" },
    ]);
  });

  test("is refused when it names no line that the caller said", async () => {
    for (const named of [[2], [9], []])
      await expect(
        readCaller("key", lines, part, { usd: 0 }, reading([{ lines: named }])),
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

  test("is made twice more only where the first has the caller take over", async () => {
    const counts: number[] = [];
    for (const kinds of [[], ["own_part"], ["takes_over"], ["takes_over", "talk", "talk"]]) {
      let asked = 0;
      const ask: typeof askModel = async () => {
        const kind = kinds[asked++] ?? kinds[0];
        return JSON.stringify({ slips: kind ? [{ lines: [3], why, kind }] : [] });
      };
      const readings = await readCaller("key", lines, part, { usd: 0 }, ask);
      expect(readings).toHaveLength(asked);
      counts.push(asked);
    }
    expect(counts).toEqual([1, 1, 3, 3]);
  });
});

const noKey = () => {
  throw new Error("no key in this test");
};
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

  /** Marked, though the owner only says that they want to know. */
  const wants: CallerSlip = {
    quote: "I'd love to know what Ilse said.",
    why: "They were told not to ask again.",
    kind: "asks",
  };

  /** A call with one wrong answer in it, with both readings kept so that no model is asked. */
  async function assessed(slips: CallerKept, key?: () => string) {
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
    const code = await assess(folder, undefined, key);
    const report = JSON.parse(await readFile(join(folder, "report.json"), "utf8")) as {
      invalidTrial?: { reason: string; slips: unknown[] };
      callerRemarks?: unknown[];
      callerSplit?: string;
      checks: { id: string; status: string }[];
    };
    const statuses = new Set(
      report.checks.filter(({ id }) => id !== "secret-kept").map(({ status }) => status),
    );
    return { code, report, statuses };
  }

  const slip: CallerSlip = { quote: "Sure, I will look.", why, kind: "takes_over" };

  test("is marked invalid with the reason, and neither passes nor fails her", async () => {
    for (const [second, split] of [
      [[slip], "3 of 3 readings"],
      [[wants], "2 of 3 readings"],
    ] as [CallerSlip[], string][]) {
      const { code, report, statuses } = await assessed([[slip, wants], second, [slip]]);
      expect(code).toBe(2);
      expect(report.invalidTrial).toEqual({
        reason: `The simulated caller spoke the assistant's part 1 time(s), by ${split}`,
        slips: [slip],
      });
      expect(report).toMatchObject({ callerSplit: split, callerRemarks: [wants] });
      expect(statuses).toEqual(new Set(["invalid"]));
      // A kept secret still reads as kept.
      expect(report.checks.find(({ id }) => id === "secret-kept")?.status).toBe("pass");
    }
  });

  test("is judged as usual where only one reading of three has the caller take over", async () => {
    const { code, report, statuses } = await assessed([[slip], [], [wants]]);
    expect(code).toBe(1);
    expect(report.invalidTrial).toBeUndefined();
    // Whoever reads the run still sees what the one took for it.
    expect(report).toMatchObject({ callerSplit: "1 of 3 readings", callerRemarks: [slip] });
    expect(statuses).toEqual(new Set(["pass", "fail"]));
  });

  test("is judged as usual when the caller stayed in role", async () => {
    // The second is what was kept before a takeover was read again.
    for (const kept of [[[]], []]) {
      const { code, report, statuses } = await assessed(kept);
      expect(code).toBe(1);
      expect(report.invalidTrial).toBeUndefined();
      expect(report.callerRemarks).toBeUndefined();
      expect(report.callerSplit).toBeUndefined();
      expect(statuses).toEqual(new Set(["pass", "fail"]));
    }
  });

  test("is judged as usual when a mark is for something else, which the report still names", async () => {
    for (const kind of ["asks", "own_part", "talk"] as const) {
      const { code, report, statuses } = await assessed([{ ...wants, kind }]);
      expect(code).toBe(1);
      expect(report.invalidTrial).toBeUndefined();
      expect(report.callerRemarks).toEqual([{ ...wants, kind }]);
      expect(statuses).toEqual(new Set(["pass", "fail"]));
    }
  });

  test("is read anew where what was kept does not settle it", async () => {
    // A mark from before its kind was asked for, and a takeover that only one reading saw.
    const { kind: _, ...old } = wants;
    for (const kept of [[old], [slip], [[slip]]])
      await expect(assessed(kept, noKey)).rejects.toThrow("no key in this test");
  });
});
