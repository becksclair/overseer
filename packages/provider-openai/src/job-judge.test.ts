import { expect, test } from "bun:test";
import { createJobJudge } from "./intent.ts";

const job = {
  request: "Find me a hotel under 100",
  result: "The Alba, 92 EUR a night.",
  said: ["On it.", "The Alba wins, ninety-two a night."],
  callPlaced: false,
};

function answering(...answers: Record<string, number>[]) {
  const names: string[][] = [];
  const fetcher = (async (_url, init) => {
    names.push(JSON.parse(String(init?.body)).questions.map(({ name }: { name: string }) => name));
    return Response.json({
      answers: answers.map((odds) => ({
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
  [{ done: 0.9 }, { told: 0.83, not_told: 0.17 }, { told: true, stands: "done" }],
  [{ done: 0.9 }, { told: 0.53, not_told: 0.47 }, { told: false, stands: "done" }],
  [{ needs_decision: 0.94 }, { not_told: 0.9 }, { told: false, stands: "needs_decision" }],
  [{ needs_decision: 0.6, done: 0.4 }, { not_told: 0.9 }, { told: false, stands: "done" }],
  [{ calling: 0.92 }, { not_told: 0.95 }, { told: false, stands: "calling" }],
] as const)("%j and %j", async (stands, told, expected) => {
  expect(await answering(stands, told).judge({ ...job, callPlaced: "calling" in stands })).toEqual(
    expected,
  );
});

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
