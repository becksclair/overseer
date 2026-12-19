import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  installLinuxApp,
  renderLinuxDesktopEntry,
  verifyArchivedLinuxHelper,
} from "./build-linux-app.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test("verifyArchivedLinuxHelper removes unverified archive when startup smoke fails", async () => {
  const dir = await makeTempDir("overseer-verify-linux-");
  const archive = join(dir, "Overseer-10.22.0-linux-x64.tar.gz.unverified");
  await writeFile(archive, "fake-tar");

  await expect(
    verifyArchivedLinuxHelper(
      archive,
      async () => {
        throw new Error("boom");
      },
      () => {},
    ),
  ).rejects.toThrow("failed its startup check");
  expect(await Bun.file(archive).exists()).toBe(false);
});

test("installLinuxApp installs app dir atomically with launcher symlink, icon, and desktop entry", async () => {
  const home = await makeTempDir("overseer-linux-install-home-");
  const sourceV1 = join(home, "src-v1/Overseer");
  const sourceV2 = join(home, "src-v2/Overseer");
  for (const [dir, marker] of [
    [sourceV1, "v1"],
    [sourceV2, "v2"],
  ] as const) {
    await mkdir(join(dir, "Helpers"), { recursive: true });
    await writeFile(join(dir, "overseer"), marker, { mode: 0o755 });
    await writeFile(join(dir, "overseer.png"), "png-bytes");
  }

  const first = await installLinuxApp(sourceV1, undefined, home);
  expect(await readFile(join(first.installDir, "overseer"), "utf8")).toBe("v1");
  expect(await readlink(first.binLink)).toBe(join(first.installDir, "overseer"));
  expect(await readFile(first.desktopEntry, "utf8")).toBe(renderLinuxDesktopEntry(first.binLink));
  expect(await readFile(first.desktopEntry, "utf8")).toContain(
    "StartupWMClass=com.heliasar.overseer",
  );

  const second = await installLinuxApp(sourceV2, undefined, home);
  expect(await readFile(join(second.installDir, "overseer"), "utf8")).toBe("v2");

  // Installing over a dangling symlink target succeeds instead of tripping existsSync().
  const danglingTarget = join(home, "custom-install/overseer");
  await mkdir(join(home, "custom-install"), { recursive: true });
  await symlink(join(home, "missing-target"), danglingTarget);
  const third = await installLinuxApp(sourceV2, danglingTarget, home);
  expect(await readFile(join(third.installDir, "overseer"), "utf8")).toBe("v2");
});

test("renderLinuxDesktopEntry quotes special characters and rejects newlines", () => {
  const quoted = renderLinuxDesktopEntry("/home/user name/overseer 100%/$bin");
  expect(quoted).toContain('Exec="/home/user name/overseer 100%%/\\$bin" %U');
  expect(() => renderLinuxDesktopEntry("/home/bex/overseer\nExec=evil")).toThrow();
});
