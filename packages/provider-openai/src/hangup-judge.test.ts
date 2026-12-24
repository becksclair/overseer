import { expect, test } from "bun:test";
import { createHangupJudge } from "./intent.ts";

/** Whether the line is kept open when the judge gets this answer. */
const judge = (response: () => Response) =>
  createHangupJudge({
    apiKey: "fixture",
    fetch: (async (_url, options) => {
      expect(String(options?.body)).toContain("Un momentito.");
      return response();
    }) as typeof fetch,
  })([
    { role: "assistant", text: "Un momentito." },
    { role: "user", text: "Claro." },
  ]);
const answers = (choice: string, confidence: number) => () =>
  Response.json({ answers: [{ choice, confidence }] });

test("a likely wait keeps the line open, and no failure can", async () => {
  expect(await judge(answers("open", 0.9))).toBe(true);
  // Two real cut-offs scored under 0.75: hanging up on someone costs more than one more ask.
  expect(await judge(answers("open", 0.5))).toBe(true);
  expect(await judge(answers("closed", 0.9))).toBe(false);
  expect(await judge(answers("other", 1))).toBe(false);
  expect(await judge(() => new Response("", { status: 500 }))).toBe(false);
});
