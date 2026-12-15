import { lstat, mkdir, readFile } from "node:fs/promises";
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
const MACOS_SYSTEM_LINKS = new Set(["/var", "/tmp", "/etc"]);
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

/** Baked into owner-deployed bundles by `operator-learning-install.ts`; absent when run from source. */
export type InstalledLearningPaths = Readonly<{
  profile: string;
  isolated: boolean;
  workspace: string;
  ledgerPath: string;
  statePath: string;
}>;

export const INSTALLED_LEARNING_KEY = Symbol.for("overseer.installedLearning");

export function installedLearningPaths(): InstalledLearningPaths | undefined {
  return (globalThis as Record<symbol, InstalledLearningPaths | undefined>)[INSTALLED_LEARNING_KEY];
}

export const USAGE = `Usage:
  Skill commands (isolated profile by default from source; add --production-owner for production):
    bun scripts/operator-learning-skill.ts read <name> [scope]
    bun scripts/operator-learning-skill.ts write <name> <file> --expect <sha256|absent> [scope]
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

export type CliScopeOptions = {
  profile?: string;
  profileRoot?: string;
  productionOwner: boolean;
};

type ParsedSkillArgs = CliScopeOptions & {
  expect?: string;
  previous: boolean;
  revision?: number;
  sha256?: string;
};

function takeFlagValue(args: string[], flag: string, index: number, usage = USAGE): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--"))
    throw new Error(`Missing value for ${flag}\n\n${usage}`);
  return value;
}

/** Extract shared scope flags (`--profile`, `--profile-root`, `--production-owner`), leaving other args intact. */
export function extractScopeFlags(
  args: string[],
  usage = USAGE,
): { rest: string[]; scope: CliScopeOptions } {
  const rest: string[] = [];
  const scope: CliScopeOptions = { productionOwner: false };
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    if (token === "--production-owner") {
      scope.productionOwner = true;
    } else if (token === "--profile") {
      if (scope.profile !== undefined) throw new Error("Duplicate --profile flag");
      scope.profile = takeFlagValue(args, token, index, usage);
      index++;
    } else if (token === "--profile-root") {
      if (scope.profileRoot !== undefined) throw new Error("Duplicate --profile-root flag");
      scope.profileRoot = takeFlagValue(args, token, index, usage);
      index++;
    } else {
      rest.push(token);
    }
  }
  return { rest, scope };
}

function parseSkillArgs(
  args: string[],
  { allowAbsentExpect = false } = {},
): { positionals: string[]; options: ParsedSkillArgs } {
  const { rest, scope } = extractScopeFlags(args);
  const positionals: string[] = [];
  const options: ParsedSkillArgs = { ...scope, previous: false };

  for (let index = 0; index < rest.length; index++) {
    const token = rest[index]!;
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    switch (token) {
      case "--previous":
        options.previous = true;
        break;
      case "--expect": {
        if (options.expect !== undefined) throw new Error("Duplicate --expect flag");
        const value = takeFlagValue(rest, token, index);
        if (!(allowAbsentExpect && value === "absent") && !SHA256_HEX.test(value))
          throw new Error("--expect must be a 64-character lowercase hex sha256");
        options.expect = value;
        index++;
        break;
      }
      case "--revision": {
        if (options.revision !== undefined) throw new Error("Duplicate --revision flag");
        const value = takeFlagValue(rest, token, index);
        if (!POSITIVE_INT.test(value)) throw new Error("--revision must be a positive integer");
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed)) throw new Error("--revision must be a safe integer");
        options.revision = parsed;
        index++;
        break;
      }
      case "--sha256": {
        if (options.sha256 !== undefined) throw new Error("Duplicate --sha256 flag");
        const value = takeFlagValue(rest, token, index);
        if (!SHA256_HEX.test(value))
          throw new Error("--sha256 must be a 64-character lowercase hex digest");
        options.sha256 = value;
        index++;
        break;
      }
      default:
        throw new Error(`Unknown option: ${token}\n\n${USAGE}`);
    }
  }
  return { positionals, options };
}

function resolveRevisionTarget(options: ParsedSkillArgs): SkillRevisionTarget {
  const count =
    Number(options.previous) +
    Number(options.revision !== undefined) +
    Number(options.sha256 !== undefined);
  if (count > 1) throw new Error("Specify at most one of --previous, --revision, or --sha256");
  if (options.revision !== undefined) return { revision: options.revision };
  if (options.sha256 !== undefined) return { sha256: options.sha256 };
  return "previous";
}

function assertNoRevisionSelectors(command: string, options: ParsedSkillArgs): void {
  if (options.previous || options.revision !== undefined || options.sha256 !== undefined)
    throw new Error(`Revision selectors are not valid for ${command}`);
}

async function statOrNull(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
}

/** Reject symlinked workspace paths or symlinked ancestor segments (allowing only macOS root links). */
export async function assertNoWorkspaceSymlinkAlias(workspace: string): Promise<boolean> {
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

export type ResolvedCliScope = {
  profile: string;
  isolated: boolean;
  installed: boolean;
  allowT3: boolean;
  workspace: string;
  ledgerPath: string;
  statePath: string;
};

/**
 * Resolve trusted learning CLI paths.
 *
 * Owner-deployed bundles (baked by `operator-learning-install.ts`) keep their baked paths and T3
 * reader authority when `allowInstalled` is true and no explicit isolated profile flags are passed.
 * Source/dev/test invocations always isolate via `resolveLearningLibrary({ productionOwner: false })`
 * with no production fallback or T3 access unless `--production-owner` is passed explicitly.
 */
export function resolveCliScope(
  scope: CliScopeOptions,
  {
    env = process.env,
    homeDirectory = homedir(),
    runtimeLedgerPath,
    allowInstalled = false,
  }: {
    env?: NodeJS.ProcessEnv;
    homeDirectory?: string;
    runtimeLedgerPath?: string;
    allowInstalled?: boolean;
  } = {},
): ResolvedCliScope {
  const baked = installedLearningPaths();
  if (baked?.isolated) {
    if (scope.productionOwner) {
      throw new LearningProfileError(
        "Isolated learning bundle cannot access production",
        "production_denied",
      );
    }
    if (scope.profile === undefined && scope.profileRoot === undefined) {
      let ledgerPath = baked.ledgerPath;
      if (runtimeLedgerPath !== undefined) {
        const checked = resolveLearningLibrary({
          env: {},
          productionOwner: false,
          profile: baked.profile,
          runtimeLedgerPath,
          homeDirectory,
        });
        if (!checked.enabled) {
          throw new LearningProfileError(checked.disabledReason, "isolation_violation");
        }
        ledgerPath = checked.ledgerPath;
      }
      return {
        profile: baked.profile,
        isolated: true,
        installed: true,
        allowT3: false,
        workspace: baked.workspace,
        ledgerPath,
        statePath: baked.statePath,
      };
    }
  }

  const hasExplicitProfile =
    scope.profile !== undefined || scope.profileRoot !== undefined || scope.productionOwner;

  if (allowInstalled && baked && !baked.isolated && !hasExplicitProfile) {
    return {
      profile: PRODUCTION_LEARNING_PROFILE,
      isolated: false,
      installed: true,
      allowT3: true,
      workspace: resolve(env.OVERSEER_T3_WORKSPACE || baked.workspace),
      ledgerPath: resolve(runtimeLedgerPath ?? (env.OVERSEER_DATABASE || baked.ledgerPath)),
      statePath: resolve(env.OVERSEER_LEARNING_STATE || baked.statePath),
    };
  }

  let library: LearningLibrary;
  if (scope.productionOwner) {
    if (scope.profile !== undefined && scope.profile !== PRODUCTION_LEARNING_PROFILE) {
      throw new LearningProfileError(
        "--production-owner cannot be combined with a non-production --profile",
        "invalid_profile",
      );
    }
    if (scope.profileRoot !== undefined) {
      throw new LearningProfileError(
        "--production-owner cannot be combined with --profile-root",
        "invalid_profile",
      );
    }
    library = resolveLearningLibrary({
      env,
      productionOwner: true,
      profile: PRODUCTION_LEARNING_PROFILE,
      ...(runtimeLedgerPath !== undefined ? { runtimeLedgerPath } : {}),
      homeDirectory,
    });
  } else {
    library = resolveLearningLibrary({
      env,
      productionOwner: false,
      ...(scope.profile !== undefined ? { profile: scope.profile } : {}),
      ...(scope.profileRoot !== undefined ? { profileRoot: scope.profileRoot } : {}),
      ...(runtimeLedgerPath !== undefined ? { runtimeLedgerPath } : {}),
      homeDirectory,
    });
  }

  if (!library.enabled) {
    throw new LearningProfileError(library.disabledReason, "isolation_violation");
  }

  return {
    profile: library.profile,
    isolated: library.isolated,
    installed: false,
    allowT3: !library.isolated && scope.productionOwner,
    workspace: library.workspace,
    ledgerPath: library.ledgerPath,
    statePath: library.statePath,
  };
}

export function formatCliError(error: unknown): string {
  if (error instanceof SkillWriteError || error instanceof LearningProfileError)
    return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

/**
 * Execute one operator-learning-skill CLI invocation and return its output text. Exported for
 * deterministic offline testing.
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

  if (command === "read" || command === "write") {
    const { positionals, options } = parseSkillArgs(rest, { allowAbsentExpect: true });
    assertNoRevisionSelectors(command, options);
    const resolved = resolveCliScope(options, {
      env,
      homeDirectory,
      allowInstalled: true,
    });
    const workspaceExists = await assertNoWorkspaceSymlinkAlias(resolved.workspace);

    if (command === "read") {
      const [name] = positionals;
      if (!name || positionals.length !== 1 || options.expect !== undefined)
        throw new Error("Usage: skill read <name> | write <name> <file> --expect <sha256|absent>");
      assertValidSkillName(name);
      if (!workspaceExists)
        return { text: JSON.stringify({ name, sha256: null, learned: false, content: null }) };
      return { text: JSON.stringify(await readSkill(resolved.workspace, name)) };
    }

    const [name, file] = positionals;
    if (!name || !file || positionals.length !== 2 || !options.expect)
      throw new Error("Usage: skill read <name> | write <name> <file> --expect <sha256|absent>");
    if (!workspaceExists) await mkdir(resolved.workspace, { recursive: true, mode: 0o700 });
    return {
      text: JSON.stringify(
        await writeSkill(resolved.workspace, name, await readFile(file, "utf8"), options.expect),
      ),
    };
  }

  if (!MAINTENANCE_COMMANDS.has(command))
    throw new Error(`Unknown command: ${command}\n\n${USAGE}`);

  const { positionals, options } = parseSkillArgs(rest);
  const resolved = resolveCliScope(options, { env, homeDirectory });
  const workspaceExists = await assertNoWorkspaceSymlinkAlias(resolved.workspace);
  const scope = {
    profile: resolved.profile,
    isolated: resolved.isolated,
    workspace: resolved.workspace,
  };

  switch (command) {
    case "list": {
      if (positionals.length || options.expect !== undefined)
        throw new Error("Usage: bun scripts/operator-learning-skill.ts list [scope]");
      assertNoRevisionSelectors(command, options);
      const skills = workspaceExists ? await listSkills(resolved.workspace) : [];
      return { text: JSON.stringify({ ...scope, skills }) };
    }
    case "archived": {
      if (positionals.length || options.expect !== undefined)
        throw new Error("Usage: bun scripts/operator-learning-skill.ts archived [scope]");
      assertNoRevisionSelectors(command, options);
      const archived = workspaceExists ? await listArchivedSkills(resolved.workspace) : [];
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
        readSkill(resolved.workspace, name),
        checkSkillProtection(resolved.workspace, name),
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
        resolved.workspace,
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
        resolved.workspace,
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
      const revisions = workspaceExists ? await listSkillRevisions(resolved.workspace, name) : [];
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
      const record = await readSkillRevision(resolved.workspace, name, target);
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
      const result = await rollbackSkill(resolved.workspace, name, {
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
      console.error(formatCliError(error));
      process.exit(1);
    });
