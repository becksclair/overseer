import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { linkSync, lstatSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { operatorSkillsDirectory } from "@overseer/t3-operator";
import { parseSkillModelEffort, type SkillModelEffortOverride } from "../skill-model-effort.ts";

/** Skills the scheduled review may create or replace; everything else stays hand-maintained. */
export const LEARNED_AUTHOR = "kate-learning";

/** Bundled skills shipped with Overseer; never overwritten, archived, or shadowed by learned writes. */
export const BUNDLED_SKILL_NAMES: ReadonlySet<string> = new Set(["kate-learn", "music-playback"]);

export const MAX_SKILL_BYTES = 64 * 1024;
/** Untrusted discovery read cap; callers opt in via `readSkill(..., { maxBytes })` without rejecting larger existing skills. */
export const DISCOVERY_SKILL_MAX_BYTES = 16 * 1024;
export const MAX_SKILL_REVISIONS = 20;

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_NAME_LENGTH = 64;
const REVISION_FILE = /^(\d{6})-([0-9a-f]{64})\.md$/;

export type SkillErrorCode = "invalid" | "protected" | "conflict" | "busy" | "not_found";

export class SkillWriteError extends Error {
  constructor(
    message: string,
    readonly code: SkillErrorCode,
  ) {
    super(message);
  }
}

export type SkillMetadata = {
  name: string | null;
  description: string;
  author: string | null;
  learned: boolean;
  hidden?: true;
  /** What the owner was told that she learned, where that was noted. */
  title?: string;
  /** The kinds of source it was written from, where that was noted. */
  from?: string[];
  executionOverride?: SkillModelEffortOverride;
};

export type SkillSummary = {
  name: string;
  description: string;
  learned: boolean;
};

export type SkillRecord = {
  name: string;
  sha256: string | null;
  learned: boolean;
  content: string | null;
};

export type SkillProtectionKind =
  | "bundled"
  | "workspace"
  | "symlink"
  | "alias"
  | "non_regular"
  | "author"
  | "invalid_metadata";

export type SkillProtection =
  | { protected: false; exists: boolean; sha256: string | null }
  | { protected: true; kind: SkillProtectionKind; reason: string };

export type InspectedSubdirectory =
  | { kind: "ok"; root: string; directory: string }
  | { kind: "missing"; root: string }
  | { kind: "protected"; reason: SkillProtectionKind; message: string };

export const sha256 = (content: string) => createHash("sha256").update(content).digest("hex");

export const isValidSkillName = (name: string) =>
  name.length > 0 && name.length <= MAX_NAME_LENGTH && NAME.test(name);

export function assertValidSkillName(name: string): void {
  if (!isValidSkillName(name))
    throw new SkillWriteError("Skill names are lowercase words joined by hyphens", "invalid");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f)
      return true;
  }
  return false;
}

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((each) => typeof each === "string");

/** Parse YAML frontmatter safely into normalized skill metadata, or `null` when absent/malformed. */
export function parseSkillFrontmatter(
  content: string,
  onWarning?: (message: string) => void,
): SkillMetadata | null {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return null;
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(match[1]!);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const metadata = isPlainObject(parsed.metadata) ? parsed.metadata : null;
  const author = typeof metadata?.author === "string" ? metadata.author : null;
  const learned = author === LEARNED_AUTHOR;
  const parsedOverride = parseSkillModelEffort(parsed);
  for (const warning of parsedOverride.warnings) onWarning?.(warning);
  if (learned && parsedOverride.override) {
    onWarning?.(
      `Ignored model/effort override on learned skill (metadata.author: ${LEARNED_AUTHOR}).`,
    );
  }
  return {
    name: typeof parsed.name === "string" ? parsed.name : null,
    description: typeof parsed.description === "string" ? parsed.description.trim() : "",
    author,
    learned,
    ...(parsed["disable-model-invocation"] === true && { hidden: true }),
    ...(typeof metadata?.title === "string" && { title: metadata.title }),
    ...(isStrings(metadata?.from) && { from: metadata.from }),
    ...(!learned && parsedOverride.override && { executionOverride: parsedOverride.override }),
  };
}

export function isLearnedSkillContent(content: string, expectedName?: string): boolean {
  const fields = parseSkillFrontmatter(content);
  return (
    fields !== null &&
    fields.learned &&
    (expectedName === undefined || fields.name === expectedName)
  );
}

/** Validate learned skill content before writing, restoring, or rolling back. */
export function validateLearnedSkillContent(name: string, content: string): SkillMetadata {
  // A lone surrogate would be written as U+FFFD, so the file could never hold this content.
  if (/\p{Cs}/u.test(content))
    throw new SkillWriteError("Learned skills must be valid Unicode text", "invalid");
  if (content.includes("\0"))
    throw new SkillWriteError("Learned skills must not contain NUL bytes", "invalid");
  if (Buffer.byteLength(content) > MAX_SKILL_BYTES)
    throw new SkillWriteError("Learned skills are limited to 64 KiB", "invalid");
  const fields = parseSkillFrontmatter(content);
  if (!fields || fields.name !== name || !fields.learned)
    throw new SkillWriteError(
      `Frontmatter must name ${name} and carry metadata.author: ${LEARNED_AUTHOR}`,
      "invalid",
    );
  if (!fields.description || hasControlChars(fields.description))
    throw new SkillWriteError("Learned skills must include a valid description", "invalid");
  const rawMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  const rawParsed = rawMatch ? (Bun.YAML.parse(rawMatch[1]!) as Record<string, unknown>) : null;
  if (
    rawParsed &&
    (rawParsed.model !== undefined ||
      rawParsed.effort !== undefined ||
      rawParsed.thinking !== undefined)
  ) {
    throw new SkillWriteError(
      "Learned skills cannot set model, effort, or thinking overrides",
      "invalid",
    );
  }
  return fields;
}

/** Distinguish exact spelling, case-insensitive alias (e.g. on APFS), and absence. */
export async function exactEntryState(
  parent: string,
  segment: string,
): Promise<"exact" | "alias" | "missing"> {
  const entries = await readdir(parent);
  if (entries.includes(segment)) return "exact";
  const lower = segment.toLowerCase();
  return entries.some((entry) => entry.toLowerCase() === lower) ? "alias" : "missing";
}

async function walkProjectSubdirectory(
  workspace: string,
  segments: readonly string[],
  { create, allowHome = false }: { create: boolean; allowHome?: boolean },
): Promise<InspectedSubdirectory> {
  const root = await realpath(workspace);
  if (!allowHome && root === (await realpath(homedir()))) {
    return {
      kind: "protected",
      reason: "workspace",
      message: "Learned skills require a project-local skills directory",
    };
  }
  let directory = root;
  for (const segment of segments) {
    const state = await exactEntryState(directory, segment);
    if (state === "alias")
      return {
        kind: "protected",
        reason: "alias",
        message: `${segment} matches a differently cased directory`,
      };
    const next = join(directory, segment);
    if (state === "missing") {
      if (!create) return { kind: "missing", root };
      await mkdir(next, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
    const stats = await lstat(next);
    if (stats.isSymbolicLink())
      return {
        kind: "protected",
        reason: "symlink",
        message: `${segment} is linked from outside the project`,
      };
    if (!stats.isDirectory())
      return { kind: "protected", reason: "non_regular", message: `${segment} is not a directory` };
    if ((await realpath(next)) !== next)
      return {
        kind: "protected",
        reason: "symlink",
        message: `${segment} resolves outside the project`,
      };
    directory = next;
  }
  return { kind: "ok", root, directory };
}

/** Walk a project-local subdirectory path without creating directories. */
export const inspectProjectSubdirectory = (workspace: string, segments: readonly string[]) =>
  walkProjectSubdirectory(workspace, segments, { create: false });

/** Create and verify a real, exact-cased project-local subdirectory chain. */
export async function ensureProjectSubdirectory(
  workspace: string,
  segments: readonly string[],
  { allowHome = false } = {},
): Promise<string> {
  const result = await walkProjectSubdirectory(workspace, segments, { create: true, allowHome });
  if (result.kind !== "ok")
    throw new SkillWriteError(
      result.kind === "protected" ? result.message : "Could not create project directory",
      "protected",
    );
  return result.directory;
}

async function writeSyncedTempFile(path: string, content: string): Promise<void> {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(content);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function absentOrRead(path: string, { rejectHardlinks = false } = {}) {
  const stats = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  if (!stats) return null;
  if (!stats.isFile()) throw new SkillWriteError(`${path} is not a regular file`, "protected");
  if (rejectHardlinks && stats.nlink > 1)
    throw new SkillWriteError(`${path} is linked from outside the project`, "protected");
  return readFile(path, "utf8");
}

/**
 * Inspect whether a skill is protected from automatic mutation without creating any directories.
 * Covers bundled skill names, workspace confinement, symlinks, case aliases, hardlinks, and author
 * markers.
 */
export async function checkSkillProtection(
  workspace: string,
  name: string,
): Promise<SkillProtection> {
  assertValidSkillName(name);
  if (BUNDLED_SKILL_NAMES.has(name)) {
    return {
      protected: true,
      kind: "bundled",
      reason: `${name} is a bundled skill; leave it to its owner`,
    };
  }
  const skillDir = await inspectProjectSubdirectory(workspace, [".agents", "skills", name]);
  if (skillDir.kind === "missing") return { protected: false, exists: false, sha256: null };
  if (skillDir.kind === "protected")
    return { protected: true, kind: skillDir.reason, reason: skillDir.message };

  const fileState = await exactEntryState(skillDir.directory, "SKILL.md");
  if (fileState === "missing") return { protected: false, exists: false, sha256: null };
  if (fileState === "alias")
    return { protected: true, kind: "alias", reason: `${name} has a differently cased SKILL.md` };

  const target = join(skillDir.directory, "SKILL.md");
  const fileStats = await lstat(target);
  if (!fileStats.isFile() || fileStats.nlink > 1) {
    return {
      protected: true,
      kind: "non_regular",
      reason: `${name} SKILL.md is not a standalone regular file`,
    };
  }
  const content = await readFile(target, "utf8");
  const fields = parseSkillFrontmatter(content);
  if (!fields || !fields.learned) {
    return {
      protected: true,
      kind: "author",
      reason: `${name} is not a learned skill; leave it to its owner`,
    };
  }
  if (fields.name !== name) {
    return {
      protected: true,
      kind: "invalid_metadata",
      reason: `${name} frontmatter name does not match its directory`,
    };
  }
  return { protected: false, exists: true, sha256: sha256(content) };
}

export async function readSkill(
  workspace: string,
  name: string,
  options: { maxBytes?: number } = {},
): Promise<SkillRecord> {
  assertValidSkillName(name);
  const { maxBytes } = options;
  if (maxBytes !== undefined && (!Number.isFinite(maxBytes) || maxBytes <= 0))
    throw new SkillWriteError("maxBytes must be a positive number", "invalid");

  const skills = await inspectProjectSubdirectory(workspace, [".agents", "skills"]);
  if (skills.kind === "protected") throw new SkillWriteError(skills.message, "protected");
  if (skills.kind === "missing" || (await exactEntryState(skills.directory, name)) !== "exact")
    return { name, sha256: null, learned: false, content: null };

  const directory = join(skills.directory, name);
  const dirStats = await lstat(directory);
  const isSymlink = dirStats.isSymbolicLink();
  if (isSymlink) {
    const resolved = await stat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    if (!resolved?.isDirectory()) return { name, sha256: null, learned: false, content: null };
  } else if (!dirStats.isDirectory()) {
    return { name, sha256: null, learned: false, content: null };
  }

  if ((await exactEntryState(directory, "SKILL.md")) !== "exact")
    return { name, sha256: null, learned: false, content: null };

  const target = join(directory, "SKILL.md");
  const fileStats = await lstat(target);
  if (!fileStats.isFile())
    throw new SkillWriteError(`${target} is not a regular file`, "protected");
  if (maxBytes !== undefined && fileStats.size > maxBytes)
    throw new SkillWriteError(`${name} exceeds the ${maxBytes}-byte read limit`, "invalid");

  const content = await readFile(target, "utf8");
  if (maxBytes !== undefined && Buffer.byteLength(content) > maxBytes)
    throw new SkillWriteError(`${name} exceeds the ${maxBytes}-byte read limit`, "invalid");

  const learned =
    !isSymlink &&
    !BUNDLED_SKILL_NAMES.has(name) &&
    fileStats.nlink === 1 &&
    isLearnedSkillContent(content, name);
  return { name, sha256: sha256(content), learned, content };
}

/** Every project skill's name, description and ownership, to find the closest match. */
export async function listSkills(
  workspace: string,
  options: { localOnly?: boolean } = {},
): Promise<SkillSummary[]> {
  return (await listSkillContents(workspace, options)).map(
    ({ content: _content, ...summary }) => summary,
  );
}

/** As `listSkills`, with each listed file's content, for code that checks what a skill references. */
export async function listSkillContents(
  workspace: string,
  { localOnly = false } = {},
): Promise<(SkillSummary & { content: string })[]> {
  const skills = await inspectProjectSubdirectory(workspace, [".agents", "skills"]);
  if (skills.kind !== "ok") return [];
  const found: (SkillSummary & { content: string })[] = [];
  for (const name of (await readdir(skills.directory)).toSorted()) {
    if (!isValidSkillName(name)) continue;
    const directory = join(skills.directory, name);
    const dirStats = await lstat(directory).catch(() => null);
    if (!dirStats) continue;
    const isSymlink = dirStats.isSymbolicLink();
    if (isSymlink) {
      if (localOnly) continue;
      if (!(await stat(directory).catch(() => null))?.isDirectory()) continue;
    } else if (!dirStats.isDirectory()) {
      continue;
    }
    if (!(await readdir(directory).catch(() => null))?.includes("SKILL.md")) continue;
    const target = join(directory, "SKILL.md");
    const fileStats = await lstat(target).catch(() => null);
    if (!fileStats?.isFile() || fileStats.size > MAX_SKILL_BYTES) continue;
    if (localOnly && fileStats.nlink > 1) continue;
    const content = await readFile(target, "utf8").catch(() => null);
    if (content === null) continue;
    const fields = parseSkillFrontmatter(content);
    found.push({
      name,
      description: fields?.description ?? "",
      learned:
        !isSymlink &&
        !BUNDLED_SKILL_NAMES.has(name) &&
        fileStats.nlink === 1 &&
        isLearnedSkillContent(content, name),
      content,
    });
  }
  return found;
}

/**
 * Hold the workspace's skill-write lock. SQLite's write lock belongs to this process, so the
 * operating system releases it if the process exits while writing.
 */
export async function withWriteLock<T>(workspace: string, waitMs: number, run: () => Promise<T>) {
  const directory = await ensureProjectSubdirectory(workspace, [".overseer-learning"], {
    allowHome: true,
  });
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

export async function parseRevisionEntries(directory: string) {
  return (await readdir(directory))
    .map((file) => {
      const match = file.match(REVISION_FILE);
      return match
        ? { file, revision: Number(match[1]), sha256: match[2]!, path: join(directory, file) }
        : null;
    })
    .filter(
      (entry): entry is { file: string; revision: number; sha256: string; path: string } =>
        entry !== null,
    )
    .toSorted((a, b) => a.revision - b.revision);
}

/**
 * Append a content-addressed revision snapshot under `.overseer-learning/revisions/<name>/` if it
 * differs from the latest recorded revision. Must be called while holding `withWriteLock`.
 */
export async function recordSkillRevision(
  workspace: string,
  name: string,
  content: string,
): Promise<{ revision: number; sha256: string }> {
  assertValidSkillName(name);
  const directory = await ensureProjectSubdirectory(workspace, [
    ".overseer-learning",
    "revisions",
    name,
  ]);
  const digest = sha256(content);
  const existing = await parseRevisionEntries(directory);
  const latest = existing.at(-1);
  if (latest?.sha256 === digest) return { revision: latest.revision, sha256: digest };

  const nextRevision = (latest?.revision ?? 0) + 1;
  const target = join(directory, `${String(nextRevision).padStart(6, "0")}-${digest}.md`);
  const temporary = join(directory, `.rev-${randomUUID()}.tmp`);
  try {
    await writeSyncedTempFile(temporary, content);
    renameSync(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }

  const total = existing.length + 1;
  if (total > MAX_SKILL_REVISIONS) {
    for (const stale of existing.slice(0, total - MAX_SKILL_REVISIONS))
      await rm(stale.path, { force: true });
  }
  return { revision: nextRevision, sha256: digest };
}

/**
 * Replace a learned skill only if it still has the digest the caller read, or create one only if
 * it is still absent. The write lock makes the check and the replacement one step for every
 * writer that uses this function, and records bounded revision history for rollback.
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
  assertValidSkillName(name);
  validateLearnedSkillContent(name, content);
  if (BUNDLED_SKILL_NAMES.has(name))
    throw new SkillWriteError(`${name} is a bundled skill; leave it to its owner`, "protected");
  if (!(await operatorSkillsDirectory(workspace)))
    throw new SkillWriteError(
      "Learned skills require a project-local skills directory",
      "protected",
    );
  const directory = await ensureProjectSubdirectory(workspace, [".agents", "skills", name]);
  const target = join(directory, "SKILL.md");
  const temporary = join(directory, `.SKILL.md-${randomUUID()}.tmp`);
  return withWriteLock(workspace, waitMs, async () => {
    try {
      if ((await exactEntryState(directory, "SKILL.md")) === "alias")
        throw new SkillWriteError(`${name} has a differently cased SKILL.md`, "protected");
      const current = await absentOrRead(target, { rejectHardlinks: true });
      if (current !== null && !isLearnedSkillContent(current, name))
        throw new SkillWriteError(
          `${name} is not a learned skill; leave it to its owner`,
          "protected",
        );
      if ((current === null ? "absent" : sha256(current)) !== expected)
        throw new SkillWriteError(`${name} changed since it was read`, "conflict");
      const revisions = await inspectProjectSubdirectory(workspace, [
        ".overseer-learning",
        "revisions",
        name,
      ]);
      if (revisions.kind === "protected") throw new SkillWriteError(revisions.message, "protected");
      await writeSyncedTempFile(temporary, content);
      // Nothing awaits from here until the file is in place.
      onValidated?.();
      publish(() => {
        // A foreground agent edits skills without this lock. Replacing rechecks the file at the
        // last moment, which narrows that race; creating never replaces its file.
        if (current !== null) {
          let now: string | null = null;
          try {
            const stats = lstatSync(target);
            if (!stats.isFile() || stats.nlink > 1)
              throw new SkillWriteError(`${target} is not a regular file`, "protected");
            now = readFileSync(target, "utf8");
          } catch (error) {
            if (error instanceof SkillWriteError) throw error;
          }
          if (now === null || sha256(now) !== expected)
            throw new SkillWriteError(`${name} changed since it was read`, "conflict");
          renameSync(temporary, target);
          return;
        }
        try {
          linkSync(temporary, target);
          unlinkSync(temporary);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          throw new SkillWriteError(`${name} changed since it was read`, "conflict");
        }
      });
      const written = await readFile(target, "utf8");
      if (written !== content)
        throw new SkillWriteError(`${name} changed while it was written`, "conflict");
      if (current !== null) await recordSkillRevision(workspace, name, current);
      await recordSkillRevision(workspace, name, written);
      return { name, sha256: sha256(written) };
    } finally {
      await rm(temporary, { force: true });
    }
  });
}
