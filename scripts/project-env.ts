/**
 * This project's own credentials for scripts that place paid calls.
 *
 * They live in the `.env` of the main checkout, which linked worktrees share. Bun would let the
 * shell win over it, and an agent's shell can carry an OpenAI key that belongs to another project.
 * So the files come first here, with the installed daemon's as the fallback.
 *
 * A test opens neither: its key is one it invented, so that nothing it runs can reach a paid service.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";

const projectRoot = resolve(import.meta.dir, "..");

// Set by `bun test`, and by the preload where a shell says otherwise. Spawned scripts inherit it.
const underTest = () => process.env.NODE_ENV === "test";

function read(file: string): NodeJS.Dict<string> {
  try {
    return parseEnv(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

/** The checkout's own `.env`, or the one of the checkout it was made from. */
export function projectEnv(checkout = underTest() ? undefined : projectRoot): NodeJS.Dict<string> {
  if (!checkout) return {};
  const { success, stdout } = Bun.spawnSync(
    ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd: checkout, stderr: "ignore" },
  );
  return {
    ...(success && read(join(dirname(stdout.toString().trim()), ".env"))),
    ...read(join(checkout, ".env")),
  };
}

export function projectOpenAiKey({
  project = projectEnv(),
  daemon = underTest() ? undefined : join(homedir(), ".overseer", "daemon.env"),
  shell = process.env.OPENAI_API_KEY,
} = {}): string | undefined {
  const key = project.OPENAI_API_KEY || (daemon && read(daemon).OPENAI_API_KEY) || shell;
  // Loud, because a run that quietly had no key can look like one that needed none.
  if (!key && underTest())
    throw new Error(
      "A test opens no key file of this machine. Give it an invented key: set process.env.OPENAI_API_KEY in the test, or hand one to the code it runs.",
    );
  return key || undefined;
}
