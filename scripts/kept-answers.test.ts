import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setSharedLimit } from "./voice-spend-fixture.ts";

test("a request that waits for room goes out only if the one before it left some", async () => {
  const home = await mkdtemp(join(tmpdir(), "kept-answers-"));
  // Room for one request, which holds $0.001 and then costs $0.0009.
  setSharedLimit(join(home, ".overseer/voice-tests.sqlite"), 0.0015);
  try {
    const run = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "--eval",
        `let sent = 0;
         globalThis.fetch = async () => {
           sent++;
           return Response.json({ answers: [], usage: { input_tokens: 9_000, output_tokens: 0 } });
         };
         const { countedClassifier } = await import(${JSON.stringify(join(import.meta.dir, "kept-answers.ts"))});
         const { classify } = await countedClassifier({ limitUsd: 1 });
         const ask = (text) =>
           classify({ dialogue: [{ role: "user", text }], allowVisual: false, allowHangup: false });
         const ends = await Promise.allSettled([ask("One"), ask("Two")]);
         console.log(sent, ends.map(({ status }) => status).join(" "));`,
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: home,
          OPENAI_API_KEY: "invented",
          OVERSEER_VOICE_PURPOSE: "an invented purpose",
          OVERSEER_VOICE_USD: "0.001",
        },
        stderr: "inherit",
      },
    );
    expect(await new Response(run.stdout).text()).toBe("1 fulfilled rejected\n");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
