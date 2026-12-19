/**
 * Build and verify a packaged Linux desktop bundle for Overseer.
 *
 * Assembles the app from Electron's Linux distribution plus the built desktop payload, stages
 * `electron-wayland-clickthrough.linux-x64-gnu.node` (required for `--publishable` x64 builds),
 * compiles the bundled `overseerd` helper into `Helpers/overseerd` beside `Resources/overseerd`,
 * packs `Overseer-<version>-linux-<arch>.tar.gz`, and verifies the extracted helper passes the
 * offline startup and Brain recall smoke check before finalizing the archive.
 *
 * Usage: bun run release:linux [--publishable] [--output dist/linux] [--install] [--install-dir ~/.local/opt/overseer]
 */
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fingerprintEd25519SpkiBase64 } from "../apps/desktop/src/linux-release-signature.ts";
import {
  buildDesktopArtifacts,
  EWC_NATIVE_NAME,
  EWC_PREBUILT_REPO,
  EWC_PREBUILT_TAG,
} from "./build-desktop.ts";
import { buildBundledDaemon } from "./build-mac-app.ts";
import { refreshLinuxDesktopIntegration, type RefreshCommandRunner } from "./linux-packaging.ts";
import { readOptionalReleaseConfig, readReleaseConfig, releaseEnvPath } from "./release-config.ts";

const projectRoot = resolve(import.meta.dir, "..");
const APP_ID = "com.heliasar.overseer";

function run(command: string[], options: { quiet?: boolean } = {}): string {
  const result = Bun.spawnSync(command, {
    cwd: projectRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!result.success) {
    throw new Error(
      `${command.join(" ")} failed (${result.exitCode}): ${result.stderr.toString().trim()}`,
    );
  }
  const output = result.stdout.toString();
  if (!options.quiet && output.trim()) console.log(output.trim());
  return output;
}

async function electronDistDir(): Promise<string> {
  const electron = (await import(
    resolve(projectRoot, "apps/desktop/node_modules/electron/index.js")
  )) as { default: string };
  return dirname(resolve(electron.default));
}

export async function verifyArchivedLinuxHelper(
  archive: string,
  check: (mode: string, command: string[]) => Promise<void> = async (mode, command) =>
    (await import("./smoke-offline-startup.ts")).smoke(mode, command),
  extract: (archivePath: string, into: string) => void = (from, into) =>
    void run(["tar", "-xzf", from, "-C", into], { quiet: true }),
): Promise<void> {
  const extracted = await mkdtemp(join(tmpdir(), "overseer-linux-archived-helper-"));
  try {
    extract(archive, extracted);
    await check("archived helper", [join(extracted, "Overseer/Helpers/overseerd")]);
  } catch (error) {
    await rm(archive, { force: true });
    throw new Error(`The archived Linux overseerd failed its startup check; removed ${archive}`, {
      cause: error,
    });
  } finally {
    await rm(extracted, { recursive: true, force: true });
  }
}

function formatDesktopExecPath(execPath: string): string {
  if (!execPath || /[\r\n\0]/u.test(execPath)) {
    throw new Error("Desktop entry Exec path contains disallowed control characters");
  }
  const escaped = execPath.replaceAll("%", "%%");
  if (/[\s"'\\$`<>~|&;?*#()]/u.test(escaped)) {
    const quoted = escaped
      .replaceAll("\\", "\\\\")
      .replaceAll('"', '\\"')
      .replaceAll("$", "\\$")
      .replaceAll("`", "\\`");
    return `"${quoted}"`;
  }
  return escaped;
}

export function renderLinuxDesktopEntry(execPath: string): string {
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Version=1.0",
    "Name=Overseer",
    "Comment=Voice-first desktop assistant",
    `Exec=${formatDesktopExecPath(execPath)} %U`,
    `Icon=${APP_ID}`,
    "Terminal=false",
    "Categories=Utility;AudioVideo;",
    `StartupWMClass=${APP_ID}`,
    "StartupNotify=true",
    "",
  ].join("\n");
}

async function pathExistsEntry(path: string): Promise<boolean> {
  return Boolean(await lstat(path).catch(() => undefined));
}

export async function installLinuxApp(
  sourceAppDir: string,
  installRoot?: string,
  home = homedir(),
  options: {
    skipDesktopRefresh?: boolean;
    runRefreshCommand?: RefreshCommandRunner;
  } = {},
): Promise<{
  installDir: string;
  binLink: string;
  desktopEntry: string;
  iconPath: string;
  desktopIntegration: { desktopDbUpdated: boolean; iconCacheUpdated: boolean };
}> {
  const targetDir = resolve(installRoot ?? join(home, ".local/opt/overseer"));
  const parentDir = dirname(targetDir);
  await mkdir(parentDir, { recursive: true });
  const stageDir = await mkdtemp(join(parentDir, ".overseer-install-"));
  const stagedApp = join(stageDir, "Overseer");
  const backupDir = `${targetDir}.prev-${process.pid}`;
  let movedPrevious = false;
  try {
    run(["cp", "-a", sourceAppDir, stagedApp], { quiet: true });
    if (await pathExistsEntry(targetDir)) {
      await rm(backupDir, { recursive: true, force: true });
      await rename(targetDir, backupDir);
      movedPrevious = true;
    }
    try {
      await rename(stagedApp, targetDir);
    } catch (error) {
      if (
        movedPrevious &&
        (await pathExistsEntry(backupDir)) &&
        !(await pathExistsEntry(targetDir))
      ) {
        await rename(backupDir, targetDir).catch(() => undefined);
      }
      throw error;
    }
    if (movedPrevious) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
    }
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
  }

  const binDir = join(home, ".local/bin");
  await mkdir(binDir, { recursive: true });
  const binLink = join(binDir, "overseer");
  const execTarget = join(targetDir, "overseer");
  const tempLink = join(binDir, `.overseer.tmp-${process.pid}`);
  await rm(tempLink, { force: true });
  try {
    await symlink(execTarget, tempLink);
    await rename(tempLink, binLink);
  } catch (error) {
    await rm(tempLink, { force: true }).catch(() => undefined);
    throw error;
  }

  const iconDir = join(home, ".local/share/icons/hicolor/512x512/apps");
  await mkdir(iconDir, { recursive: true });
  const iconPath = join(iconDir, `${APP_ID}.png`);
  await copyFile(join(targetDir, "overseer.png"), iconPath);

  const appDir = join(home, ".local/share/applications");
  await mkdir(appDir, { recursive: true });
  const desktopEntry = join(appDir, `${APP_ID}.desktop`);
  await writeFile(desktopEntry, renderLinuxDesktopEntry(binLink), { mode: 0o644 });

  const desktopIntegration = options.skipDesktopRefresh
    ? { desktopDbUpdated: false, iconCacheUpdated: false }
    : await refreshLinuxDesktopIntegration({
        applicationsDir: appDir,
        iconThemeDir: join(home, ".local/share/icons/hicolor"),
        ...(options.runRefreshCommand ? { runCommand: options.runRefreshCommand } : {}),
      });

  return { installDir: targetDir, binLink, desktopEntry, iconPath, desktopIntegration };
}

async function awaitBoth<A, B>(first: Promise<A>, second: Promise<B>): Promise<[A, B]> {
  const [firstResult, secondResult] = await Promise.allSettled([first, second]);
  if (firstResult.status === "rejected") throw firstResult.reason;
  if (secondResult.status === "rejected") throw secondResult.reason;
  return [firstResult.value, secondResult.value];
}

export function resolvePublishableLinuxSigningPublicKey(
  publishable: boolean,
  explicitKey?: string,
): string {
  if (!publishable) return "";
  const key = (
    explicitKey ??
    readOptionalReleaseConfig("OVERSEER_LINUX_SIGNING_PUBLIC_KEY")
      .OVERSEER_LINUX_SIGNING_PUBLIC_KEY ??
    ""
  ).trim();
  if (!key) {
    throw new Error(
      `OVERSEER_LINUX_SIGNING_PUBLIC_KEY is required for publishable Linux builds: set it in ${releaseEnvPath()} or the environment`,
    );
  }
  try {
    fingerprintEd25519SpkiBase64(key);
  } catch (error) {
    throw new Error(
      `OVERSEER_LINUX_SIGNING_PUBLIC_KEY must be a valid base64 Ed25519 SPKI DER public key: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return key;
}

export async function buildLinuxApp(
  outputRoot: string,
  publishable = false,
): Promise<{ appRoot: string; archive: string; version: string }> {
  if (process.platform !== "linux") {
    throw new Error("Linux Overseer release bundles can only be built on Linux");
  }
  const updatesOrigin = publishable
    ? readReleaseConfig("OVERSEER_UPDATES_ORIGIN").OVERSEER_UPDATES_ORIGIN
    : "";
  const linuxSigningPublicKey = resolvePublishableLinuxSigningPublicKey(publishable);
  const version = (
    JSON.parse(await readFile(join(projectRoot, "package.json"), "utf8")) as {
      version: string;
    }
  ).version;

  const resolvedOutput = resolve(outputRoot);
  const appRoot = join(resolvedOutput, "Overseer");
  await rm(appRoot, { recursive: true, force: true });
  await mkdir(resolvedOutput, { recursive: true });

  run(["cp", "-a", await electronDistDir(), appRoot], { quiet: true });
  await rm(join(appRoot, "resources/default_app.asar"), { force: true });
  await rename(join(appRoot, "electron"), join(appRoot, "overseer"));
  await chmod(join(appRoot, "overseer"), 0o755);

  const payload = join(appRoot, "resources/app");
  await mkdir(payload, { recursive: true });
  // Desktop payload writes to resources/app/dist while the daemon writes to Helpers/overseerd
  // and Resources/overseerd, so both builds run concurrently without overlapping outputs.
  const [, daemon] = await awaitBoth(
    buildDesktopArtifacts({
      outputRoot: join(payload, "dist"),
      updatesOrigin,
      linuxSigningPublicKey,
    }),
    buildBundledDaemon(appRoot),
  );
  if (publishable && process.arch === "x64") {
    const clickthroughAddon = join(payload, "dist", EWC_NATIVE_NAME);
    if (!existsSync(clickthroughAddon)) {
      throw new Error(
        `Publishable Linux x64 builds require ${EWC_NATIVE_NAME} (set EWC_NATIVE_PATH, authenticate gh for ${EWC_PREBUILT_REPO} ${EWC_PREBUILT_TAG}, or build ~/projects/electron-wayland-clickthrough)`,
      );
    }
  }
  for (const page of ["renderer.html", "bubble.html"]) {
    await cp(join(projectRoot, "apps/desktop", page), join(payload, page));
  }
  await writeFile(
    join(payload, "package.json"),
    `${JSON.stringify({ name: "overseer", productName: "Overseer", version, main: "dist/main.cjs" }, null, 2)}\n`,
  );
  await copyFile(
    join(projectRoot, "assets/branding/overseer-orb-icon.png"),
    join(appRoot, "overseer.png"),
  );

  await chmod(daemon, 0o755);
  if (run([daemon, "--version"], { quiet: true }).trim() !== `overseerd ${version}`) {
    throw new Error("Bundled overseerd version does not match the app");
  }

  const archiveName = `Overseer-${version}-linux-${process.arch}.tar.gz`;
  const archive = join(resolvedOutput, archiveName);
  const staging = `${archive}.unverified`;
  await rm(archive, { force: true });
  await rm(staging, { force: true });
  run(["tar", "-czf", staging, "-C", resolvedOutput, "Overseer"], { quiet: true });
  await verifyArchivedLinuxHelper(staging);
  await rename(staging, archive);

  console.log(`Built ${appRoot}`);
  console.log(`Bundled ${daemon}`);
  console.log(`Packed ${archive}`);
  return { appRoot, archive, version };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let output = join(projectRoot, "dist/linux");
  let publishable = false;
  let install = false;
  let installDir: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--publishable") publishable = true;
    else if (arg === "--install") install = true;
    else if (arg === "--output") {
      const raw = args[++i];
      if (!raw || raw.startsWith("-")) throw new Error("--output requires a directory");
      output = resolve(raw);
    } else if (arg === "--install-dir") {
      const raw = args[++i];
      if (!raw || raw.startsWith("-")) throw new Error("--install-dir requires a directory");
      installDir = resolve(raw);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const built = await buildLinuxApp(output, publishable);
  if (install) {
    const installed = await installLinuxApp(built.appRoot, installDir);
    console.log(`Installed ${installed.installDir} (${installed.binLink})`);
  }
}
