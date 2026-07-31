import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, readlink, rm, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

export function desktopCodingAcceptancePrompt(): string {
  return [
    "Ask the operator to change the desktop coding acceptance target from before to after.",
    "It must use one shell action, run only its targeted test, and ask me for approval.",
    "Then report the changed artifact and test result.",
  ].join(" ");
}

async function snapshotTree(root: string, excluded: string): Promise<string[]> {
  const rows: string[] = [];
  const visit = async (directory: string) => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries.toSorted((left, right) => left.name.localeCompare(right.name))) {
      const path = join(directory, entry.name);
      if (path === excluded) continue;
      const name = relative(root, path);
      if (entry.isDirectory()) {
        rows.push(`directory:${name}`);
        await visit(path);
      } else if (entry.isFile()) {
        const digest = createHash("sha256")
          .update(await readFile(path))
          .digest("hex");
        rows.push(`file:${name}:${digest}`);
      } else if (entry.isSymbolicLink()) {
        rows.push(`symlink:${name}:${await readlink(path)}`);
      } else {
        rows.push(`other:${name}:${(await stat(path)).mode}`);
      }
    }
  };
  await visit(root);
  return rows;
}

export async function prepareDesktopCodingAcceptance(repositoryRoot: string) {
  const overseerDirectory = join(repositoryRoot, ".overseer");
  const directory = join(
    overseerDirectory,
    `coding-acceptance-${process.pid}-${crypto.randomUUID()}`,
  );
  const target = join(directory, "acceptance-target.ts");
  const test = join(directory, "acceptance-target.test.ts");
  const siblingBaseline = await snapshotTree(overseerDirectory, directory);

  return {
    directory,
    target,
    test,
    prompt: desktopCodingAcceptancePrompt(),
    operatorInstruction: [
      "Complete exactly this bounded coding task.",
      `Make exactly one tool call: use bash to replace the exact string "before" with "after" in ${target} and then run bun test ${test} in that same call.`,
      "Do not inspect the repository and do not call any tool before or after that one combined action.",
      "Do not touch any other file and do not claim success unless that targeted test exits successfully.",
      "After the tool returns, answer exactly: Changed acceptance-target.ts; bun test acceptance-target.test.ts passed.",
    ].join(" "),
    session: {
      title: "Overseer desktop coding voice acceptance",
      purpose: "overseer-disposable-desktop-coding-acceptance",
    },
    async create() {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(target, 'export const acceptanceValue = "before";\n', {
        mode: 0o600,
      });
      await writeFile(
        test,
        [
          'import { expect, test } from "bun:test";',
          'import { acceptanceValue } from "./acceptance-target.ts";',
          "",
          'test("bounded desktop coding acceptance", () => {',
          '  expect(acceptanceValue).toBe("after");',
          "});",
          "",
        ].join("\n"),
        { mode: 0o600 },
      );
    },
    async verify(worktreeUnchanged: boolean) {
      return {
        targetedTestPassed:
          spawnSync("bun", ["test", test], {
            cwd: repositoryRoot,
            stdio: "ignore",
          }).status === 0,
        fixtureFiles: (await readdir(directory)).toSorted(),
        worktreeUnchanged,
        siblingStateUnchanged:
          JSON.stringify(await snapshotTree(overseerDirectory, directory)) ===
          JSON.stringify(siblingBaseline),
      };
    },
    async cleanup() {
      await rm(directory, { recursive: true, force: true });
    },
  };
}
