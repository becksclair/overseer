import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSkills, readSkill, writeSkill } from "./skill.ts";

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
  const created = await writeSkill(root, "queue-music", skill("queue-music", "First"), "absent");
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
  // Shared and bundled skills stay readable for matching.
  expect(await listSkills(root)).toEqual([
    { name: "kate-learn", description: "bundled", learned: false },
    { name: "music-playback", description: "Use when testing.", learned: true },
  ]);
});

test("accepts only a confined name whose content declares itself as that learned skill", async () => {
  const root = workspace();
  for (const [name, content] of [
    ["../escape", skill("../escape", "Out")],
    ["Queue", skill("Queue", "Caps")],
    ["queue-music", skill("other-name", "Mismatch")],
    ["queue-music", skill("queue-music", "Unmarked", "someone")],
    ["queue-music", "1. No frontmatter\n"],
  ] as const)
    await expect(writeSkill(root, name, content, "absent")).rejects.toMatchObject({
      code: "invalid",
    });
  expect(await readSkill(root, "queue-music")).toMatchObject({ sha256: null });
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
  const root = workspace();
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
          ],
          { env: { ...process.env, OVERSEER_T3_WORKSPACE: root }, stdout: "pipe", stderr: "pipe" },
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
