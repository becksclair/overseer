/**
 * Has the real model tell which waiting errand a caller rings back about, on the invented calls of
 * `callback-match-set.ts`, and shows how often it is right and how long it takes. The requests go out
 * from behind the wall of `lab-wall.ts`, on the ChatGPT plan.
 *
 * Usage: OVERSEER_VOICE_PURPOSE=... OVERSEER_BRAIN_MODEL=gpt-6.1-terra
 *        bun scripts/callback-match-eval.ts [--runs 1] [--only it:] [--every 12]
 *
 *   --only   the cases whose name contains this
 *   --every  the seconds between two requests, as others work on the same plan
 */
import { mkdir, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createCallBackReader } from "../apps/control/src/callback-reader.ts";
import { BRAIN_PROVIDER } from "../packages/brain-operator/src/index.ts";
import { OwnersManager } from "../packages/brain-operator/src/testing/owners-manager.ts";
import { CALL_BACKS } from "./callback-match-set.ts";
import { spawnWalled, WALLED_PROJECT } from "./lab-wall.ts";
import { loadWave2EvalEnvironment } from "./phone-voice-eval.ts";

async function inside(runs: number, only: string, everyMs: number) {
  if (process.cwd() !== WALLED_PROJECT) throw new Error("Requires the lab wall");
  const model = process.env.OVERSEER_BRAIN_MODEL!;
  const problems: string[] = [];
  const brain = new OwnersManager({
    systemPrompt: "Unused.",
    credentialsFile: process.env.OVERSEER_BRAIN_CREDENTIALS,
    onDiagnostic: ({ type, error, status }) => {
      if (type === "model.request_failed" || type === "model.failed")
        problems.push(`${type} ${String(error)}`);
      if (type === "model.response" && typeof status === "number" && status >= 400)
        problems.push(`HTTP ${status}`);
    },
  });
  // As `afterCallModel` of the daemon.
  const read = createCallBackReader({
    brain,
    model: () => ({
      instanceId: BRAIN_PROVIDER,
      model,
      options: [{ id: "reasoningEffort", value: "low" }],
    }),
  });

  const cases = CALL_BACKS.filter(({ id }) => id.includes(only));
  const took: number[] = [];
  let right = 0;
  for (const { id, wanted, errands, turns } of Array.from({ length: runs }, () => cases).flat()) {
    if (took.length) await Bun.sleep(Math.max(0, everyMs - took.at(-1)!));
    const began = performance.now();
    const answer = await read(
      { callClock: "Wednesday, 30 December 2026 at 10:00, UTC+01:00", errands, turns },
      "eval",
    ).catch((error: unknown) => `failed: ${String(error)}`);
    took.push(performance.now() - began);
    if (answer === wanted) right++;
    console.log(
      `${answer === wanted ? "ok   " : "WRONG"} ${(took.at(-1)! / 1000).toFixed(1)} s  ${id}${answer === wanted ? "" : `: ${String(answer)}, not ${String(wanted)}`}`,
    );
    // Others work on the same plan, so nothing goes on asking after a refusal.
    if (problems.length) break;
  }
  await brain.close();

  const seconds = took.toSorted((a, b) => a - b).map((ms) => (ms / 1000).toFixed(1));
  const at = (share: number) => seconds[Math.ceil(share * seconds.length) - 1];
  console.log(
    `${model}: ${right} of ${took.length} right, median ${at(0.5)} s, 95% within ${at(0.95)} s, longest ${at(1)} s`,
  );
  if (problems.length) console.log(problems.join("\n"));
  process.exitCode = right === cases.length * runs ? 0 : 1;
}

async function outside() {
  const { env } = await loadWave2EvalEnvironment();
  if (!process.env.OVERSEER_BRAIN_MODEL) throw new Error("OVERSEER_BRAIN_MODEL names the model");
  const root = await mkdtemp(join(tmpdir(), "callback-match-"));
  const home = join(root, "lab");
  await mkdir(home);
  const result = join(root, "result.log");
  const output = await open(result, "w", 0o600);
  try {
    const child = await spawnWalled({
      command: ["bun", "--no-env-file", import.meta.path, "--inside", ...process.argv.slice(2)],
      home,
      calls: [],
      serves: [],
      output: output.fd,
      env: {
        OVERSEER_BRAIN_MODEL: process.env.OVERSEER_BRAIN_MODEL,
        OVERSEER_BRAIN_CREDENTIALS: env.OVERSEER_BRAIN_CREDENTIALS,
      },
    });
    process.exitCode = await child.exited;
    console.log(await readFile(result, "utf8"));
  } finally {
    await output.close();
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      inside: { type: "boolean" },
      runs: { type: "string", default: "1" },
      only: { type: "string", default: "" },
      every: { type: "string", default: "12" },
    },
  });
  if (values.inside) await inside(Number(values.runs), values.only, Number(values.every) * 1000);
  else await outside();
}
