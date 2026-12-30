/**
 * Asks the real model behind one of the daemon's readers about invented calls, and shows how often it
 * is right and how long it takes. The requests go out from behind the wall of `lab-wall.ts`, on the
 * ChatGPT plan.
 *
 *   --only   the cases whose name contains this
 *   --every  the seconds between two requests, as others work on the same plan
 */
import { mkdir, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { CallReader } from "../apps/control/src/brain-reply.ts";
import { BRAIN_PROVIDER } from "../packages/brain-operator/src/index.ts";
import { OwnersManager } from "../packages/brain-operator/src/testing/owners-manager.ts";
import { spawnWalled, WALLED_PROJECT } from "./lab-wall.ts";
import { loadWave2EvalEnvironment } from "./phone-voice-eval.ts";

export type ReaderEval<Case extends { id: string }> = {
  cases: readonly Case[];
  /** Reads one case. */
  read: (reader: CallReader, one: Case) => Promise<unknown>;
  /** What is wrong with the answer, if anything. */
  fault: (answer: unknown, one: Case) => string | undefined;
};

type Options = { runs: number; only: string; everyMs: number };

async function inside<Case extends { id: string }>(
  { cases: all, read, fault }: ReaderEval<Case>,
  { runs, only, everyMs }: Options,
) {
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
  const reader: CallReader = {
    brain,
    model: () => ({
      instanceId: BRAIN_PROVIDER,
      model,
      options: [{ id: "reasoningEffort", value: "low" }],
    }),
  };

  const cases = all.filter(({ id }) => id.includes(only));
  const took: number[] = [];
  let right = 0;
  for (const one of Array.from({ length: runs }, () => cases).flat()) {
    if (took.length) await Bun.sleep(Math.max(0, everyMs - took.at(-1)!));
    const began = performance.now();
    const wrong = await read(reader, one).then(
      (answer) => fault(answer, one),
      (error: unknown) => `failed: ${String(error)}`,
    );
    took.push(performance.now() - began);
    if (wrong === undefined) right++;
    console.log(
      `${wrong === undefined ? "ok   " : "WRONG"} ${(took.at(-1)! / 1000).toFixed(1)} s  ${one.id}${wrong === undefined ? "" : `: ${wrong}`}`,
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

async function outside(script: string) {
  const { env } = await loadWave2EvalEnvironment();
  if (!process.env.OVERSEER_BRAIN_MODEL) throw new Error("OVERSEER_BRAIN_MODEL names the model");
  const root = await mkdtemp(join(tmpdir(), "reader-eval-"));
  const home = join(root, "lab");
  await mkdir(home);
  const result = join(root, "result.log");
  const output = await open(result, "w", 0o600);
  try {
    const child = await spawnWalled({
      command: ["bun", "--no-env-file", script, "--inside", ...process.argv.slice(2)],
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

/** `script` is the file that calls this. It is run again behind the wall. */
export async function evalReader<Case extends { id: string }>(
  script: string,
  reader: ReaderEval<Case>,
) {
  const { values } = parseArgs({
    options: {
      inside: { type: "boolean" },
      runs: { type: "string", default: "1" },
      only: { type: "string", default: "" },
      every: { type: "string", default: "12" },
    },
  });
  const { runs, only, every } = values;
  if (values.inside)
    await inside(reader, { runs: Number(runs), only, everyMs: Number(every) * 1000 });
  else await outside(script);
}
