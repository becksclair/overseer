import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  EWC_NATIVE_NAME,
  EWC_PREBUILT_REPO,
  EWC_PREBUILT_TAG,
  ensureLinuxClickthroughArtifact,
  pinnedLinuxClickthroughCachePath,
  resolveLinuxClickthroughArtifact,
} from "./build-desktop.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("linux clickthrough artifact resolution and prebuilt download fallback", () => {
  test("prefers local search paths in order before falling back to verified pinned cache", async () => {
    const root = await makeTempDir("overseer-ewc-order-");
    const homeDir = join(root, "home");
    const projectRootDir = join(root, "workspace", "overseer");
    const siblingPath = join(
      root,
      "workspace",
      "electron-wayland-clickthrough",
      "packages",
      "linux-x64-gnu",
      EWC_NATIVE_NAME,
    );
    const localLibPath = join(
      homeDir,
      ".local",
      "lib",
      "electron-wayland-clickthrough",
      EWC_NATIVE_NAME,
    );
    const projectsPath = join(
      homeDir,
      "projects",
      "electron-wayland-clickthrough",
      "packages",
      "linux-x64-gnu",
      EWC_NATIVE_NAME,
    );
    const envPath = join(root, "explicit.node");
    const cachePath = pinnedLinuxClickthroughCachePath(homeDir);
    const validBytes = Buffer.from("verified-v0.2.0-binary");
    const expectedSha256 = createHash("sha256").update(validBytes).digest("hex");

    await mkdir(dirname(cachePath), { recursive: true });
    await writeFile(cachePath, validBytes);
    expect(
      resolveLinuxClickthroughArtifact({
        platform: "linux",
        arch: "x64",
        env: {},
        homeDir,
        projectRootDir,
        expectedSha256,
      }),
    ).toBe(cachePath);

    await mkdir(dirname(projectsPath), { recursive: true });
    await writeFile(projectsPath, "projects-binary");
    expect(
      resolveLinuxClickthroughArtifact({
        platform: "linux",
        arch: "x64",
        env: {},
        homeDir,
        projectRootDir,
        expectedSha256,
      }),
    ).toBe(projectsPath);

    await mkdir(dirname(localLibPath), { recursive: true });
    await writeFile(localLibPath, "local-lib-binary");
    expect(
      resolveLinuxClickthroughArtifact({
        platform: "linux",
        arch: "x64",
        env: {},
        homeDir,
        projectRootDir,
        expectedSha256,
      }),
    ).toBe(localLibPath);

    await mkdir(dirname(siblingPath), { recursive: true });
    await writeFile(siblingPath, "sibling-binary");
    expect(
      resolveLinuxClickthroughArtifact({
        platform: "linux",
        arch: "x64",
        env: {},
        homeDir,
        projectRootDir,
        expectedSha256,
      }),
    ).toBe(siblingPath);

    await writeFile(envPath, "env-binary");
    expect(
      resolveLinuxClickthroughArtifact({
        platform: "linux",
        arch: "x64",
        env: { EWC_NATIVE_PATH: envPath },
        homeDir,
        projectRootDir,
        expectedSha256,
      }),
    ).toBe(envPath);
  });

  test("rejects pinned cache when SHA-256 does not match", async () => {
    const root = await makeTempDir("overseer-ewc-bad-cache-");
    const homeDir = join(root, "home");
    const projectRootDir = join(root, "workspace", "overseer");
    const cachePath = pinnedLinuxClickthroughCachePath(homeDir);
    await mkdir(dirname(cachePath), { recursive: true });
    await writeFile(cachePath, "corrupted-bytes");

    expect(
      resolveLinuxClickthroughArtifact({
        platform: "linux",
        arch: "x64",
        env: {},
        homeDir,
        projectRootDir,
        expectedSha256: "a".repeat(64),
      }),
    ).toBeUndefined();
  });

  test("downloads pinned v0.2.0 asset via gh, verifies SHA-256, caches atomically with 0755, and cleans temp dir", async () => {
    const root = await makeTempDir("overseer-ewc-download-ok-");
    const homeDir = join(root, "home");
    const projectRootDir = join(root, "workspace", "overseer");
    const payload = Buffer.from("fake-elf-node-addon-v0.2.0");
    const expectedSha256 = createHash("sha256").update(payload).digest("hex");
    const seenCommands: string[][] = [];

    const resolved = await ensureLinuxClickthroughArtifact({
      platform: "linux",
      arch: "x64",
      env: {},
      homeDir,
      projectRootDir,
      expectedSha256,
      findGh: () => "/usr/bin/gh",
      runGhDownload: async (command) => {
        seenCommands.push(command);
        const dirIndex = command.indexOf("--dir");
        expect(dirIndex).toBeGreaterThan(-1);
        const targetDir = command[dirIndex + 1]!;
        await writeFile(join(targetDir, EWC_NATIVE_NAME), payload);
        return true;
      },
    });

    const expectedCache = pinnedLinuxClickthroughCachePath(homeDir);
    expect(resolved).toBe(expectedCache);
    expect(seenCommands).toHaveLength(1);
    expect(seenCommands[0]!.slice(0, 8)).toEqual([
      "/usr/bin/gh",
      "release",
      "download",
      EWC_PREBUILT_TAG,
      "--repo",
      EWC_PREBUILT_REPO,
      "--pattern",
      EWC_NATIVE_NAME,
    ]);
    expect(await readFile(expectedCache)).toEqual(payload);
    expect((await stat(expectedCache)).mode & 0o777).toBe(0o755);
    expect(await readdir(dirname(expectedCache))).toEqual([EWC_NATIVE_NAME]);
  });

  test("discards downloaded binary on SHA-256 mismatch and leaves cache untouched", async () => {
    const root = await makeTempDir("overseer-ewc-download-bad-sha-");
    const homeDir = join(root, "home");
    const projectRootDir = join(root, "workspace", "overseer");

    const resolved = await ensureLinuxClickthroughArtifact({
      platform: "linux",
      arch: "x64",
      env: {},
      homeDir,
      projectRootDir,
      expectedSha256: "b".repeat(64),
      findGh: () => "/usr/bin/gh",
      runGhDownload: async (command) => {
        const targetDir = command[command.indexOf("--dir") + 1]!;
        await writeFile(join(targetDir, EWC_NATIVE_NAME), "tampered-payload");
        return true;
      },
    });

    expect(resolved).toBeUndefined();
    const cacheDir = dirname(pinnedLinuxClickthroughCachePath(homeDir));
    expect(await readdir(cacheDir)).toEqual([]);
  });

  test("skips prebuilt download when disabled, gh is absent, download fails, or platform is not linux x64", async () => {
    const root = await makeTempDir("overseer-ewc-download-skip-");
    const homeDir = join(root, "home");
    const projectRootDir = join(root, "workspace", "overseer");
    let downloadCalls = 0;

    expect(
      await ensureLinuxClickthroughArtifact({
        platform: "linux",
        arch: "x64",
        env: { EWC_PREBUILT_DOWNLOAD: "0" },
        homeDir,
        projectRootDir,
        findGh: () => "/usr/bin/gh",
        runGhDownload: async () => {
          downloadCalls += 1;
          return true;
        },
      }),
    ).toBeUndefined();

    expect(
      await ensureLinuxClickthroughArtifact({
        platform: "linux",
        arch: "x64",
        env: {},
        homeDir,
        projectRootDir,
        findGh: () => null,
        runGhDownload: async () => {
          downloadCalls += 1;
          return true;
        },
      }),
    ).toBeUndefined();

    expect(
      await ensureLinuxClickthroughArtifact({
        platform: "darwin",
        arch: "x64",
        env: {},
        homeDir,
        projectRootDir,
        findGh: () => "/usr/bin/gh",
        runGhDownload: async () => {
          downloadCalls += 1;
          return true;
        },
      }),
    ).toBeUndefined();

    expect(
      await ensureLinuxClickthroughArtifact({
        platform: "linux",
        arch: "arm64",
        env: {},
        homeDir,
        projectRootDir,
        findGh: () => "/usr/bin/gh",
        runGhDownload: async () => {
          downloadCalls += 1;
          return true;
        },
      }),
    ).toBeUndefined();
    expect(downloadCalls).toBe(0);

    // Failed gh command cleans up temp dir and returns undefined cleanly.
    expect(
      await ensureLinuxClickthroughArtifact({
        platform: "linux",
        arch: "x64",
        env: {},
        homeDir,
        projectRootDir,
        findGh: () => "/usr/bin/gh",
        runGhDownload: async () => false,
      }),
    ).toBeUndefined();
    expect(await readdir(dirname(pinnedLinuxClickthroughCachePath(homeDir)))).toEqual([]);
  });
});
