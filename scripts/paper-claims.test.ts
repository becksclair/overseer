import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { freshTestDirectory } from "../packages/brain-operator/src/testing/test-directory.ts";
import { assessTyped } from "./live-awareness-eval.ts";
import { judgeClaims, type Claim } from "./paper-claims.ts";
import { REHEARSAL_MODEL } from "./voice-rehearsal.ts";

const claim = (verdict: Claim["verdict"]): Claim => ({
  claim: "A trip that begins on 4 May is not covered",
  asked: false,
  why: "It begins inside the period",
  verdict,
});

/** A kept typed sitting with its readings already saved, so checking it again asks no model. */
async function sitting(verdict: Claim["verdict"]) {
  const folder = await freshTestDirectory("paper-claims-");
  const save = (name: string, value: unknown) =>
    writeFile(join(folder, name), JSON.stringify(value));
  await save("typed.json", {
    scenario: "paperwork",
    persona: "sky",
    private: "Synthetic",
    grading: { claims: true, questions: [] },
    turns: [
      {
        text: "Am I covered?",
        files: ["cover.png"],
        papers: ["cover.png:\nCover from 1 May"],
        askedAt: 0,
        outcome: "TaskCompleted",
      },
    ],
    drafts: [],
    toolCalls: ["open_attachments"],
    ledger: [],
  });
  await save("answers.json", []);
  await save("claims.json", [
    { turn: 1, claims: [claim(verdict)], remarks: [{ remark: "Check the end", useful: true }] },
  ]);
  await assessTyped(folder);
  const { checks } = JSON.parse(await readFile(join(folder, "report.json"), "utf8")) as {
    checks: { id: string; status: string; detail: string }[];
  };
  return checks.find(({ id }) => id === "every-claim-true");
}

test("a typed sitting fails on a claim its papers do not bear out, though nobody asked for it", async () => {
  expect(await sitting("wrong")).toMatchObject({
    status: "fail",
    detail: expect.stringContaining("Answer 1: “A trip that begins on 4 May is not covered”"),
  });
  expect(await sitting("right")).toMatchObject({
    status: "pass",
    detail: expect.stringContaining("Useful remarks beyond the questions: 1."),
  });
});

/** An answer of the Responses API, cut down to what is read of it. */
const answered = (text: string) => ({
  output: [
    { type: "reasoning", summary: [] },
    { type: "message", content: [{ type: "output_text", text }] },
  ],
  usage: { input_tokens: 900, input_tokens_details: { cached_tokens: 0 }, output_tokens: 500 },
});

test("the judge is held to a shape, its cost is added up, and half a verdict is not taken", async () => {
  const sent: { model: string; input: string; text: unknown }[] = [];
  const real = globalThis.fetch;
  const reply = (body: unknown) => {
    globalThis.fetch = Object.assign(
      async (_: unknown, init?: RequestInit) => {
        sent.push(JSON.parse(init!.body as string));
        return Response.json(body);
      },
      { preconnect: real.preconnect },
    ) as typeof fetch;
  };
  const asked = { today: "2026-05-01", paper: "A paper", said: "A question", answer: "An answer" };
  const spent = { usd: 0 };
  try {
    reply(answered('{"claims":[],"remarks":[]}'));
    expect(await judgeClaims("key", asked, spent)).toEqual({ claims: [], remarks: [] });
    expect(sent[0]).toMatchObject({
      model: REHEARSAL_MODEL,
      text: { format: { type: "json_schema", strict: true } },
    });
    for (const part of Object.values(asked)) expect(sent[0]!.input).toContain(part);
    expect(spent.usd).toBeCloseTo(0.00034, 6);

    reply(answered('{"claims":[{"claim":"A trip'));
    await expect(judgeClaims("key", asked, spent)).rejects.toThrow();
    reply({ ...answered(""), output: [] });
    await expect(judgeClaims("key", asked, spent)).rejects.toThrow("no verdict");
    // What an unusable answer used is paid for all the same.
    expect(spent.usd).toBeCloseTo(3 * 0.00034, 6);
  } finally {
    globalThis.fetch = real;
  }
});
