import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildLinuxDebPackage,
  parseCliArgs,
  refreshLinuxDesktopIntegration,
  renderArchPkgbuild,
} from "./linux-packaging.ts";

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

async function makeAppDir(root: string): Promise<string> {
  const appDir = join(root, "Overseer");
  await mkdir(join(appDir, "Helpers"), { recursive: true });
  await mkdir(join(appDir, "resources/app"), { recursive: true });
  await writeFile(join(appDir, "overseer"), "#!/bin/sh\necho overseer\n", { mode: 0o755 });
  await chmod(join(appDir, "overseer"), 0o755);
  await writeFile(join(appDir, "overseer.png"), "png-bytes");
  await writeFile(join(appDir, "Helpers/overseerd"), "#!/bin/sh\necho overseerd\n", {
    mode: 0o755,
  });
  await chmod(join(appDir, "Helpers/overseerd"), 0o755);
  await writeFile(join(appDir, "resources/app/package.json"), '{"name":"overseer"}\n');
  return appDir;
}

function run(command: string, args: string[], cwd?: string) {
  return spawnSync(command, args, { cwd, encoding: "utf8" });
}

function arMembers(debPath: string): string[] {
  const listed = run("ar", ["t", debPath]);
  expect(listed.status).toBe(0);
  return listed.stdout.trim().split("\n");
}

async function extractDeb(debPath: string, into: string): Promise<void> {
  const members = arMembers(debPath);
  expect(members).toEqual(["debian-binary", "control.tar.gz", "data.tar.gz"]);
  const arDir = join(into, "ar");
  await mkdir(arDir, { recursive: true });
  const extracted = run("ar", ["x", debPath], arDir);
  expect(extracted.status).toBe(0);
  expect(await readFile(join(arDir, "debian-binary"), "utf8")).toBe("2.0\n");
  const controlDir = join(into, "control");
  const dataDir = join(into, "data");
  await mkdir(controlDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  expect(run("tar", ["-xzf", join(arDir, "control.tar.gz"), "-C", controlDir]).status).toBe(0);
  expect(run("tar", ["-xzf", join(arDir, "data.tar.gz"), "-C", dataDir]).status).toBe(0);
}

describe("refreshLinuxDesktopIntegration", () => {
  test("invokes desktop database and icon cache commands with a short timeout", async () => {
    const calls: Array<{ command: string[]; timeoutMs: number }> = [];
    const result = await refreshLinuxDesktopIntegration({
      applicationsDir: "/tmp/applications",
      iconThemeDir: "/tmp/hicolor",
      runCommand: (command, timeoutMs) => {
        calls.push({ command, timeoutMs });
        return true;
      },
    });
    expect(result).toEqual({ desktopDbUpdated: true, iconCacheUpdated: true });
    expect(calls).toContainEqual({
      command: ["update-desktop-database", "/tmp/applications"],
      timeoutMs: 5000,
    });
    expect(calls).toContainEqual({
      command: ["gtk-update-icon-cache", "-f", "-t", "/tmp/hicolor"],
      timeoutMs: 5000,
    });
  });

  test("treats missing binaries and non-zero exits as best-effort failures", async () => {
    const result = await refreshLinuxDesktopIntegration({
      applicationsDir: "/tmp/applications",
      iconThemeDir: "/tmp/hicolor",
      runCommand: (command) => {
        if (command[0] === "update-desktop-database") {
          const error = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
          throw error;
        }
        return Promise.resolve(false);
      },
    });
    expect(result).toEqual({ desktopDbUpdated: false, iconCacheUpdated: false });

    const mixed = await refreshLinuxDesktopIntegration({
      applicationsDir: "/tmp/applications",
      iconThemeDir: "/tmp/hicolor",
      runCommand: (command) => command[0] === "update-desktop-database",
    });
    expect(mixed).toEqual({ desktopDbUpdated: true, iconCacheUpdated: false });
  });

  test("default runner does not throw when tools or directories are missing", async () => {
    const missing = join(tmpdir(), `overseer-missing-desktop-${crypto.randomUUID()}`);
    const result = await refreshLinuxDesktopIntegration({
      applicationsDir: missing,
      iconThemeDir: missing,
    });
    expect(typeof result.desktopDbUpdated).toBe("boolean");
    expect(typeof result.iconCacheUpdated).toBe("boolean");
  });
});

describe("buildLinuxDebPackage", () => {
  test("builds a real .deb with control scripts, app bundle, symlink, icon, and desktop entry", async () => {
    const root = await makeTempDir("overseer-deb-test-");
    const appDir = await makeAppDir(root);
    const outputPath = join(root, "out", "overseer_10.23.0_amd64.deb");

    const built = await buildLinuxDebPackage({
      appDir,
      version: "10.23.0",
      arch: "x64",
      outputPath,
    });
    expect(built).toEqual({ outputPath, architecture: "amd64", version: "10.23.0" });
    expect((await lstat(outputPath)).size).toBeGreaterThan(0);

    const extractDir = join(root, "extracted");
    await extractDeb(outputPath, extractDir);

    const control = await readFile(join(extractDir, "control/control"), "utf8");
    expect(control).toContain("Package: overseer\n");
    expect(control).toContain("Version: 10.23.0\n");
    expect(control).toContain("Section: utils\n");
    expect(control).toContain("Priority: optional\n");
    expect(control).toContain("Architecture: amd64\n");
    expect(control).toContain("Maintainer: Overseer Maintainers <maintainers@heliasar.com>\n");
    expect(control).toMatch(/^Installed-Size: \d+$/m);
    expect(control).toContain(
      "Depends: libgtk-3-0 | libgtk-3-0t64, libnss3, libasound2 | libasound2t64, libxss1\n",
    );
    expect(control).toContain("Description: Voice-first desktop assistant\n");

    for (const scriptName of ["postinst", "postrm"]) {
      const scriptPath = join(extractDir, "control", scriptName);
      const script = await readFile(scriptPath, "utf8");
      expect(script).toContain("#!/bin/sh\n");
      expect(script).toContain("update-desktop-database /usr/share/applications || true\n");
      expect(script).toContain("gtk-update-icon-cache -f -t /usr/share/icons/hicolor || true\n");
      expect((await stat(scriptPath)).mode & 0o777).toBe(0o755);
    }

    const dataDir = join(extractDir, "data");
    expect(await readFile(join(dataDir, "opt/overseer/overseer"), "utf8")).toBe(
      "#!/bin/sh\necho overseer\n",
    );
    expect((await stat(join(dataDir, "opt/overseer/overseer"))).mode & 0o111).toBeGreaterThan(0);
    expect(await readFile(join(dataDir, "opt/overseer/overseer.png"), "utf8")).toBe("png-bytes");
    expect(await readFile(join(dataDir, "opt/overseer/Helpers/overseerd"), "utf8")).toBe(
      "#!/bin/sh\necho overseerd\n",
    );
    expect(await readFile(join(dataDir, "opt/overseer/resources/app/package.json"), "utf8")).toBe(
      '{"name":"overseer"}\n',
    );
    expect(await readlink(join(dataDir, "usr/bin/overseer"))).toBe("/opt/overseer/overseer");
    expect(
      await readFile(
        join(dataDir, "usr/share/icons/hicolor/512x512/apps/com.heliasar.overseer.png"),
        "utf8",
      ),
    ).toBe("png-bytes");
    const desktopEntry = await readFile(
      join(dataDir, "usr/share/applications/com.heliasar.overseer.desktop"),
      "utf8",
    );
    expect(desktopEntry).toContain("Exec=/usr/bin/overseer %U\n");
    expect(desktopEntry).toContain("Icon=com.heliasar.overseer\n");
    expect(desktopEntry).toContain("StartupWMClass=com.heliasar.overseer\n");
  });

  test("maps arm64 and uses the pure tar/ar fallback when dpkg-deb is unavailable", async () => {
    const root = await makeTempDir("overseer-deb-fallback-");
    const appDir = await makeAppDir(root);
    const binDir = join(root, "bin");
    await mkdir(binDir);
    for (const command of ["tar", "ar", "gzip"]) {
      const source = Bun.which(command);
      expect(source).toBeTruthy();
      await symlink(source!, join(binDir, command));
    }
    const originalPath = process.env.PATH;
    process.env.PATH = binDir;
    try {
      expect(run("dpkg-deb", ["--version"]).error).toBeDefined();
      const outputPath = join(root, "overseer_10.23.0_arm64.deb");
      await buildLinuxDebPackage({
        appDir,
        version: "10.23.0",
        arch: "arm64",
        outputPath,
        maintainer: "Builder <builder@example.invalid>",
      });
      const extractDir = join(root, "extracted");
      await extractDeb(outputPath, extractDir);
      for (const archive of ["control.tar.gz", "data.tar.gz"]) {
        const listing = run("tar", ["-tvzf", join(extractDir, "ar", archive), "--numeric-owner"]);
        expect(listing.status).toBe(0);
        for (const line of listing.stdout.trim().split("\n")) {
          expect(line).toMatch(/\s0\/0\s/u);
        }
      }
      const control = await readFile(join(extractDir, "control/control"), "utf8");
      expect(control).toContain("Architecture: arm64\n");
      expect(control).toContain("Maintainer: Builder <builder@example.invalid>\n");
      expect(await readFile(join(extractDir, "data/opt/overseer/overseer"), "utf8")).toBe(
        "#!/bin/sh\necho overseer\n",
      );
    } finally {
      process.env.PATH = originalPath;
    }
  });

  test("rejects malformed version, arch, maintainer, and incomplete app directories", async () => {
    const root = await makeTempDir("overseer-deb-invalid-");
    const appDir = await makeAppDir(root);
    const outputPath = join(root, "out.deb");

    for (const version of ["1.2", "v1.2.3", "1.2.3\n", "01.2.3", "1.2.3-beta", ""]) {
      await expect(
        buildLinuxDebPackage({ appDir, version, arch: "x64", outputPath }),
      ).rejects.toThrow("strict semver X.Y.Z");
    }
    await expect(
      buildLinuxDebPackage({ appDir, version: "10.23.0", arch: "amd64" as "x64", outputPath }),
    ).rejects.toThrow("arch must be x64 or arm64");
    await expect(
      buildLinuxDebPackage({
        appDir,
        version: "10.23.0",
        outputPath,
        maintainer: "Builder\nPriority: required",
      }),
    ).rejects.toThrow("control characters");

    for (const missing of ["overseer", "overseer.png", "Helpers/overseerd"]) {
      const brokenApp = join(root, `broken-${missing.replaceAll("/", "-")}`);
      await makeAppDir(brokenApp);
      const brokenDir = join(brokenApp, "Overseer");
      await rm(join(brokenDir, missing));
      await expect(
        buildLinuxDebPackage({ appDir: brokenDir, version: "10.23.0", outputPath }),
      ).rejects.toThrow(`missing required file ${missing}`);
    }

    await expect(
      buildLinuxDebPackage({
        appDir: join(root, "does-not-exist"),
        version: "10.23.0",
        outputPath,
      }),
    ).rejects.toThrow("appDir is not a directory");
  });
});

describe("renderArchPkgbuild", () => {
  const sha256 = "a".repeat(64);
  const sourceUrl =
    "https://github.com/becksclair/overseer/releases/download/v10.23.0/Overseer-10.23.0-linux-x64.tar.gz";

  test("renders a valid PKGBUILD for x64 and arm64", () => {
    const pkgbuild = renderArchPkgbuild({ version: "10.23.0", sha256, sourceUrl });
    expect(pkgbuild).toContain("pkgname=overseer-bin\n");
    expect(pkgbuild).toContain("pkgver=10.23.0\n");
    expect(pkgbuild).toContain("pkgrel=1\n");
    expect(pkgbuild).toContain("arch=('x86_64')\n");
    expect(pkgbuild).toContain(`source=("\${pkgname}-\${pkgver}.tar.gz::${sourceUrl}")\n`);
    expect(pkgbuild).toContain(`sha256sums=('${sha256}')\n`);
    expect(pkgbuild).toContain("optdepends=('sky-cua' 'grim' 'slurp' 'wl-clipboard')\n");
    expect(pkgbuild).toContain("package() {\n");
    expect(pkgbuild).toContain('"$pkgdir/opt/overseer"');
    expect(pkgbuild).toContain('ln -s /opt/overseer/overseer "$pkgdir/usr/bin/overseer"');
    expect(pkgbuild).toContain("com.heliasar.overseer.png");
    expect(pkgbuild).toContain("com.heliasar.overseer.desktop");
    expect(pkgbuild).toContain("Exec=/usr/bin/overseer %U\n");
    expect(pkgbuild).not.toContain("\r");

    expect(renderArchPkgbuild({ version: "10.23.0", sha256, sourceUrl, arch: "arm64" })).toContain(
      "arch=('aarch64')\n",
    );
    expect(
      renderArchPkgbuild({ version: "10.23.0", sha256, sourceUrl, arch: "aarch64" }),
    ).toContain("arch=('aarch64')\n");
  });

  test("rejects malformed versions, checksums, URLs, and newline injection", () => {
    for (const version of ["1.2", "v1.2.3", "1.2.3\npkgver=9.9.9", "01.2.3", "1.2.3; rm -rf /"]) {
      expect(() => renderArchPkgbuild({ version, sha256, sourceUrl })).toThrow(
        "strict semver X.Y.Z",
      );
    }
    for (const badSha of [
      "a".repeat(63),
      "a".repeat(65),
      "A".repeat(64),
      `${"a".repeat(64)}\n`,
      "g".repeat(64),
      "",
    ]) {
      expect(() => renderArchPkgbuild({ version: "10.23.0", sha256: badSha, sourceUrl })).toThrow(
        "64 lowercase hexadecimal",
      );
    }
    for (const badUrl of [
      "http://example.com/Overseer.tar.gz",
      "https://example.com/Overseer.tar.gz\nsource=('evil')",
      "https://example.com/Overseer.tar.gz' ; rm -rf / #",
      "https://example.com/a$b.tar.gz",
      "https://user:pass@example.com/a.tar.gz",
      "not a url",
      "",
    ]) {
      expect(() => renderArchPkgbuild({ version: "10.23.0", sha256, sourceUrl: badUrl })).toThrow();
    }
    expect(() =>
      renderArchPkgbuild({
        version: "10.23.0",
        sha256,
        sourceUrl,
        arch: "x86_64'\narch=('evil')" as "x64",
      }),
    ).toThrow("arch must be x64 or arm64");
  });
});

describe("parseCliArgs", () => {
  test("rejects missing values, unknown flags, and conflicting modes", () => {
    expect(() => parseCliArgs([])).toThrow("Choose --deb or --pkgbuild");
    expect(() => parseCliArgs(["--deb", "--pkgbuild"])).toThrow("not both");
    expect(() => parseCliArgs(["--deb", "--output"])).toThrow("requires a value");
    expect(() => parseCliArgs(["--deb", "--output", "--version"])).toThrow("requires a value");
    expect(() => parseCliArgs(["--deb", "--bogus"])).toThrow("Unknown argument");
  });
});
