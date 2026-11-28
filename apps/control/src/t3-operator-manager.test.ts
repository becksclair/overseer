import { expect, spyOn, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { T3McpClient, ensureLearningSkill } from "@overseer/t3-operator";
import { createT3OperatorManager, provisionMusicSkill } from "./t3-operator-manager.ts";

test("fresh agents see updated source content and existing project skills remain intact", async () => {
  const root = await mkdtemp(join(tmpdir(), "overseer-operator-skill-"));
  try {
    const source = join(root, "shipped");
    const workspace = join(root, "operator");
    await mkdir(source);
    await mkdir(workspace);
    await writeFile(join(source, "SKILL.md"), "first");
    await Promise.all([
      provisionMusicSkill(workspace, source),
      provisionMusicSkill(workspace, source),
    ]);
    const installed = join(workspace, ".agents", "skills", "music-playback");
    expect(await readFile(join(installed, "SKILL.md"), "utf8")).toBe("first");
    await writeFile(join(source, "SKILL.md"), "updated");
    expect(await readFile(join(installed, "SKILL.md"), "utf8")).toBe("updated");

    await rm(installed);
    await mkdir(installed);
    await writeFile(join(installed, "SKILL.md"), "user override");
    await provisionMusicSkill(workspace, source);
    expect(await readFile(join(installed, "SKILL.md"), "utf8")).toBe("user override");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a shared skills directory is outside the operator installation", async () => {
  const root = await mkdtemp(join(tmpdir(), "overseer-shared-skills-"));
  try {
    const shared = join(root, "shared");
    const workspace = join(root, "operator");
    await mkdir(shared);
    await mkdir(join(workspace, ".agents"), { recursive: true });
    await symlink(shared, join(workspace, ".agents", "skills"), "dir");
    await provisionMusicSkill(workspace);
    await expect(ensureLearningSkill(workspace)).rejects.toThrow("project-local");
    expect(await readdir(shared)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a link left by a removed checkout is repointed at the current one", async () => {
  const root = await mkdtemp(join(tmpdir(), "overseer-stale-skill-"));
  try {
    const removed = join(root, "removed");
    const current = join(root, "current");
    const workspace = join(root, "operator");
    await mkdir(removed);
    await mkdir(current);
    await mkdir(workspace);
    await writeFile(join(current, "SKILL.md"), "current");
    await provisionMusicSkill(workspace, removed);
    await rm(removed, { recursive: true });
    await provisionMusicSkill(workspace, current);
    const installed = join(workspace, ".agents", "skills", "music-playback");
    expect(await readFile(join(installed, "SKILL.md"), "utf8")).toBe("current");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the packaged app takes over the default checkout link and preserves a custom link", async () => {
  const root = await mkdtemp(join(tmpdir(), "overseer-packaged-skill-"));
  try {
    const packaged = join(root, "app", "music-playback");
    const legacy = join(root, "projects/overseer/.agents/skills/music-playback");
    const custom = join(root, "my-skills", "music-playback");
    for (const directory of [packaged, legacy, custom]) await mkdir(directory, { recursive: true });
    for (const [project, original, expected] of [
      ["migrated", legacy, packaged],
      ["custom", custom, custom],
    ] as const) {
      const workspace = join(root, project);
      const skills = join(workspace, ".agents", "skills");
      await mkdir(skills, { recursive: true });
      const link = join(skills, "music-playback");
      await symlink(original, link);
      await provisionMusicSkill(workspace, packaged, legacy);
      expect(await readlink(link)).toBe(expected);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a symlink lookup error preserves the operator's original entry", async () => {
  const root = await mkdtemp(join(tmpdir(), "overseer-skill-link-"));
  try {
    const skills = join(root, ".agents", "skills");
    await mkdir(skills, { recursive: true });
    const installed = join(skills, "music-playback");
    await symlink("music-playback", installed);
    await expect(provisionMusicSkill(root)).rejects.toMatchObject({ code: "ELOOP" });
    expect(await readlink(installed)).toBe("music-playback");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unavailable skills directory reports the installation failure and allows operator startup", async () => {
  const root = await mkdtemp(join(tmpdir(), "overseer-operator-skill-"));
  const workspaceRoot = join(root, "workspace");
  const credentialPath = join(root, "credential.json");
  const reports: unknown[] = [];
  const project = spyOn(T3McpClient.prototype, "call").mockResolvedValue({ workspaceRoot });
  try {
    await mkdir(workspaceRoot);
    await writeFile(join(workspaceRoot, ".agents"), "existing workspace file");
    await writeFile(
      credentialPath,
      JSON.stringify({
        origin: "http://127.0.0.1",
        clientId: "test",
        accessToken: "fixture",
        expiresAt: Date.now() + 60_000,
      }),
      { mode: 0o600 },
    );
    await createT3OperatorManager({
      projectId: "test",
      credentialPath,
      workspaceRoot,
      onError: (error) => reports.push(error),
    });
    expect(reports).toHaveLength(1);
  } finally {
    project.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
