import { expect, test } from "bun:test";
import { answersTo } from "./live-call.ts";

const spoon = { id: "spoon", heard: "Where did I put the spoon?", lastWordAtMs: 10_000 };

test("keeps the holding words and the answer, and times the answer from when the look came back", () => {
  const [answer] = answersTo(
    [spoon],
    [
      { atMs: 9_000, text: "Smells good." },
      { atMs: 10_800, text: "Let me look." },
      { atMs: 13_500, text: " It's by the sink." },
      { atMs: 18_000, text: " So, dinner." },
    ],
    [{ atMs: 16_500, text: "Oh, right." }],
    [13_000],
  );
  expect(answer).toEqual({
    questionId: "spoon",
    askedAtMs: 10_000,
    said: "Let me look. It's by the sink.",
    firstWordMs: 800,
    answerMs: 3_500,
  });
});

test("an answer given without looking is kept and has no look time", () => {
  const [answer] = answersTo([spoon], [{ atMs: 11_000, text: "By the sink." }], [], []);
  expect(answer).toMatchObject({ said: "By the sink.", answerMs: null });
});

test("silence is no answer, and the next question does not lend its own", () => {
  const answers = answersTo(
    [spoon, { id: "fork", heard: "Where is the fork?", lastWordAtMs: 40_000 }],
    [{ atMs: 42_000, text: "In the bowl." }],
    [],
    [41_500],
  );
  expect(answers.map(({ said }) => said)).toEqual(["", "In the bowl."]);
  expect(answers[0]!.answerMs).toBeNull();
});
