import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ensureLearningSkill } from "../packages/t3-operator/src/index.ts";

async function replaceFile(path: string, content: Uint8Array | string) {
  const temporary = `${path}-${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Install the scheduled job's reader independently of the source checkout. */
export async function installOperatorLearning(workspace: string, database: string) {
  const directory = join(resolve(workspace), ".overseer-learning");
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "operator-learning-history.ts")],
    target: "bun",
    banner: [
      `process.env.OVERSEER_DATABASE ??= ${JSON.stringify(resolve(database))};`,
      `process.env.OVERSEER_LEARNING_STATE ??= ${JSON.stringify(join(directory, "reviewed.sqlite"))};`,
    ].join("\n"),
  });
  if (!build.success) throw new AggregateError(build.logs, "Could not bundle operator history");
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  await ensureLearningSkill(workspace);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await replaceFile(join(directory, "history.js"), await build.outputs[0]!.text());
  const instructions = join(directory, "scheduled-review.md");
  await replaceFile(
    instructions,
    await readFile(join(import.meta.dir, "operator-learning-review.md")),
  );
  return instructions;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { workspace: { type: "string" }, database: { type: "string" } },
  });
  const instructions = await installOperatorLearning(
    values.workspace ?? process.env.OVERSEER_T3_WORKSPACE ?? join(homedir(), ".overseer/operator"),
    values.database ??
      process.env.OVERSEER_DATABASE ??
      join(
        process.env.OVERSEER_PROJECT_DIR || join(homedir(), "projects/overseer"),
        ".overseer/overseer.sqlite",
      ),
  );
  console.log(
    `Installed. T3 scheduled task prompt: Read ${instructions} and carry out this review.`,
  );
}
