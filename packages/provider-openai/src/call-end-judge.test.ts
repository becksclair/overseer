import { expect, test } from "bun:test";
import { createCallEndJudge } from "./intent.ts";

/** Whether the call ends when the judge gets this answer. */
const judge = (response: () => Response) =>
  createCallEndJudge({
    apiKey: "fixture",
    fetch: (async (_url, options) => {
      expect(String(options?.body)).toContain("No, thank you.");
      // Or every promise to tell the owner would keep the line open.
      expect(String(options?.body)).toContain("passed on to the owner as a message in any case");
      return response();
    }) as typeof fetch,
  })("Caller: You have won a boat.\nAssistant: No, thank you.");
const answers = (choice: string, confidence: number) => () =>
  Response.json({
    answers: [{ choice, confidence, probabilities: [{ value: choice, probability: confidence }] }],
  });

test("only a sure answer ends a call, and no failure can", async () => {
  expect(await judge(answers("end", 0.9))).toBe(true);
  expect(await judge(answers("end", 0.6))).toBe(false);
  expect(await judge(answers("other", 0.9))).toBe(false);
  expect(await judge(() => new Response("", { status: 500 }))).toBe(false);
});
