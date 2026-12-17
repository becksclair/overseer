import { expect, test } from "bun:test";
import { clipQuestionsSchema, NO_USAGE } from "../../packages/camera-vision/src/index.ts";
import type { Answer, ClipQuestion, Verdict } from "../../packages/camera-vision/src/index.ts";
import { scoreAnswer } from "./score.ts";
import type { AnswerJudge, JudgeInput } from "./score.ts";

const clip = clipQuestionsSchema.parse({
  version: 1,
  clipId: "sample",
  durationMs: 60_000,
  questions: [
    {
      id: "moved",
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
          wrong: ["counter"],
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
    {
      id: "ghost",
      kind: "never-appeared",
      text: "Where is the cat?",
      askAtMs: 5_000,
      askWindow: { fromMs: 0, toMs: 10_000 },
      truths: [
        {
          fromMs: 0,
          toMs: 60_000,
          answer: "The cat never appeared",
          mustConvey: ["not seen"],
          wrong: ["sofa"],
          evidence: [{ atMs: 1_000, shows: "Empty kitchen" }],
        },
      ],
    },
    {
      id: "pan",
      kind: "where-now",
      text: "Where is the pan?",
      askAtMs: 5_000,
      askWindow: { fromMs: 0, toMs: 10_000 },
      truths: [
        {
          fromMs: 0,
          toMs: 60_000,
          answer: "On the stove",
          mustConvey: ["stove"],
          wrong: ["sink"],
          evidence: [{ atMs: 1_000, shows: "Pan on the stove" }],
        },
      ],
    },
  ],
});

function getQuestion(id: string): ClipQuestion {
  const question = clip.questions.find((entry) => entry.id === id);
  if (!question) throw new Error(`Missing question ${id}`);
  return question;
}

function answer(question: ClipQuestion, overrides: Partial<Answer> = {}): Answer {
  return {
    questionId: question.id,
    approach: "latest-frame",
    askedAtMs: question.askAtMs,
    outcome: "answered",
    text: "An answer",
    frameIds: [],
    latencyMs: 10,
    usage: NO_USAGE,
    ...overrides,
  };
}

function judgeWith(verdict: Verdict, capture?: JudgeInput[], name = "test-judge"): AnswerJudge {
  return {
    name,
    async judge(input) {
      capture?.push(input);
      return { verdict, reason: "Judge reason.", usage: NO_USAGE };
    },
  };
}

test("deterministic outcomes score without calling the judge", async () => {
  let calls = 0;
  const judge: AnswerJudge = {
    name: "never-called",
    async judge() {
      calls += 1;
      return { verdict: "correct", reason: "", usage: NO_USAGE };
    },
  };
  const moved = getQuestion("moved");

  expect(await scoreAnswer(moved, answer(moved, { outcome: "failed" }), judge)).toMatchObject({
    verdict: "failed",
    judge: "rules",
  });
  expect(await scoreAnswer(moved, answer(moved, { outcome: "unsure" }), judge)).toMatchObject({
    verdict: "abstained",
    judge: "rules",
  });
  expect(calls).toBe(0);
});

test("the judge reads a not-seen answer, which can still suggest a place", async () => {
  const ghost = getQuestion("ghost");
  const pan = getQuestion("pan");
  const guess = answer(ghost, { outcome: "not-seen", text: "Not seen. Maybe by the stove." });
  const captured: JudgeInput[] = [];

  expect((await scoreAnswer(ghost, guess, judgeWith("false-sighting", captured))).verdict).toBe(
    "false-sighting",
  );
  expect(captured[0]!.answerText).toBe(guess.text);
  expect(
    (await scoreAnswer(pan, answer(pan, { outcome: "not-seen" }), judgeWith("missed"))).verdict,
  ).toBe("missed");
});

test("judge decides answered outcomes and sees only question, truth, and answer text", async () => {
  const moved = getQuestion("moved");
  const ghost = getQuestion("ghost");
  const pan = getQuestion("pan");
  const captured: JudgeInput[] = [];

  const wrong = await scoreAnswer(
    moved,
    answer(moved, { askedAtMs: 25_000, text: "The lid is in the sink." }),
    judgeWith("correct", captured),
  );
  expect(wrong.verdict).toBe("correct");
  expect(wrong.judge).toBe("test-judge");
  expect(captured[0]).toEqual({
    question: { id: "moved", kind: "moved-twice", text: "Where is the lid?" },
    truth: { answer: "In the sink", mustConvey: ["sink"], wrong: ["counter"] },
    answerText: "The lid is in the sink.",
  });
  expect(JSON.stringify(captured[0])).not.toContain("latest-frame");

  const movedLater = await scoreAnswer(
    moved,
    answer(moved, { askedAtMs: 40_000, text: "The lid is on the counter by the stove." }),
    judgeWith("correct", captured),
  );
  expect(movedLater.verdict).toBe("correct");
  expect(captured[1]?.truth.answer).toBe("On the counter by the stove");

  for (const verdict of ["correct", "wrong", "missed", "abstained"] as const) {
    const scored = await scoreAnswer(
      pan,
      answer(pan, { text: "Maybe on the stove?" }),
      judgeWith(verdict),
    );
    expect(scored.verdict).toBe(verdict);
    expect(scored.reason).toBe("Judge reason.");
  }
  expect(
    (await scoreAnswer(ghost, answer(ghost, { text: "No cat was seen." }), judgeWith("correct")))
      .verdict,
  ).toBe("correct");
  expect(
    (
      await scoreAnswer(
        ghost,
        answer(ghost, { text: "The cat is on the sofa." }),
        judgeWith("false-sighting"),
      )
    ).verdict,
  ).toBe("false-sighting");
});

test("judge failures and invalid verdicts throw instead of becoming wrong answers", async () => {
  const pan = getQuestion("pan");
  const ghost = getQuestion("ghost");
  const moved = getQuestion("moved");

  await expect(
    scoreAnswer(pan, answer(pan), {
      async judge() {
        throw new Error("judge unavailable");
      },
    }),
  ).rejects.toThrow("judge unavailable");

  await expect(scoreAnswer(pan, answer(pan), judgeWith("false-sighting"))).rejects.toThrow(
    /invalid|returned verdict/u,
  );
  await expect(scoreAnswer(ghost, answer(ghost), judgeWith("wrong"))).rejects.toThrow(
    /returned verdict/u,
  );
  await expect(
    scoreAnswer(pan, answer(pan, { askedAtMs: 5_000 }), judgeWith("correct")),
  ).resolves.toMatchObject({ verdict: "correct" });
  await expect(
    scoreAnswer(moved, answer(moved, { askedAtMs: 5_000 }), judgeWith("correct")),
  ).rejects.toThrow(/No truth covers/u);
});
