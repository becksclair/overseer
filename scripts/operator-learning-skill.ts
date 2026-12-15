import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  LearningProfileError,
  PRODUCTION_LEARNING_PROFILE,
  resolveLearningLibrary,
  type LearningLibrary,
} from "../apps/control/src/learning/library.ts";
import {
  archiveSkill,
  listArchivedSkills,
  listSkillRevisions,
  readSkillRevision,
  restoreSkill,
  rollbackSkill,
  type SkillRevisionTarget,
} from "../apps/control/src/learning/maintenance.ts";
import {
  assertValidSkillName,
  BUNDLED_SKILL_NAMES,
  checkSkillProtection,
  listSkills,
  readSkill,
  SkillWriteError,
  writeSkill,
} from "../apps/control/src/learning/skill.ts";

const SHA256_HEX = /^[0-9a-f]{64}$/;
const POSITIVE_INT = /^[1-9]\d*$/;
const MAINTENANCE_COMMANDS = new Set([
  "list",
  "archived",
  "inspect",
  "archive",
  "restore",
  "revisions",
  "revision",
  "rollback",
]);

export const USAGE = `Usage:
  Scheduled review commands (unchanged):
    bun scripts/operator-learning-skill.ts read <name>
    bun scripts/operator-learning-skill.ts write <name> <file> --expect <sha256|absent>

  Maintenance commands (isolated profile by default; add --production-owner for production):
    bun scripts/operator-learning-skill.ts list [scope]
    bun scripts/operator-learning-skill.ts archived [scope]
    bun scripts/operator-learning-skill.ts inspect <name> [scope]
    bun scripts/operator-learning-skill.ts archive <name> [--expect <sha256>] [scope]
    bun scripts/operator-learning-skill.ts restore <name> [--expect <sha256>] [scope]
    bun scripts/operator-learning-skill.ts revisions <name> [scope]
    bun scripts/operator-learning-skill.ts revision <name> [--previous | --revision <n> | --sha256 <hex>] [scope]
    bun scripts/operator-learning-skill.ts rollback <name> --expect <sha256> [--previous | --revision <n> | --sha256 <hex>] [scope]

  Scope options:
    --profile <name>         Isolated profile slug (default: dev, or OVERSEER_LEARNING_PROFILE)
    --profile-root <abs-dir> Base directory for isolated profiles (default: ~/.overseer/learning-profiles)
    --production-owner       Explicit owner operation on the production operator workspace`;

type MaintenanceOptions = {
  expect?: string;
  previous: boolean;
  revision?: number;
  sha256?: string;
  profile?: string;
  profileRoot?: string;
  productionOwner: boolean;
};

function parseMaintenanceArgs(args: string[]): {
  positionals: string[];
  options: MaintenanceOptions;
} {
  const positionals: string[] = [];
  const options: MaintenanceOptions = { previous: false, productionOwner: false };

  const takeValue = (flag: string, index: number): string => {
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--"))
      throw new Error(`Missing value for ${flag}\n\n${USAGE}`);
    return value;
  };

  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    switch (token) {
      case "--production-owner":
        options.productionOwner = true;
        break;
      case "--previous":
        options.previous = true;
        break;
      case "--expect": {
        if (options.expect !== undefined) throw new Error("Duplicate --expect flag");
        const value = takeValue(token, index);
        if (!SHA256_HEX.test(value))
          throw new Error("--expect must be a 64-character lowercase hex sha256");
        options.expect = value;
        index++;
        break;
      }
      case "--revision": {
        if (options.revision !== undefined) throw new Error("Duplicate --revision flag");
        const value = takeValue(token, index);
        if (!POSITIVE_INT.test(value)) throw new Error("--revision must be a positive integer");
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed)) throw new Error("--revision must be a safe integer");
        options.revision = parsed;
        index++;
        break;
      }
      case "--sha256": {
        if (options.sha256 !== undefined) throw new Error("Duplicate --sha256 flag");
        const value = takeValue(token, index);
        if (!SHA256_HEX.test(value))
          throw new Error("--sha256 must be a 64-character lowercase hex digest");
        options.sha256 = value;
        index++;
        break;
      }
      case "--profile": {
        if (options.profile !== undefined) throw new Error("Duplicate --profile flag");
        options.profile = takeValue(token, index);
        index++;
        break;
      }
      case "--profile-root": {
        if (options.profileRoot !== undefined) throw new Error("Duplicate --profile-root flag");
        options.profileRoot = takeValue(token, index);
        index++;
        break;
      }
      default:
        throw new Error(`Unknown option: ${token}\n\n${USAGE}`);
    }
  }
  return { positionals, options };
}

function resolveRevisionTarget(options: MaintenanceOptions): SkillRevisionTarget {
  const count =
    Number(options.previous) +
    Number(options.revision !== undefined) +
    Number(options.sha256 !== undefined);
  if (count > 1) throw new Error("Specify at most one of --previous, --revision, or --sha256");
  if (options.revision !== undefined) return { revision: options.revision };
  if (options.sha256 !== undefined) return { sha256: options.sha256 };
  return "previous";
}

function assertNoRevisionSelectors(command: string, options: MaintenanceOptions): void {
  if (options.previous || options.revision !== undefined || options.sha256 !== undefined)
    throw new Error(`Revision selectors are not valid for ${command}`);
}

async function statOrNull(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
}

const MACOS_SYSTEM_LINKS = new Set(["/var", "/tmp", "/etc"]);

/** Reject symlinked workspace paths or symlinked ancestor segments (allowing only macOS root links). */
async function assertNoWorkspaceSymlinkAlias(workspace: string): Promise<boolean> {
  const resolvedWorkspace = resolve(workspace);
  const parts = resolvedWorkspace.split("/").filter(Boolean);
  let cursor = "/";
  for (const part of parts) {
    cursor = join(cursor, part);
    const stats = await statOrNull(cursor);
    if (!stats) return false;
    if (stats.isSymbolicLink()) {
      if (process.platform === "darwin" && MACOS_SYSTEM_LINKS.has(cursor)) continue;
      throw new LearningProfileError(
        "Learning workspace must not traverse a symlink alias",
        "isolation_violation",
      );
    }
    if (!stats.isDirectory()) {
      throw new LearningProfileError(
        "Learning workspace path component is not a directory",
        "isolation_violation",
      );
    }
  }
  return true;
}

function resolveMaintenanceLibrary(
  options: MaintenanceOptions,
  env: NodeJS.ProcessEnv,
  homeDirectory: string,
): LearningLibrary {
  if (options.productionOwner) {
    if (options.profile !== undefined && options.profile !== PRODUCTION_LEARNING_PROFILE) {
      throw new LearningProfileError(
        "--production-owner cannot be combined with a non-production --profile",
        "invalid_profile",
      );
    }
    if (options.profileRoot !== undefined) {
      throw new LearningProfileError(
        "--production-owner cannot be combined with --profile-root",
        "invalid_profile",
      );
    }
    return resolveLearningLibrary({
      env,
      productionOwner: true,
      profile: PRODUCTION_LEARNING_PROFILE,
      homeDirectory,
    });
  }
  return resolveLearningLibrary({
    env,
    productionOwner: false,
    ...(options.profile !== undefined ? { profile: options.profile } : {}),
    ...(options.profileRoot !== undefined ? { profileRoot: options.profileRoot } : {}),
    homeDirectory,
  });
}

function scopeSummary(library: LearningLibrary) {
  return {
    profile: library.profile,
    isolated: library.isolated,
    workspace: library.workspace,
  };
}

/**
 * Execute one operator-learning-skill CLI invocation and return its structured output (or `help`
 * text). Exported for deterministic offline testing.
 */
export async function runSkillCli(
  argv: string[],
  {
    env = process.env,
    homeDirectory = homedir(),
  }: { env?: NodeJS.ProcessEnv; homeDirectory?: string } = {},
): Promise<{ text: string }> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help")
    return { text: USAGE };

  // Preserve exact scheduled-review CLI behavior for `read` and `write`.
  if (command === "read" || command === "write") {
    const [name, file, flag, expected, ...extra] = rest;
    const workspace = env.OVERSEER_T3_WORKSPACE ?? join(homeDirectory, ".overseer", "operator");
    if (command === "read" && name && file === undefined)
      return { text: JSON.stringify(await readSkill(workspace, name)) };
    if (command !== "write" || !name || !file || flag !== "--expect" || !expected || extra.length)
      throw new Error("Usage: skill read <name> | write <name> <file> --expect <sha256|absent>");
    return {
      text: JSON.stringify(
        await writeSkill(workspace, name, await readFile(file, "utf8"), expected),
      ),
    };
  }

  if (!MAINTENANCE_COMMANDS.has(command))
    throw new Error(`Unknown command: ${command}\n\n${USAGE}`);

  const { positionals, options } = parseMaintenanceArgs(rest);
  const library = resolveMaintenanceLibrary(options, env, homeDirectory);
  const workspaceExists = await assertNoWorkspaceSymlinkAlias(library.workspace);
  const scope = scopeSummary(library);

  switch (command) {
    case "list": {
      if (positionals.length || options.expect !== undefined)
        throw new Error("Usage: bun scripts/operator-learning-skill.ts list [scope]");
      assertNoRevisionSelectors(command, options);
      const skills = workspaceExists ? await listSkills(library.workspace) : [];
      return { text: JSON.stringify({ ...scope, skills }) };
    }
    case "archived": {
      if (positionals.length || options.expect !== undefined)
        throw new Error("Usage: bun scripts/operator-learning-skill.ts archived [scope]");
      assertNoRevisionSelectors(command, options);
      const archived = workspaceExists ? await listArchivedSkills(library.workspace) : [];
      return { text: JSON.stringify({ ...scope, archived }) };
    }
    case "inspect": {
      const [name] = positionals;
      if (!name || positionals.length !== 1 || options.expect !== undefined)
        throw new Error("Usage: bun scripts/operator-learning-skill.ts inspect <name> [scope]");
      assertNoRevisionSelectors(command, options);
      assertValidSkillName(name);
      if (!workspaceExists) {
        const protection = BUNDLED_SKILL_NAMES.has(name)
          ? {
              protected: true as const,
              kind: "bundled" as const,
              reason: `${name} is a bundled skill; leave it to its owner`,
            }
          : { protected: false as const, exists: false, sha256: null };
        return {
          text: JSON.stringify({
            ...scope,
            skill: { name, sha256: null, learned: false, content: null },
            protection,
          }),
        };
      }
      const [skill, protection] = await Promise.all([
        readSkill(library.workspace, name),
        checkSkillProtection(library.workspace, name),
      ]);
      return { text: JSON.stringify({ ...scope, skill, protection }) };
    }
    case "archive": {
      const [name] = positionals;
      if (!name || positionals.length !== 1)
        throw new Error(
          "Usage: bun scripts/operator-learning-skill.ts archive <name> [--expect <sha256>] [scope]",
        );
      assertNoRevisionSelectors(command, options);
      assertValidSkillName(name);
      if (BUNDLED_SKILL_NAMES.has(name))
        throw new SkillWriteError(`${name} is a bundled skill; leave it to its owner`, "protected");
      if (!workspaceExists)
        throw new SkillWriteError(`${name} is not in the active skill catalog`, "not_found");
      const result = await archiveSkill(
        library.workspace,
        name,
        options.expect !== undefined ? { expected: options.expect } : undefined,
      );
      return { text: JSON.stringify({ ...scope, ...result }) };
    }
    case "restore": {
      const [name] = positionals;
      if (!name || positionals.length !== 1)
        throw new Error(
          "Usage: bun scripts/operator-learning-skill.ts restore <name> [--expect <sha256>] [scope]",
        );
      assertNoRevisionSelectors(command, options);
      assertValidSkillName(name);
      if (BUNDLED_SKILL_NAMES.has(name))
        throw new SkillWriteError(`${name} is a bundled skill; leave it to its owner`, "protected");
      if (!workspaceExists)
        throw new SkillWriteError(`${name} is not in .overseer-skill-archive`, "not_found");
      const result = await restoreSkill(
        library.workspace,
        name,
        options.expect !== undefined ? { expected: options.expect } : undefined,
      );
      return { text: JSON.stringify({ ...scope, ...result }) };
    }
    case "revisions": {
      const [name] = positionals;
      if (!name || positionals.length !== 1 || options.expect !== undefined)
        throw new Error("Usage: bun scripts/operator-learning-skill.ts revisions <name> [scope]");
      assertNoRevisionSelectors(command, options);
      assertValidSkillName(name);
      const revisions = workspaceExists ? await listSkillRevisions(library.workspace, name) : [];
      return { text: JSON.stringify({ ...scope, name, revisions }) };
    }
    case "revision": {
      const [name] = positionals;
      if (!name || positionals.length !== 1 || options.expect !== undefined)
        throw new Error(
          "Usage: bun scripts/operator-learning-skill.ts revision <name> [--previous | --revision <n> | --sha256 <hex>] [scope]",
        );
      assertValidSkillName(name);
      const target = resolveRevisionTarget(options);
      if (!workspaceExists)
        throw new SkillWriteError(`No recorded revisions exist for ${name}`, "not_found");
      const record = await readSkillRevision(library.workspace, name, target);
      return { text: JSON.stringify({ ...scope, ...record }) };
    }
    case "rollback": {
      const [name] = positionals;
      if (!name || positionals.length !== 1 || !options.expect)
        throw new Error(
          "Usage: bun scripts/operator-learning-skill.ts rollback <name> --expect <sha256> [--previous | --revision <n> | --sha256 <hex>] [scope]",
        );
      assertValidSkillName(name);
      const target = resolveRevisionTarget(options);
      if (BUNDLED_SKILL_NAMES.has(name))
        throw new SkillWriteError(`${name} is a bundled skill; leave it to its owner`, "protected");
      if (!workspaceExists)
        throw new SkillWriteError(`${name} is not in the active skill catalog`, "not_found");
      const result = await rollbackSkill(library.workspace, name, {
        expected: options.expect,
        target,
      });
      return { text: JSON.stringify({ ...scope, ...result }) };
    }
  }
  throw new Error(`Unknown command: ${command}\n\n${USAGE}`);
}

if (import.meta.main)
  await runSkillCli(process.argv.slice(2))
    .then(({ text }) => {
      console.log(text);
    })
    .catch((error: unknown) => {
      if (error instanceof SkillWriteError || error instanceof LearningProfileError)
        console.error(`${error.code}: ${error.message}`);
      else console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
