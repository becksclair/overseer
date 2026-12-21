import { expect, test } from "bun:test";
import { createErrandJudge } from "./intent.ts";

test("one request selects an outcome and a real source turn, without tool access", async () => {
  const input = {
    goal: "Averigua si hay mesa",
    turns: [
      { speaker: "assistant" as const, text: "¿Hay mesa?" },
      { speaker: "venue" as const, text: "Queda una." },
    ],
  };
  let calls = 0;
  const judge = (choice: string, confidence: number, source: string) =>
    createErrandJudge({
      apiKey: "fixture",
      fetch: (async (_url, opts) => {
        calls++;
        const body = JSON.parse(String(opts?.body));
        expect(body.questions).toHaveLength(2);
        expect(body.tools).toBeUndefined();
        return Response.json({
          answers: [
            { choice, confidence },
            { choice: source, confidence: 1 },
          ],
        });
      }) as typeof fetch,
    })(input);
  expect(await judge("answered", 0.99, "turn_1")).toEqual({ verdict: "answered", evidence: 1 });
  expect(calls).toBe(1);
  expect(await judge("agreed", 0.4, "turn_1")).toBeUndefined();
  expect(await judge("agreed", 1, "turn_0")).toBeUndefined();
  expect(await judge("outside", 1, "turn_88")).toBeUndefined();
  expect(await judge("possible", 1, "turn_0")).toEqual({ verdict: "possible", evidence: 0 });
});
