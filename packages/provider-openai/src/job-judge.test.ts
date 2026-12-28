import { expect, test } from "bun:test";
import { createJobJudge } from "./intent.ts";

const job = {
  request: "Find me a hotel under 100",
  result: "The Alba, 92 EUR a night.",
  said: ["On it.", "The Alba wins, ninety-two a night."],
  asked: [] as string[],
  callPlaced: false,
};

function answering(...answers: Record<string, number>[]) {
  const names: string[][] = [];
  const fetcher = (async (_url, init) => {
    const asked = JSON.parse(String(init?.body)).questions.map(
      ({ name }: { name: string }) => name,
    );
    names.push(asked);
    return Response.json({
      answers: answers.splice(0, asked.length).map((odds) => ({
        choice: Object.keys(odds)[0],
        // Lower than the odds, as the API reports it for a clear answer.
        confidence: 0.5,
        probabilities: Object.entries(odds).map(([value, probability]) => ({ value, probability })),
      })),
    });
  }) as typeof fetch;
  return { names, judge: createJobJudge({ apiKey: "fixture", fetch: fetcher, onError: () => {} }) };
}

test.each([
  [{ done: 0.9 }, { told: 0.74, not_told: 0.26 }, { told: true, stands: "done" }],
  [{ done: 0.9 }, { told: 0.58, not_told: 0.42 }, { told: false, stands: "done" }],
  [{ needs_decision: 0.94 }, { not_told: 0.9 }, { told: false, stands: "needs_decision" }],
  [{ needs_decision: 0.6, done: 0.4 }, { not_told: 0.9 }, { told: false, stands: "done" }],
  // Hearing a question does not settle it, so it still has to reach a phone.
  [{ needs_decision: 0.96 }, { told: 0.92 }, { told: false, stands: "needs_decision" }],
  [{ calling: 0.92 }, { not_told: 0.95 }, { told: false, stands: "calling" }],
] as const)("%j and %j", async (stands, told, expected) => {
  expect(await answering(stands, told).judge({ ...job, callPlaced: "calling" in stands })).toEqual(
    expected,
  );
});

test.each([
  [{ needs_decision: 0.9 }, { answered: 0.93 }, true],
  [{ needs_decision: 0.9 }, { answered: 0.85, open: 0.15 }, false],
  // Once it was answered, the judge may no longer see a question in the result.
  [{ done: 0.9 }, { answered: 0.93 }, true],
] as const)("a result that is %j, with the user's later words %j", async (stands, answer, told) => {
  const { judge, names } = answering(stands, { not_told: 0.9 }, answer);
  expect((await judge({ ...job, asked: ["The Alba, please."] })).told).toBe(told);
  expect(names).toEqual([["stands", "told"], ["answered"]]);
});

/** Only what is surely missing goes to them once more, and only if the rest is settled. */
test.each([
  [{ told: 0.9 }, [{ told: 0.9 }, { not_told: 0.94 }], [], { told: false, untold: [1] }],
  [{ told: 0.9 }, [{ told: 0.9 }, { not_told: 0.6, nothing: 0.4 }], [], { told: true }],
  [{ told: 0.9 }, [{ nothing: 0.9 }, { told: 0.9 }], [], { told: true }],
  [{ not_told: 0.9 }, [{ not_told: 0.9 }, { not_told: 0.9 }], [], { told: false }],
  // What they said later answers the question in one part, and not the message in the other.
  [
    { not_told: 0.9 },
    [{ told: 0.9 }, { not_told: 0.9 }],
    [{ answered: 0.95 }],
    { told: false, untold: [1] },
  ],
] as const)("a result that was %j, its parts %j", async (told, ofParts, answered, expected) => {
  const { judge, names } = answering({ done: 0.9 }, told, ...ofParts, ...answered);
  const parts = ["The Alba, 92 EUR a night.", "Ilse wrote that the key is under the pot."];
  const asked = answered.length ? ["Book it."] : [];
  expect(await judge({ ...job, parts, asked })).toEqual({ stands: "done", ...expected });
  expect(names[0]).toEqual(["stands", "told", "part_1", "part_2"]);
});

test("no part counts as told if she said nothing, also once they answered what it asks", async () => {
  const { judge, names } = answering({ needs_decision: 0.9 }, { answered: 0.95 });
  const parts = ["Shall I book the Alba?", "Ilse wrote that the key is under the pot."];
  expect(await judge({ ...job, parts, said: [], asked: ["Book it."] })).toMatchObject({
    told: false,
    untold: [0, 1],
  });
  expect(names).toEqual([["stands"], ["answered"]]);
});

/** What came of an approval counts as told only by what would do on the call as well. */
test.each([
  [{ done: 0.9 }, { told: 0.78, not_told: 0.22 }, { open: 1 }, false],
  [{ done: 0.9 }, { told: 0.82, not_told: 0.18 }, { open: 1 }, true],
  [{ needs_decision: 0.9 }, { told: 0.78, not_told: 0.22 }, { answered: 0.95 }, false],
  [{ needs_decision: 0.9 }, { told: 0.82, not_told: 0.18 }, { answered: 0.95 }, true],
  [{ needs_decision: 0.9 }, { told: 0.82, not_told: 0.18 }, { open: 1 }, false],
] as const)(
  "an outcome that is %j and was %j, with the user's later words %j",
  async (stands, heard, answer, told) => {
    const { judge } = answering(stands, heard, answer);
    const verdict = await judge({ ...job, asked: ["I've sent it."], isOutcome: true });
    expect(verdict.told).toBe(told);
  },
);

test("asks what she was told only if something was said, and alerts when the judge fails", async () => {
  const silent = answering({ done: 1 });
  expect(await silent.judge({ ...job, said: [] })).toEqual({ told: false, stands: "done" });
  expect(silent.names).toEqual([["stands"]]);

  const broken = createJobJudge({
    apiKey: "fixture",
    fetch: (async () => new Response(null, { status: 500 })) as unknown as typeof fetch,
    onError: () => {},
  });
  expect(await broken(job)).toEqual({ told: false, stands: "done" });
});
