import { afterEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { verifyArchivedHelper } from "./build-mac-app.ts";
import { builtHelper } from "./smoke-offline-startup.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const directory of roots.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function root() {
  const directory = await mkdtemp(join(tmpdir(), "overseer-artifact-gate-"));
  roots.push(directory);
  return directory;
}

/** A shell script laid out as an app's Contents/Helpers/overseerd. */
async function fakeHelper(at: string, body = "exit 1") {
  const helpers = join(at, "Overseer.app/Contents/Helpers");
  await mkdir(helpers, { recursive: true });
  const helper = join(helpers, "overseerd");
  await writeFile(helper, `#!/bin/sh\n${body}\n`);
  await chmod(helper, 0o755);
  return helper;
}

test("importing the smoke check and the Mac builder builds and starts nothing", async () => {
  const temporary = await root();
  const imported = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `await import(${JSON.stringify(join(import.meta.dir, "smoke-offline-startup.ts"))});
       await import(${JSON.stringify(join(import.meta.dir, "build-mac-app.ts"))});`,
    ],
    { env: { ...process.env, TMPDIR: temporary }, stdout: "pipe", stderr: "pipe", timeout: 20_000 },
  );
  expect(imported.stdout.toString()).toBe("");
  expect(imported.exitCode).toBe(0);
  expect(await readdir(temporary)).toEqual([]);
}, 30_000);

test("--helper takes only an executable overseerd in an app's Contents/Helpers", async () => {
  const directory = await root();
  const helper = await fakeHelper(directory);
  expect(await builtHelper(helper)).toBe(
    await Bun.$`realpath ${helper}`.text().then((t) => t.trim()),
  );
  const linked = join(directory, "linked-overseerd");
  await symlink(helper, linked);
  // A link resolves to the helper it names.
  expect(await builtHelper(linked)).toBe(await builtHelper(helper));

  // A relative path is resolved from the working directory.
  expect(await builtHelper(relative(process.cwd(), helper))).toBe(await builtHelper(helper));
  await expect(builtHelper(join(directory, "missing"))).rejects.toThrow("does not exist");
  await expect(builtHelper(join(directory, "Overseer.app/Contents/Helpers"))).rejects.toThrow(
    "built overseerd file",
  );
  const archive = join(directory, "Overseer-1.0.0-mac-arm64.zip");
  await writeFile(archive, "PK");
  await expect(builtHelper(archive)).rejects.toThrow("built overseerd file");
  await chmod(helper, 0o644);
  await expect(builtHelper(helper)).rejects.toThrow("executable");
  const loose = join(directory, "elsewhere/overseerd");
  await mkdir(join(directory, "elsewhere"));
  await writeFile(loose, "#!/bin/sh\n");
  await chmod(loose, 0o755);
  await expect(builtHelper(loose)).rejects.toThrow("Contents/Helpers");
  const outsideContents = join(directory, "Helpers/overseerd");
  await mkdir(join(directory, "Helpers"));
  await writeFile(outsideContents, "#!/bin/sh\n");
  await chmod(outsideContents, 0o755);
  await expect(builtHelper(outsideContents)).rejects.toThrow("Contents/Helpers");
});

test("a helper that cannot start fails the check and leaves no temporary directory", async () => {
  const directory = await root();
  const temporary = join(directory, "tmp");
  await mkdir(temporary);
  const helper = await fakeHelper(directory, "echo refusing >&2; exit 3");
  const checked = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `const { smoke } = await import(${JSON.stringify(join(import.meta.dir, "smoke-offline-startup.ts"))});
       await smoke("helper", [${JSON.stringify(helper)}]);`,
    ],
    { env: { ...process.env, TMPDIR: temporary }, stdout: "pipe", stderr: "pipe", timeout: 20_000 },
  );
  expect(checked.exitCode).not.toBe(0);
  expect(checked.stderr.toString()).toContain("overseerd exited with 3");
  expect(checked.stderr.toString()).toContain("refusing");
  expect(await readdir(temporary)).toEqual([]);
}, 30_000);

test("the build checks the helper extracted from its ZIP, and removes a ZIP that fails", async () => {
  const directory = await root();
  const archive = join(directory, "Overseer-1.0.0-mac-arm64.zip");
  const checked: string[][] = [];
  const extractInto: string[] = [];
  const extract = (from: string, into: string) => {
    expect(from).toBe(archive);
    extractInto.push(into);
    writeFileSync(join(into, "extracted"), "");
  };

  await writeFile(archive, "PK");
  await verifyArchivedHelper(
    archive,
    async (_mode, command) => {
      // The check runs on the extraction while it still exists.
      expect(existsSync(join(extractInto[0]!, "extracted"))).toBe(true);
      checked.push(command);
    },
    extract,
  );
  expect(checked).toEqual([[join(extractInto[0]!, "Overseer.app/Contents/Helpers/overseerd")]]);
  expect(existsSync(archive)).toBe(true);
  expect(existsSync(extractInto[0]!)).toBe(false);

  await expect(
    verifyArchivedHelper(
      archive,
      async () => {
        throw new Error("overseerd exited with 1");
      },
      extract,
    ),
  ).rejects.toThrow(`The archived overseerd failed its startup check; removed ${archive}`);
  expect(existsSync(archive)).toBe(false);
  expect(existsSync(extractInto[1]!)).toBe(false);

  // An archive that cannot be extracted fails the same way.
  await writeFile(archive, "PK");
  await expect(
    verifyArchivedHelper(
      archive,
      async () => {},
      (_from, into) => {
        extractInto.push(into);
        throw new Error("ditto failed");
      },
    ),
  ).rejects.toThrow("failed its startup check");
  expect(existsSync(archive)).toBe(false);
  expect(existsSync(extractInto[2]!)).toBe(false);
});
