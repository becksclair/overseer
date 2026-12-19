import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  REMOTE_LINUX_REPO_EXPAND_SNIPPET,
  parseRemoteLinuxOut,
  readApkSigner,
} from "./publish-release";

function expandRemoteRepoInBash(repo: string, home = "/home/tester"): string {
  return Bun.spawnSync({
    cmd: [
      "bash",
      "-c",
      `repo="$1"; ${REMOTE_LINUX_REPO_EXPAND_SNIPPET}; printf '%s' "$repo"`,
      "--",
      repo,
    ],
    env: { ...process.env, HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  }).stdout.toString();
}

test("expands ~/ repo paths in bash without mangling literal tilde", () => {
  expect(expandRemoteRepoInBash("~/projects/overseer")).toBe("/home/tester/projects/overseer");
  expect(expandRemoteRepoInBash("/srv/overseer")).toBe("/srv/overseer");
});

test("parses only anchored remote Linux output paths from sentinel output", () => {
  expect(
    parseRemoteLinuxOut(
      ["Welcome banner noise", "OVERSEER_LINUX_OUT=/tmp/overseer-linux-release-Ab12Cd/out"].join(
        "\n",
      ),
    ),
  ).toBe("/tmp/overseer-linux-release-Ab12Cd/out");

  for (const bad of [
    "",
    "OVERSEER_LINUX_OUT=/tmp/overseer-linux-release-Ab12Cd/out; rm -rf /",
    "OVERSEER_LINUX_OUT=/tmp/../etc/overseer-linux-release-Ab12Cd/out",
    "OVERSEER_LINUX_OUT=relative/overseer-linux-release-Ab12Cd/out",
    "OVERSEER_LINUX_OUT=/tmp/other/out",
  ]) {
    expect(() => parseRemoteLinuxOut(bad)).toThrow();
  }
});

test("reads the APK signing identity from both installed Android SDK output formats", () => {
  const digest = "a".repeat(64);
  const other = "b".repeat(64);
  const certificate = (label: string, value = digest) =>
    label + " certificate SHA-256 digest: " + value;
  expect(readApkSigner(certificate("Signer #1"))).toBe(digest);
  expect(readApkSigner([certificate("V2 Signer:"), certificate("V3 Signer:")].join("\n"))).toBe(
    digest,
  );
  expect(() =>
    readApkSigner([certificate("Signer #1"), certificate("Signer #2", other)].join("\n")),
  ).toThrow();
  expect(() => readApkSigner("")).toThrow();
});

const commit = "b".repeat(40);
const script = join(import.meta.dir, "release-channel.py");

test("publishes verified pairs atomically, resumes immutable releases and refuses stale releases", async () => {
  const root = await mkdtemp(join(tmpdir(), "overseer-release-"));
  const channel = (command: string, tag: string, ...args: string[]) =>
    Bun.spawnSync({
      cmd: ["python3", script, command, root, tag, commit, "arm64", ...args],
      stdout: "pipe",
      stderr: "pipe",
    });
  const stage = async (tag: string, androidSigner = "test signer") => {
    const directory = channel("stage", tag).stdout.toString().trim();
    const version = tag.slice(1);
    const names = [
      `Overseer-${version}-mac-arm64.zip`,
      `Overseer-${version}.apk`,
      "android.json",
      "mac-arm64.json",
    ];
    const files: Record<string, string> = {};
    for (const name of names) {
      const bytes = name + version;
      await Bun.write(join(directory, name), bytes);
      files[name] = createHash("sha256").update(bytes).digest("hex");
    }
    await Bun.write(
      join(directory, "release.json"),
      JSON.stringify({
        tag,
        commit,
        arch: "arm64",
        androidSigner,
        macRequirement: "test requirement",
        files,
      }),
    );
    return directory;
  };
  const previous = "v0.1.9";
  const next = "v0.1.10";
  const stable = join(root, "stable");
  try {
    expect(channel("inspect", previous).stdout.toString().trim()).toBe("null");
    expect(channel("register", previous, await stage(previous)).exitCode).toBe(0);
    expect(channel("activate", previous).exitCode).toBe(0);
    const corrupt = await stage(next);
    await Bun.write(join(corrupt, "android.json"), "partial transfer");
    expect(channel("register", next, corrupt).stderr.toString()).toContain("checksum mismatch");
    expect(await readlink(stable)).toBe("releases/" + previous);
    const wrongKey = await stage(next, "other signer");
    expect(channel("register", next, wrongKey).stderr.toString()).toContain(
      "androidSigner differs",
    );
    expect(channel("register", next, await stage(next)).exitCode).toBe(0);
    expect(await readlink(stable)).toBe("releases/" + previous);
    expect(channel("inspect", next).exitCode).toBe(0);
    expect(channel("activate", next).exitCode).toBe(0);
    expect(channel("activate", next).exitCode).toBe(0);
    expect(channel("activate", previous).stderr.toString()).toContain("older than stable");
    expect(await readlink(stable)).toBe("releases/" + next);
    const collision = Bun.spawnSync([
      "python3",
      script,
      "inspect",
      root,
      next,
      "a".repeat(40),
      "arm64",
    ]);
    expect(collision.stderr.toString()).toContain("different release inputs");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("upgrades a Mac+Android release channel to include Linux x64 and enforces linuxArch thereafter", async () => {
  const root = await mkdtemp(join(tmpdir(), "overseer-release-linux-"));
  const channel = (command: string, tag: string, ...args: string[]) =>
    Bun.spawnSync({
      cmd: ["python3", script, command, root, tag, commit, "arm64", ...args],
      stdout: "pipe",
      stderr: "pipe",
    });
  const stage = async (tag: string, linuxArch?: string) => {
    const directory = channel("stage", tag).stdout.toString().trim();
    const version = tag.slice(1);
    const names = [
      `Overseer-${version}-mac-arm64.zip`,
      `Overseer-${version}.apk`,
      "android.json",
      "mac-arm64.json",
      ...(linuxArch
        ? [`Overseer-${version}-linux-${linuxArch}.tar.gz`, `linux-${linuxArch}.json`]
        : []),
    ];
    const files: Record<string, string> = {};
    for (const name of names) {
      const bytes = name + version;
      await Bun.write(join(directory, name), bytes);
      files[name] = createHash("sha256").update(bytes).digest("hex");
    }
    await Bun.write(
      join(directory, "release.json"),
      JSON.stringify({
        tag,
        commit,
        arch: "arm64",
        ...(linuxArch ? { linuxArch } : {}),
        androidSigner: "test signer",
        macRequirement: "test requirement",
        files,
      }),
    );
    return directory;
  };
  try {
    expect(channel("register", "v10.21.1", await stage("v10.21.1")).exitCode).toBe(0);
    expect(channel("activate", "v10.21.1").exitCode).toBe(0);

    // Adding Linux x64 onto an existing Mac+Android stable channel succeeds.
    expect(channel("register", "v10.22.0", await stage("v10.22.0", "x64")).exitCode).toBe(0);
    expect(channel("activate", "v10.22.0").exitCode).toBe(0);
    expect(await readlink(join(root, "stable"))).toBe("releases/v10.22.0");

    // Once Linux x64 is published, dropping it in a later release is refused.
    const droppedLinux = await stage("v10.22.1");
    expect(channel("register", "v10.22.1", droppedLinux).stderr.toString()).toContain(
      "linuxArch differs",
    );

    // Unsupported linuxArch values are rejected.
    const badArch = await stage("v10.22.2", "riscv64");
    expect(channel("register", "v10.22.2", badArch).stderr.toString()).toContain(
      "unsupported linuxArch",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
