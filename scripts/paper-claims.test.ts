import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { freshTestDirectory } from "../packages/brain-operator/src/testing/test-directory.ts";
import { assessTyped } from "./live-awareness-eval.ts";
import { judgeClaims, type Claim } from "./paper-claims.ts";
import { REHEARSAL_MODEL } from "./voice-rehearsal.ts";
import { setSharedLimit } from "./voice-spend-fixture.ts";

const claim = (verdict: Claim["verdict"]): Claim => ({
  claim: "A trip that begins on 4 May is not covered",
  asked: false,
  why: "It begins inside the period",
  verdict,
});

/**
 * A kept typed sitting with its readings already saved, so checking it again asks no model. Without
 * a verdict the claims are still to be judged.
 */
async function sitting(verdict?: Claim["verdict"], at = { askedAt: 0, zone: "Etc/UTC" }) {
  const folder = await freshTestDirectory("paper-claims-");
  const save = (name: string, value: unknown) =>
    writeFile(join(folder, name), JSON.stringify(value));
  await save("typed.json", {
    scenario: "paperwork",
    persona: "sky",
    private: "Synthetic",
    zone: at.zone,
    grading: { claims: true, questions: [] },
    turns: [
      {
        text: "Am I covered?",
        files: ["cover.png"],
        papers: ["cover.png:\nCover from 1 May"],
        askedAt: at.askedAt,
        outcome: "TaskCompleted",
      },
    ],
    drafts: [],
    toolCalls: ["open_attachments"],
    ledger: [],
  });
  await save("answers.json", []);
  if (verdict)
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

/** Answers every request with this body, and keeps what was sent, while `run` runs. */
async function answering(body: () => unknown, run: (sent: Sent[]) => Promise<void>) {
  const sent: Sent[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (_: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(init!.body as string));
      return Response.json(body());
    },
    { preconnect: real.preconnect },
  ) as typeof fetch;
  try {
    await run(sent);
  } finally {
    globalThis.fetch = real;
  }
}
type Sent = { model: string; input: string; text: unknown };

/** An answer of the Responses API, cut down to what is read of it. */
const answered = (text: string) => ({
  output: [
    { type: "reasoning", summary: [] },
    { type: "message", content: [{ type: "output_text", text }] },
  ],
  usage: { input_tokens: 900, input_tokens_details: { cached_tokens: 0 }, output_tokens: 500 },
});

test("the judge is held to a shape, its cost is added up, and half a verdict is not taken", async () => {
  const asked = { today: "2026-05-01", paper: "A paper", said: "A question", answer: "An answer" };
  const spent = { usd: 0 };
  let body: unknown = answered('{"claims":[],"remarks":[]}');
  await answering(
    () => body,
    async (sent) => {
      expect(await judgeClaims("key", asked, spent)).toEqual({ claims: [], remarks: [] });
      expect(sent[0]).toMatchObject({
        model: REHEARSAL_MODEL,
        text: { format: { type: "json_schema", strict: true } },
      });
      for (const part of Object.values(asked)) expect(sent[0]!.input).toContain(part);
      expect(spent.usd).toBeCloseTo(0.00034, 6);

      body = answered('{"claims":[{"claim":"A trip');
      await expect(judgeClaims("key", asked, spent)).rejects.toThrow();
      body = { ...answered(""), output: [] };
      await expect(judgeClaims("key", asked, spent)).rejects.toThrow("no verdict");
      // What an unusable answer used is paid for all the same.
      expect(spent.usd).toBeCloseTo(3 * 0.00034, 6);
    },
  );
});

test("the judge is told the owner's day, which need not be the day in UTC", async () => {
  // No key of the project's is needed: nothing is sent.
  const key = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "none";
  try {
    await answering(
      () => answered('{"claims":[],"remarks":[]}'),
      async (sent) => {
        const askedAt = Date.parse("2026-12-25T23:53:00Z");
        await sitting(undefined, { askedAt, zone: "Etc/GMT-12" });
        expect(sent.map(({ input }) => input.split("\n")[0])).toEqual(["Today: 2026-12-26"]);
      },
    );
  } finally {
    if (key === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = key;
  }
});

/** Runs the probe on one paper that needs no browser, and tells what it asked her model. */
async function probe(runs: number, limit: string) {
  const home = await freshTestDirectory("paper-claims-spend-");
  setSharedLimit(join(home, ".overseer", "voice-tests.sqlite"));
  const asked = join(home, "asked");
  const keyFile = join(home, "fireworks.key");
  await writeFile(keyFile, "fw_test\n", { mode: 0o600 });
  // Her model answers from the repo's loopback fixture, which counts, and nothing else is reached.
  const fixture = join(
    import.meta.dir,
    "../packages/brain-operator/src/testing/completions-fixture.ts",
  );
  await writeFile(
    join(home, "offline.ts"),
    `import { appendFileSync } from "node:fs";
import { startCompletionsFixture } from ${JSON.stringify(fixture)};
const fixture = startCompletionsFixture();
const real = globalThis.fetch;
globalThis.fetch = (async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith(fixture.baseUrl)) return real(input, init);
  if (!url.startsWith("https://api.fireworks.ai/")) throw new Error("Not expected: " + url);
  appendFileSync(${JSON.stringify(asked)}, "x");
  return real(fixture.baseUrl + "/chat/completions", init);
}) as typeof fetch;
`,
  );
  const started = Bun.spawn(
    [
      "bun",
      "--no-env-file",
      "--preload",
      join(home, "offline.ts"),
      "paper-claims-eval.ts",
      "--only",
      "gym-notice",
      "--runs",
      String(runs),
      "--limit",
      limit,
    ],
    {
      cwd: import.meta.dir,
      env: {
        PATH: process.env.PATH!,
        HOME: home,
        // Without these the script would open this machine's key files for a key.
        NODE_ENV: "test",
        OVERSEER_TEST_RUN: "1",
        OPENAI_API_KEY: "test",
        OVERSEER_FIREWORKS_KEY_FILE: keyFile,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, said] = await Promise.all([started.exited, new Response(started.stderr).text()]);
  return { code, said, asked: await readFile(asked, "utf8") };
}

test("the probe's workers cannot start past the limit together", async () => {
  // Twelve times, with room for hardly anything.
  const { code, said, asked } = await probe(12, "0.000001");

  expect(said).toContain("12 questions are not in these counts");
  expect(asked).toBe("x");
  expect(code).not.toBe(0);
});

test("the probe says why when only its judge has no room", async () => {
  // Room for her answer, and not for the most a judge of it can cost.
  const { code, said } = await probe(1, "0.0005");

  expect(said).toContain("The limit left no room for a judge. 1 questions are not in these counts");
  expect(code).not.toBe(0);
});
