/**
 * This project's own credentials for scripts that place paid calls.
 *
 * They live in the `.env` of the main checkout, which linked worktrees share. Bun would let the
 * shell win over it, and an agent's shell can carry an OpenAI key that belongs to another project.
 * So the files come first here, with the installed daemon's as the fallback.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";

const projectRoot = resolve(import.meta.dir, "..");

function read(file: string): NodeJS.Dict<string> {
  try {
    return parseEnv(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

/** The checkout's own `.env`, or the one of the checkout it was made from. */
export function projectEnv(checkout = projectRoot): NodeJS.Dict<string> {
  const { success, stdout } = Bun.spawnSync(
    ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd: checkout, stderr: "ignore" },
  );
  return {
    ...(success && read(join(dirname(stdout.toString().trim()), ".env"))),
    ...read(join(checkout, ".env")),
  };
}

export const projectOpenAiKey = ({
  project = projectEnv(),
  daemon = join(homedir(), ".overseer", "daemon.env"),
  shell = process.env.OPENAI_API_KEY,
} = {}): string | undefined =>
  project.OPENAI_API_KEY || read(daemon).OPENAI_API_KEY || shell || undefined;
