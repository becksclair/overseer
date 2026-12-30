/**
 * This project's own credentials for scripts that place paid calls.
 *
 * They live in the `.env` of the main checkout, which linked worktrees share. Bun would let the
 * shell win over it, and an agent's shell can carry an OpenAI key that belongs to another project.
 * So the files come first here, with the installed daemon's as the fallback.
 *
 * Only a run that says what it is for, in `OVERSEER_VOICE_PURPOSE`, opens a key file or keeps the
 * shell's key. Bun reads a checkout's `.env` into the environment by itself, so to any other run its
 * key is one more in the shell, and it is taken out.
 *
 * It also needs room under the limit that all paid runs share (`voice-spend.ts`), and holds what it may
 * cost as it takes a key. Whatever hands out a key of this project asks `openPaidRun` first.
 *
 * A test opens no file: its key is one it invented, so that nothing it runs can reach a paid service.
 * A shell that only sets `NODE_ENV=test` gets no key at all, its own could be another project's.
 * A run with a home of its own, as a smoke run has, opens no checkout's `.env` either.
 */
import { readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { holdRun, LimitReached } from "./voice-spend.ts";

const projectRoot = resolve(import.meta.dir, "..");

// Set by `bun test`, and by the preload where a shell says otherwise. Spawned scripts inherit it.
const underTest = () => process.env.NODE_ENV === "test";
// `userInfo` tells the account's home, whatever `HOME` says.
const otherHome = () => resolve(homedir()) !== resolve(userInfo().homedir);

export const NO_PURPOSE =
  "No key is opened for a run that does not say what it is for: set OVERSEER_VOICE_PURPOSE.";

/** Whether this run may open a key file of this machine, or keep a key it was started with. */
export const opensKeys = (env: NodeJS.ProcessEnv = process.env) =>
  env.NODE_ENV !== "test" && Boolean(env.OVERSEER_VOICE_PURPOSE);

/** Ends this run where it may not spend. `usd` is what it may cost where no run of it is in the books. */
export function openPaidRun(usd?: number) {
  if (!opensKeys()) throw new Error(NO_PURPOSE);
  try {
    holdRun({ usd });
  } catch (error) {
    if (!(error instanceof LimitReached)) throw error;
    console.error(error.message);
    process.exit(2);
  }
}

// Under the test runner, which drops the shell's keys, one here is one that a test put there.
if (!process.env.OVERSEER_TEST_RUN && !opensKeys()) delete process.env.OPENAI_API_KEY;

function read(file: string): NodeJS.Dict<string> {
  try {
    return parseEnv(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

/** The checkout's own `.env`, or the one of the checkout it was made from. */
export function projectEnv(
  checkout = opensKeys() && !otherHome() ? projectRoot : undefined,
): NodeJS.Dict<string> {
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
  usd,
  project = projectEnv(),
  daemon = opensKeys() ? join(homedir(), ".overseer", "daemon.env") : undefined,
  // The test preload marks its runs, having dropped the shell's keys from them.
  shell = process.env.OVERSEER_TEST_RUN || opensKeys() ? process.env.OPENAI_API_KEY : undefined,
}: {
  /** What this run may cost, for the first one of its script. */
  usd?: number;
  project?: NodeJS.Dict<string>;
  daemon?: string | undefined;
  shell?: string | undefined;
} = {}): string | undefined {
  const key = project.OPENAI_API_KEY || (daemon && read(daemon).OPENAI_API_KEY) || shell;
  // Loud, because a run that quietly had no key can look like one that needed none.
  if (!key && underTest())
    throw new Error(
      "NODE_ENV=test, so no key file of this machine is opened. In a test, give it an invented key: set process.env.OPENAI_API_KEY, or hand one to the code it runs. For a real run, unset NODE_ENV.",
    );
  if (key && opensKeys()) openPaidRun(usd);
  if (!key && !opensKeys()) console.warn(NO_PURPOSE);
  return key || undefined;
}
