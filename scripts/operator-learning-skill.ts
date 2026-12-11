import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { operatorSkillsDirectory } from "../packages/t3-operator/src/index.ts";

/** Skills the scheduled review may create or replace; everything else stays hand-maintained. */
export const LEARNED_AUTHOR = "kate-learning";
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_BYTES = 64 * 1024;

export class SkillWriteError extends Error {
  constructor(
    message: string,
    readonly code: "invalid" | "protected" | "conflict" | "busy",
  ) {
    super(message);
  }
}

const sha256 = (content: string) => createHash("sha256").update(content).digest("hex");

function frontmatter(content: string) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return null;
  try {
    return Bun.YAML.parse(match[1]!) as { name?: unknown; metadata?: { author?: unknown } } | null;
  } catch {
    return null;
  }
}

const learned = (content: string) => frontmatter(content)?.metadata?.author === LEARNED_AUTHOR;

async function absentOrRead(path: string) {
  const stats = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stats) return null;
  if (!stats.isFile()) throw new SkillWriteError(`${path} is not a regular file`, "protected");
  return readFile(path, "utf8");
}

/** The real, project-local directory for one skill. Symlinked or shared skills are refused. */
async function skillDirectory(workspace: string, name: string) {
  if (!NAME.test(name) || name.length > 64)
    throw new SkillWriteError("Skill names are lowercase words joined by hyphens", "invalid");
  const skills = await operatorSkillsDirectory(workspace);
  if (!skills)
    throw new SkillWriteError(
      "Learned skills require a project-local skills directory",
      "protected",
    );
  const directory = join(skills, name);
  if ((await lstat(directory).catch(() => null))?.isSymbolicLink())
    throw new SkillWriteError(`${name} is linked from outside the project`, "protected");
  return directory;
}

export async function readSkill(workspace: string, name: string) {
  const content = await absentOrRead(join(await skillDirectory(workspace, name), "SKILL.md"));
  return content === null
    ? { name, sha256: null, learned: false, content: null }
    : { name, sha256: sha256(content), learned: learned(content), content };
}

/**
 * Replace a learned skill only if it still has the digest the caller read, or create one only if
 * it is still absent. A per-skill lock file makes the check and the replacement one step for
 * every writer that uses this command.
 */
export async function writeSkill(
  workspace: string,
  name: string,
  content: string,
  expected: string | "absent",
) {
  if (Buffer.byteLength(content) > MAX_BYTES)
    throw new SkillWriteError("Learned skills are limited to 64 KiB", "invalid");
  const fields = frontmatter(content);
  if (fields?.name !== name || fields.metadata?.author !== LEARNED_AUTHOR)
    throw new SkillWriteError(
      `Frontmatter must name ${name} and carry metadata.author: ${LEARNED_AUTHOR}`,
      "invalid",
    );
  const directory = await skillDirectory(workspace, name);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await realpath(directory)) !== directory)
    throw new SkillWriteError(`${name} resolves outside the project`, "protected");
  const lockPath = join(directory, ".skill-write.lock");
  const lock = await open(lockPath, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
    throw new SkillWriteError(`${name} is being written by another review (${lockPath})`, "busy");
  });
  const target = join(directory, "SKILL.md");
  const temporary = join(directory, `.SKILL.md-${randomUUID()}.tmp`);
  try {
    await lock.write(String(process.pid));
    const current = await absentOrRead(target);
    if ((current === null ? "absent" : sha256(current)) !== expected)
      throw new SkillWriteError(`${name} changed since it was read`, "conflict");
    if (current !== null && !learned(current))
      throw new SkillWriteError(
        `${name} is not a learned skill; leave it to its owner`,
        "protected",
      );
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(content);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, target);
    const written = await readFile(target, "utf8");
    if (written !== content)
      throw new SkillWriteError(`${name} changed while it was written`, "conflict");
    return { name, sha256: sha256(written) };
  } finally {
    await rm(temporary, { force: true });
    await lock.close();
    await rm(lockPath, { force: true });
  }
}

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
