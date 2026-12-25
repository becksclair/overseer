import { expect, test } from "bun:test";
import { activeQuestion, measure } from "./measure.ts";

const words = [
  { id: "first", at: 800, text: "Cancel that." },
  { id: "last", at: 1100, text: " Actually, keep it running." },
];
const post = [{ start: 2000, at: 2200, intent: "steer" as const }];
function prediction(source: string, at: number, choice: string, confidence: number) {
  const answer = {
    type: "choice",
    name: "intent",
    choice,
    confidence,
    probabilities: [{ value: choice, probability: confidence }],
  };
  return { source, at, answers: [answer] };
}

test("the input trigger borrows the active task questions and keeps the task out of its choices", async () => {
  const { trigger, item } = await activeQuestion("simulated work");
  expect(trigger).toMatchObject({
    type: "decisions",
    event_type: "session.input_transcript.delta",
    decisions: {
      questions: [
        {
          type: "choice",
          name: "intent",
          choices: [
            { value: "cancel" },
            { value: "steer" },
            { value: "none" },
            { value: "standing_instructions" },
          ],
        },
        {
          type: "choice",
          name: "called_off",
          choices: [{ value: "reminder" }, { value: "other" }, { value: "nothing" }],
        },
      ],
    },
  });
  expect(trigger.decisions).not.toHaveProperty("model");
  expect(item).toMatchObject({
    role: "developer",
    content: expect.stringContaining("simulated work"),
  });
});

test("an early cancel and a late stale result cannot beat the final delta", async () => {
  const sample = await measure(
    1000,
    words,
    [
      prediction("last", 1200, "steer", 0.55),
      prediction("first", 1400, "cancel", 1),
      prediction("other", 1500, "none", 1),
    ],
    post,
  );
  expect(sample).toMatchObject({
    trigger: "steer",
    standalone: "steer",
    standaloneMs: 1200,
    boundaryMs: 1000,
    savedMs: 200,
  });
  expect(sample.rows.map((r) => r.intent)).toEqual(["cancel", "steer"]);
  expect(sample.rows[0]).toMatchObject({ choice: "cancel", confidence: 1 });
  expect(sample.rows.at(-1)?.answerMs).toBe(200);
});

test("the trigger's second answer counts as it does in a call", async () => {
  const last = prediction("last", 1200, "cancel", 0.9);
  for (const [choice, intent] of [
    ["reminder", "steer"],
    ["other", "cancel"],
  ] as const) {
    const calledOff = { ...last.answers[0]!, name: "called_off", choice };
    const answers = [...last.answers, calledOff];
    const sample = await measure(1000, words, [{ ...last, answers }], post);
    expect(sample.trigger).toBe(intent);
  }
});

test("a missing or refused final result earns no latency credit", async () => {
  for (const answers of [[], [{ type: "refusal" }]]) {
    const sample = await measure(
      1000,
      words,
      [prediction("first", 980, "cancel", 1), { source: "last", at: 1200, answers }],
      post,
    );
    expect(sample.trigger).toBe("missing");
    expect(sample.savedMs).toBe(0);
  }
  expect((await measure(1000, words, [prediction("first", 890, "cancel", 1)], post)).trigger).toBe(
    "missing",
  );
});

test("the selected cancellation stands at any score, and late or divergent answers save nothing", async () => {
  for (const [at, confidence, intent] of [
    [1250, 0.01, "cancel"],
    [1250, 1, "cancel"],
    [2150, 0.98, "steer"],
  ] as const) {
    const sample = await measure(1000, words, [prediction("last", at, intent, confidence)], post);
    expect(sample.trigger).toBe(intent);
    expect(sample.savedMs).toBe(0);
  }
});

test("an unoffered choice and a standalone abstention save no request", async () => {
  const sample = await measure(
    1000,
    words,
    [prediction("last", 1250, "launch", 1)],
    [{ start: 2000, at: 2200, intent: "unsure" }],
  );
  expect(sample).toMatchObject({ trigger: "unsure", standalone: "unsure", savedMs: 0 });
});

test("a selected steer stands despite a higher alternative and earns no credit for a mismatch", async () => {
  const last = prediction("last", 2185, "steer", 0.34);
  last.answers[0]!.probabilities[0]!.probability = 0.56;
  const sample = await measure(
    1000,
    [
      { id: "first", at: 480, text: "Don't cancel" },
      { id: "last", at: 2030, text: " that. Take your time." },
    ],
    [prediction("first", 612, "cancel", 0.85), last],
    [{ start: 3575, at: 3843, intent: "unsure" }],
  );
  expect(sample.rows.map((r) => r.intent)).toEqual(["cancel", "steer"]);
  expect(sample.savedMs).toBe(0);
});

test("reject unordered deltas, split turns, duplicate answers and impossible timing", async () => {
  const hit = prediction("last", 1350, "steer", 0.97);
  await expect(measure(1000, words.toReversed(), [hit], post)).rejects.toThrow();
  await expect(measure(1000, words, [hit], [...post, ...post])).rejects.toThrow();
  await expect(measure(1000, words, [hit, hit], post)).rejects.toThrow();
  await expect(measure(1000, words, [{ ...hit, at: 990 }], post)).rejects.toThrow();
});
