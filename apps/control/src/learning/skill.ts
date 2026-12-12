import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { linkSync, readFileSync, renameSync } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { operatorSkillsDirectory } from "@overseer/t3-operator";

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

export const sha256 = (content: string) => createHash("sha256").update(content).digest("hex");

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

/** The project-local directory for one skill. Writes refuse a symlinked (shared) skill. */
async function skillDirectory(workspace: string, name: string, write = false) {
  if (!NAME.test(name) || name.length > 64)
    throw new SkillWriteError("Skill names are lowercase words joined by hyphens", "invalid");
  const skills = await operatorSkillsDirectory(workspace);
  if (!skills)
    throw new SkillWriteError(
      "Learned skills require a project-local skills directory",
      "protected",
    );
  const directory = join(skills, name);
  if (write && (await lstat(directory).catch(() => null))?.isSymbolicLink())
    throw new SkillWriteError(`${name} is linked from outside the project`, "protected");
  return directory;
}

async function absentOrRead(path: string) {
  // ENOTDIR here means some component of the skill's path is not a directory, so no skill file
  // is at this path.
  const stats = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  if (!stats) return null;
  if (!stats.isFile()) throw new SkillWriteError(`${path} is not a regular file`, "protected");
  return readFile(path, "utf8");
}

export async function readSkill(workspace: string, name: string) {
  const content = await absentOrRead(join(await skillDirectory(workspace, name), "SKILL.md"));
  return content === null
    ? { name, sha256: null, learned: false, content: null }
    : { name, sha256: sha256(content), learned: learned(content), content };
}

/** Every project skill's name, description and ownership, to find the closest match. */
export async function listSkills(workspace: string) {
  const skills = await operatorSkillsDirectory(workspace);
  if (!skills) return [];
  const found = [];
  for (const name of (await readdir(skills)).toSorted()) {
    if (!NAME.test(name)) continue;
    const content = await readFile(join(skills, name, "SKILL.md"), "utf8").catch(() => null);
    if (content === null) continue;
    const fields = frontmatter(content) as { description?: unknown } | null;
    found.push({
      name,
      description: typeof fields?.description === "string" ? fields.description : "",
      learned: learned(content),
    });
  }
  return found;
}

/**
 * Hold the workspace's skill-write lock. SQLite's write lock belongs to this process, so the
 * operating system releases it if the process exits while writing.
 */
export async function withWriteLock<T>(workspace: string, waitMs: number, run: () => Promise<T>) {
  const directory = join(await realpath(workspace), ".overseer-learning");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lock = new Database(join(directory, "skill-writes.sqlite"), { create: true });
  try {
    // Poll rather than set busy_timeout, which would block a daemon's event loop.
    for (const deadline = Date.now() + waitMs; ; await Bun.sleep(25)) {
      try {
        lock.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if ((error as { code?: string }).code !== "SQLITE_BUSY") throw error;
        if (Date.now() >= deadline)
          throw new SkillWriteError("Another review is writing skills", "busy");
      }
    }
    try {
      return await run();
    } finally {
      lock.exec("ROLLBACK");
    }
  } finally {
    lock.close();
  }
}

/**
 * Replace a learned skill only if it still has the digest the caller read, or create one only if
 * it is still absent. The write lock makes the check and the replacement one step for every
 * writer that uses this function.
 */
export async function writeSkill(
  workspace: string,
  name: string,
  content: string,
  expected: string | "absent",
  {
    waitMs = 2_000,
    onValidated,
    publish = (place) => place(),
  }: {
    waitMs?: number;
    /** Runs synchronously under the lock once the new file is written and synced, before it is published. */
    onValidated?: () => undefined;
    /** Puts the file in place by calling `place`, synchronously, or throws to refuse. */
    publish?: (place: () => undefined) => undefined;
  } = {},
) {
  // A lone surrogate would be written as U+FFFD, so the file could never hold this content.
  if (/\p{Cs}/u.test(content))
    throw new SkillWriteError("Learned skills must be valid Unicode text", "invalid");
  if (Buffer.byteLength(content) > MAX_BYTES)
    throw new SkillWriteError("Learned skills are limited to 64 KiB", "invalid");
  const fields = frontmatter(content);
  if (fields?.name !== name || fields.metadata?.author !== LEARNED_AUTHOR)
    throw new SkillWriteError(
      `Frontmatter must name ${name} and carry metadata.author: ${LEARNED_AUTHOR}`,
      "invalid",
    );
  const directory = await skillDirectory(workspace, name, true);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if ((await realpath(directory)) !== directory)
    throw new SkillWriteError(`${name} resolves outside the project`, "protected");
  const target = join(directory, "SKILL.md");
  const temporary = join(directory, `.SKILL.md-${randomUUID()}.tmp`);
  return withWriteLock(workspace, waitMs, async () => {
    try {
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
      // Nothing awaits from here until the file is in place.
      onValidated?.();
      publish(() => {
        // A foreground agent edits skills without this lock. Replacing rechecks the file at the
        // last moment, which narrows that race; creating never replaces its file.
        if (current !== null) {
          let now: string | null = null;
          try {
            now = readFileSync(target, "utf8");
          } catch {}
          if (now === null || sha256(now) !== expected)
            throw new SkillWriteError(`${name} changed since it was read`, "conflict");
          renameSync(temporary, target);
          return;
        }
        try {
          linkSync(temporary, target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          throw new SkillWriteError(`${name} changed since it was read`, "conflict");
        }
      });
      const written = await readFile(target, "utf8");
      if (written !== content)
        throw new SkillWriteError(`${name} changed while it was written`, "conflict");
      return { name, sha256: sha256(written) };
    } finally {
      await rm(temporary, { force: true });
    }
  });
}
