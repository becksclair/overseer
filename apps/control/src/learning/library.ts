import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export const PRODUCTION_LEARNING_PROFILE = "production";
export const DEFAULT_ISOLATED_PROFILE = "dev";
export const PHONE_CALL_LEARNING_FILENAME = "phone-call-learning.sqlite";

const PROFILE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_PROFILE_LENGTH = 64;

export type LearningProfileErrorCode =
  | "invalid_profile"
  | "production_denied"
  | "isolation_violation";

export class LearningProfileError extends Error {
  constructor(
    message: string,
    readonly code: LearningProfileErrorCode,
  ) {
    super(message);
    this.name = "LearningProfileError";
  }
}

export type LearningLibraryOptions = {
  /** Environment variables (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /**
   * Trusted production authority flag. Must only be set `true` by the packaged daemon's role
   * evidence or explicit legitimate administrative maintenance; never inferred from env or a
   * missing profile. Defaults to `false`.
   */
  productionOwner?: boolean;
  /** Explicit profile override; otherwise reads `env.OVERSEER_LEARNING_PROFILE`. */
  profile?: string;
  /** Explicit absolute base directory for isolated profiles; otherwise `env.OVERSEER_LEARNING_PROFILE_ROOT` or `~/.overseer/learning-profiles`. */
  profileRoot?: string;
  /** Daemon's resolved runtime ledger path. Used in production (when authorized) or in isolated dev/test when validated as non-production. */
  runtimeLedgerPath?: string;
  /** Additional known production paths that isolated profiles must never overlap. */
  productionPaths?: readonly string[];
  /** Home directory override for deterministic tests (defaults to `homedir()`). */
  homeDirectory?: string;
};

type LearningLibraryBase = {
  profile: string;
  isolated: boolean;
  profileRoot: string | null;
  workspace: string;
  statePath: string;
  skillsDirectory: string;
  archiveDirectory: string;
  learningDirectory: string;
  revisionsDirectory: string;
  lockPath: string;
};

export type LearningLibrary =
  | (LearningLibraryBase & { enabled: true; ledgerPath: string })
  | (LearningLibraryBase & { enabled: false; ledgerPath: null; disabledReason: string });

/** Resolve the per-profile SQLite store path for phone-call learning state. */
export function resolvePhoneCallLearningPath(
  library: Pick<LearningLibraryBase, "learningDirectory">,
): string {
  return join(library.learningDirectory, PHONE_CALL_LEARNING_FILENAME);
}

/** Resolve an existing path or its nearest existing ancestor so symlinked roots are caught too. */
function canonicalPath(target: string): string {
  const absolute = resolve(target);
  const missing: string[] = [];
  let cursor = absolute;
  for (;;) {
    try {
      const real = realpathSync(cursor);
      return missing.length ? join(real, ...missing.toReversed()) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = dirname(cursor);
      if (parent === cursor) return absolute;
      missing.push(cursor.slice(parent === "/" ? 1 : parent.length + 1));
      cursor = parent;
    }
  }
}

function isSameOrInside(candidate: string, ancestor: string): boolean {
  const delta = relative(ancestor, candidate);
  return delta === "" || (!delta.startsWith("..") && !isAbsolute(delta));
}

function pathsOverlap(first: string, second: string): boolean {
  return isSameOrInside(first, second) || isSameOrInside(second, first);
}

function defaultProductionLedgerPath(env: NodeJS.ProcessEnv, home: string): string {
  const project = env.OVERSEER_PROJECT_DIR || join(home, "projects", "overseer");
  return env.OVERSEER_DATABASE || join(project, ".overseer", "overseer.sqlite");
}

function requireNonEmptyPath(name: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!value.trim())
    throw new LearningProfileError(`${name} must not be empty when set`, "invalid_profile");
  return value;
}

function basePaths(
  profile: string,
  isolated: boolean,
  profileRoot: string | null,
  workspace: string,
  statePath: string,
): LearningLibraryBase {
  const learningDirectory = join(workspace, ".overseer-learning");
  return {
    profile,
    isolated,
    profileRoot,
    workspace,
    statePath,
    skillsDirectory: join(workspace, ".agents", "skills"),
    archiveDirectory: join(workspace, ".overseer-skill-archive"),
    learningDirectory,
    revisionsDirectory: join(learningDirectory, "revisions"),
    lockPath: join(learningDirectory, "skill-writes.sqlite"),
  };
}

function knownProductionPaths(
  env: NodeJS.ProcessEnv,
  home: string,
  extra: readonly string[] = [],
  includeEnvDatabase = true,
): string[] {
  const defaultProdWorkspace = join(home, ".overseer", "operator");
  return [
    defaultProdWorkspace,
    join(defaultProdWorkspace, ".overseer-learning", "reviewed.sqlite"),
    join(home, "projects", "overseer", ".overseer"),
    join(home, "Library", "Application Support", "Overseer"),
    ...(env.OVERSEER_T3_WORKSPACE?.trim() ? [env.OVERSEER_T3_WORKSPACE] : []),
    ...(env.OVERSEER_LEARNING_STATE?.trim() ? [env.OVERSEER_LEARNING_STATE] : []),
    ...(includeEnvDatabase && env.OVERSEER_DATABASE?.trim() ? [env.OVERSEER_DATABASE] : []),
    ...extra.filter((entry) => entry.trim().length > 0),
  ];
}

function overlapsAny(candidate: string, targets: readonly string[]): boolean {
  const resolvedCandidate = resolve(candidate);
  const canonicalCandidate = canonicalPath(candidate);
  return targets.some((target) => {
    const resolvedTarget = resolve(target);
    const canonicalTarget = canonicalPath(target);
    return (
      pathsOverlap(resolvedCandidate, resolvedTarget) ||
      pathsOverlap(canonicalCandidate, canonicalTarget)
    );
  });
}

/**
 * Resolve learning library paths for production or an isolated dev/test profile.
 *
 * Production access requires trusted `productionOwner: true` and is never implied by missing env
 * variables or `OVERSEER_LEARNING_PROFILE=production`. All non-production runs stay deterministically
 * isolated under `<profileRoot>/<profile>` with `.overseer-learning/reviewed.sqlite` under the
 * isolated workspace; they use `runtimeLedgerPath` only when validated as non-production, otherwise
 * disabling evidence review rather than touching a production ledger.
 */
export function resolveLearningLibrary(options: LearningLibraryOptions = {}): LearningLibrary {
  const env = options.env ?? process.env;
  const home = resolve(options.homeDirectory ?? homedir());
  const productionOwner = options.productionOwner === true;

  const rawProfile = options.profile ?? env.OVERSEER_LEARNING_PROFILE;
  const profile =
    rawProfile === undefined
      ? productionOwner
        ? PRODUCTION_LEARNING_PROFILE
        : DEFAULT_ISOLATED_PROFILE
      : rawProfile;

  if (!profile || profile.length > MAX_PROFILE_LENGTH || !PROFILE_NAME.test(profile)) {
    throw new LearningProfileError(
      "OVERSEER_LEARNING_PROFILE must be 'production' or a lowercase hyphenated profile name",
      "invalid_profile",
    );
  }

  const configuredRoot = options.profileRoot ?? env.OVERSEER_LEARNING_PROFILE_ROOT;

  if (profile === PRODUCTION_LEARNING_PROFILE) {
    if (!productionOwner) {
      throw new LearningProfileError(
        "Production learning profile requires trusted productionOwner authority",
        "production_denied",
      );
    }
    if (configuredRoot !== undefined) {
      throw new LearningProfileError(
        "OVERSEER_LEARNING_PROFILE_ROOT requires a non-production learning profile",
        "invalid_profile",
      );
    }
    const workspace = resolve(
      requireNonEmptyPath("OVERSEER_T3_WORKSPACE", env.OVERSEER_T3_WORKSPACE) ??
        join(home, ".overseer", "operator"),
    );
    const statePath = resolve(
      requireNonEmptyPath("OVERSEER_LEARNING_STATE", env.OVERSEER_LEARNING_STATE) ??
        join(workspace, ".overseer-learning", "reviewed.sqlite"),
    );
    const ledgerPath = resolve(options.runtimeLedgerPath ?? defaultProductionLedgerPath(env, home));
    return {
      ...basePaths(profile, false, null, workspace, statePath),
      enabled: true,
      ledgerPath,
    };
  }

  if (configuredRoot !== undefined && (!configuredRoot.trim() || !isAbsolute(configuredRoot))) {
    throw new LearningProfileError(
      "OVERSEER_LEARNING_PROFILE_ROOT must be an absolute path for restart determinism",
      "invalid_profile",
    );
  }

  const profileBase = resolve(configuredRoot ?? join(home, ".overseer", "learning-profiles"));
  const profileRoot = resolve(profileBase, profile);
  if (!isSameOrInside(profileRoot, profileBase) || profileRoot === profileBase) {
    throw new LearningProfileError(
      "Isolated learning profile root must stay inside its profile base directory",
      "isolation_violation",
    );
  }

  const workspace = join(profileRoot, "workspace");
  const statePath = join(workspace, ".overseer-learning", "reviewed.sqlite");
  const paths = basePaths(profile, true, profileRoot, workspace, statePath);
  const candidateLedger =
    options.runtimeLedgerPath === undefined
      ? undefined
      : resolve(requireNonEmptyPath("runtimeLedgerPath", options.runtimeLedgerPath)!);
  const includeEnvDatabase =
    candidateLedger === undefined ||
    !env.OVERSEER_DATABASE?.trim() ||
    resolve(env.OVERSEER_DATABASE) !== candidateLedger;

  assertProfileRootIsolation(paths, env, home, options.productionPaths, includeEnvDatabase);

  if (candidateLedger !== undefined) {
    // Validate runtimeLedgerPath against known production locations without rejecting an explicit
    // non-production OVERSEER_DATABASE passed through the runtime ledger selector.
    const protectedTargets = knownProductionPaths(env, home, options.productionPaths, false);
    if (
      canonicalPath(candidateLedger) === canonicalPath(home) ||
      overlapsAny(candidateLedger, protectedTargets)
    ) {
      return {
        ...paths,
        enabled: false,
        ledgerPath: null,
        disabledReason: "Isolated learning profile cannot read a production ledger",
      };
    }
    if (
      overlapsAny(candidateLedger, [
        paths.statePath,
        paths.lockPath,
        resolvePhoneCallLearningPath(paths),
        paths.skillsDirectory,
        paths.archiveDirectory,
        paths.revisionsDirectory,
      ])
    ) {
      throw new LearningProfileError(
        "runtimeLedgerPath must not collide with learning state or skill directories",
        "isolation_violation",
      );
    }
    return { ...paths, enabled: true, ledgerPath: candidateLedger };
  }

  const fallbackLedger = join(profileRoot, "ledger.sqlite");
  if (
    !isSameOrInside(canonicalPath(fallbackLedger), canonicalPath(profileRoot)) ||
    overlapsAny(fallbackLedger, knownProductionPaths(env, home, options.productionPaths, true))
  ) {
    throw new LearningProfileError(
      `Isolated learning profile ${profile} overlaps a production path`,
      "isolation_violation",
    );
  }
  return { ...paths, enabled: true, ledgerPath: fallbackLedger };
}

function assertProfileRootIsolation(
  paths: LearningLibraryBase,
  env: NodeJS.ProcessEnv,
  home: string,
  extraProductionPaths?: readonly string[],
  includeEnvDatabase = true,
) {
  const profileRoot = paths.profileRoot!;
  const canonicalHome = canonicalPath(home);
  const canonicalRoot = canonicalPath(profileRoot);

  if (canonicalRoot === canonicalHome) {
    throw new LearningProfileError(
      "Isolated learning profile root must not be the home directory",
      "isolation_violation",
    );
  }

  const isolatedTargets = [
    profileRoot,
    paths.workspace,
    paths.statePath,
    paths.skillsDirectory,
    paths.archiveDirectory,
    paths.learningDirectory,
    paths.revisionsDirectory,
    paths.lockPath,
    resolvePhoneCallLearningPath(paths),
  ];
  for (const target of isolatedTargets) {
    if (
      !isSameOrInside(resolve(target), profileRoot) ||
      !isSameOrInside(canonicalPath(target), canonicalRoot)
    ) {
      throw new LearningProfileError(
        `Isolated learning path escapes profile root ${paths.profile}`,
        "isolation_violation",
      );
    }
  }

  const prodTargets = knownProductionPaths(env, home, extraProductionPaths, includeEnvDatabase);
  for (const candidate of [profileRoot, paths.workspace, paths.statePath]) {
    if (overlapsAny(candidate, prodTargets)) {
      throw new LearningProfileError(
        `Isolated learning profile ${paths.profile} overlaps a production path`,
        "isolation_violation",
      );
    }
  }
}
