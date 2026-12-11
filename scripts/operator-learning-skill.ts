import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { readSkill, SkillWriteError, writeSkill } from "../apps/control/src/learning/skill.ts";

/** The scheduled review's command line: `skill read <name> | write <name> <file> --expect <sha256|absent>`. */
async function main() {
  const [command, name, file, flag, expected, ...rest] = process.argv.slice(2);
  const workspace = process.env.OVERSEER_T3_WORKSPACE ?? join(homedir(), ".overseer", "operator");
  if (command === "read" && name && file === undefined) {
    console.log(JSON.stringify(await readSkill(workspace, name)));
    return;
  }
  if (command !== "write" || !name || !file || flag !== "--expect" || !expected || rest.length)
    throw new Error("Usage: skill read <name> | write <name> <file> --expect <sha256|absent>");
  console.log(
    JSON.stringify(await writeSkill(workspace, name, await readFile(file, "utf8"), expected)),
  );
}

if (import.meta.main)
  await main().catch((error: unknown) => {
    console.error(error instanceof SkillWriteError ? `${error.code}: ${error.message}` : error);
    process.exit(1);
  });
