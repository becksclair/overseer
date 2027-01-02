import { lstatSync, readFileSync, renameSync } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { operatorSkillsDirectory } from "@overseer/t3-operator";
import {
  assertValidSkillName,
  BUNDLED_SKILL_NAMES,
  checkSkillProtection,
  ensureProjectSubdirectory,
  exactEntryState,
  inspectProjectSubdirectory,
  isLearnedSkillContent,
  isValidSkillName,
  MAX_SKILL_BYTES,
  parseRevisionEntries,
  parseSkillFrontmatter,
  readSkill,
  recordSkillRevision,
  sha256,
  SkillWriteError,
  validateLearnedSkillContent,
  withWriteLock,
  writeSkill,
} from "./skill.ts";

export const ARCHIVE_DIRECTORY = ".overseer-skill-archive";

export type ArchivedSkillSummary = {
  name: string;
  description: string;
  sha256: string;
  learned: boolean;
};

export type SkillRevisionTarget = "previous" | { revision: number } | { sha256: string };

export type SkillRevision = {
  revision: number;
  id: string;
  name: string;
  sha256: string;
  description: string;
  bytes: number;
  recordedAt: string;
};

export type SkillRevisionRecord = SkillRevision & { content: string };

function assertVacantSync(path: string, message: string): void {
  try {
    lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new SkillWriteError(message, "conflict");
}

function assertFileDigestSync(path: string, expectedSha256: string, name: string): void {
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(path);
  } catch {
    throw new SkillWriteError(`${name} changed before the move completed`, "conflict");
  }
  if (!stats.isFile() || stats.nlink > 1)
    throw new SkillWriteError(`${path} is not a standalone regular file`, "protected");
  if (sha256(readFileSync(path, "utf8")) !== expectedSha256)
    throw new SkillWriteError(`${name} changed since it was read`, "conflict");
}

/** List archived skills under `<workspace>/.overseer-skill-archive/` without mutating disk. */
export async function listArchivedSkills(workspace: string): Promise<ArchivedSkillSummary[]> {
  return (await listArchivedSkillContents(workspace)).map(
    ({ content: _content, ...summary }) => summary,
  );
}

/** As `listArchivedSkills`, with each archived file's content. */
export async function listArchivedSkillContents(
  workspace: string,
): Promise<(ArchivedSkillSummary & { content: string })[]> {
  const archive = await inspectProjectSubdirectory(workspace, [ARCHIVE_DIRECTORY]);
  if (archive.kind !== "ok") return [];
  const found: (ArchivedSkillSummary & { content: string })[] = [];
  for (const name of (await readdir(archive.directory)).toSorted()) {
    if (!isValidSkillName(name)) continue;
    const directory = join(archive.directory, name);
    const dirStats = await lstat(directory).catch(() => null);
    if (!dirStats || dirStats.isSymbolicLink() || !dirStats.isDirectory()) continue;
    if (!(await readdir(directory).catch(() => null))?.includes("SKILL.md")) continue;
    const target = join(directory, "SKILL.md");
    const fileStats = await lstat(target).catch(() => null);
    if (!fileStats?.isFile() || fileStats.nlink > 1 || fileStats.size > MAX_SKILL_BYTES) continue;
    const content = await readFile(target, "utf8").catch(() => null);
    if (content === null) continue;
    found.push({
      name,
      description: parseSkillFrontmatter(content)?.description ?? "",
      sha256: sha256(content),
      learned: !BUNDLED_SKILL_NAMES.has(name) && isLearnedSkillContent(content, name),
      content,
    });
  }
  return found;
}

/**
 * Retire a learned skill by moving its whole directory from `.agents/skills/<name>/` to
 * `.overseer-skill-archive/<name>/`. Refuses protected skills and preserves both directories on a
 * destination collision.
 */
export async function archiveSkill(
  workspace: string,
  name: string,
  { expected, waitMs = 2_000 }: { expected?: string; waitMs?: number } = {},
): Promise<{ name: string; sha256: string; archivedPath: string }> {
  assertValidSkillName(name);
  if (BUNDLED_SKILL_NAMES.has(name))
    throw new SkillWriteError(`${name} is a bundled skill; leave it to its owner`, "protected");
  return withWriteLock(workspace, waitMs, async () => {
    const protection = await checkSkillProtection(workspace, name);
    if (protection.protected) throw new SkillWriteError(protection.reason, "protected");
    if (!protection.exists || protection.sha256 === null)
      throw new SkillWriteError(`${name} is not in the active skill catalog`, "not_found");
    if (expected !== undefined && protection.sha256 !== expected)
      throw new SkillWriteError(`${name} changed since it was read`, "conflict");

    const skillDir = await inspectProjectSubdirectory(workspace, [".agents", "skills", name]);
    if (skillDir.kind !== "ok")
      throw new SkillWriteError(`${name} is not in the active skill catalog`, "not_found");

    const sourceFile = join(skillDir.directory, "SKILL.md");
    const content = await readFile(sourceFile, "utf8");
    const digest = sha256(content);
    if (digest !== protection.sha256)
      throw new SkillWriteError(`${name} changed since it was read`, "conflict");

    const archiveRoot = await ensureProjectSubdirectory(workspace, [ARCHIVE_DIRECTORY]);
    const collision = `${name} already exists in ${ARCHIVE_DIRECTORY}; both directories were preserved`;
    if ((await exactEntryState(archiveRoot, name)) !== "missing")
      throw new SkillWriteError(collision, "conflict");

    await recordSkillRevision(workspace, name, content);

    const destDir = join(archiveRoot, name);
    // Nothing awaits from here until the directory move finishes.
    assertVacantSync(destDir, collision);
    assertFileDigestSync(sourceFile, digest, name);
    renameSync(skillDir.directory, destDir);
    return { name, sha256: digest, archivedPath: destDir };
  });
}

/**
 * Restore an archived learned skill from `.overseer-skill-archive/<name>/` back to
 * `.agents/skills/<name>/`. Refuses invalid/protected entries and preserves both directories on a
 * destination collision.
 */
export async function restoreSkill(
  workspace: string,
  name: string,
  { expected, waitMs = 2_000 }: { expected?: string; waitMs?: number } = {},
): Promise<{ name: string; sha256: string; restoredPath: string }> {
  assertValidSkillName(name);
  if (BUNDLED_SKILL_NAMES.has(name))
    throw new SkillWriteError(`${name} is a bundled skill; leave it to its owner`, "protected");
  return withWriteLock(workspace, waitMs, async () => {
    const source = await inspectProjectSubdirectory(workspace, [ARCHIVE_DIRECTORY, name]);
    if (source.kind === "missing")
      throw new SkillWriteError(`${name} is not in ${ARCHIVE_DIRECTORY}`, "not_found");
    if (source.kind === "protected") throw new SkillWriteError(source.message, "protected");

    const fileState = await exactEntryState(source.directory, "SKILL.md");
    if (fileState === "missing")
      throw new SkillWriteError(`${name} archive entry has no SKILL.md`, "not_found");
    if (fileState === "alias")
      throw new SkillWriteError(
        `${name} archive entry has a differently cased SKILL.md`,
        "protected",
      );

    const sourceFile = join(source.directory, "SKILL.md");
    const fileStats = await lstat(sourceFile);
    if (!fileStats.isFile() || fileStats.nlink > 1)
      throw new SkillWriteError(
        `${name} archive SKILL.md is not a standalone regular file`,
        "protected",
      );

    const content = await readFile(sourceFile, "utf8");
    if (!isLearnedSkillContent(content, name))
      throw new SkillWriteError(
        `${name} is not a learned skill; leave it to its owner`,
        "protected",
      );
    validateLearnedSkillContent(name, content);
    const digest = sha256(content);
    if (expected !== undefined && digest !== expected)
      throw new SkillWriteError(`${name} changed since it was read`, "conflict");

    const skills = await operatorSkillsDirectory(workspace);
    if (!skills)
      throw new SkillWriteError(
        "Learned skills require a project-local skills directory",
        "protected",
      );

    const collision = `${name} already exists in the active skill catalog; both directories were preserved`;
    if ((await exactEntryState(skills, name)) !== "missing")
      throw new SkillWriteError(collision, "conflict");

    const destDir = join(skills, name);
    // Nothing awaits from here until the directory move finishes.
    assertVacantSync(destDir, collision);
    assertFileDigestSync(sourceFile, digest, name);
    renameSync(source.directory, destDir);

    await recordSkillRevision(workspace, name, content);
    return { name, sha256: digest, restoredPath: destDir };
  });
}

async function rawRevisionEntries(workspace: string, name: string) {
  assertValidSkillName(name);
  const revisions = await inspectProjectSubdirectory(workspace, [
    ".overseer-learning",
    "revisions",
    name,
  ]);
  if (revisions.kind === "missing") return [];
  if (revisions.kind === "protected") throw new SkillWriteError(revisions.message, "protected");
  return parseRevisionEntries(revisions.directory);
}

async function loadVerifiedRevision(
  name: string,
  entry: { file: string; revision: number; sha256: string; path: string },
): Promise<SkillRevisionRecord> {
  const stats = await lstat(entry.path);
  if (!stats.isFile() || stats.nlink > 1)
    throw new SkillWriteError(
      `Revision ${entry.revision} is not a standalone regular file`,
      "protected",
    );
  if (stats.size > MAX_SKILL_BYTES)
    throw new SkillWriteError(`Revision ${entry.revision} exceeds the 64 KiB limit`, "invalid");
  const content = await readFile(entry.path, "utf8");
  if (sha256(content) !== entry.sha256)
    throw new SkillWriteError(
      `Revision ${entry.revision} failed integrity verification`,
      "invalid",
    );
  const fields = validateLearnedSkillContent(name, content);
  return {
    revision: entry.revision,
    id: entry.file.slice(0, -3),
    name,
    sha256: entry.sha256,
    description: fields.description,
    bytes: Buffer.byteLength(content),
    recordedAt: stats.mtime.toISOString(),
    content,
  };
}

/** List verified revisions for a learned skill in ascending revision order (`1, 2, ...`). */
export async function listSkillRevisions(
  workspace: string,
  name: string,
): Promise<SkillRevision[]> {
  const verified: SkillRevision[] = [];
  for (const entry of await rawRevisionEntries(workspace, name)) {
    try {
      const { content: _content, ...summary } = await loadVerifiedRevision(name, entry);
      verified.push(summary);
    } catch {
      // Never surface a tampered or invalid revision as a valid rollback candidate.
    }
  }
  return verified;
}

/** Read and verify one recorded revision for a learned skill. */
export async function readSkillRevision(
  workspace: string,
  name: string,
  target: SkillRevisionTarget,
  currentSha256?: string,
): Promise<SkillRevisionRecord> {
  const entries = await rawRevisionEntries(workspace, name);
  if (!entries.length)
    throw new SkillWriteError(`No recorded revisions exist for ${name}`, "not_found");

  let selected: (typeof entries)[number] | undefined;
  if (target === "previous") {
    const activeSha = currentSha256 ?? (await readSkill(workspace, name)).sha256;
    selected = entries.findLast((entry) => entry.sha256 !== activeSha);
  } else if ("revision" in target) {
    selected = entries.find((entry) => entry.revision === target.revision);
  } else {
    selected = entries.findLast((entry) => entry.sha256 === target.sha256);
  }

  if (!selected)
    throw new SkillWriteError(`No matching revision was found for ${name}`, "not_found");
  return loadVerifiedRevision(name, selected);
}

/**
 * Roll back an active learned skill to a previous or explicitly selected revision, delegating
 * publication to `writeSkill` so locks, optimistic concurrency, protections, and revision capture
 * stay unified.
 */
export async function rollbackSkill(
  workspace: string,
  name: string,
  {
    expected,
    target = "previous",
    waitMs = 2_000,
  }: {
    expected: string;
    target?: SkillRevisionTarget;
    waitMs?: number;
  },
): Promise<{ name: string; sha256: string; rolledBackFrom: string; targetRevision: number }> {
  assertValidSkillName(name);
  const protection = await checkSkillProtection(workspace, name);
  if (protection.protected) throw new SkillWriteError(protection.reason, "protected");
  if (!protection.exists || protection.sha256 === null)
    throw new SkillWriteError(`${name} is not in the active skill catalog`, "not_found");
  if (protection.sha256 !== expected)
    throw new SkillWriteError(`${name} changed since it was read`, "conflict");

  const revision = await readSkillRevision(workspace, name, target, expected);
  if (revision.sha256 === expected)
    throw new SkillWriteError(`${name} already holds revision ${revision.revision}`, "invalid");

  const written = await writeSkill(workspace, name, revision.content, expected, { waitMs });
  return {
    name,
    sha256: written.sha256,
    rolledBackFrom: expected,
    targetRevision: revision.revision,
  };
}
