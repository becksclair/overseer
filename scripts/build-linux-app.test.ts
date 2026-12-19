import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  installLinuxApp,
  renderLinuxDesktopEntry,
  resolvePublishableLinuxSigningPublicKey,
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

  const refreshCalls: Array<{ command: string[]; timeoutMs: number }> = [];
  const first = await installLinuxApp(sourceV1, undefined, home, {
    runRefreshCommand: (command, timeoutMs) => {
      refreshCalls.push({ command, timeoutMs });
      return true;
    },
  });
  expect(await readFile(join(first.installDir, "overseer"), "utf8")).toBe("v1");
  expect(await readlink(first.binLink)).toBe(join(first.installDir, "overseer"));
  expect(await readFile(first.desktopEntry, "utf8")).toBe(renderLinuxDesktopEntry(first.binLink));
  expect(await readFile(first.desktopEntry, "utf8")).toContain(
    "StartupWMClass=com.heliasar.overseer",
  );
  expect(first.desktopIntegration).toEqual({ desktopDbUpdated: true, iconCacheUpdated: true });
  expect(refreshCalls).toContainEqual({
    command: ["update-desktop-database", join(home, ".local/share/applications")],
    timeoutMs: 5000,
  });
  expect(refreshCalls).toContainEqual({
    command: ["gtk-update-icon-cache", "-f", "-t", join(home, ".local/share/icons/hicolor")],
    timeoutMs: 5000,
  });

  // Refresh failures are best-effort and never fail installation.
  const second = await installLinuxApp(sourceV2, undefined, home, {
    runRefreshCommand: () => {
      throw new Error("spawn ENOENT");
    },
  });
  expect(await readFile(join(second.installDir, "overseer"), "utf8")).toBe("v2");
  expect(second.desktopIntegration).toEqual({ desktopDbUpdated: false, iconCacheUpdated: false });

  // Installing over a dangling symlink target succeeds instead of tripping existsSync(),
  // and skipDesktopRefresh bypasses desktop cache commands.
  const danglingTarget = join(home, "custom-install/overseer");
  await mkdir(join(home, "custom-install"), { recursive: true });
  await symlink(join(home, "missing-target"), danglingTarget);
  let skippedRunnerCalled = false;
  const third = await installLinuxApp(sourceV2, danglingTarget, home, {
    skipDesktopRefresh: true,
    runRefreshCommand: () => {
      skippedRunnerCalled = true;
      return true;
    },
  });
  expect(await readFile(join(third.installDir, "overseer"), "utf8")).toBe("v2");
  expect(skippedRunnerCalled).toBe(false);
  expect(third.desktopIntegration).toEqual({ desktopDbUpdated: false, iconCacheUpdated: false });
});

test("renderLinuxDesktopEntry quotes special characters and rejects newlines", () => {
  const quoted = renderLinuxDesktopEntry("/home/user name/overseer 100%/$bin");
  expect(quoted).toContain('Exec="/home/user name/overseer 100%%/\\$bin" %U');
  expect(() => renderLinuxDesktopEntry("/home/bex/overseer\nExec=evil")).toThrow();
});

test("resolvePublishableLinuxSigningPublicKey requires a valid Ed25519 SPKI DER key for publishable builds", () => {
  expect(resolvePublishableLinuxSigningPublicKey(false, "")).toBe("");

  const ed = generateKeyPairSync("ed25519");
  const edBase64 = (ed.publicKey.export({ format: "der", type: "spki" }) as Buffer).toString(
    "base64",
  );
  expect(resolvePublishableLinuxSigningPublicKey(true, edBase64)).toBe(edBase64);

  expect(() => resolvePublishableLinuxSigningPublicKey(true, "")).toThrow(
    "OVERSEER_LINUX_SIGNING_PUBLIC_KEY is required",
  );
  expect(() => resolvePublishableLinuxSigningPublicKey(true, "not!base64")).toThrow(
    "valid base64 Ed25519 SPKI DER",
  );

  const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const ecBase64 = (ec.publicKey.export({ format: "der", type: "spki" }) as Buffer).toString(
    "base64",
  );
  expect(() => resolvePublishableLinuxSigningPublicKey(true, ecBase64)).toThrow("Ed25519");

  // PEM string is rejected for OVERSEER_LINUX_SIGNING_PUBLIC_KEY (must be base64 SPKI DER).
  const edPem = ed.publicKey.export({ format: "pem", type: "spki" }) as string;
  expect(() => resolvePublishableLinuxSigningPublicKey(true, edPem)).toThrow(
    "valid base64 Ed25519 SPKI DER",
  );
});
