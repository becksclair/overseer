import { expect, jest, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  formatLinuxReleaseSigningPayload,
  signLinuxReleasePayload,
} from "../apps/desktop/src/linux-release-signature.ts";
import { parseStableReleaseRecord } from "./ipad-updater";
import {
  LINUX_TEMP_DIR_SCRIPT,
  REMOTE_LINUX_REPO_EXPAND_SNIPPET,
  fetchReleaseFile,
  loadLinuxSigningKey,
  parseRemoteLinuxOut,
  readApkSigner,
  readFirebaseClient,
  requestIpadBuild,
  requireApkPushConfig,
  requireWatchApk,
  runWithBackgroundTask,
  triggerIpadUpdateAfterPublish,
  verifyPublishedReleaseOverHttps,
  type ReleaseRecord,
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

function prepareLinuxTempDir(TMPDIR: string) {
  return Bun.spawnSync({
    cmd: ["bash", "-c", `${LINUX_TEMP_DIR_SCRIPT}printf '%s' "$TMPDIR"`],
    env: { ...process.env, TMPDIR },
    stderr: "pipe",
  });
}

test("the builder validates TMPDIR before creating the Linux worktree", () => {
  const dir = prepareLinuxTempDir("/var/tmp///").stdout.toString();
  expect(dir).toBe("/var/tmp");
  expect(prepareLinuxTempDir("/tmp/.hidden").exitCode).toBe(1);
  expect(prepareLinuxTempDir("/tmp/../other").exitCode).toBe(1);
});

test("HTTPS verification aborts stalled requests and renews the deadline on progress", async () => {
  jest.useFakeTimers();
  try {
    const stalled = fetchReleaseFile(
      "https://example.invalid",
      false,
      (async (_, init) =>
        new Promise((_resolve, reject) => {
          const signal = init!.signal!;
          signal.addEventListener("abort", () => reject(signal.reason));
        })) as typeof fetch,
    );
    jest.advanceTimersByTime(60_000);
    await expect(stalled).rejects.toThrow("HTTPS verification stalled");

    const bytes = await fetchReleaseFile("https://example.invalid", true, (async (_, init) => {
      let count = 0;
      return new Response(
        new ReadableStream(
          {
            pull(controller) {
              jest.advanceTimersByTime(40_000);
              init!.signal!.throwIfAborted();
              controller.enqueue(Uint8Array.of(++count));
              if (count === 3) controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
      );
    }) as typeof fetch);
    expect(bytes).toEqual(Buffer.from([1, 2, 3]));
  } finally {
    jest.useRealTimers();
  }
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

const dumpStrings = (names: string[]) =>
  ["app_name", ...names]
    .map((name) => `    resource 0x7f0f003a string/${name}\n      () "${name}-value"\n`)
    .join("");

test("refuses an APK that cannot register for notifications", () => {
  const names = ["google_app_id", "google_api_key", "gcm_defaultSenderId", "project_id"];

  requireApkPushConfig(dumpStrings(names), "project_id-value");
  for (const missing of names) {
    expect(() =>
      requireApkPushConfig(
        dumpStrings(names.filter((name) => name !== missing)),
        "project_id-value",
      ),
    ).toThrow("Firebase");
  }
  expect(() => requireApkPushConfig(dumpStrings(names), "another-project")).toThrow(
    "a different Firebase project",
  );
});

test("refuses an APK whose watch app does not belong to it", () => {
  const identity = "package: name='com.heliasar.overseer' versionCode='7' versionName='0.0.6'";
  const badging = `${identity} platformBuildVersionName='16'\nnative-code: 'arm64-v8a' 'armeabi-v7a'\n`;
  const phone = { identity, signer: "phone-key" };
  const watch = { badging, signer: "phone-key" };

  requireWatchApk(watch, phone);
  for (const [wrong, complaint] of [
    [{ ...watch, badging: badging.replace("versionCode='7'", "versionCode='6'") }, "version"],
    [{ ...watch, badging: badging.replace("overseer'", "overseer.dev'") }, "package"],
    [{ ...watch, signer: "debug-key" }, "another key"],
    [{ ...watch, badging: badging.replace(" 'armeabi-v7a'", "") }, "armeabi-v7a"],
  ] as const)
    expect(() => requireWatchApk(wrong, phone)).toThrow(complaint);
});

test("accepts only a Firebase file for the released app", async () => {
  const home = await mkdtemp(join(tmpdir(), "overseer-firebase-"));
  const write = (packageName: string) =>
    writeFile(
      join(home, "google-services.json"),
      JSON.stringify({
        project_info: { project_id: "example-project" },
        client: [{ client_info: { android_client_info: { package_name: packageName } } }],
      }),
    );
  try {
    await expect(readFirebaseClient("~/google-services.json", home)).rejects.toThrow("is missing");

    await write("com.heliasar.overseer");
    expect(await readFirebaseClient("~/google-services.json", home)).toEqual({
      path: join(home, "google-services.json"),
      projectId: "example-project",
    });

    await write("com.example.other");
    await expect(readFirebaseClient("~/google-services.json", home)).rejects.toThrow("is not for");

    const key = "synthetic-api-key-value";
    await writeFile(join(home, "google-services.json"), `{"current_key": ${key}}`);
    const error = await readFirebaseClient("~/google-services.json", home).catch(String);
    expect(error).toContain("is not readable JSON");
    expect(error).not.toContain(key);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const commit = "b".repeat(40);
const script = join(import.meta.dir, "release-channel.py");

type StagedRelease = {
  withoutMac?: boolean;
  macRequirement?: string;
  androidSigner?: string;
  linuxArch?: string;
  linuxSigner?: string;
  includeSigFile?: boolean;
  blocks?: boolean;
};

/** A release channel driven through the real script, and a way to stage one release into it. */
async function releaseChannel(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const run =
    (mac: string) =>
    (command: string, tag: string, ...args: string[]) =>
      Bun.spawnSync({
        cmd: ["python3", script, command, root, tag, commit, mac, ...args],
        stdout: "pipe",
        stderr: "pipe",
      });
  const channel = run("arm64");
  const stage = async (tag: string, options: StagedRelease = {}) => {
    const { linuxArch, linuxSigner, androidSigner = "test signer" } = options;
    const directory = channel("stage", tag).stdout.toString().trim();
    const version = tag.slice(1);
    const linuxArchive = `Overseer-${version}-linux-${linuxArch}.tar.gz`;
    const names = [
      ...(options.withoutMac ? [] : [`Overseer-${version}-mac-arm64.zip`, "mac-arm64.json"]),
      `Overseer-${version}.apk`,
      "android.json",
      ...(options.blocks ? [`Overseer-${version}.apk.blocks`] : []),
      ...(linuxArch ? [linuxArchive, `linux-${linuxArch}.json`] : []),
      ...(linuxArch && (options.includeSigFile ?? linuxSigner) ? [`${linuxArchive}.sig`] : []),
    ];
    const files: Record<string, string> = {};
    for (const name of names) {
      const bytes =
        options.blocks && name === "android.json"
          ? JSON.stringify({ blocksV1: hash(`Overseer-${version}.apk.blocks` + version) })
          : name + version;
      await Bun.write(join(directory, name), bytes);
      files[name] = hash(bytes);
    }
    await Bun.write(
      join(directory, "release.json"),
      JSON.stringify({
        tag,
        commit,
        arch: options.withoutMac ? undefined : "arm64",
        linuxArch,
        linuxSigner,
        androidSigner,
        macRequirement: options.withoutMac
          ? undefined
          : (options.macRequirement ?? "test requirement"),
        files,
      }),
    );
    return directory;
  };
  return { root, channel, stage, withoutMac: run("without-mac") };
}

test("the release channel verifies the Android block index before activation", async () => {
  const { root, channel, stage } = await releaseChannel("overseer-blocks-");
  const tag = "v1.0.0";
  try {
    const directory = await stage(tag, { blocks: true });
    expect(channel("register", tag, directory).exitCode).toBe(0);
    const index = join(root, "releases", tag, "Overseer-1.0.0.apk.blocks");
    const original = await readFile(index);
    await Bun.write(index, "partial");
    expect(channel("activate", tag).stderr.toString()).toContain("checksum mismatch");
    await Bun.write(index, original);
    expect(channel("activate", tag).exitCode).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("carries the original Mac feed through retries and rejects signer changes and stale Mac builds", async () => {
  const { root, channel, withoutMac, stage } = await releaseChannel("overseer-carry-mac-");
  const signed = { linuxArch: "x64", linuxSigner: "a".repeat(64) };
  const partial = { ...signed, withoutMac: true };
  const first = "v1.0.0";
  const stable = join(root, "stable");
  try {
    expect(withoutMac("inspect", first).stderr.toString()).toContain("needs a stable Mac");
    expect(channel("register", first, await stage(first, signed)).exitCode).toBe(0);
    expect(channel("activate", first).exitCode).toBe(0);
    expect(withoutMac("inspect", first).exitCode).not.toBe(0);
    const originalFeed = await readFile(join(stable, "mac-arm64.json"));
    for (const [key, value] of [
      ["androidSigner", "other"],
      ["linuxSigner", "d".repeat(64)],
    ] as const) {
      const wrong = await stage("v1.0.1", { ...partial, [key]: value });
      expect(withoutMac("register", "v1.0.1", wrong).stderr.toString()).toContain(`${key} differs`);
    }

    for (const tag of ["v1.0.1", "v1.0.2"]) {
      const registered = withoutMac("register", tag, await stage(tag, partial));
      expect(registered.exitCode).toBe(0);
      expect(channel("inspect", tag).exitCode).not.toBe(0);
      expect(withoutMac("inspect", tag).stdout).toEqual(registered.stdout);
      expect(withoutMac("activate", tag).exitCode).toBe(0);
      expect(withoutMac("activate", tag).exitCode).toBe(0);
      const record = await Bun.file(join(stable, "release.json")).json();
      expect(record).toMatchObject({
        tag,
        macTag: first,
        arch: "arm64",
        macRequirement: "test requirement",
      });
      expect(parseStableReleaseRecord(record)).toMatchObject({ tag, commit });
      expect(Object.keys(record.files).some((name) => name.endsWith(".zip"))).toBe(false);
      expect(await readFile(join(stable, "mac-arm64.json"))).toEqual(originalFeed);
    }

    const next = "v1.0.3";
    const stale = "v1.0.4";
    expect(withoutMac("register", stale, await stage(stale, partial)).exitCode).toBe(0);
    const wrongMac = await stage(next, { ...signed, macRequirement: "another signer" });
    expect(channel("register", next, wrongMac).stderr.toString()).toContain(
      "macRequirement differs",
    );
    expect(channel("register", next, await stage(next, signed)).exitCode).toBe(0);
    expect(channel("activate", next).exitCode).toBe(0);
    expect(withoutMac("activate", stale).stderr.toString()).toContain("current stable Mac");
    expect(await readlink(stable)).toBe("releases/" + next);
    await Bun.write(join(stable, "Overseer-1.0.3-mac-arm64.zip"), "damaged");
    const damaged = await stage("v1.0.5", partial);
    expect(withoutMac("register", "v1.0.5", damaged).stderr.toString()).toContain(
      "Mac release failed verification",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("publishes verified pairs atomically, resumes immutable releases and refuses stale releases", async () => {
  const { root, channel, stage } = await releaseChannel("overseer-release-");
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
    const wrongKey = await stage(next, { androidSigner: "other signer" });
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

test("keeps the two releases before stable and the one with its Mac build", async () => {
  const { root, channel, withoutMac, stage } = await releaseChannel("overseer-prune-");
  const signed = { linuxArch: "x64", linuxSigner: "a".repeat(64) };
  const releases = join(root, "releases");
  const kept = async () => (await readdir(releases)).toSorted();
  const release = async (tag: string, options = {}) => {
    const run = "withoutMac" in options ? withoutMac : channel;
    expect(run("register", tag, await stage(tag, { ...signed, ...options })).exitCode).toBe(0);
    expect(run("activate", tag).exitCode).toBe(0);
  };
  try {
    await release("v1.8.0");
    await release("v1.9.0");
    for (const tag of ["v1.9.1", "v1.9.2", "v1.10.0"]) await release(tag, { withoutMac: true });
    await mkdir(join(releases, "notes"));
    // Registered for later. Only what is older than stable can go.
    const next = await stage("v1.12.0", { ...signed, withoutMac: true });
    expect(withoutMac("register", "v1.12.0", next).exitCode).toBe(0);
    expect(await kept()).toEqual(["notes", "v1.10.0", "v1.12.0", "v1.9.0", "v1.9.1", "v1.9.2"]);

    await release("v1.11.0", { withoutMac: true });
    expect(await kept()).toEqual(["notes", "v1.10.0", "v1.11.0", "v1.12.0", "v1.9.0", "v1.9.2"]);

    // A new Mac build ends the need for the old one.
    await release("v1.13.0");
    expect(await kept()).toEqual(["notes", "v1.11.0", "v1.12.0", "v1.13.0"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("upgrades a Mac+Android release channel to include Linux x64 and enforces linuxArch thereafter", async () => {
  const { root, channel, stage } = await releaseChannel("overseer-release-linux-");
  try {
    expect(channel("register", "v10.21.1", await stage("v10.21.1")).exitCode).toBe(0);
    expect(channel("activate", "v10.21.1").exitCode).toBe(0);

    // Adding Linux x64 onto an existing Mac+Android stable channel succeeds.
    expect(
      channel("register", "v10.22.0", await stage("v10.22.0", { linuxArch: "x64" })).exitCode,
    ).toBe(0);
    expect(channel("activate", "v10.22.0").exitCode).toBe(0);
    expect(await readlink(join(root, "stable"))).toBe("releases/v10.22.0");

    // Once Linux x64 is published, dropping it in a later release is refused.
    const droppedLinux = await stage("v10.22.1");
    expect(channel("register", "v10.22.1", droppedLinux).stderr.toString()).toContain(
      "linuxArch differs",
    );

    // Unsupported linuxArch values are rejected.
    const badArch = await stage("v10.22.2", { linuxArch: "riscv64" });
    expect(channel("register", "v10.22.2", badArch).stderr.toString()).toContain(
      "unsupported linuxArch",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("upgrades an unsigned Linux channel to signed Ed25519 and forbids changing or dropping linuxSigner", async () => {
  const { root, channel, stage } = await releaseChannel("overseer-release-linux-signer-");
  const signerA = "a".repeat(64);
  const signerB = "b".repeat(64);
  try {
    // Existing unsigned Linux v10.22.0 channel.
    expect(
      channel("register", "v10.22.0", await stage("v10.22.0", { linuxArch: "x64" })).exitCode,
    ).toBe(0);
    expect(channel("activate", "v10.22.0").exitCode).toBe(0);

    // Invalid linuxSigner or missing .sig file is rejected.
    expect(
      channel(
        "register",
        "v10.24.0",
        await stage("v10.24.0", { linuxArch: "x64", linuxSigner: "short" }),
      ).stderr.toString(),
    ).toContain("invalid linuxSigner");
    expect(
      channel(
        "register",
        "v10.24.0",
        await stage("v10.24.0", { linuxArch: "x64", linuxSigner: signerA, includeSigFile: false }),
      ).stderr.toString(),
    ).toContain("incomplete release");
    expect(
      channel(
        "register",
        "v10.24.0",
        await stage("v10.24.0", { linuxSigner: signerA }),
      ).stderr.toString(),
    ).toContain("linuxSigner requires linuxArch");

    // Upgrading unsigned v10.22.0 -> signed v10.24.0 is allowed.
    expect(
      channel(
        "register",
        "v10.24.0",
        await stage("v10.24.0", { linuxArch: "x64", linuxSigner: signerA }),
      ).exitCode,
    ).toBe(0);
    expect(channel("activate", "v10.24.0").exitCode).toBe(0);
    expect(await readlink(join(root, "stable"))).toBe("releases/v10.24.0");

    // Subsequent signed release with same linuxSigner succeeds.
    expect(
      channel(
        "register",
        "v10.24.1",
        await stage("v10.24.1", { linuxArch: "x64", linuxSigner: signerA }),
      ).exitCode,
    ).toBe(0);
    expect(channel("activate", "v10.24.1").exitCode).toBe(0);

    // Changing linuxSigner is refused.
    expect(
      channel(
        "register",
        "v10.24.2",
        await stage("v10.24.2", { linuxArch: "x64", linuxSigner: signerB }),
      ).stderr.toString(),
    ).toContain("linuxSigner differs");

    // Downgrading back to unsigned (dropping linuxSigner) is refused.
    expect(
      channel(
        "register",
        "v10.24.2",
        await stage("v10.24.2", { linuxArch: "x64" }),
      ).stderr.toString(),
    ).toContain("linuxSigner differs");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loadLinuxSigningKey loads default and custom Ed25519 keys and rejects missing or non-Ed25519 keys", async () => {
  const home = await mkdtemp(join(tmpdir(), "overseer-linux-key-"));
  try {
    await expect(loadLinuxSigningKey(undefined, home)).rejects.toThrow("is missing");

    const defaultPath = join(home, ".config/overseer/releases/linux-signing.pem");
    await mkdir(join(home, ".config/overseer/releases"), { recursive: true });
    const ed = generateKeyPairSync("ed25519");
    const pem = ed.privateKey.export({ format: "pem", type: "pkcs8" }) as string;
    const expectedPub = (ed.publicKey.export({ format: "der", type: "spki" }) as Buffer).toString(
      "base64",
    );
    await writeFile(defaultPath, pem);

    const loadedDefault = await loadLinuxSigningKey(undefined, home);
    expect(loadedDefault.keyPath).toBe(defaultPath);
    expect(loadedDefault.publicKeyBase64).toBe(expectedPub);
    expect(loadedDefault.signer).toMatch(/^[0-9a-f]{64}$/);

    const loadedTilde = await loadLinuxSigningKey(
      "~/.config/overseer/releases/linux-signing.pem",
      home,
    );
    expect(loadedTilde.signer).toBe(loadedDefault.signer);

    const ecPath = join(home, "ec.pem");
    const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    await writeFile(ecPath, ec.privateKey.export({ format: "pem", type: "pkcs8" }) as string);
    await expect(loadLinuxSigningKey(ecPath, home)).rejects.toThrow("Ed25519");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("verifyPublishedReleaseOverHttps verifies detached .sig and linux feed signature over HTTPS", async () => {
  const ed = generateKeyPairSync("ed25519");
  const otherEd = generateKeyPairSync("ed25519");
  const pem = ed.privateKey.export({ format: "pem", type: "pkcs8" }) as string;
  const otherPem = otherEd.privateKey.export({ format: "pem", type: "pkcs8" }) as string;
  const baseUrl = "https://vesper.example.ts.net/overseer/updates";
  const tag = "v10.24.0";
  const version = "10.24.0";
  const archiveName = `Overseer-${version}-linux-x64.tar.gz`;
  const sigName = `${archiveName}.sig`;
  const feedName = "linux-x64.json";
  const archiveBytes = Buffer.from("fake-linux-tarball-bytes");
  const archiveSha = createHash("sha256").update(archiveBytes).digest("hex");

  const payload = formatLinuxReleaseSigningPayload({
    version,
    arch: "x64",
    filename: archiveName,
    size: archiveBytes.byteLength,
    sha256: archiveSha,
  });
  const signed = signLinuxReleasePayload(payload, pem);

  const makeArtifacts = (
    overrides: { sigBody?: string; feedObj?: Record<string, unknown> } = {},
  ) => {
    const feedObj = overrides.feedObj ?? {
      version,
      name: `Overseer ${version}`,
      url: `${baseUrl}/releases/${tag}/${archiveName}`,
      sha256: archiveSha,
      size: archiveBytes.byteLength,
      signature: signed.signature,
      signer: signed.signer,
    };
    const sigBody = overrides.sigBody ?? `${signed.signature}\n`;
    const bodyMap: Record<string, Buffer> = {
      [archiveName]: archiveBytes,
      [sigName]: Buffer.from(sigBody, "utf8"),
      [feedName]: Buffer.from(`${JSON.stringify(feedObj)}\n`, "utf8"),
    };
    const files: Record<string, string> = {};
    for (const [name, buf] of Object.entries(bodyMap)) {
      files[name] = createHash("sha256").update(buf).digest("hex");
    }
    const record: ReleaseRecord = {
      tag,
      commit,
      arch: "arm64",
      linuxArch: "x64",
      linuxSigner: signed.signer,
      macRequirement: "designated => test",
      androidSigner: "a".repeat(64),
      files,
    };
    const served = (url: string | URL) =>
      bodyMap[String(url).slice(`${baseUrl}/releases/${tag}/`.length)];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const buf = served(url);
      if (!buf) return new Response("missing", { status: 404 });
      return new Response(init?.method === "HEAD" ? null : new Uint8Array(buf), {
        headers: { "content-length": String(buf.byteLength) },
      });
    }) as unknown as typeof fetch;
    const digestServed = async (url: string) => {
      const buf = served(url)!;
      return { sha256: createHash("sha256").update(buf).digest("hex"), size: buf.byteLength };
    };
    return { record, fetchImpl, digestServed };
  };

  const valid = makeArtifacts();
  await verifyPublishedReleaseOverHttps({
    baseUrl,
    tag,
    record: valid.record,
    expectedLinuxPublicKeyBase64: signed.publicKeyBase64,
    fetchImpl: valid.fetchImpl,
    digestServed: valid.digestServed,
  });

  // Served archives must match both the recorded digest and the size other hosts see.
  for (const served of [
    { sha256: "0".repeat(64), size: archiveBytes.byteLength },
    { sha256: archiveSha, size: archiveBytes.byteLength + 1 },
  ]) {
    await expect(
      verifyPublishedReleaseOverHttps({
        baseUrl,
        tag,
        record: valid.record,
        expectedLinuxPublicKeyBase64: signed.publicKeyBase64,
        fetchImpl: valid.fetchImpl,
        digestServed: async () => served,
      }),
    ).rejects.toThrow("HTTPS download failed verification");
  }

  // Tampered detached .sig is rejected even when its SHA-256 matches record.files.
  const wrongSigned = signLinuxReleasePayload(payload, otherPem);
  const badSig = makeArtifacts({ sigBody: `${wrongSigned.signature}\n` });
  await expect(
    verifyPublishedReleaseOverHttps({
      baseUrl,
      tag,
      record: badSig.record,
      expectedLinuxPublicKeyBase64: signed.publicKeyBase64,
      fetchImpl: badSig.fetchImpl,
      digestServed: badSig.digestServed,
    }),
  ).rejects.toThrow("detached Linux signature");

  // Tampered feed signature is rejected even when its SHA-256 matches record.files.
  const badFeed = makeArtifacts({
    feedObj: {
      version,
      name: `Overseer ${version}`,
      url: `${baseUrl}/releases/${tag}/${archiveName}`,
      sha256: archiveSha,
      size: archiveBytes.byteLength,
      signature: wrongSigned.signature,
      signer: signed.signer,
    },
  });
  await expect(
    verifyPublishedReleaseOverHttps({
      baseUrl,
      tag,
      record: badFeed.record,
      expectedLinuxPublicKeyBase64: signed.publicKeyBase64,
      fetchImpl: badFeed.fetchImpl,
      digestServed: badFeed.digestServed,
    }),
  ).rejects.toThrow("Linux feed signature");
});

test("checks the carried feed and downloads the Mac ZIP from its original release", async () => {
  const zip = "original Mac ZIP";
  let feed = "";
  let archive = zip;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      switch (new URL(request.url).pathname) {
        case "/releases/v1.0.1/mac-arm64.json":
          return new Response(feed);
        case "/releases/v1.0.0/Overseer-1.0.0-mac-arm64.zip":
          return new Response(archive);
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  try {
    const baseUrl = server.url.origin;
    const tag = "v1.0.1";
    const version = "1.0.0";
    const url = `${baseUrl}/releases/v1.0.0/Overseer-1.0.0-mac-arm64.zip`;
    const verify = (target: string) => {
      const updateTo = { version, url: target, sha256: hash(zip), size: zip.length };
      feed = JSON.stringify({ currentRelease: version, releases: [{ version, updateTo }] });
      return verifyPublishedReleaseOverHttps({
        baseUrl,
        tag,
        record: {
          tag,
          commit,
          arch: "arm64",
          macTag: "v1.0.0",
          macRequirement: "test requirement",
          androidSigner: "test signer",
          files: { "mac-arm64.json": hash(feed) },
        },
        digestServed: async (requestedUrl) => {
          const bytes = await (await fetch(requestedUrl)).text();
          return { sha256: hash(bytes), size: bytes.length };
        },
      });
    };
    await verify(url);
    await expect(verify(url.replace("v1.0.0", "v1.0.1"))).rejects.toThrow("original release");
    archive = "different ZIP";
    await expect(verify(url)).rejects.toThrow("HTTPS download failed");
  } finally {
    server.stop(true);
  }
});

test("runWithBackgroundTask runs work concurrently and settles background rejections on primary failure", async () => {
  const events: string[] = [];
  const ok = await runWithBackgroundTask(
    async () => {
      events.push("primary-start");
      await Bun.sleep(20);
      events.push("primary-end");
      return "local-ok";
    },
    (async () => {
      events.push("bg-start");
      await Bun.sleep(10);
      events.push("bg-end");
      return "remote-ok";
    })(),
  );
  expect(ok).toEqual({ primary: "local-ok", background: "remote-ok" });
  expect(events[0]).toBe("bg-start");

  // Primary failure waits for an in-flight rejecting background task before rethrowing primary error.
  let bgSettled = false;
  await expect(
    runWithBackgroundTask(
      async () => {
        await Bun.sleep(10);
        throw new Error("mac build failed");
      },
      (async () => {
        await Bun.sleep(35);
        bgSettled = true;
        throw new Error("remote linux build also failed");
      })(),
    ),
  ).rejects.toThrow("mac build failed");
  expect(bgSettled).toBe(true);

  // Fast background failure while primary is still running surfaces cleanly without unhandled rejection.
  await expect(
    runWithBackgroundTask(
      async () => {
        await Bun.sleep(30);
        return "local-ok";
      },
      (async () => {
        await Bun.sleep(5);
        throw new Error("remote linux failed early");
      })(),
    ),
  ).rejects.toThrow("remote linux failed early");
});

test("triggerIpadUpdateAfterPublish prefers GUI LaunchAgent kickstart on macOS and falls back cleanly", async () => {
  const origin = "https://updates.example.com/overseer/updates";
  const logs: string[] = [];

  // Skips when opted out or unconfigured.
  expect(
    await triggerIpadUpdateAfterPublish("v10.29.1", origin, {
      skip: true,
      configExists: () => true,
      kickstartLaunchAgent: async () => {
        throw new Error("should not run");
      },
    }),
  ).toBe("skipped");
  expect(
    await triggerIpadUpdateAfterPublish("v10.29.1", origin, {
      skip: false,
      configExists: () => false,
    }),
  ).toBe("skipped");

  // Kickstarts the GUI LaunchAgent on macOS without invoking direct sync.
  const targets: string[] = [];
  let directCalls = 0;
  expect(
    await triggerIpadUpdateAfterPublish("v10.29.1", origin, {
      platform: "darwin",
      uid: 501,
      skip: false,
      envOrigin: "",
      configExists: () => true,
      launchAgentOrigin: () => origin,
      kickstartLaunchAgent: async (target) => {
        targets.push(target);
        return { exitCode: 0 };
      },
      runDirectSync: async () => {
        directCalls += 1;
        return { exitCode: 0 };
      },
      log: (m) => logs.push(m),
    }),
  ).toBe("kickstarted");
  expect(targets).toEqual(["gui/501/com.heliasar.overseer.ipad-updater"]);
  expect(directCalls).toBe(0);
  expect(logs.at(-1)).toContain("com.heliasar.overseer.ipad-updater");

  // Falls back to direct sync when the LaunchAgent is not loaded.
  const directArgs: Array<[string, string]> = [];
  expect(
    await triggerIpadUpdateAfterPublish("v10.29.1", origin, {
      platform: "darwin",
      uid: 501,
      skip: false,
      envOrigin: "",
      configExists: () => true,
      launchAgentOrigin: () => origin,
      kickstartLaunchAgent: async () => ({ exitCode: 113 }),
      runDirectSync: async (tag, url) => {
        directArgs.push([tag, url]);
        return { exitCode: 0 };
      },
      log: (m) => logs.push(m),
    }),
  ).toBe("synced");
  expect(directArgs).toEqual([["v10.29.1", origin]]);

  // Bypasses the LaunchAgent when OVERSEER_UPDATES_ORIGIN targets a non-default origin.
  let kickstartCalled = false;
  expect(
    await triggerIpadUpdateAfterPublish("v10.29.1", "https://staging.example.com/updates", {
      platform: "darwin",
      uid: 501,
      skip: false,
      envOrigin: "https://staging.example.com/updates",
      configExists: () => true,
      launchAgentOrigin: () => origin,
      kickstartLaunchAgent: async () => {
        kickstartCalled = true;
        return { exitCode: 0 };
      },
      runDirectSync: async () => ({ exitCode: 0 }),
      log: (m) => logs.push(m),
    }),
  ).toBe("synced");
  expect(kickstartCalled).toBe(false);

  // Never throws when both kickstart and direct sync fail after activation.
  expect(
    await triggerIpadUpdateAfterPublish("v10.29.1", origin, {
      platform: "darwin",
      uid: 501,
      skip: false,
      envOrigin: "",
      configExists: () => true,
      launchAgentOrigin: () => origin,
      kickstartLaunchAgent: async () => {
        throw new Error("launchctl missing");
      },
      runDirectSync: async () => ({ exitCode: 65 }),
      log: (m) => logs.push(m),
    }),
  ).toBe("deferred");
  expect(logs.at(-1)).toContain("deferred");
});

test("requestIpadBuild leaves a request only when the updater picked it up", async () => {
  const origin = "https://updates.example.com/overseer/updates";
  const directory = await mkdtemp(join(tmpdir(), "overseer-ipad-request-"));
  const requestPath = join(directory, "prepare.json");
  const identity = { releaseTag: "v10.29.1", sourceCommit: commit };
  const deps = {
    platform: "darwin" as const,
    uid: 501,
    skip: false,
    envOrigin: "",
    configExists: () => true,
    launchAgentOrigin: () => origin,
    requestPath,
  };
  try {
    let seen = "";
    const started = await requestIpadBuild(identity, origin, {
      ...deps,
      kickstartLaunchAgent: async () => {
        seen = await readFile(requestPath, "utf8");
        return { exitCode: 0 };
      },
    });
    expect(started).toBe(true);
    expect(JSON.parse(seen)).toEqual({ tag: "v10.29.1", commit });

    const failed = await requestIpadBuild(identity, origin, {
      ...deps,
      kickstartLaunchAgent: async () => ({ exitCode: 113 }),
    });
    expect(failed).toBe(false);
    expect(await Bun.file(requestPath).exists()).toBe(false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
