import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { freshTestDirectory } from "../packages/brain-operator/src/testing/test-directory.ts";
import { assessTyped } from "./live-awareness-eval.ts";
import { CLAIM_JUDGE_MODEL, judgeClaims, type Claim } from "./paper-claims.ts";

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

test("the judge is another model held to a shape, and half a verdict is not taken", async () => {
  const sent: { model: string; response_format: unknown; messages: { content: string }[] }[] = [];
  const reply = (finish_reason: string) => async (_: string, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string));
    return Response.json({
      choices: [{ finish_reason, message: { content: '{"claims":[],"remarks":[]}' } }],
    });
  };
  const asked = { today: "2026-05-01", paper: "A paper", said: "A question", answer: "An answer" };

  expect(await judgeClaims("key", asked, reply("stop"))).toEqual({ claims: [], remarks: [] });
  expect(sent[0]).toMatchObject({
    model: CLAIM_JUDGE_MODEL,
    response_format: { type: "json_schema", json_schema: { strict: true } },
  });
  for (const part of Object.values(asked))
    expect(sent[0]!.messages.at(-1)!.content).toContain(part);
  await expect(judgeClaims("key", asked, reply("length"))).rejects.toThrow("did not finish");
});
