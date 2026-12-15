import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLearningLibrary } from "./library.ts";
import {
  archiveSkill,
  listArchivedSkills,
  listSkillRevisions,
  readSkillRevision,
  restoreSkill,
  rollbackSkill,
} from "./maintenance.ts";
import { listSkills, MAX_SKILL_REVISIONS, readSkill, sha256, writeSkill } from "./skill.ts";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function tempDir(prefix = "overseer-maint-") {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

const learned = (name: string, step: string, description = "Use when testing.") =>
  `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  author: kate-learning\n---\n\n1. ${step}\n`;

test("archives a whole learned skill directory out of the active catalog and restores it cleanly", async () => {
  const root = tempDir();
  const created = await writeSkill(root, "retry-sync", learned("retry-sync", "Step 1"), "absent");
  writeFileSync(join(root, ".agents/skills/retry-sync/notes.txt"), "keep sibling file");

  expect(await listArchivedSkills(root)).toEqual([]);
  expect(existsSync(join(root, ".overseer-skill-archive"))).toBe(false);

  const archived = await archiveSkill(root, "retry-sync", { expected: created.sha256 });
  expect(archived).toMatchObject({ name: "retry-sync", sha256: created.sha256 });
  expect(existsSync(join(root, ".agents/skills/retry-sync"))).toBe(false);
  expect(readFileSync(join(archived.archivedPath, "notes.txt"), "utf8")).toBe("keep sibling file");
  expect(await listSkills(root)).toEqual([]);
  expect(await listArchivedSkills(root)).toEqual([
    {
      name: "retry-sync",
      description: "Use when testing.",
      sha256: created.sha256,
      learned: true,
    },
  ]);

  // Revision history survives archive and restore.
  expect(await listSkillRevisions(root, "retry-sync")).toHaveLength(1);

  const restored = await restoreSkill(root, "retry-sync", { expected: created.sha256 });
  expect(restored).toMatchObject({ name: "retry-sync", sha256: created.sha256 });
  expect(existsSync(join(root, ".overseer-skill-archive/retry-sync"))).toBe(false);
  expect(readFileSync(join(restored.restoredPath, "notes.txt"), "utf8")).toBe("keep sibling file");
  expect(await readSkill(root, "retry-sync")).toMatchObject({
    sha256: created.sha256,
    learned: true,
  });
  expect(await listArchivedSkills(root)).toEqual([]);
});

test("preserves both directories on archive or restore name collisions", async () => {
  const root = tempDir();
  const v1 = learned("sync-mail", "Version 1");
  const v2 = learned("sync-mail", "Version 2");

  const first = await writeSkill(root, "sync-mail", v1, "absent");
  await archiveSkill(root, "sync-mail", { expected: first.sha256 });

  const second = await writeSkill(root, "sync-mail", v2, "absent");

  // Archiving while an archive copy already exists refuses and preserves both copies.
  await expect(archiveSkill(root, "sync-mail", { expected: second.sha256 })).rejects.toMatchObject({
    code: "conflict",
  });
  expect(readFileSync(join(root, ".agents/skills/sync-mail/SKILL.md"), "utf8")).toBe(v2);
  expect(readFileSync(join(root, ".overseer-skill-archive/sync-mail/SKILL.md"), "utf8")).toBe(v1);

  // Restoring while an active copy already exists refuses and preserves both copies.
  await expect(restoreSkill(root, "sync-mail", { expected: first.sha256 })).rejects.toMatchObject({
    code: "conflict",
  });
  expect(readFileSync(join(root, ".agents/skills/sync-mail/SKILL.md"), "utf8")).toBe(v2);
  expect(readFileSync(join(root, ".overseer-skill-archive/sync-mail/SKILL.md"), "utf8")).toBe(v1);
});

test("refuses to archive, restore, or roll back bundled, hand-authored, or symlinked skills", async () => {
  const root = tempDir();
  const skills = join(root, ".agents/skills");
  mkdirSync(join(skills, "kate-learn"), { recursive: true });
  writeFileSync(
    join(skills, "kate-learn/SKILL.md"),
    "---\nname: kate-learn\ndescription: bundled\n---\n",
  );
  mkdirSync(join(skills, "hand-owned"), { recursive: true });
  writeFileSync(
    join(skills, "hand-owned/SKILL.md"),
    "---\nname: hand-owned\ndescription: manual\n---\n\n1. Manual.\n",
  );

  const external = tempDir("overseer-ext-");
  writeFileSync(join(external, "SKILL.md"), learned("linked-skill", "External"));
  symlinkSync(external, join(skills, "linked-skill"), "dir");

  for (const name of ["kate-learn", "hand-owned", "linked-skill"]) {
    await expect(archiveSkill(root, name)).rejects.toMatchObject({ code: "protected" });
    await expect(rollbackSkill(root, name, { expected: sha256("x") })).rejects.toMatchObject({
      code: "protected",
    });
  }

  // Symlinked archive directory or hand-authored archive entry cannot be restored.
  mkdirSync(join(root, ".overseer-skill-archive/manual-archived"), { recursive: true });
  writeFileSync(
    join(root, ".overseer-skill-archive/manual-archived/SKILL.md"),
    "---\nname: manual-archived\ndescription: manual\n---\n",
  );
  symlinkSync(external, join(root, ".overseer-skill-archive/linked-archived"), "dir");

  await expect(restoreSkill(root, "manual-archived")).rejects.toMatchObject({ code: "protected" });
  await expect(restoreSkill(root, "linked-archived")).rejects.toMatchObject({ code: "protected" });
  await expect(restoreSkill(root, "missing-skill")).rejects.toMatchObject({ code: "not_found" });
  await expect(archiveSkill(root, "missing-skill")).rejects.toMatchObject({ code: "not_found" });
});

test("tracks revisions automatically, captures manual learned edits, and rolls back cleanly", async () => {
  const root = tempDir();
  const v1 = learned("triage-mail", "Step 1");
  const v2 = learned("triage-mail", "Step 2");
  const manual = learned("triage-mail", "Manual step");
  const v3 = learned("triage-mail", "Step 3");

  const r1 = await writeSkill(root, "triage-mail", v1, "absent");
  await expect(rollbackSkill(root, "triage-mail", { expected: r1.sha256 })).rejects.toMatchObject({
    code: "not_found",
  });

  const r2 = await writeSkill(root, "triage-mail", v2, r1.sha256);
  // Foreground manual edit to a learned skill before the next writeSkill.
  writeFileSync(join(root, ".agents/skills/triage-mail/SKILL.md"), manual);
  const r3 = await writeSkill(root, "triage-mail", v3, sha256(manual));

  const revisions = await listSkillRevisions(root, "triage-mail");
  expect(revisions.map((item) => [item.revision, item.sha256])).toEqual([
    [1, r1.sha256],
    [2, r2.sha256],
    [3, sha256(manual)],
    [4, r3.sha256],
  ]);

  // Default rollback ("previous") restores the manual edit (revision 3) and appends revision 5.
  const backOne = await rollbackSkill(root, "triage-mail", { expected: r3.sha256 });
  expect(backOne).toEqual({
    name: "triage-mail",
    sha256: sha256(manual),
    rolledBackFrom: r3.sha256,
    targetRevision: 3,
  });
  expect((await readSkill(root, "triage-mail")).content).toBe(manual);

  // Explicit rollback by revision number restores revision 1.
  const toFirst = await rollbackSkill(root, "triage-mail", {
    expected: backOne.sha256,
    target: { revision: 1 },
  });
  expect(toFirst).toEqual({
    name: "triage-mail",
    sha256: r1.sha256,
    rolledBackFrom: backOne.sha256,
    targetRevision: 1,
  });
  expect((await readSkill(root, "triage-mail")).content).toBe(v1);

  // Explicit rollback by sha256 restores v2, and stale expected digest is rejected as conflict.
  await expect(
    rollbackSkill(root, "triage-mail", { expected: r3.sha256, target: { sha256: r2.sha256 } }),
  ).rejects.toMatchObject({ code: "conflict" });
  const byHash = await rollbackSkill(root, "triage-mail", {
    expected: toFirst.sha256,
    target: { sha256: r2.sha256 },
  });
  expect(byHash.sha256).toBe(r2.sha256);
  expect((await readSkill(root, "triage-mail")).content).toBe(v2);

  // Rolling back to the already-active revision is rejected as invalid.
  await expect(
    rollbackSkill(root, "triage-mail", { expected: byHash.sha256, target: { sha256: r2.sha256 } }),
  ).rejects.toMatchObject({ code: "invalid" });
});

test("rejects tampered revisions and prunes history to MAX_SKILL_REVISIONS", async () => {
  const root = tempDir();
  let current = await writeSkill(
    root,
    "bounded-skill",
    learned("bounded-skill", "Step 0"),
    "absent",
  );
  for (let i = 1; i <= MAX_SKILL_REVISIONS + 5; i++) {
    current = await writeSkill(
      root,
      "bounded-skill",
      learned("bounded-skill", `Step ${i}`),
      current.sha256,
    );
  }
  const revisions = await listSkillRevisions(root, "bounded-skill");
  expect(revisions).toHaveLength(MAX_SKILL_REVISIONS);
  expect(revisions[0]!.revision).toBe(7);
  expect(revisions.at(-1)!.revision).toBe(MAX_SKILL_REVISIONS + 6);

  // Tamper with an earlier revision file on disk; readSkillRevision and rollback reject it.
  const target = revisions[0]!;
  const revFile = join(root, ".overseer-learning/revisions/bounded-skill", `${target.id}.md`);
  writeFileSync(revFile, learned("bounded-skill", "Tampered"));
  await expect(
    readSkillRevision(root, "bounded-skill", { revision: target.revision }),
  ).rejects.toMatchObject({ code: "invalid" });
  await expect(
    rollbackSkill(root, "bounded-skill", {
      expected: current.sha256,
      target: { revision: target.revision },
    }),
  ).rejects.toMatchObject({ code: "invalid" });
  // listSkillRevisions never surfaces the tampered revision as valid.
  expect((await listSkillRevisions(root, "bounded-skill")).map((r) => r.revision)).not.toContain(
    target.revision,
  );
});

test("maintenance respects the skill write lock and composes with isolated library profiles", async () => {
  const home = tempDir("overseer-home-");
  const base = tempDir("overseer-profiles-");
  const library = resolveLearningLibrary({
    env: { OVERSEER_LEARNING_PROFILE: "maint-test", OVERSEER_LEARNING_PROFILE_ROOT: base },
    homeDirectory: home,
  });
  mkdirSync(library.workspace, { recursive: true });

  const v1 = await writeSkill(
    library.workspace,
    "check-status",
    learned("check-status", "One"),
    "absent",
  );
  const v2 = await writeSkill(
    library.workspace,
    "check-status",
    learned("check-status", "Two"),
    v1.sha256,
  );

  // Hold the shared write lock to confirm archive and rollback refuse with busy.
  const holder = new Database(library.lockPath);
  holder.exec("BEGIN IMMEDIATE");
  try {
    await expect(
      archiveSkill(library.workspace, "check-status", { expected: v2.sha256, waitMs: 50 }),
    ).rejects.toMatchObject({ code: "busy" });
    await expect(
      rollbackSkill(library.workspace, "check-status", { expected: v2.sha256, waitMs: 50 }),
    ).rejects.toMatchObject({ code: "busy" });
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }

  // Once unlocked, rollback + archive + restore all stay strictly inside the isolated workspace.
  const rolled = await rollbackSkill(library.workspace, "check-status", { expected: v2.sha256 });
  expect(rolled.sha256).toBe(v1.sha256);
  const archived = await archiveSkill(library.workspace, "check-status", {
    expected: rolled.sha256,
  });
  expect(archived.archivedPath).toBe(join(realpathSync(library.archiveDirectory), "check-status"));
  expect(existsSync(join(home, ".overseer", "operator"))).toBe(false);
});
