import { expect, test } from "bun:test";
import { createOpenTurnJudge, createScreenJudge } from "./intent.ts";

const judge = (answer: unknown, bodies: any[] = [], status = 200) =>
  createScreenJudge({
    apiKey: "test-key",
    fetch: (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ answers: answer ? [answer] : [] }, { status });
    }) as typeof fetch,
  });
const dialogue = [
  { role: "assistant" as const, text: "How was the drive?" },
  { role: "user" as const, text: "Long, but pretty." },
];

test("only a confident answer calls a turn ordinary", async () => {
  expect(await judge({ choice: "ordinary", confidence: 0.95 })({ dialogue })).toBe("ordinary");
  expect(await judge({ choice: "ordinary", confidence: 0.7 })({ dialogue })).toBe("unsure");
  expect(await judge({ choice: "screen", confidence: 0.4 })({ dialogue })).toBe("screen");
});

test("a failure is not taken for doubt", async () => {
  await expect(judge(undefined)({ dialogue })).rejects.toThrow("no answer");
  await expect(judge({ choice: "maybe", confidence: 1 })({ dialogue })).rejects.toThrow();
  await expect(judge({}, [], 503)({ dialogue })).rejects.toThrow("503");
});

test("the judge hears the conversation, and whether a camera is on", async () => {
  const bodies: any[] = [];
  const ask = judge({ choice: "ordinary", confidence: 0.95 }, bodies);
  await ask({ dialogue });
  await ask({ dialogue, cameraOn: true });
  expect(bodies[0].input.slice(1).map((entry: any) => entry.content[0].text)).toEqual(
    dialogue.map(({ text }) => text),
  );
  expect(bodies[0].input[0].content).not.toContain("camera is on");
  expect(bodies[1].input[0].content).toContain("camera is on");
});

test("a reply leaves a turn open or not, and a failure is neither", async () => {
  const bodies: any[] = [];
  const ask = (answers: unknown[], status = 200) =>
    createOpenTurnJudge({
      apiKey: "test-key",
      fetch: (async (_url: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ answers }, { status });
      }) as typeof fetch,
    })({ said: "What does this say?", reply: "Let me look." });
  expect(await ask([{ choice: "open", confidence: 0.6 }])).toBe(true);
  expect(await ask([{ choice: "answered", confidence: 0.6 }])).toBe(false);
  await expect(ask([])).rejects.toThrow("no answer");
  await expect(ask([], 503)).rejects.toThrow("503");
  expect(bodies[0].input.slice(1).map(({ role, content }: any) => [role, content[0].text])).toEqual(
    [
      ["user", "What does this say?"],
      ["assistant", "Let me look."],
    ],
  );
});
