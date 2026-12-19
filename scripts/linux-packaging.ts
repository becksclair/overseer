/**
 * Package the Linux Overseer desktop build for Debian/Ubuntu and Arch Linux, and refresh desktop
 * menu/icon caches after installing or removing desktop integration files.
 *
 * Usage:
 *   bun run scripts/linux-packaging.ts --deb --app-dir dist/linux/Overseer --version X.Y.Z --output overseer_X.Y.Z_amd64.deb [--arch x64|arm64]
 *   bun run scripts/linux-packaging.ts --pkgbuild --version X.Y.Z --sha256 <64-hex> --url <https-url> [--arch x64|arm64] [--output PKGBUILD]
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const APP_ID = "com.heliasar.overseer";
const DESKTOP_INTEGRATION_TIMEOUT_MS = 5_000;
const DEFAULT_MAINTAINER = "Overseer Maintainers <maintainers@heliasar.com>";
const STRICT_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const SHELL_UNSAFE_URL_CHARACTERS = new Set([
  '"',
  "'",
  "`",
  "$",
  "\\",
  ";",
  "|",
  "&",
  "<",
  ">",
  "(",
  ")",
  "{",
  "}",
  "[",
  "]",
  "*",
  "!",
]);

function containsControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function containsUnsafeUrlCharacter(value: string): boolean {
  return [...value].some((character) => SHELL_UNSAFE_URL_CHARACTERS.has(character));
}

export type LinuxArch = "x64" | "arm64";
export type DebianArchitecture = "amd64" | "arm64";
export type ArchArchitecture = "x86_64" | "aarch64";

export type RefreshCommandRunner = (
  command: string[],
  timeoutMs: number,
) => boolean | Promise<boolean>;

function validateVersion(version: string): string {
  if (typeof version !== "string" || !STRICT_VERSION.test(version)) {
    throw new Error(`version must be strict semver X.Y.Z; received ${JSON.stringify(version)}`);
  }
  return version;
}

function validateMaintainer(maintainer: string): string {
  if (typeof maintainer !== "string" || !maintainer.trim()) {
    throw new Error("maintainer must be a non-empty string");
  }
  if (containsControlCharacters(maintainer)) {
    throw new Error("maintainer contains disallowed control characters");
  }
  return maintainer.trim();
}

function debianArchitecture(arch: unknown): DebianArchitecture {
  if (arch === "x64") return "amd64";
  if (arch === "arm64") return "arm64";
  throw new Error(`arch must be x64 or arm64; received ${JSON.stringify(arch)}`);
}

function archPackageArchitecture(arch: unknown): ArchArchitecture {
  if (arch === undefined || arch === "x64" || arch === "x86_64") return "x86_64";
  if (arch === "arm64" || arch === "aarch64") return "aarch64";
  throw new Error(
    `arch must be x64 or arm64 (or x86_64/aarch64); received ${JSON.stringify(arch)}`,
  );
}

function validateSha256(sha256: string): string {
  if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256)) {
    throw new Error("sha256 must be 64 lowercase hexadecimal characters");
  }
  return sha256;
}

function validateSourceUrl(sourceUrl: string): string {
  if (typeof sourceUrl !== "string" || !sourceUrl) {
    throw new Error("sourceUrl must be a non-empty https URL");
  }
  if (containsControlCharacters(sourceUrl)) {
    throw new Error("sourceUrl contains disallowed control characters");
  }
  if (/\s/u.test(sourceUrl)) throw new Error("sourceUrl must not contain whitespace");
  if (containsUnsafeUrlCharacter(sourceUrl)) {
    throw new Error("sourceUrl contains shell-unsafe characters");
  }
  let parsed: URL;
  try {
    parsed = new URL(sourceUrl);
  } catch {
    throw new Error("sourceUrl must be a valid https URL");
  }
  if (parsed.protocol !== "https:") throw new Error("sourceUrl must use https");
  if (!parsed.hostname) throw new Error("sourceUrl must include a hostname");
  if (parsed.username || parsed.password) {
    throw new Error("sourceUrl must not include credentials");
  }
  return sourceUrl;
}

function renderDesktopEntry(): string {
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Version=1.0",
    "Name=Overseer",
    "Comment=Voice-first desktop assistant",
    "Exec=/usr/bin/overseer %U",
    `Icon=${APP_ID}`,
    "Terminal=false",
    "Categories=Utility;AudioVideo;",
    `StartupWMClass=${APP_ID}`,
    "StartupNotify=true",
    "",
  ].join("\n");
}

function defaultCommandRunner(command: string[], timeoutMs: number): Promise<boolean> {
  const [program, ...args] = command;
  if (!program) return Promise.resolve(false);
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(ok);
    };
    const child = spawn(program, args, { stdio: "ignore" });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(false);
    }, timeoutMs);
    child.once("error", () => finish(false));
    child.once("close", (code, signal) => finish(signal === null && code === 0));
  });
}

export async function refreshLinuxDesktopIntegration({
  applicationsDir,
  iconThemeDir,
  runCommand = defaultCommandRunner,
}: {
  applicationsDir: string;
  iconThemeDir: string;
  runCommand?: RefreshCommandRunner;
}): Promise<{ desktopDbUpdated: boolean; iconCacheUpdated: boolean }> {
  const run = async (command: string[]): Promise<boolean> => {
    try {
      return (await runCommand(command, DESKTOP_INTEGRATION_TIMEOUT_MS)) === true;
    } catch {
      return false;
    }
  };
  const [desktopDbUpdated, iconCacheUpdated] = await Promise.all([
    run(["update-desktop-database", applicationsDir]),
    run(["gtk-update-icon-cache", "-f", "-t", iconThemeDir]),
  ]);
  return { desktopDbUpdated, iconCacheUpdated };
}

async function validateAppDir(appDir: string): Promise<void> {
  const root = await stat(appDir).catch(() => undefined);
  if (!root?.isDirectory()) throw new Error(`appDir is not a directory: ${appDir}`);
  for (const relative of ["overseer", "overseer.png", join("Helpers", "overseerd")]) {
    const info = await stat(join(appDir, relative)).catch(() => undefined);
    if (!info || info.isDirectory()) {
      throw new Error(`appDir is missing required file ${relative}: ${appDir}`);
    }
  }
}

async function directorySizeBytes(path: string): Promise<number> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return 0;
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const entry of await readdir(path)) {
    total += await directorySizeBytes(join(path, entry));
  }
  return total;
}

function hasDpkgDeb(): boolean {
  const probe = spawnSync("dpkg-deb", ["--version"], { stdio: "ignore" });
  return !probe.error && probe.status === 0;
}

function runCommandOrThrow(command: string, args: string[], options: { cwd?: string } = {}): void {
  const result = spawnSync(command, args, { ...options, encoding: "utf8" });
  if (result.error) {
    throw new Error(`${command} failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `${command} failed (${result.status ?? "signal"}): ${result.stderr?.trim() ?? ""}`,
    );
  }
}

async function packDebWithTarAndAr(
  rootfs: string,
  packDir: string,
  outputPath: string,
): Promise<void> {
  const debianBinary = join(packDir, "debian-binary");
  const controlArchive = join(packDir, "control.tar.gz");
  const dataArchive = join(packDir, "data.tar.gz");
  await writeFile(debianBinary, "2.0\n", { mode: 0o644 });
  await chmod(debianBinary, 0o644);
  runCommandOrThrow("tar", [
    "--numeric-owner",
    "--owner=0",
    "--group=0",
    "-czf",
    controlArchive,
    "-C",
    join(rootfs, "DEBIAN"),
    ".",
  ]);
  runCommandOrThrow("tar", [
    "--numeric-owner",
    "--owner=0",
    "--group=0",
    "--exclude=./DEBIAN",
    "-czf",
    dataArchive,
    "-C",
    rootfs,
    ".",
  ]);
  runCommandOrThrow("ar", ["rc", outputPath, "debian-binary", "control.tar.gz", "data.tar.gz"], {
    cwd: packDir,
  });
}

function renderDebianControl({
  version,
  architecture,
  installedSizeKb,
  maintainer,
}: {
  version: string;
  architecture: DebianArchitecture;
  installedSizeKb: number;
  maintainer: string;
}): string {
  return [
    "Package: overseer",
    `Version: ${version}`,
    "Section: utils",
    "Priority: optional",
    `Architecture: ${architecture}`,
    `Maintainer: ${maintainer}`,
    `Installed-Size: ${installedSizeKb}`,
    "Depends: libgtk-3-0 | libgtk-3-0t64, libnss3, libasound2 | libasound2t64, libxss1",
    "Description: Voice-first desktop assistant",
    "",
  ].join("\n");
}

function renderDebianMaintainerScript(): string {
  return [
    "#!/bin/sh",
    "update-desktop-database /usr/share/applications || true",
    "gtk-update-icon-cache -f -t /usr/share/icons/hicolor || true",
    "exit 0",
    "",
  ].join("\n");
}

export async function buildLinuxDebPackage({
  appDir,
  version,
  arch = "x64",
  outputPath,
  maintainer = DEFAULT_MAINTAINER,
  allowDpkgDeb = true,
}: {
  appDir: string;
  version: string;
  arch?: LinuxArch;
  outputPath: string;
  maintainer?: string;
  allowDpkgDeb?: boolean;
}): Promise<{ outputPath: string; architecture: DebianArchitecture; version: string }> {
  const checkedVersion = validateVersion(version);
  const architecture = debianArchitecture(arch);
  const checkedMaintainer = validateMaintainer(maintainer);
  const resolvedAppDir = resolve(appDir);
  const resolvedOutput = resolve(outputPath);
  await validateAppDir(resolvedAppDir);
  await mkdir(dirname(resolvedOutput), { recursive: true });

  const tempDir = await mkdtemp(join(tmpdir(), "overseer-deb-"));
  const rootfs = join(tempDir, "rootfs");
  try {
    for (const dir of [
      "opt",
      "usr",
      "usr/bin",
      "usr/share",
      "usr/share/icons",
      "usr/share/icons/hicolor",
      "usr/share/icons/hicolor/512x512",
      "usr/share/icons/hicolor/512x512/apps",
      "usr/share/applications",
    ]) {
      const full = join(rootfs, dir);
      await mkdir(full, { recursive: true, mode: 0o755 });
      await chmod(full, 0o755);
    }
    const stagedAppDir = join(rootfs, "opt/overseer");
    await cp(resolvedAppDir, stagedAppDir, { recursive: true, verbatimSymlinks: true });

    await symlink("/opt/overseer/overseer", join(rootfs, "usr/bin/overseer"));

    const iconPath = join(rootfs, "usr/share/icons/hicolor/512x512/apps", `${APP_ID}.png`);
    await copyFile(join(resolvedAppDir, "overseer.png"), iconPath);
    await chmod(iconPath, 0o644);

    const desktopEntry = join(rootfs, "usr/share/applications", `${APP_ID}.desktop`);
    await writeFile(desktopEntry, renderDesktopEntry(), { mode: 0o644 });
    await chmod(desktopEntry, 0o644);

    const installedSizeKb = Math.max(1, Math.ceil((await directorySizeBytes(rootfs)) / 1024));
    const debianDir = join(rootfs, "DEBIAN");
    await mkdir(debianDir, { recursive: true, mode: 0o755 });
    await chmod(debianDir, 0o755);
    const controlPath = join(debianDir, "control");
    await writeFile(
      controlPath,
      renderDebianControl({
        version: checkedVersion,
        architecture,
        installedSizeKb,
        maintainer: checkedMaintainer,
      }),
      { mode: 0o644 },
    );
    await chmod(controlPath, 0o644);
    for (const name of ["postinst", "postrm"]) {
      const scriptPath = join(debianDir, name);
      await writeFile(scriptPath, renderDebianMaintainerScript(), { mode: 0o755 });
      await chmod(scriptPath, 0o755);
    }

    await rm(resolvedOutput, { force: true });
    if (allowDpkgDeb && hasDpkgDeb()) {
      runCommandOrThrow("dpkg-deb", [
        "--build",
        "--root-owner-group",
        "-Zgzip",
        rootfs,
        resolvedOutput,
      ]);
    } else {
      await packDebWithTarAndAr(rootfs, tempDir, resolvedOutput);
    }
    return { outputPath: resolvedOutput, architecture, version: checkedVersion };
  } catch (error) {
    await rm(resolvedOutput, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export function renderArchPkgbuild({
  version,
  sha256,
  sourceUrl,
  arch = "x64",
}: {
  version: string;
  sha256: string;
  sourceUrl: string;
  arch?: LinuxArch | ArchArchitecture;
}): string {
  const checkedVersion = validateVersion(version);
  const checkedSha256 = validateSha256(sha256);
  const checkedSourceUrl = validateSourceUrl(sourceUrl);
  const architecture = archPackageArchitecture(arch);
  const desktopEntry = renderDesktopEntry();
  const desktopEntryLines = desktopEntry.trimEnd().split("\n");
  return [
    `# Maintainer: ${DEFAULT_MAINTAINER}`,
    "pkgname=overseer-bin",
    `pkgver=${checkedVersion}`,
    "pkgrel=1",
    "pkgdesc='Voice-first desktop assistant'",
    `arch=('${architecture}')`,
    "url='https://github.com/becksclair/overseer'",
    "license=('custom')",
    "depends=('gtk3' 'nss' 'alsa-lib' 'libxss' 'libx11' 'libxcomposite' 'libxdamage' 'libxrandr' 'libxkbcommon' 'at-spi2-atk' 'cups' 'expat' 'pango' 'cairo' 'libnotify')",
    "optdepends=('sky-cua' 'grim' 'slurp' 'wl-clipboard')",
    "provides=('overseer')",
    "conflicts=('overseer')",
    "options=(!strip !debug)",
    `source=("\${pkgname}-\${pkgver}.tar.gz::${checkedSourceUrl}")`,
    `sha256sums=('${checkedSha256}')`,
    "",
    "package() {",
    '  install -d "$pkgdir/opt"',
    '  cp -a "$srcdir/Overseer" "$pkgdir/opt/overseer"',
    '  install -d "$pkgdir/usr/bin"',
    '  ln -s /opt/overseer/overseer "$pkgdir/usr/bin/overseer"',
    '  install -d "$pkgdir/usr/share/applications"',
    '  install -d "$pkgdir/usr/share/icons/hicolor/512x512/apps"',
    `  install -m 0644 "$srcdir/Overseer/overseer.png" "$pkgdir/usr/share/icons/hicolor/512x512/apps/${APP_ID}.png"`,
    `  cat > "$pkgdir/usr/share/applications/${APP_ID}.desktop" <<'EOF'`,
    ...desktopEntryLines,
    "EOF",
    `  chmod 0644 "$pkgdir/usr/share/applications/${APP_ID}.desktop"`,
    "}",
    "",
  ].join("\n");
}

export function parseCliArgs(args: string[]) {
  let mode: "deb" | "pkgbuild" | undefined;
  let appDir: string | undefined;
  let version: string | undefined;
  let arch: string | undefined;
  let output: string | undefined;
  let sha256: string | undefined;
  let sourceUrl: string | undefined;

  const takeValue = (flag: string, index: number): string => {
    const value = args[index];
    if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
    return value;
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--deb" || arg === "--pkgbuild") {
      if (mode && mode !== arg.slice(2)) {
        throw new Error("Choose either --deb or --pkgbuild, not both");
      }
      mode = arg.slice(2) as "deb" | "pkgbuild";
    } else if (arg === "--app-dir") appDir = takeValue(arg, ++i);
    else if (arg === "--version") version = takeValue(arg, ++i);
    else if (arg === "--arch") arch = takeValue(arg, ++i);
    else if (arg === "--output") output = takeValue(arg, ++i);
    else if (arg === "--sha256") sha256 = takeValue(arg, ++i);
    else if (arg === "--url") sourceUrl = takeValue(arg, ++i);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!mode) throw new Error("Choose --deb or --pkgbuild");
  return { mode, appDir, version, arch, output, sha256, sourceUrl };
}

async function runCli(args: string[]): Promise<void> {
  const parsed = parseCliArgs(args);
  if (parsed.mode === "deb") {
    if (!parsed.appDir) throw new Error("--app-dir is required with --deb");
    if (!parsed.version) throw new Error("--version is required with --deb");
    if (!parsed.output) throw new Error("--output is required with --deb");
    const built = await buildLinuxDebPackage({
      appDir: parsed.appDir,
      version: parsed.version,
      arch: (parsed.arch ?? "x64") as LinuxArch,
      outputPath: parsed.output,
    });
    console.log(`Built ${built.outputPath}`);
  } else {
    if (!parsed.version) throw new Error("--version is required with --pkgbuild");
    if (!parsed.sha256) throw new Error("--sha256 is required with --pkgbuild");
    if (!parsed.sourceUrl) throw new Error("--url is required with --pkgbuild");
    const output = parsed.output ?? "PKGBUILD";
    const pkgbuild = renderArchPkgbuild({
      version: parsed.version,
      sha256: parsed.sha256,
      sourceUrl: parsed.sourceUrl,
      ...(parsed.arch ? { arch: parsed.arch as LinuxArch } : {}),
    });
    const outputPath = resolve(output);
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, pkgbuild, { mode: 0o644 });
    console.log(`Wrote ${outputPath}`);
  }
}

if (import.meta.main) {
  try {
    await runCli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
