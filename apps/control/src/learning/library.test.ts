import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_ISOLATED_PROFILE,
  LearningProfileError,
  PRODUCTION_LEARNING_PROFILE,
  resolveLearningLibrary,
} from "./library.ts";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function tempDir(prefix = "overseer-library-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

test("productionOwner: true preserves production operator workspace, ledger, and checkpoint", () => {
  const home = tempDir("overseer-home-");
  const appLedger = join(home, "Library", "Application Support", "Overseer", "overseer.sqlite");

  const defaultProd = resolveLearningLibrary({
    env: {},
    productionOwner: true,
    runtimeLedgerPath: appLedger,
    homeDirectory: home,
  });
  expect(defaultProd).toEqual({
    profile: PRODUCTION_LEARNING_PROFILE,
    isolated: false,
    enabled: true,
    profileRoot: null,
    workspace: join(home, ".overseer", "operator"),
    ledgerPath: appLedger,
    statePath: join(home, ".overseer", "operator", ".overseer-learning", "reviewed.sqlite"),
    skillsDirectory: join(home, ".overseer", "operator", ".agents", "skills"),
    archiveDirectory: join(home, ".overseer", "operator", ".overseer-skill-archive"),
    learningDirectory: join(home, ".overseer", "operator", ".overseer-learning"),
    revisionsDirectory: join(home, ".overseer", "operator", ".overseer-learning", "revisions"),
    lockPath: join(home, ".overseer", "operator", ".overseer-learning", "skill-writes.sqlite"),
  });

  const customWorkspace = join(home, "custom-operator");
  const customState = join(home, "custom-state", "reviewed.sqlite");
  const customProd = resolveLearningLibrary({
    env: {
      OVERSEER_LEARNING_PROFILE: "production",
      OVERSEER_T3_WORKSPACE: customWorkspace,
      OVERSEER_LEARNING_STATE: customState,
    },
    productionOwner: true,
    runtimeLedgerPath: appLedger,
    homeDirectory: home,
  });
  expect(customProd.isolated).toBe(false);
  expect(customProd.enabled).toBe(true);
  expect(customProd.workspace).toBe(customWorkspace);
  expect(customProd.statePath).toBe(customState);
  expect(customProd.ledgerPath).toBe(appLedger);
});

test("never grants production authority implicitly via missing profile or env", () => {
  const home = tempDir("overseer-home-");
  const prodWorkspace = join(home, ".overseer", "operator");
  const prodState = join(prodWorkspace, ".overseer-learning", "reviewed.sqlite");
  const prodLedger = join(home, "Library", "Application Support", "Overseer", "overseer.sqlite");

  // Missing OVERSEER_LEARNING_PROFILE without productionOwner isolates to dev and disables prod ledger.
  const implicit = resolveLearningLibrary({
    env: {
      OVERSEER_T3_WORKSPACE: prodWorkspace,
      OVERSEER_LEARNING_STATE: prodState,
      OVERSEER_DATABASE: prodLedger,
    },
    runtimeLedgerPath: prodLedger,
    homeDirectory: home,
  });
  expect(implicit.profile).toBe(DEFAULT_ISOLATED_PROFILE);
  expect(implicit.isolated).toBe(true);
  expect(implicit.enabled).toBe(false);
  expect(implicit.ledgerPath).toBeNull();
  expect(implicit.workspace).toBe(join(home, ".overseer", "learning-profiles", "dev", "workspace"));
  expect(implicit.statePath).toBe(
    join(
      home,
      ".overseer",
      "learning-profiles",
      "dev",
      "workspace",
      ".overseer-learning",
      "reviewed.sqlite",
    ),
  );
  expect(implicit.workspace).not.toBe(prodWorkspace);
  expect(implicit.statePath).not.toBe(prodState);

  // Explicit OVERSEER_LEARNING_PROFILE=production without productionOwner is refused.
  expect(() =>
    resolveLearningLibrary({
      env: { OVERSEER_LEARNING_PROFILE: "production" },
      homeDirectory: home,
    }),
  ).toThrow(LearningProfileError);
  try {
    resolveLearningLibrary({
      env: { OVERSEER_LEARNING_PROFILE: "production" },
      homeDirectory: home,
    });
  } catch (error) {
    expect(error).toBeInstanceOf(LearningProfileError);
    expect((error as LearningProfileError).code).toBe("production_denied");
  }
});

test("dev and test profiles use validated nonprod runtimeLedgerPath and are deterministic across restarts", () => {
  const home = tempDir("overseer-home-");
  const devRoot = tempDir("overseer-dev-");
  const devLedger = join(devRoot, "overseer.sqlite");
  const profileBase = join(devRoot, "profiles");
  const env: NodeJS.ProcessEnv = {
    OVERSEER_LEARNING_PROFILE: "stage3-dev",
    OVERSEER_LEARNING_PROFILE_ROOT: profileBase,
    OVERSEER_T3_WORKSPACE: join(home, ".overseer", "operator"),
    OVERSEER_LEARNING_STATE: join(
      home,
      ".overseer",
      "operator",
      ".overseer-learning",
      "reviewed.sqlite",
    ),
    OVERSEER_DATABASE: devLedger,
  };

  const first = resolveLearningLibrary({
    env,
    runtimeLedgerPath: devLedger,
    homeDirectory: home,
  });
  const second = resolveLearningLibrary({
    env,
    runtimeLedgerPath: devLedger,
    homeDirectory: home,
  });
  expect(first).toEqual(second);
  expect(first).toMatchObject({
    profile: "stage3-dev",
    isolated: true,
    enabled: true,
    profileRoot: join(profileBase, "stage3-dev"),
    workspace: join(profileBase, "stage3-dev", "workspace"),
    ledgerPath: devLedger,
    statePath: join(
      profileBase,
      "stage3-dev",
      "workspace",
      ".overseer-learning",
      "reviewed.sqlite",
    ),
  });

  // Also works when an isolated test places its database directly inside profileRoot.
  const innerLedger = join(profileBase, "stage3-dev", "runtime.sqlite");
  const inner = resolveLearningLibrary({
    env: { ...env, OVERSEER_DATABASE: innerLedger },
    runtimeLedgerPath: innerLedger,
    homeDirectory: home,
  });
  expect(inner).toMatchObject({ enabled: true, ledgerPath: innerLedger });
});

test("isolated profile disables evidence when runtimeLedgerPath targets any production ledger (even via symlink)", () => {
  const home = tempDir("overseer-home-");
  const work = tempDir("overseer-work-");
  const projectLedger = join(home, "projects", "overseer", ".overseer", "overseer.sqlite");
  const appLedger = join(home, "Library", "Application Support", "Overseer", "overseer.sqlite");
  const customProdLedger = join(work, "custom-prod", "overseer.sqlite");
  mkdirSync(join(home, "projects", "overseer", ".overseer"), { recursive: true });
  writeFileSync(projectLedger, "");
  const symlinkedLedger = join(work, "linked-ledger.sqlite");
  symlinkSync(projectLedger, symlinkedLedger);

  for (const candidate of [projectLedger, appLedger, symlinkedLedger, customProdLedger]) {
    const resolved = resolveLearningLibrary({
      env: { OVERSEER_LEARNING_PROFILE: "guest" },
      runtimeLedgerPath: candidate,
      productionPaths: [customProdLedger],
      homeDirectory: home,
    });
    expect(resolved.isolated).toBe(true);
    expect(resolved.enabled).toBe(false);
    expect(resolved.ledgerPath).toBeNull();
  }
});

test("isolated profile without runtimeLedgerPath uses its own deterministic ledger under profileRoot", () => {
  const home = tempDir("overseer-home-");
  const base = tempDir("overseer-profiles-");
  const library = resolveLearningLibrary({
    env: {
      OVERSEER_LEARNING_PROFILE: "unit-test",
      OVERSEER_LEARNING_PROFILE_ROOT: base,
      OVERSEER_DATABASE: join(home, "projects", "overseer", ".overseer", "overseer.sqlite"),
    },
    homeDirectory: home,
  });
  expect(library).toMatchObject({
    profile: "unit-test",
    isolated: true,
    enabled: true,
    ledgerPath: join(base, "unit-test", "ledger.sqlite"),
    workspace: join(base, "unit-test", "workspace"),
    statePath: join(base, "unit-test", "workspace", ".overseer-learning", "reviewed.sqlite"),
  });
});

test("rejects malformed profiles, empty overrides, relative profile roots, and symlink escapes", () => {
  const home = tempDir("overseer-home-");
  const base = tempDir("overseer-profiles-");

  for (const bad of ["", "   ", "Dev", "../prod", "a/b", "a_b", "x".repeat(65)]) {
    expect(() =>
      resolveLearningLibrary({
        env: { OVERSEER_LEARNING_PROFILE: bad },
        homeDirectory: home,
      }),
    ).toThrow(LearningProfileError);
  }

  // Relative profile root is rejected to guarantee restart determinism.
  expect(() =>
    resolveLearningLibrary({
      env: { OVERSEER_LEARNING_PROFILE: "dev", OVERSEER_LEARNING_PROFILE_ROOT: "./relative" },
      homeDirectory: home,
    }),
  ).toThrow(LearningProfileError);

  // Profile root cannot be paired with production.
  expect(() =>
    resolveLearningLibrary({
      env: { OVERSEER_LEARNING_PROFILE: "production", OVERSEER_LEARNING_PROFILE_ROOT: base },
      productionOwner: true,
      homeDirectory: home,
    }),
  ).toThrow(LearningProfileError);

  // Empty production path env vars are rejected rather than resolving to cwd.
  expect(() =>
    resolveLearningLibrary({
      env: { OVERSEER_T3_WORKSPACE: "" },
      productionOwner: true,
      homeDirectory: home,
    }),
  ).toThrow(LearningProfileError);

  // Symlink inside isolated profile pointing to production workspace is caught.
  const prodWorkspace = join(home, ".overseer", "operator");
  mkdirSync(prodWorkspace, { recursive: true });
  const escapedRoot = join(base, "escaped");
  mkdirSync(escapedRoot, { recursive: true });
  symlinkSync(prodWorkspace, join(escapedRoot, "workspace"));
  expect(() =>
    resolveLearningLibrary({
      env: { OVERSEER_LEARNING_PROFILE: "escaped", OVERSEER_LEARNING_PROFILE_ROOT: base },
      homeDirectory: home,
    }),
  ).toThrow(LearningProfileError);

  // Profile root overlapping production workspace is rejected.
  expect(() =>
    resolveLearningLibrary({
      env: {
        OVERSEER_LEARNING_PROFILE: "operator",
        OVERSEER_LEARNING_PROFILE_ROOT: join(home, ".overseer"),
      },
      homeDirectory: home,
    }),
  ).toThrow(LearningProfileError);

  // Explicit non-production profile isolates even when productionOwner is true.
  const devOnPackaged = resolveLearningLibrary({
    env: { OVERSEER_LEARNING_PROFILE: "staging", OVERSEER_LEARNING_PROFILE_ROOT: base },
    productionOwner: true,
    homeDirectory: home,
  });
  expect(devOnPackaged.isolated).toBe(true);
  expect(devOnPackaged.profile).toBe("staging");
  expect(devOnPackaged.workspace).toBe(resolve(base, "staging", "workspace"));
});
