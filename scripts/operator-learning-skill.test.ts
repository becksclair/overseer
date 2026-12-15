import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLearningLibrary } from "../apps/control/src/learning/library.ts";
import { writeSkill } from "../apps/control/src/learning/skill.ts";

const CLI = join(import.meta.dir, "operator-learning-skill.ts");
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function tempDir(prefix = "overseer-skill-cli-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

const learned = (name: string, step: string, description = "Use when testing.") =>
  `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  author: kate-learning\n---\n\n1. ${step}\n`;

async function runCli(args: string[], env: Record<string, string | undefined>) {
  const cleanEnv: Record<string, string> = { PATH: process.env.PATH ?? "" };
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) cleanEnv[key] = value;
  }
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    env: cleanEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

test("help prints direct bun commands and exits cleanly", async () => {
  const home = tempDir("overseer-home-");
  const result = await runCli(["--help"], { HOME: home });
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain("bun scripts/operator-learning-skill.ts archive <name>");
  expect(result.stdout).toContain("bun scripts/operator-learning-skill.ts restore <name>");
  expect(result.stdout).toContain("bun scripts/operator-learning-skill.ts revisions <name>");
  expect(result.stdout).toContain("bun scripts/operator-learning-skill.ts rollback <name>");
  expect(result.stdout).toContain("--production-owner");
});

test("isolates maintenance commands by default and refuses ambient production paths", async () => {
  const home = tempDir("overseer-home-");
  const prodWorkspace = join(home, ".overseer", "operator");
  mkdirSync(prodWorkspace, { recursive: true });
  await writeSkill(prodWorkspace, "prod-only", learned("prod-only", "Production step"), "absent");

  const ambientEnv = {
    HOME: home,
    OVERSEER_T3_WORKSPACE: prodWorkspace,
    OVERSEER_LEARNING_STATE: join(prodWorkspace, ".overseer-learning", "reviewed.sqlite"),
  };

  // Without --production-owner, maintenance isolates to dev and never sees production skills.
  const listed = await runCli(["list"], ambientEnv);
  expect(listed.exitCode).toBe(0);
  expect(JSON.parse(listed.stdout)).toEqual({
    profile: "dev",
    isolated: true,
    workspace: join(home, ".overseer", "learning-profiles", "dev", "workspace"),
    skills: [],
  });
  // Read-only check did not create the isolated workspace on disk.
  expect(existsSync(join(home, ".overseer", "learning-profiles"))).toBe(false);

  // Archiving a production skill name without --production-owner cannot touch production.
  const archiveAttempt = await runCli(["archive", "prod-only"], ambientEnv);
  expect(archiveAttempt.exitCode).toBe(1);
  expect(archiveAttempt.stderr).toStartWith("not_found: ");
  expect(existsSync(join(prodWorkspace, ".agents/skills/prod-only/SKILL.md"))).toBe(true);

  // Requesting production profile without --production-owner is denied.
  for (const [args, env] of [
    [["list", "--profile", "production"], ambientEnv],
    [["list"], { ...ambientEnv, OVERSEER_LEARNING_PROFILE: "production" }],
  ] as const) {
    const denied = await runCli([...args], env);
    expect(denied.exitCode).toBe(1);
    expect(denied.stderr).toStartWith("production_denied: ");
  }

  // Combining --production-owner with non-production profile flags is rejected.
  const badCombo = await runCli(["list", "--production-owner", "--profile", "dev"], ambientEnv);
  expect(badCombo.exitCode).toBe(1);
  expect(badCombo.stderr).toStartWith("invalid_profile: ");
});

test("supports archive, restore, revision inspection, and rollback in an isolated profile", async () => {
  const home = tempDir("overseer-home-");
  const profileRoot = tempDir("overseer-profiles-");
  const scopeArgs = ["--profile", "cli-test", "--profile-root", profileRoot];
  const library = resolveLearningLibrary({
    profile: "cli-test",
    profileRoot,
    homeDirectory: home,
  });
  mkdirSync(library.workspace, { recursive: true });

  const v1Text = learned("triage-alerts", "Step 1");
  const v2Text = learned("triage-alerts", "Step 2");
  const v1 = await writeSkill(library.workspace, "triage-alerts", v1Text, "absent");
  const v2 = await writeSkill(library.workspace, "triage-alerts", v2Text, v1.sha256);

  // Inspect live skill and list active skills.
  const listed = await runCli(["list", ...scopeArgs], { HOME: home });
  expect(listed.exitCode).toBe(0);
  expect(JSON.parse(listed.stdout)).toMatchObject({
    profile: "cli-test",
    isolated: true,
    skills: [{ name: "triage-alerts", description: "Use when testing.", learned: true }],
  });

  const inspected = await runCli(["inspect", "triage-alerts", ...scopeArgs], { HOME: home });
  expect(inspected.exitCode).toBe(0);
  expect(JSON.parse(inspected.stdout)).toMatchObject({
    skill: { name: "triage-alerts", sha256: v2.sha256, learned: true },
    protection: { protected: false, exists: true, sha256: v2.sha256 },
  });

  // List revisions and inspect revision 1 directly.
  const revisions = await runCli(["revisions", "triage-alerts", ...scopeArgs], { HOME: home });
  expect(revisions.exitCode).toBe(0);
  expect(
    JSON.parse(revisions.stdout).revisions.map((r: { revision: number }) => r.revision),
  ).toEqual([1, 2]);

  const prevRev = await runCli(["revision", "triage-alerts", "--previous", ...scopeArgs], {
    HOME: home,
  });
  expect(prevRev.exitCode).toBe(0);
  expect(JSON.parse(prevRev.stdout)).toMatchObject({
    revision: 1,
    sha256: v1.sha256,
    content: v1Text,
  });

  // Stale --expect on rollback fails with conflict; matching --expect rolls back to revision 1.
  const staleRollback = await runCli(
    ["rollback", "triage-alerts", "--expect", v1.sha256, "--revision", "1", ...scopeArgs],
    { HOME: home },
  );
  expect(staleRollback.exitCode).toBe(1);
  expect(staleRollback.stderr).toStartWith("conflict: ");

  const rolled = await runCli(
    ["rollback", "triage-alerts", "--expect", v2.sha256, "--revision", "1", ...scopeArgs],
    { HOME: home },
  );
  expect(rolled.exitCode).toBe(0);
  expect(JSON.parse(rolled.stdout)).toMatchObject({
    name: "triage-alerts",
    sha256: v1.sha256,
    rolledBackFrom: v2.sha256,
    targetRevision: 1,
  });
  expect(readFileSync(join(library.skillsDirectory, "triage-alerts/SKILL.md"), "utf8")).toBe(
    v1Text,
  );

  // Roll back by --sha256 back to v2.
  const rolledForward = await runCli(
    ["rollback", "triage-alerts", "--expect", v1.sha256, "--sha256", v2.sha256, ...scopeArgs],
    { HOME: home },
  );
  expect(rolledForward.exitCode).toBe(0);
  expect(JSON.parse(rolledForward.stdout).sha256).toBe(v2.sha256);

  // Archive, verify archived list, then restore.
  const archived = await runCli(["archive", "triage-alerts", "--expect", v2.sha256, ...scopeArgs], {
    HOME: home,
  });
  expect(archived.exitCode).toBe(0);
  expect(JSON.parse(archived.stdout)).toMatchObject({ name: "triage-alerts", sha256: v2.sha256 });

  const archivedList = await runCli(["archived", ...scopeArgs], { HOME: home });
  expect(archivedList.exitCode).toBe(0);
  expect(JSON.parse(archivedList.stdout).archived).toEqual([
    { name: "triage-alerts", description: "Use when testing.", sha256: v2.sha256, learned: true },
  ]);

  const activeAfterArchive = await runCli(["list", ...scopeArgs], { HOME: home });
  expect(JSON.parse(activeAfterArchive.stdout).skills).toEqual([]);

  const restored = await runCli(["restore", "triage-alerts", "--expect", v2.sha256, ...scopeArgs], {
    HOME: home,
  });
  expect(restored.exitCode).toBe(0);
  expect(JSON.parse(restored.stdout)).toMatchObject({ name: "triage-alerts", sha256: v2.sha256 });
  expect(
    JSON.parse((await runCli(["archived", ...scopeArgs], { HOME: home })).stdout).archived,
  ).toEqual([]);
});

test("explicit --production-owner protects human/bundled skills and rejects symlink aliases", async () => {
  const home = tempDir("overseer-home-");
  const prodWorkspace = join(home, ".overseer", "operator");
  const skillsDir = join(prodWorkspace, ".agents", "skills");
  mkdirSync(join(skillsDir, "kate-learn"), { recursive: true });
  writeFileSync(
    join(skillsDir, "kate-learn/SKILL.md"),
    "---\nname: kate-learn\ndescription: bundled\n---\n",
  );
  mkdirSync(join(skillsDir, "hand-authored"), { recursive: true });
  writeFileSync(
    join(skillsDir, "hand-authored/SKILL.md"),
    "---\nname: hand-authored\ndescription: human skill\n---\n\n1. Manual.\n",
  );
  const owned = await writeSkill(
    prodWorkspace,
    "learned-prod",
    learned("learned-prod", "Verified step"),
    "absent",
  );

  // Bundled and hand-authored skills stay protected even under --production-owner.
  for (const name of ["kate-learn", "hand-authored"]) {
    const refused = await runCli(["archive", name, "--production-owner"], { HOME: home });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toStartWith("protected: ");
  }

  // Explicit --production-owner can archive and restore a learned skill in production.
  const archived = await runCli(
    ["archive", "learned-prod", "--expect", owned.sha256, "--production-owner"],
    { HOME: home },
  );
  expect(archived.exitCode).toBe(0);
  expect(JSON.parse(archived.stdout)).toMatchObject({
    profile: "production",
    isolated: false,
    name: "learned-prod",
    sha256: owned.sha256,
  });

  const restored = await runCli(
    ["restore", "learned-prod", "--expect", owned.sha256, "--production-owner"],
    { HOME: home },
  );
  expect(restored.exitCode).toBe(0);

  // Symlink alias to the production workspace is rejected even with --production-owner.
  const aliasRoot = tempDir("overseer-alias-");
  const workspaceAlias = join(aliasRoot, "operator-alias");
  symlinkSync(prodWorkspace, workspaceAlias);
  const aliased = await runCli(["list", "--production-owner"], {
    HOME: home,
    OVERSEER_T3_WORKSPACE: workspaceAlias,
  });
  expect(aliased.exitCode).toBe(1);
  expect(aliased.stderr).toStartWith("isolation_violation: ");
});

test("source read/write isolate by default, require --production-owner for production, and validate arguments", async () => {
  const home = tempDir("overseer-home-");
  const prodWorkspace = join(home, ".overseer", "operator");
  mkdirSync(prodWorkspace, { recursive: true });
  await writeSkill(prodWorkspace, "prod-skill", learned("prod-skill", "Prod step"), "absent");

  const profileRoot = tempDir("overseer-profiles-");
  const draft = join(profileRoot, "draft.md");
  writeFileSync(draft, learned("dev-skill", "Isolated step"));
  const ambientEnv = {
    HOME: home,
    OVERSEER_T3_WORKSPACE: prodWorkspace,
    OVERSEER_LEARNING_STATE: join(prodWorkspace, ".overseer-learning", "reviewed.sqlite"),
  };

  // Source read/write ignore ambient production env and stay inside the isolated profile.
  const prodReadIsolated = await runCli(
    ["read", "prod-skill", "--profile", "dev-rw", "--profile-root", profileRoot],
    ambientEnv,
  );
  expect(prodReadIsolated.exitCode).toBe(0);
  expect(JSON.parse(prodReadIsolated.stdout)).toMatchObject({ sha256: null, content: null });

  const written = await runCli(
    [
      "write",
      "dev-skill",
      draft,
      "--expect",
      "absent",
      "--profile",
      "dev-rw",
      "--profile-root",
      profileRoot,
    ],
    ambientEnv,
  );
  expect(written.exitCode).toBe(0);
  const { sha256 } = JSON.parse(written.stdout);
  expect(existsSync(join(prodWorkspace, ".agents/skills/dev-skill"))).toBe(false);
  expect(
    existsSync(join(profileRoot, "dev-rw", "workspace", ".agents/skills/dev-skill/SKILL.md")),
  ).toBe(true);

  const readBack = await runCli(
    ["read", "dev-skill", "--profile", "dev-rw", "--profile-root", profileRoot],
    ambientEnv,
  );
  expect(readBack.exitCode).toBe(0);
  expect(JSON.parse(readBack.stdout)).toMatchObject({ name: "dev-skill", sha256, learned: true });

  // Explicit --production-owner reads the production workspace.
  const prodReadOwned = await runCli(["read", "prod-skill", "--production-owner"], ambientEnv);
  expect(prodReadOwned.exitCode).toBe(0);
  expect(JSON.parse(prodReadOwned.stdout)).toMatchObject({ name: "prod-skill", learned: true });

  // Invalid maintenance arguments fail cleanly.
  for (const badArgs of [
    ["rollback", "dev-skill", "--profile-root", profileRoot], // missing --expect
    ["revision", "dev-skill", "--previous", "--revision", "1", "--profile-root", profileRoot], // mutually exclusive
    ["revision", "dev-skill", "--revision", "0", "--profile-root", profileRoot], // non-positive
    ["archive", "dev-skill", "--expect", "not-hex", "--profile-root", profileRoot], // malformed digest
    ["list", "--unknown-flag", "--profile-root", profileRoot],
  ]) {
    const failed = await runCli(badArgs, { HOME: home });
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr.length).toBeGreaterThan(0);
  }
});
