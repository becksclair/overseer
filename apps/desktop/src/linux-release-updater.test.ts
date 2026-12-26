import { afterEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stoppedClock } from "@overseer/test-support/clock";
import type { BrowserWindow } from "electron";
import {
  deriveEd25519PublicKeyFromPrivatePem,
  fingerprintEd25519PublicKey,
  formatLinuxReleaseSigningPayload,
  signLinuxReleasePayload,
  verifyLinuxReleaseSignature,
} from "./linux-release-signature.ts";
import {
  installLinuxReleaseUpdater,
  isNewerSemver,
  parseLinuxUpdateFeed,
  parseSemverTuple,
  refreshLinuxDesktopAfterUpdate,
  resolveWritableLinuxInstallRoot,
  stageLinuxUpdate,
  swapLinuxInstallDirectory,
  validateLinuxTarListing,
} from "./linux-release-updater.ts";

/** For Linux only: staging an update needs GNU tar. */
const it = test.skipIf(process.platform !== "linux");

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
      "x64",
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

  it("stages a verified Linux tarball, rejects checksum mismatch, and swaps install dirs atomically", async () => {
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
    {
      using timers = stoppedClock();
      const third = Math.floor(bytes.byteLength / 3);
      const activeSlowFetch = (async () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(bytes.subarray(0, third));
              await timers.pass(45);
              controller.enqueue(bytes.subarray(third, third * 2));
              await timers.pass(45);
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
    }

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
        // Only the stall can end it.
        downloadMaxDurationMs: 2 ** 31 - 1,
      }),
    ).rejects.toThrow();
  });

  test("signs and verifies canonical Linux release payloads with Ed25519 and rejects tampering", () => {
    const keypair = generateKeyPairSync("ed25519");
    const otherKeypair = generateKeyPairSync("ed25519");
    const ecKeypair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });

    const privateKeyPem = keypair.privateKey.export({ format: "pem", type: "pkcs8" }) as string;
    const publicKeyPem = keypair.publicKey.export({ format: "pem", type: "spki" }) as string;
    const publicKeyDer = keypair.publicKey.export({ format: "der", type: "spki" }) as Buffer;
    const publicKeyBase64 = publicKeyDer.toString("base64");
    const expectedFingerprint = createHash("sha256").update(publicKeyDer).digest("hex");

    expect(fingerprintEd25519PublicKey(publicKeyDer)).toBe(expectedFingerprint);
    expect(fingerprintEd25519PublicKey(publicKeyPem)).toBe(expectedFingerprint);
    expect(fingerprintEd25519PublicKey(Buffer.from(publicKeyPem, "utf8"))).toBe(
      expectedFingerprint,
    );
    expect(fingerprintEd25519PublicKey(publicKeyBase64)).toBe(expectedFingerprint);
    expect(deriveEd25519PublicKeyFromPrivatePem(privateKeyPem)).toEqual({
      publicKeyBase64,
      signer: expectedFingerprint,
    });

    // Reject non-Ed25519 keys and malformed encodings.
    expect(() =>
      fingerprintEd25519PublicKey(ecKeypair.publicKey.export({ format: "der", type: "spki" })),
    ).toThrow("Ed25519");
    expect(() =>
      fingerprintEd25519PublicKey(ecKeypair.publicKey.export({ format: "pem", type: "spki" })),
    ).toThrow("Ed25519");
    expect(() =>
      signLinuxReleasePayload(
        Buffer.from("x"),
        ecKeypair.privateKey.export({ format: "pem", type: "pkcs8" }) as string,
      ),
    ).toThrow("Ed25519");
    expect(() => fingerprintEd25519PublicKey("not!base64")).toThrow();
    expect(() => fingerprintEd25519PublicKey(` ${publicKeyBase64}`)).toThrow();
    expect(() =>
      fingerprintEd25519PublicKey(Buffer.concat([publicKeyDer, Buffer.from([0])])),
    ).toThrow();

    const meta = {
      version: "10.24.0",
      arch: "x64",
      filename: "Overseer-10.24.0-linux-x64.tar.gz",
      size: 4096,
      sha256: "c".repeat(64),
    };
    const payload = formatLinuxReleaseSigningPayload(meta);
    expect(payload.toString("utf8")).toBe(
      [
        "overseer-linux-release-v1",
        "version=10.24.0",
        "arch=x64",
        "filename=Overseer-10.24.0-linux-x64.tar.gz",
        "size=4096",
        `sha256=${"c".repeat(64)}`,
        "",
      ].join("\n"),
    );

    const signed = signLinuxReleasePayload(payload, privateKeyPem);
    expect(signed.signer).toBe(expectedFingerprint);
    expect(signed.publicKeyBase64).toBe(publicKeyBase64);
    expect(
      verifyLinuxReleaseSignature({
        payload,
        signatureBase64: signed.signature,
        expectedPublicKeyBase64: publicKeyBase64,
        expectedSigner: expectedFingerprint,
      }),
    ).toBe(true);

    // Tampering with any metadata field invalidates the signature.
    for (const tampered of [
      { ...meta, version: "10.24.1" },
      { ...meta, arch: "arm64" },
      { ...meta, filename: "Overseer-10.24.0-linux-arm64.tar.gz" },
      { ...meta, size: 4097 },
      { ...meta, sha256: "d".repeat(64) },
    ]) {
      expect(
        verifyLinuxReleaseSignature({
          payload: formatLinuxReleaseSigningPayload(tampered),
          signatureBase64: signed.signature,
          expectedPublicKeyBase64: publicKeyBase64,
          expectedSigner: expectedFingerprint,
        }),
      ).toBe(false);
    }

    // Tampered signature, non-64-byte signature, whitespace in base64, wrong key, wrong signer.
    const flippedSig = Buffer.from(signed.signature, "base64");
    flippedSig[0] = flippedSig[0]! ^ 0xff;
    expect(
      verifyLinuxReleaseSignature({
        payload,
        signatureBase64: flippedSig.toString("base64"),
        expectedPublicKeyBase64: publicKeyBase64,
        expectedSigner: expectedFingerprint,
      }),
    ).toBe(false);
    expect(
      verifyLinuxReleaseSignature({
        payload,
        signatureBase64: Buffer.alloc(63).toString("base64"),
        expectedPublicKeyBase64: publicKeyBase64,
      }),
    ).toBe(false);
    expect(
      verifyLinuxReleaseSignature({
        payload,
        signatureBase64: `${signed.signature}\n`,
        expectedPublicKeyBase64: publicKeyBase64,
      }),
    ).toBe(false);
    const otherPublicKeyBase64 = (
      otherKeypair.publicKey.export({ format: "der", type: "spki" }) as Buffer
    ).toString("base64");
    expect(
      verifyLinuxReleaseSignature({
        payload,
        signatureBase64: signed.signature,
        expectedPublicKeyBase64: otherPublicKeyBase64,
      }),
    ).toBe(false);
    expect(
      verifyLinuxReleaseSignature({
        payload,
        signatureBase64: signed.signature,
        expectedPublicKeyBase64: publicKeyBase64,
        expectedSigner: "0".repeat(64),
      }),
    ).toBe(false);
  });

  it("enforces pinned Ed25519 verification in parseLinuxUpdateFeed, stageLinuxUpdate, and installLinuxReleaseUpdater", async () => {
    const keypair = generateKeyPairSync("ed25519");
    const otherKeypair = generateKeyPairSync("ed25519");
    const privateKeyPem = keypair.privateKey.export({ format: "pem", type: "pkcs8" }) as string;
    const otherPrivateKeyPem = otherKeypair.privateKey.export({
      format: "pem",
      type: "pkcs8",
    }) as string;
    const { publicKeyBase64, signer } = deriveEd25519PublicKeyFromPrivatePem(privateKeyPem);

    const root = await makeTempDir("overseer-linux-signed-updater-");
    const installRoot = join(root, "overseer");
    await mkdir(join(installRoot, "resources/app"), { recursive: true });
    await mkdir(join(installRoot, "Helpers"), { recursive: true });
    await writeFile(join(installRoot, "overseer"), "old", { mode: 0o755 });
    await writeFile(join(installRoot, "resources/app/package.json"), "{}");
    await writeFile(join(installRoot, "Helpers/overseerd"), "old-daemon", { mode: 0o755 });

    const src = await makeTempDir("overseer-linux-signed-src-");
    const app = join(src, "Overseer");
    await mkdir(join(app, "Helpers"), { recursive: true });
    await mkdir(join(app, "Resources/overseerd"), { recursive: true });
    await mkdir(join(app, "resources/app"), { recursive: true });
    await writeFile(join(app, "overseer"), "signed-v10.24.0", { mode: 0o755 });
    await writeFile(join(app, "Helpers/overseerd"), "signed-daemon", { mode: 0o755 });
    await writeFile(join(app, "resources/app/package.json"), '{"version":"10.24.0"}');
    const archivePath = join(src, "Overseer-10.24.0-linux-x64.tar.gz");
    expect(Bun.spawnSync(["tar", "-czf", archivePath, "-C", src, "Overseer"]).exitCode).toBe(0);
    const bytes = await readFile(archivePath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");

    const origin = "https://vesper.example.ts.net/overseer/updates";
    const filename = "Overseer-10.24.0-linux-x64.tar.gz";
    const payload = formatLinuxReleaseSigningPayload({
      version: "10.24.0",
      arch: "x64",
      filename,
      size: bytes.byteLength,
      sha256,
    });
    const signed = signLinuxReleasePayload(payload, privateKeyPem);
    const signedRaw = {
      version: "10.24.0",
      name: "Overseer 10.24.0",
      url: `${origin}/releases/v10.24.0/${filename}`,
      sha256,
      size: bytes.byteLength,
      signature: signed.signature,
      signer: signed.signer,
    };

    const parsed = parseLinuxUpdateFeed(signedRaw, origin, "x64", publicKeyBase64);
    expect(parsed.signature).toBe(signed.signature);
    expect(parsed.signer).toBe(signer);

    // Unsigned feed is rejected whenever a pinned key is present.
    expect(() =>
      parseLinuxUpdateFeed(
        {
          version: "10.24.0",
          name: "Overseer 10.24.0",
          url: `${origin}/releases/v10.24.0/${filename}`,
          sha256,
          size: bytes.byteLength,
        },
        origin,
        "x64",
        publicKeyBase64,
      ),
    ).toThrow("missing required signature");

    // Feed signed by another key or with mismatched signer is rejected.
    const wrongSigned = signLinuxReleasePayload(payload, otherPrivateKeyPem);
    expect(() =>
      parseLinuxUpdateFeed(
        { ...signedRaw, signature: wrongSigned.signature, signer: wrongSigned.signer },
        origin,
        "x64",
        publicKeyBase64,
      ),
    ).toThrow("signature verification failed");
    expect(() =>
      parseLinuxUpdateFeed(
        { ...signedRaw, signer: "f".repeat(64) },
        origin,
        "x64",
        publicKeyBase64,
      ),
    ).toThrow("signature verification failed");
    expect(() =>
      parseLinuxUpdateFeed({ ...signedRaw, signature: undefined }, origin, "x64", publicKeyBase64),
    ).toThrow("both signature and signer");

    // Stage succeeds with matching signature and pinned key.
    const staged = await stageLinuxUpdate({
      feed: parsed,
      installRoot,
      arch: "x64",
      pinnedPublicKey: publicKeyBase64,
      fetchImpl: (async () => new Response(bytes, { status: 200 })) as unknown as typeof fetch,
    });
    await rm(staged.stageRoot, { recursive: true, force: true });

    // Re-verification before extraction rejects a feed whose signature does not match the pinned key.
    await expect(
      stageLinuxUpdate({
        feed: { ...parsed, signature: wrongSigned.signature },
        installRoot,
        arch: "x64",
        pinnedPublicKey: publicKeyBase64,
        fetchImpl: (async () => new Response(bytes, { status: 200 })) as unknown as typeof fetch,
      }),
    ).rejects.toThrow("Ed25519 signature verification");

    // installLinuxReleaseUpdater fails closed when pinned key is missing or invalid.
    let fetched = 0;
    const fakeWindow = {
      webContents: {
        isDestroyed: () => false,
        send: () => {},
        on: () => {},
      },
    } as unknown as BrowserWindow;
    const fakeElectron = {
      app: {
        isPackaged: true,
        getVersion: () => "10.23.0",
        relaunch: () => {},
        quit: () => {},
        once: () => undefined,
      },
      ipcMain: {
        on: () => undefined,
      },
    } as unknown as Parameters<typeof installLinuxReleaseUpdater>[3];
    const spyFetch = (async () => {
      fetched += 1;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    // Explicitly empty pinnedPublicKey must fail closed (not silently bypass verification).
    expect(() =>
      parseLinuxUpdateFeed(
        {
          version: "10.24.0",
          name: "Overseer 10.24.0",
          url: `${origin}/releases/v10.24.0/Overseer-10.24.0-linux-x64.tar.gz`,
          sha256,
          size: bytes.byteLength,
        },
        origin,
        "x64",
        "",
      ),
    ).toThrow();
    await expect(
      stageLinuxUpdate({
        feed: {
          version: "10.24.0",
          name: "Overseer 10.24.0",
          url: `${origin}/releases/v10.24.0/Overseer-10.24.0-linux-x64.tar.gz`,
          sha256,
          size: bytes.byteLength,
        },
        installRoot,
        arch: "x64",
        pinnedPublicKey: "",
        fetchImpl: (async () => new Response(bytes, { status: 200 })) as unknown as typeof fetch,
      }),
    ).rejects.toThrow();

    installLinuxReleaseUpdater(
      fakeWindow,
      () => {},
      async () => {},
      fakeElectron,
      {
        updatesOrigin: origin,
        pinnedPublicKey: "",
        fetchImpl: spyFetch,
        platform: "linux",
      },
    );
    installLinuxReleaseUpdater(
      fakeWindow,
      () => {},
      async () => {},
      fakeElectron,
      {
        updatesOrigin: origin,
        pinnedPublicKey: "not-a-valid-ed25519-key",
        fetchImpl: spyFetch,
        platform: "linux",
      },
    );
    await Bun.sleep(20);
    expect(fetched).toBe(0);
  });

  test("refreshes user icon only when already present and runs desktop cache commands best-effort with 3s timeout", async () => {
    const root = await makeTempDir("overseer-linux-desktop-refresh-");
    const homeDir = join(root, "home");
    const installRoot = join(root, "opt/overseer");
    await mkdir(installRoot, { recursive: true });
    await writeFile(join(installRoot, "overseer.png"), "new-icon-bytes");

    const userIconPath = join(
      homeDir,
      ".local/share/icons/hicolor/512x512/apps/com.heliasar.overseer.png",
    );
    const calls: Array<{ command: string[]; timeoutMs: number }> = [];

    // When the user has no local icon file, do not create one.
    const withoutIcon = await refreshLinuxDesktopAfterUpdate({
      installRoot,
      homeDir,
      runCommand: (command, timeoutMs) => {
        calls.push({ command, timeoutMs });
        return true;
      },
    });
    expect(withoutIcon).toEqual({
      iconUpdated: false,
      desktopDbUpdated: true,
      iconCacheUpdated: true,
    });
    expect(await Bun.file(userIconPath).exists()).toBe(false);
    expect(calls).toContainEqual({
      command: ["update-desktop-database", join(homeDir, ".local/share/applications")],
      timeoutMs: 3000,
    });
    expect(calls).toContainEqual({
      command: ["gtk-update-icon-cache", "-f", "-t", join(homeDir, ".local/share/icons/hicolor")],
      timeoutMs: 3000,
    });

    // When the user icon already exists, update it in place and never throw on command failure.
    await mkdir(join(homeDir, ".local/share/icons/hicolor/512x512/apps"), { recursive: true });
    await writeFile(userIconPath, "old-icon-bytes");
    const withIconAndFailure = await refreshLinuxDesktopAfterUpdate({
      installRoot,
      homeDir,
      runCommand: () => {
        throw new Error("spawn ENOENT");
      },
    });
    expect(withIconAndFailure).toEqual({
      iconUpdated: true,
      desktopDbUpdated: false,
      iconCacheUpdated: false,
    });
    expect(await readFile(userIconPath, "utf8")).toBe("new-icon-bytes");
  });

  it("runs post-swap desktop refresh before relaunch without blocking or failing relaunch", async () => {
    const keypair = generateKeyPairSync("ed25519");
    const privateKeyPem = keypair.privateKey.export({ format: "pem", type: "pkcs8" }) as string;
    const { publicKeyBase64 } = deriveEd25519PublicKeyFromPrivatePem(privateKeyPem);

    const root = await makeTempDir("overseer-linux-relaunch-refresh-");
    const homeDir = join(root, "home");
    const installRoot = join(root, "overseer");
    await mkdir(join(installRoot, "resources/app"), { recursive: true });
    await mkdir(join(installRoot, "Helpers"), { recursive: true });
    await writeFile(join(installRoot, "overseer"), "v10.23.0", { mode: 0o755 });
    await writeFile(join(installRoot, "overseer.png"), "old-png");
    await writeFile(join(installRoot, "resources/app/package.json"), "{}");
    await writeFile(join(installRoot, "Helpers/overseerd"), "old-daemon", { mode: 0o755 });

    const userIconPath = join(
      homeDir,
      ".local/share/icons/hicolor/512x512/apps/com.heliasar.overseer.png",
    );
    await mkdir(join(homeDir, ".local/share/icons/hicolor/512x512/apps"), { recursive: true });
    await writeFile(userIconPath, "old-png");

    const src = await makeTempDir("overseer-linux-relaunch-src-");
    const app = join(src, "Overseer");
    await mkdir(join(app, "Helpers"), { recursive: true });
    await mkdir(join(app, "Resources/overseerd"), { recursive: true });
    await mkdir(join(app, "resources/app"), { recursive: true });
    await writeFile(join(app, "overseer"), "v10.24.0", { mode: 0o755 });
    await writeFile(join(app, "overseer.png"), "new-png");
    await writeFile(join(app, "Helpers/overseerd"), "new-daemon", { mode: 0o755 });
    await writeFile(join(app, "resources/app/package.json"), '{"version":"10.24.0"}');
    const archivePath = join(src, `Overseer-10.24.0-linux-${process.arch}.tar.gz`);
    expect(Bun.spawnSync(["tar", "-czf", archivePath, "-C", src, "Overseer"]).exitCode).toBe(0);
    const bytes = await readFile(archivePath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");

    const origin = "https://vesper.example.ts.net/overseer/updates";
    const filename = `Overseer-10.24.0-linux-${process.arch}.tar.gz`;
    const payload = formatLinuxReleaseSigningPayload({
      version: "10.24.0",
      arch: process.arch,
      filename,
      size: bytes.byteLength,
      sha256,
    });
    const signed = signLinuxReleasePayload(payload, privateKeyPem);
    const feedJson = JSON.stringify({
      version: "10.24.0",
      name: "Overseer 10.24.0",
      url: `${origin}/releases/v10.24.0/${filename}`,
      sha256,
      size: bytes.byteLength,
      signature: signed.signature,
      signer: signed.signer,
    });

    const events: string[] = [];
    const handlers = new Map<string, (event: { sender: unknown }) => void | Promise<void>>();
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    let resolveQuit!: () => void;
    const quitPromise = new Promise<void>((resolve) => {
      resolveQuit = resolve;
    });

    const webContents = {
      isDestroyed: () => false,
      send: (_channel: string, state: string) => {
        if (state === "ready") resolveReady();
      },
      on: () => {},
    };
    const fakeWindow = { webContents } as unknown as BrowserWindow;
    let willQuitListener: (() => void) | undefined;
    const fakeElectron = {
      app: {
        isPackaged: true,
        getVersion: () => "10.23.0",
        relaunch: () => {
          events.push("relaunch");
        },
        quit: () => {
          events.push("quit");
          willQuitListener?.();
          resolveQuit();
        },
        once: (name: string, listener: () => void) => {
          if (name === "will-quit") willQuitListener = listener;
        },
      },
      ipcMain: {
        on: (channel: string, listener: (event: { sender: unknown }) => void | Promise<void>) => {
          handlers.set(channel, listener);
        },
      },
    } as unknown as Parameters<typeof installLinuxReleaseUpdater>[3];

    installLinuxReleaseUpdater(
      fakeWindow,
      () => {},
      async () => {},
      fakeElectron,
      {
        updatesOrigin: origin,
        pinnedPublicKey: publicKeyBase64,
        platform: "linux",
        execPath: join(installRoot, "overseer"),
        homeDir,
        runDesktopRefreshCommand: (command) => {
          events.push(`refresh:${command[0]}`);
          throw new Error("desktop tools missing");
        },
        fetchImpl: (async (url: string) => {
          if (url.endsWith(".json")) return new Response(feedJson, { status: 200 });
          return new Response(bytes, { status: 200 });
        }) as unknown as typeof fetch,
      },
    );

    await readyPromise;
    await handlers.get("release-update-install")?.({ sender: webContents });
    await quitPromise;

    expect(await readFile(join(installRoot, "overseer"), "utf8")).toBe("v10.24.0");
    expect(await readFile(userIconPath, "utf8")).toBe("new-png");
    expect(events).toContain("refresh:update-desktop-database");
    expect(events).toContain("refresh:gtk-update-icon-cache");
    expect(events.indexOf("refresh:update-desktop-database")).toBeLessThan(
      events.indexOf("relaunch"),
    );
    expect(events.indexOf("relaunch")).toBeLessThan(events.indexOf("quit"));
  });
});
