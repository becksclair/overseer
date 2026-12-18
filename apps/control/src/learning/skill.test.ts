import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkSkillProtection,
  DISCOVERY_SKILL_MAX_BYTES,
  listSkills,
  parseSkillFrontmatter,
  readSkill,
  writeSkill,
} from "./skill.ts";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function workspace() {
  const directory = mkdtempSync(join(tmpdir(), "overseer-skill-"));
  directories.push(directory);
  return directory;
}

const skill = (name: string, step: string, author = "kate-learning") =>
  `---\nname: ${name}\ndescription: Use when testing.\nmetadata:\n  author: ${author}\n---\n\n1. ${step}\n`;

test("creates a learned skill only while absent and replaces it only at the digest it was read", async () => {
  const root = workspace();
  expect(await readSkill(root, "queue-music")).toMatchObject({ sha256: null, content: null });
  // Reading an absent skill does not create .agents/skills on disk.
  expect(existsSync(join(root, ".agents"))).toBe(false);
  const created = await writeSkill(root, "queue-music", skill("queue-music", "First"), "absent", {
    publish(place) {
      place();
      // A restart after publication must not mistake our temporary link for an external alias.
      expect(lstatSync(join(root, ".agents/skills/queue-music/SKILL.md")).nlink).toBe(1);
    },
  });
  await expect(
    writeSkill(root, "queue-music", skill("queue-music", "Again"), "absent"),
  ).rejects.toMatchObject({ code: "conflict" });
  const read = await readSkill(root, "queue-music");
  expect(read).toMatchObject({ sha256: created.sha256, learned: true });
  const updated = await writeSkill(
    root,
    "queue-music",
    skill("queue-music", "Second"),
    read.sha256!,
  );
  await expect(
    writeSkill(root, "queue-music", skill("queue-music", "Stale"), read.sha256!),
  ).rejects.toMatchObject({ code: "conflict" });
  const path = join(root, ".agents/skills/queue-music/SKILL.md");
  expect(readFileSync(path, "utf8")).toBe(skill("queue-music", "Second"));
  expect((await readSkill(root, "queue-music")).sha256).toBe(updated.sha256);
});

test("leaves bundled, hand-authored and linked skills to their owners", async () => {
  const root = workspace();
  // Bundled names are protected even before T3 seeds them into the workspace.
  for (const bundledName of ["kate-learn", "music-playback"]) {
    expect(await checkSkillProtection(root, bundledName)).toMatchObject({
      protected: true,
      kind: "bundled",
    });
    await expect(
      writeSkill(root, bundledName, skill(bundledName, "Shadow"), "absent"),
    ).rejects.toMatchObject({ code: "protected" });
  }

  const skills = join(root, ".agents/skills");
  mkdirSync(join(skills, "kate-learn"), { recursive: true });
  const bundled = "---\nname: kate-learn\ndescription: bundled\n---\n";
  writeFileSync(join(skills, "kate-learn/SKILL.md"), bundled);
  const hand = await readSkill(root, "kate-learn");
  expect(hand.learned).toBe(false);
  await expect(
    writeSkill(root, "kate-learn", skill("kate-learn", "Hijack"), hand.sha256!),
  ).rejects.toMatchObject({ code: "protected" });
  expect(readFileSync(join(skills, "kate-learn/SKILL.md"), "utf8")).toBe(bundled);

  const shared = workspace();
  writeFileSync(join(shared, "SKILL.md"), skill("music-playback", "Shared"));
  symlinkSync(shared, join(skills, "music-playback"), "dir");
  const linked = readFileSync(join(shared, "SKILL.md"), "utf8");
  await expect(
    writeSkill(root, "music-playback", skill("music-playback", "Replace"), "absent"),
  ).rejects.toMatchObject({ code: "protected" });
  expect(readFileSync(join(shared, "SKILL.md"), "utf8")).toBe(linked);

  // A non-bundled symlinked skill carrying the learned author marker is still protected.
  const sharedOther = workspace();
  writeFileSync(join(sharedOther, "SKILL.md"), skill("shared-helper", "Shared"));
  symlinkSync(sharedOther, join(skills, "shared-helper"), "dir");
  expect(await checkSkillProtection(root, "shared-helper")).toMatchObject({
    protected: true,
    kind: "symlink",
  });
  expect(await readSkill(root, "shared-helper")).toMatchObject({
    name: "shared-helper",
    learned: false,
  });
  await expect(
    writeSkill(root, "shared-helper", skill("shared-helper", "Replace"), "absent"),
  ).rejects.toMatchObject({ code: "protected" });

  // Shared and bundled skills stay readable for discovery, marked learned: false.
  expect(await listSkills(root)).toEqual([
    { name: "kate-learn", description: "bundled", learned: false },
    { name: "music-playback", description: "Use when testing.", learned: false },
    { name: "shared-helper", description: "Use when testing.", learned: false },
  ]);
});

test("rejects symlinked SKILL.md, hardlinked SKILL.md, and case aliases", async () => {
  const root = workspace();
  const skills = join(root, ".agents/skills");
  mkdirSync(join(skills, "linked-file"), { recursive: true });
  const outside = join(workspace(), "outside.md");
  writeFileSync(outside, skill("linked-file", "Outside"));
  symlinkSync(outside, join(skills, "linked-file/SKILL.md"));

  expect(await checkSkillProtection(root, "linked-file")).toMatchObject({
    protected: true,
    kind: "non_regular",
  });
  await expect(readSkill(root, "linked-file")).rejects.toMatchObject({ code: "protected" });
  expect(await listSkills(root)).toEqual([]);

  // Hardlinked SKILL.md cannot be mutated as a learned skill.
  mkdirSync(join(skills, "hardlinked"), { recursive: true });
  const twin = join(root, "twin.md");
  writeFileSync(twin, skill("hardlinked", "Twin"));
  linkSync(twin, join(skills, "hardlinked/SKILL.md"));
  expect(await checkSkillProtection(root, "hardlinked")).toMatchObject({
    protected: true,
    kind: "non_regular",
  });
  const hardRead = await readSkill(root, "hardlinked");
  expect(hardRead.learned).toBe(false);
  await expect(
    writeSkill(root, "hardlinked", skill("hardlinked", "Edit"), hardRead.sha256!),
  ).rejects.toMatchObject({ code: "protected" });

  // Case-mismatched skill directory or SKILL.md filename is flagged as an alias.
  mkdirSync(join(skills, "case-skill"), { recursive: true });
  writeFileSync(join(skills, "case-skill/SKILL.md"), skill("case-skill", "Step"));
  renameSync(join(skills, "case-skill/SKILL.md"), join(skills, "case-skill/skill.md"));
  expect(await checkSkillProtection(root, "case-skill")).toMatchObject({
    protected: true,
    kind: "alias",
  });
  expect(await readSkill(root, "case-skill")).toMatchObject({ sha256: null, content: null });
  await expect(
    writeSkill(root, "case-skill", skill("case-skill", "Step 2"), "absent"),
  ).rejects.toMatchObject({ code: "protected" });
});

test("parses optional model and effort frontmatter without rejecting the skill", () => {
  const parsed = parseSkillFrontmatter(
    "---\nname: queue-music\ndescription: Queue music\nmodel: gpt-6.2-sol\neffort: max\n---\nBody\n",
  );
  expect(parsed).toMatchObject({
    name: "queue-music",
    description: "Queue music",
    executionOverride: { model: "gpt-6.2-sol", effort: "xhigh" },
  });

  const warnings: string[] = [];
  const conflicting = parseSkillFrontmatter(
    "---\nname: queue-music\ndescription: Queue music\nmodel: gpt-6.2-sol\neffort: high\nthinking: true\n---\nBody\n",
    (warning) => warnings.push(warning),
  );
  expect(conflicting?.executionOverride).toEqual({ model: "gpt-6.2-sol" });
  expect(warnings).toEqual([
    'Skill frontmatter sets both "effort" and "thinking"; ignored both overrides.',
  ]);

  const invalidWarnings: string[] = [];
  const invalid = parseSkillFrontmatter(
    "---\nname: queue-music\ndescription: Queue music\nmodel: 'bad model'\neffort: extreme\n---\nBody\n",
    (warning) => invalidWarnings.push(warning),
  );
  expect(invalid?.executionOverride).toBeUndefined();
  expect(invalidWarnings).toEqual([
    'Ignored invalid "model" frontmatter override.',
    'Ignored invalid "effort" frontmatter override.',
  ]);

  expect(
    parseSkillFrontmatter("---\nname: inherit\ndescription: d\nmodel: inherit\n---\n"),
  ).toBeDefined();
});

test("ignores model/effort overrides on kate-learning skills and rejects writing them", async () => {
  const warnings: string[] = [];
  const learnedWithOverride =
    "---\nname: learned-proc\ndescription: Learned procedure\nmetadata:\n  author: kate-learning\nmodel: gpt-6.3-astra\neffort: xhigh\n---\n\n1. Step\n";
  const parsed = parseSkillFrontmatter(learnedWithOverride, (warning) => warnings.push(warning));
  expect(parsed?.learned).toBe(true);
  expect(parsed?.executionOverride).toBeUndefined();
  expect(warnings).toContain(
    "Ignored model/effort override on learned skill (metadata.author: kate-learning).",
  );

  const root = workspace();
  for (const field of ["model: gpt-6.3-astra", "effort: xhigh", "thinking: high"]) {
    const content = `---\nname: learned-proc\ndescription: Learned procedure\nmetadata:\n  author: kate-learning\n${field}\n---\n\n1. Step\n`;
    await expect(writeSkill(root, "learned-proc", content, "absent")).rejects.toMatchObject({
      code: "invalid",
    });
  }
});

test("accepts only a confined name whose content declares valid learned skill metadata", async () => {
  const root = workspace();
  const missingDescription =
    "---\nname: queue-music\nmetadata:\n  author: kate-learning\n---\n\n1. Step\n";
  const blankDescription =
    "---\nname: queue-music\ndescription: '   '\nmetadata:\n  author: kate-learning\n---\n\n1. Step\n";
  const nonObjectFrontmatter = "---\n- not-an-object\n---\n\n1. Step\n";
  for (const [name, content] of [
    ["../escape", skill("../escape", "Out")],
    ["Queue", skill("Queue", "Caps")],
    ["a".repeat(65), skill("a".repeat(65), "Too long")],
    ["queue-music", skill("other-name", "Mismatch")],
    ["queue-music", skill("queue-music", "Unmarked", "someone")],
    ["queue-music", "1. No frontmatter\n"],
    ["queue-music", missingDescription],
    ["queue-music", blankDescription],
    ["queue-music", nonObjectFrontmatter],
    ["queue-music", skill("queue-music", "NUL\0byte")],
  ] as const)
    await expect(writeSkill(root, name, content, "absent")).rejects.toMatchObject({
      code: "invalid",
    });
  expect(await readSkill(root, "queue-music")).toMatchObject({ sha256: null });
});

test("readSkill enforces optional 16KiB discovery limit without rejecting larger existing learned skills", async () => {
  const root = workspace();
  const body = "a".repeat(DISCOVERY_SKILL_MAX_BYTES + 1024);
  const large = skill("large-workflow", body);
  const created = await writeSkill(root, "large-workflow", large, "absent");

  // Full read succeeds for legitimate existing learned skills up to 64 KiB.
  const full = await readSkill(root, "large-workflow");
  expect(full).toMatchObject({ name: "large-workflow", sha256: created.sha256, learned: true });
  expect(full.content).toBe(large);

  // Untrusted discovery read opt-in enforces the 16 KiB limit cleanly.
  await expect(
    readSkill(root, "large-workflow", { maxBytes: DISCOVERY_SKILL_MAX_BYTES }),
  ).rejects.toMatchObject({ code: "invalid" });
});

test("a writer waits out another write, and a writer that died holding the lock blocks nothing", async () => {
  const root = workspace();
  const { sha256 } = await writeSkill(root, "queue-music", skill("queue-music", "Base"), "absent");
  const lockFile = join(root, ".overseer-learning/skill-writes.sqlite");
  const holder = new Database(lockFile);
  holder.exec("BEGIN IMMEDIATE");
  await expect(
    writeSkill(root, "queue-music", skill("queue-music", "Blocked"), sha256, { waitMs: 100 }),
  ).rejects.toMatchObject({ code: "busy" });
  holder.exec("ROLLBACK");
  holder.close();

  // A writer process that is killed while it holds the lock.
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { Database } = require("bun:sqlite");
       globalThis.lock = new Database(${JSON.stringify(lockFile)});
       globalThis.lock.exec("BEGIN IMMEDIATE");
       console.log("locked");
       setInterval(() => globalThis.lock, 1000);`,
    ],
    { stdout: "pipe" },
  );
  try {
    const reader = child.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("locked");
    await expect(
      writeSkill(root, "queue-music", skill("queue-music", "Blocked"), sha256, { waitMs: 100 }),
    ).rejects.toMatchObject({ code: "busy" });
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
  await writeSkill(root, "queue-music", skill("queue-music", "After"), sha256);
  expect(readFileSync(join(root, ".agents/skills/queue-music/SKILL.md"), "utf8")).toBe(
    skill("queue-music", "After"),
  );
});

test("two writer processes that read the same digest produce exactly one write", async () => {
  const profileRoot = workspace();
  const root = join(profileRoot, "concurrent-test", "workspace");
  mkdirSync(root, { recursive: true });
  const { sha256 } = await writeSkill(root, "queue-music", skill("queue-music", "Base"), "absent");
  for (const expected of [sha256, "absent"]) {
    const name = expected === "absent" ? "new-skill" : "queue-music";
    const files = ["A", "B"].map((label) => {
      const file = join(root, `${name}-${label}.md`);
      writeFileSync(file, skill(name, `Writer ${label}`));
      return file;
    });
    const results = await Promise.all(
      files.map(async (file) => {
        const child = Bun.spawn(
          [
            process.execPath,
            join(import.meta.dir, "../../../../scripts/operator-learning-skill.ts"),
            "write",
            name,
            file,
            "--expect",
            expected,
            "--profile",
            "concurrent-test",
            "--profile-root",
            profileRoot,
          ],
          { env: { ...process.env }, stdout: "pipe", stderr: "pipe" },
        );
        return { file, code: await child.exited, stderr: await new Response(child.stderr).text() };
      }),
    );
    const winners = results.filter((result) => result.code === 0);
    expect(winners).toHaveLength(1);
    expect(results.find((result) => result.code !== 0)?.stderr).toMatch(/^(conflict|busy): /);
    expect(readFileSync(join(root, ".agents/skills", name, "SKILL.md"), "utf8")).toBe(
      readFileSync(winners[0]!.file, "utf8"),
    );
  }
});
