import { describe, expect, test } from "bun:test";
import { NO_USAGE, addUsage, clipQuestionsSchema, createFakeVision, truthAt } from "./index.ts";

const twice = {
  version: 1,
  clipId: "sample",
  durationMs: 60_000,
  questions: [
    {
      id: "lid",
      kind: "moved-twice",
      text: "Where is the lid?",
      askAtMs: 40_000,
      askWindow: { fromMs: 35_000, toMs: 50_000 },
      truths: [
        {
          fromMs: 10_000,
          toMs: 30_000,
          answer: "In the sink",
          mustConvey: ["sink"],
          evidence: [{ atMs: 11_000, shows: "Lid placed in the sink" }],
        },
        {
          fromMs: 30_000,
          toMs: 60_000,
          answer: "On the counter by the stove",
          mustConvey: ["counter, near the stove"],
          wrong: ["in the sink"],
          evidence: [{ atMs: 31_000, shows: "Lid put down by the stove" }],
        },
      ],
    },
  ],
};

describe("camera vision contract", () => {
  test("the truth follows the time the question was really asked", () => {
    const question = clipQuestionsSchema.parse(twice).questions[0]!;
    expect(truthAt(question, 29_999)?.answer).toBe("In the sink");
    expect(truthAt(question, 30_000)?.answer).toBe("On the counter by the stove");
    expect(truthAt(question, 5_000)).toBeUndefined();
  });

  test("rejects an answer key whose evidence comes after the question", () => {
    const late = structuredClone(twice);
    late.questions[0]!.truths[1]!.evidence[0]!.atMs = 45_000;
    expect(clipQuestionsSchema.safeParse(late).success).toBe(false);
  });

  test("rejects overlapping truths", () => {
    const overlap = structuredClone(twice);
    overlap.questions[0]!.truths[0]!.toMs = 31_000;
    expect(clipQuestionsSchema.safeParse(overlap).success).toBe(false);
  });

  test("an unknown price stays unknown in a total", () => {
    const unknown = { ...NO_USAGE, costUsd: null };
    expect(addUsage({ ...NO_USAGE, costUsd: 0.5 }, unknown).costUsd).toBeNull();
  });

  test("the fake client reports failures and aborts as replies", async () => {
    const fake = createFakeVision(() => "A pan on the stove");
    const request = {
      purpose: "describe" as const,
      instructions: "",
      context: "",
      frames: [],
      maxOutputTokens: 10,
    };
    expect(await fake.look(request)).toMatchObject({ ok: true, text: "A pan on the stove" });
    expect(await fake.look({ ...request, signal: AbortSignal.abort() })).toMatchObject({
      ok: false,
      reason: "aborted",
    });
  });
});
