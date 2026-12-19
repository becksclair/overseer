import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isNewerSemver,
  parseLinuxUpdateFeed,
  parseSemverTuple,
  resolveWritableLinuxInstallRoot,
  stageLinuxUpdate,
  swapLinuxInstallDirectory,
  validateLinuxTarListing,
} from "./linux-release-updater.ts";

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

describe("linux-release-updater", () => {
  test("compares strict semantic versions without downgrades", () => {
    expect(parseSemverTuple("10.22.0")).toEqual([10, 22, 0]);
    expect(parseSemverTuple("v10.22.0")).toBeUndefined();
    expect(parseSemverTuple("10.22.0-beta.1")).toBeUndefined();
    expect(isNewerSemver("10.22.0", "10.21.1")).toBe(true);
    expect(isNewerSemver("11.0.0", "10.99.99")).toBe(true);
    expect(isNewerSemver("10.22.0", "10.22.0")).toBe(false);
    expect(isNewerSemver("10.21.9", "10.22.0")).toBe(false);
  });

  test("validates Linux update feed payloads against the configured HTTPS origin", () => {
    const origin = "https://vesper.example.ts.net/overseer/updates";
    const sha256 = "a".repeat(64);
    const valid = parseLinuxUpdateFeed(
      {
        version: "10.22.0",
        name: "Overseer 10.22.0",
        url: `${origin}/releases/v10.22.0/Overseer-10.22.0-linux-x64.tar.gz`,
        sha256,
        size: 1024,
      },
      origin,
    );
    expect(valid).toEqual({
      version: "10.22.0",
      name: "Overseer 10.22.0",
      url: `${origin}/releases/v10.22.0/Overseer-10.22.0-linux-x64.tar.gz`,
      sha256,
      size: 1024,
    });

    for (const bad of [
      null,
      {
        version: "10.22.0",
        url: "http://vesper.example.ts.net/overseer/updates/releases/v10.22.0/Overseer.tar.gz",
        sha256,
        size: 100,
      },
      {
        version: "10.22.0",
        url: "https://evil.example.test/overseer/updates/releases/v10.22.0/Overseer.tar.gz",
        sha256,
        size: 100,
      },
      {
        version: "10.22.0",
        url: `${origin}/releases/v10.21.0/Overseer-10.21.0-linux-x64.tar.gz`,
        sha256,
        size: 100,
      },
      {
        version: "10.22.0",
        url: `${origin}/releases/v10.22.0/Overseer.tar.gz?token=1`,
        sha256,
        size: 100,
      },
      {
        version: "10.22.0",
        url: `${origin}/releases/v10.22.0/Overseer.zip`,
        sha256,
        size: 100,
      },
      {
        version: "10.22.0",
        url: `${origin}/releases/v10.22.0/Overseer.tar.gz`,
        sha256: "short",
        size: 100,
      },
      {
        version: "10.22.0",
        url: `${origin}/releases/v10.22.0/Overseer-10.22.0-linux-x64.tar.gz`,
        sha256,
        size: 0,
      },
      {
        version: "10.22.0",
        url: `${origin}/releases/v10.22.0/Overseer-10.22.0-linux-arm64.tar.gz`,
        sha256,
        size: 100,
      },
      {
        version: "10.22.0",
        url: `https://user:pass@vesper.example.ts.net/overseer/updates/releases/v10.22.0/Overseer-10.22.0-linux-x64.tar.gz`,
        sha256,
        size: 100,
      },
    ]) {
      expect(() => parseLinuxUpdateFeed(bad, origin, "x64")).toThrow();
    }
    expect(() =>
      parseLinuxUpdateFeed(
        {
          version: "10.22.0",
          url: `${origin}/releases/v10.22.0/Overseer-10.22.0-linux-x64.tar.gz`,
          sha256,
          size: 100,
        },
        "https://user:pass@vesper.example.ts.net/overseer/updates",
        "x64",
      ),
    ).toThrow();
  });

  test("rejects unsafe tar entries while permitting valid Overseer bundles", () => {
    expect(() =>
      validateLinuxTarListing(
        [
          "drwxr-xr-x 0/0 0 2026-12-19 13:00 Overseer/",
          "-rwxr-xr-x 1000/1000 12 2026-12-19 13:00 Overseer/overseer",
          "lrwxrwxrwx 1000/1000 0 2026-12-19 13:00 Overseer/libfoo.so -> libfoo.so.1",
        ].join("\n"),
      ),
    ).not.toThrow();

    for (const listing of [
      "",
      "-rw-r--r-- 0/0 1 2026-12-19 13:00 /etc/passwd",
      "-rw-r--r-- 0/0 1 2026-12-19 13:00 Overseer/../escape",
      "-rw-r--r-- 0/0 1 2026-12-19 13:00 OtherDir/overseer",
      "hrwxr-xr-x 0/0 0 2026-12-19 13:00 Overseer/hard link to /etc/passwd",
      "-rwsr-xr-x 0/0 10 2026-12-19 13:00 Overseer/chrome-sandbox",
      "-rwxr-Sr-x 0/0 10 2026-12-19 13:00 Overseer/setgid-bin",
      "lrwxrwxrwx 0/0 0 2026-12-19 13:00 Overseer/bad -> /etc/passwd",
      "lrwxrwxrwx 0/0 0 2026-12-19 13:00 Overseer/escape -> ../../outside",
      "lrwxrwxrwx 0/0 0 2026-12-19 13:00 Overseer/tricky -> middle -> /etc/passwd",
      "-rw-r--r-- bex/bex 1 2026-12-19 13:00 Overseer/non-numeric-owner",
      "-rw-r--r-- 0/0 1 2026-12-19 13:00  Overseer/leading-space",
      "-rw-r--r-- 0/0 1 2026-12-19 13:00 Overseer/escaped\\nname",
      [
        "lrwxrwxrwx 0/0 0 2026-12-19 13:00 Overseer/sub -> ..",
        "-rw-r--r-- 0/0 1 2026-12-19 13:00 Overseer/sub/outside",
      ].join("\n"),
    ]) {
      expect(() => validateLinuxTarListing(listing)).toThrow();
    }
  });

  test("stages a verified Linux tarball, rejects checksum mismatch, and swaps install dirs atomically", async () => {
    const root = await makeTempDir("overseer-linux-updater-");
    const installRoot = join(root, "overseer");
    await mkdir(join(installRoot, "resources/app"), { recursive: true });
    await mkdir(join(installRoot, "Helpers"), { recursive: true });
    await writeFile(join(installRoot, "overseer"), "old-version", { mode: 0o755 });
    await writeFile(join(installRoot, "resources/app/package.json"), "{}");
    await writeFile(join(installRoot, "Helpers/overseerd"), "old-daemon", { mode: 0o755 });
    expect(await resolveWritableLinuxInstallRoot(join(installRoot, "overseer"))).toBe(installRoot);
    await writeFile(join(installRoot, "electron"), "dev-binary", { mode: 0o755 });
    expect(await resolveWritableLinuxInstallRoot(join(installRoot, "electron"))).toBeUndefined();

    const src = await makeTempDir("overseer-linux-tar-src-");
    const app = join(src, "Overseer");
    await mkdir(join(app, "Helpers"), { recursive: true });
    await mkdir(join(app, "Resources/overseerd"), { recursive: true });
    await mkdir(join(app, "resources/app"), { recursive: true });
    await writeFile(join(app, "overseer"), "new-version", { mode: 0o755 });
    await writeFile(join(app, "Helpers/overseerd"), "new-daemon", { mode: 0o755 });
    await writeFile(join(app, "resources/app/package.json"), '{"version":"10.22.0"}');
    await chmod(join(app, "overseer"), 0o755);
    await chmod(join(app, "Helpers/overseerd"), 0o755);

    const archivePath = join(src, "Overseer-10.22.0-linux-x64.tar.gz");
    const tar = Bun.spawnSync(["tar", "-czf", archivePath, "-C", src, "Overseer"]);
    expect(tar.exitCode).toBe(0);
    const bytes = await readFile(archivePath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const origin = "https://vesper.example.ts.net/overseer/updates";
    const feed = parseLinuxUpdateFeed(
      {
        version: "10.22.0",
        name: "Overseer 10.22.0",
        url: `${origin}/releases/v10.22.0/Overseer-10.22.0-linux-x64.tar.gz`,
        sha256,
        size: bytes.byteLength,
      },
      origin,
      "x64",
    );

    // Wrong digest must fail closed before extraction.
    await expect(
      stageLinuxUpdate({
        feed: { ...feed, sha256: "b".repeat(64) },
        installRoot,
        fetchImpl: (async () => new Response(bytes, { status: 200 })) as unknown as typeof fetch,
      }),
    ).rejects.toThrow("SHA-256");

    // Truncated or oversized download fails closed.
    await expect(
      stageLinuxUpdate({
        feed: { ...feed, size: bytes.byteLength - 1 },
        installRoot,
        fetchImpl: (async () => new Response(bytes, { status: 200 })) as unknown as typeof fetch,
      }),
    ).rejects.toThrow("exceeded advertised size");

    const staged = await stageLinuxUpdate({
      feed,
      installRoot,
      fetchImpl: (async () => new Response(bytes, { status: 200 })) as unknown as typeof fetch,
    });
    await swapLinuxInstallDirectory(installRoot, staged.stagedAppDir);
    await rm(staged.stageRoot, { recursive: true, force: true });

    expect(await readFile(join(installRoot, "overseer"), "utf8")).toBe("new-version");
    expect(await readFile(join(installRoot, "Helpers/overseerd"), "utf8")).toBe("new-daemon");

    // Active slow stream that keeps sending chunks past stall timeout succeeds.
    const third = Math.floor(bytes.byteLength / 3);
    const activeSlowFetch = (async () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(bytes.subarray(0, third));
            await Bun.sleep(45);
            controller.enqueue(bytes.subarray(third, third * 2));
            await Bun.sleep(45);
            controller.enqueue(bytes.subarray(third * 2));
            controller.close();
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    const slowStaged = await stageLinuxUpdate({
      feed,
      installRoot,
      fetchImpl: activeSlowFetch,
      downloadStallTimeoutMs: 75,
      downloadMaxDurationMs: 2_000,
    });
    await rm(slowStaged.stageRoot, { recursive: true, force: true });

    // Stalled stream that stops delivering chunks aborts at the stall timeout.
    const stalledFetch = (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.subarray(0, 16));
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await expect(
      stageLinuxUpdate({
        feed,
        installRoot,
        fetchImpl: stalledFetch,
        downloadStallTimeoutMs: 50,
        downloadMaxDurationMs: 2_000,
      }),
    ).rejects.toThrow();
  });
});
