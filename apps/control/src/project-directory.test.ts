import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { overseerLedgerPath, overseerProjectDirectory } from "./project-directory.ts";

describe("Overseer project directory", () => {
  test("derives and creates only the project subtree below an existing home", async () => {
    const root = await mkdtemp(join(tmpdir(), "overseer-project-directory-"));
    const home = join(root, "home");
    await Bun.write(join(root, "placeholder"), "keeps root present");
    await mkdir(home, { mode: 0o750 });
    try {
      const directory = await overseerProjectDirectory({}, home);
      expect(directory).toBe(join(home, "projects", "overseer"));
      expect((await stat(directory)).isDirectory()).toBe(true);
      expect(await readFile(join(root, "placeholder"), "utf8")).toBe("keeps root present");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fails without creating a missing home directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "overseer-project-directory-"));
    const missingHome = join(root, "missing-home");
    try {
      await expect(overseerProjectDirectory({}, missingHome)).rejects.toThrow(
        "requires an existing home directory",
      );
      expect(await stat(missingHome).catch(() => undefined)).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects a non-directory home and preserves explicit overrides", async () => {
    const root = await mkdtemp(join(tmpdir(), "overseer-project-directory-"));
    const homeFile = join(root, "home-file");
    const explicit = join(root, "explicit", "project");
    await writeFile(homeFile, "not a directory");
    try {
      await expect(overseerProjectDirectory({}, homeFile)).rejects.toThrow(
        "requires an existing home directory",
      );
      expect(await overseerProjectDirectory({ OVERSEER_PROJECT_DIR: explicit }, homeFile)).toBe(
        explicit,
      );
      expect((await stat(explicit)).isDirectory()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("Mac app startup tolerates an unusable legacy path, while standalone validates its project directory", async () => {
  const home = await mkdtemp(join(tmpdir(), "overseer-ledger-path-"));
  const blocked = join(home, "projects");
  try {
    await writeFile(blocked, "not a directory");
    expect(await overseerLedgerPath({}, true, home, "darwin")).toBe(
      join(home, "Library", "Application Support", "Overseer", "overseer.sqlite"),
    );
    expect(await overseerLedgerPath({}, true, home, "linux")).toBe(
      join(home, ".local", "share", "overseer", "overseer.sqlite"),
    );
    await expect(
      overseerLedgerPath(
        { OVERSEER_PROJECT_DIR: blocked, OVERSEER_DATABASE: join(home, "explicit.sqlite") },
        false,
        home,
      ),
    ).rejects.toThrow();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
