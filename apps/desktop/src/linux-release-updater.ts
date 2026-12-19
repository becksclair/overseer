import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createWriteStream, existsSync, realpathSync } from "node:fs";
import { access, copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { App, BrowserWindow, IpcMain } from "electron";
import {
  fingerprintEd25519SpkiBase64,
  formatLinuxReleaseSigningPayload,
  verifyLinuxReleaseSignature,
} from "./linux-release-signature.ts";
import type { MacUpdateState } from "./mac-release-updater.ts";
import {
  RELEASE_UPDATE_POLL_INTERVAL_MS,
  type ReleaseUpdaterController,
} from "./auto-update-coordinator.ts";

/** Set by scripts/build-desktop.ts. Only publishable builds carry an origin and pinned key. */
declare const OVERSEER_UPDATES_ORIGIN: string;
declare const OVERSEER_LINUX_SIGNING_PUBLIC_KEY: string;

const execFileAsync = promisify(execFile);
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const TAR_NUMERIC_LINE_RE =
  /^([-dl][rwxstST-]{9}[.+]?)\s+\d+\/\d+\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2} (.*)$/u;
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const DOWNLOAD_STALL_TIMEOUT_MS = 60_000;
const DOWNLOAD_MAX_DURATION_MS = 20 * 60 * 1000;
const STAGING_PREFIX = ".overseer-update-";
const APP_ID = "com.heliasar.overseer";
const DESKTOP_REFRESH_TIMEOUT_MS = 3_000;

export type LinuxDesktopRefreshRunner = (
  command: string[],
  timeoutMs: number,
) => boolean | Promise<boolean>;

export type LinuxUpdateFeed = {
  version: string;
  name: string;
  url: string;
  sha256: string;
  size: number;
  signature?: string;
  signer?: string;
};

export function parseSemverTuple(raw: string): [number, number, number] | undefined {
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isNewerSemver(candidate: string, current: string): boolean {
  const next = parseSemverTuple(candidate);
  const base = parseSemverTuple(current);
  if (!next || !base) return false;
  for (let i = 0; i < 3; i += 1) {
    if (next[i]! > base[i]!) return true;
    if (next[i]! < base[i]!) return false;
  }
  return false;
}

export function parseLinuxUpdateFeed(
  raw: unknown,
  updatesOrigin: string,
  arch: string = process.arch,
  pinnedPublicKey?: string,
): LinuxUpdateFeed {
  if (!raw || typeof raw !== "object") throw new Error("Invalid Linux update feed payload");
  const record = raw as Record<string, unknown>;
  const version = typeof record.version === "string" ? record.version.trim() : "";
  const name = typeof record.name === "string" ? record.name.trim() : `Overseer ${version}`;
  const url = typeof record.url === "string" ? record.url.trim() : "";
  const sha256 = typeof record.sha256 === "string" ? record.sha256.trim().toLowerCase() : "";
  const size = typeof record.size === "number" ? record.size : NaN;

  let signature: string | undefined;
  if (record.signature !== undefined) {
    if (
      typeof record.signature !== "string" ||
      !record.signature ||
      record.signature !== record.signature.trim()
    ) {
      throw new Error("Invalid Linux update signature");
    }
    signature = record.signature;
  }

  let signer: string | undefined;
  if (record.signer !== undefined) {
    if (typeof record.signer !== "string") {
      throw new Error("Invalid Linux update signer");
    }
    const normalizedSigner = record.signer.trim().toLowerCase();
    if (!SHA256_RE.test(normalizedSigner)) {
      throw new Error("Invalid Linux update signer");
    }
    signer = normalizedSigner;
  }

  if ((signature !== undefined) !== (signer !== undefined)) {
    throw new Error("Linux update feed must include both signature and signer");
  }

  if (!parseSemverTuple(version)) throw new Error("Invalid Linux update version");
  if (!SHA256_RE.test(sha256)) throw new Error("Invalid Linux update sha256");
  if (!Number.isInteger(size) || size <= 0 || size > MAX_ARCHIVE_BYTES) {
    throw new Error("Invalid Linux update size");
  }

  const originUrl = new URL(updatesOrigin);
  if (originUrl.protocol !== "https:" || originUrl.username || originUrl.password) {
    throw new Error("Updates origin must use HTTPS without credentials");
  }
  const filename = `Overseer-${version}-linux-${arch}.tar.gz`;
  const artifactUrl = new URL(url);
  const expectedPath = `${originUrl.pathname.replace(/\/+$/, "")}/releases/v${version}/${filename}`;
  if (
    artifactUrl.protocol !== "https:" ||
    artifactUrl.origin !== originUrl.origin ||
    artifactUrl.username ||
    artifactUrl.password ||
    artifactUrl.search ||
    artifactUrl.hash ||
    artifactUrl.pathname !== expectedPath
  ) {
    throw new Error("Linux update artifact URL is outside the configured release origin");
  }

  if (pinnedPublicKey !== undefined) {
    fingerprintEd25519SpkiBase64(pinnedPublicKey);
    if (!signature || !signer) {
      throw new Error("Linux update feed is missing required signature or signer");
    }
    const payload = formatLinuxReleaseSigningPayload({
      version,
      arch,
      filename,
      size,
      sha256,
    });
    const verified = verifyLinuxReleaseSignature({
      payload,
      signatureBase64: signature,
      expectedPublicKeyBase64: pinnedPublicKey,
      expectedSigner: signer,
    });
    if (!verified) {
      throw new Error("Linux update feed signature verification failed");
    }
  }

  return {
    version,
    name,
    url: artifactUrl.toString(),
    sha256,
    size,
    ...(signature && signer ? { signature, signer } : {}),
  };
}

export async function resolveWritableLinuxInstallRoot(
  execPath: string,
): Promise<string | undefined> {
  try {
    const realExec = realpathSync(execPath);
    if (basename(realExec) !== "overseer") return undefined;
    const installRoot = dirname(realExec);
    if (
      !existsSync(join(installRoot, "resources/app/package.json")) ||
      !existsSync(join(installRoot, "Helpers/overseerd"))
    ) {
      return undefined;
    }
    await access(dirname(installRoot), constants.W_OK);
    await access(installRoot, constants.W_OK);
    return installRoot;
  } catch {
    return undefined;
  }
}

function hasControlOrEscape(value: string): boolean {
  return /[\p{Cc}\\]/u.test(value);
}

/**
 * Inspect `tar -tvzf --numeric-owner` listing (under `LC_ALL=C TZ=UTC`) before extraction and
 * reject path traversal, absolute paths, owner spoofing, leading spaces, hardlinks, device nodes,
 * setuid/setgid bits, ambiguous symlink separators, and symlinks or symlink chains escaping
 * `Overseer/`.
 */
export function validateLinuxTarListing(verboseListing: string): void {
  const lines = verboseListing.split(/\r?\n/u).filter((line) => line.length > 0);
  if (lines.length === 0) throw new Error("Linux update archive is empty");
  const symlinkPaths = new Set<string>();
  const seenEntries: string[] = [];

  for (const line of lines) {
    const match = TAR_NUMERIC_LINE_RE.exec(line);
    if (!match?.[1] || match[2] === undefined) {
      throw new Error(`Malformed or disallowed tar listing line: ${line.slice(0, 80)}`);
    }
    const modeField = match[1];
    const typeChar = modeField[0];
    if (/[sS]/u.test(modeField.slice(1, 10))) {
      throw new Error("Disallowed setuid/setgid mode bit in Linux update archive");
    }
    const rawEntry = match[2];
    if (!rawEntry || hasControlOrEscape(rawEntry)) {
      throw new Error("Disallowed escape or control character in tar entry");
    }
    let entryPath = rawEntry;
    let linkTarget: string | undefined;
    if (typeChar === "l") {
      const parts = rawEntry.split(" -> ");
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        throw new Error(`Ambiguous symlink entry in archive: ${rawEntry}`);
      }
      entryPath = parts[0];
      linkTarget = parts[1];
    }
    if (entryPath.startsWith(" ") || isAbsolute(entryPath) || entryPath.startsWith("/")) {
      throw new Error(`Unsafe tar entry path rejected: ${entryPath}`);
    }
    const rawSegments = entryPath.replace(/\/+$/u, "").split("/");
    if (rawSegments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      throw new Error(`Tar entry contains unsafe path segment: ${entryPath}`);
    }
    const normalized = rawSegments.join("/");
    if (normalized !== "Overseer" && !normalized.startsWith("Overseer/")) {
      throw new Error(`Tar entry escapes Overseer root: ${entryPath}`);
    }
    // Reject any entry traversing through an already-declared symlink prefix.
    for (let depth = 1; depth < rawSegments.length; depth += 1) {
      const ancestor = rawSegments.slice(0, depth).join("/");
      if (symlinkPaths.has(ancestor)) {
        throw new Error(`Tar entry traverses through symlink ancestor: ${entryPath}`);
      }
    }
    seenEntries.push(normalized);
    if (typeChar === "l") {
      if (!linkTarget || isAbsolute(linkTarget) || linkTarget.startsWith("/")) {
        throw new Error(`Unsafe symlink target in archive: ${entryPath}`);
      }
      const targetSegments = linkTarget.split("/");
      if (targetSegments.some((segment) => segment === "")) {
        throw new Error(`Malformed symlink target in archive: ${entryPath}`);
      }
      const resolvedTarget = normalize(join(dirname(normalized), linkTarget));
      if (resolvedTarget !== "Overseer" && !resolvedTarget.startsWith("Overseer/")) {
        throw new Error(`Symlink target escapes Overseer root: ${entryPath}`);
      }
      symlinkPaths.add(normalized);
    }
  }

  // Also ensure no entry appearing *before* a symlink has a symlink declared at one of its ancestors.
  for (const entry of seenEntries) {
    const segments = entry.split("/");
    for (let depth = 1; depth < segments.length; depth += 1) {
      if (symlinkPaths.has(segments.slice(0, depth).join("/"))) {
        throw new Error(`Archive contains conflicting symlink ancestor for: ${entry}`);
      }
    }
  }
}

async function verifyExtractedTree(rootDir: string): Promise<void> {
  const realRoot = realpathSync(rootDir);
  const stack = [realRoot];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = await readdir(current);
    for (const name of entries) {
      const fullPath = join(current, name);
      const stat = await lstat(fullPath);
      if ((stat.mode & 0o6000) !== 0) {
        throw new Error(`Extracted entry has setuid/setgid bit: ${fullPath}`);
      }
      if (stat.isSymbolicLink()) {
        const resolved = realpathSync(fullPath);
        const rel = relative(realRoot, resolved);
        if (rel.startsWith("..") || isAbsolute(rel)) {
          throw new Error(`Extracted symlink escapes staged app root: ${fullPath}`);
        }
        continue;
      }
      if (stat.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (!stat.isFile()) {
        throw new Error(`Disallowed extracted file type: ${fullPath}`);
      }
    }
  }
}

async function downloadAndVerifyTarball(
  feed: LinuxUpdateFeed,
  archivePath: string,
  fetchImpl: typeof fetch,
  timeouts: { stallMs?: number; maxDurationMs?: number } = {},
): Promise<{ size: number; sha256: string }> {
  const stallMs = timeouts.stallMs ?? DOWNLOAD_STALL_TIMEOUT_MS;
  const maxDurationMs = timeouts.maxDurationMs ?? DOWNLOAD_MAX_DURATION_MS;
  const controller = new AbortController();
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const resetStallTimer = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      controller.abort(new Error("Update download stalled"));
    }, stallMs);
  };
  const overallTimer = setTimeout(() => {
    controller.abort(new Error("Update download timed out"));
  }, maxDurationMs);
  resetStallTimer();

  const hash = createHash("sha256");
  let totalBytes = 0;
  try {
    const response = await fetchImpl(feed.url, {
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
    });
    if (response.status !== 200 || !response.body) {
      throw new Error(`Update download returned HTTP ${response.status}`);
    }
    resetStallTimer();
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        resetStallTimer();
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        totalBytes += buf.byteLength;
        if (totalBytes > feed.size) {
          callback(new Error("Update archive exceeded advertised size"));
          return;
        }
        hash.update(buf);
        callback(null, buf);
      },
    });
    const writer = createWriteStream(archivePath, { mode: 0o600 });
    const source = Readable.fromWeb(response.body as never);
    await pipeline(source, meter, writer, { signal: controller.signal });
  } catch (error) {
    await rm(archivePath, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    clearTimeout(overallTimer);
  }
  const digest = hash.digest("hex");
  if (totalBytes !== feed.size || digest !== feed.sha256) {
    await rm(archivePath, { force: true }).catch(() => undefined);
    throw new Error("Update archive failed size or SHA-256 verification");
  }
  return { size: totalBytes, sha256: digest };
}

export async function stageLinuxUpdate(options: {
  feed: LinuxUpdateFeed;
  installRoot: string;
  arch?: string;
  pinnedPublicKey?: string;
  fetchImpl?: typeof fetch;
  downloadStallTimeoutMs?: number;
  downloadMaxDurationMs?: number;
}): Promise<{ stageRoot: string; stagedAppDir: string }> {
  const parentDir = dirname(options.installRoot);
  const stageRoot = await mkdtemp(join(parentDir, STAGING_PREFIX));
  const archivePath = join(stageRoot, "update.tar.gz");
  const extractDir = join(stageRoot, "extracted");
  const tarEnv = { ...process.env, LC_ALL: "C", TZ: "UTC" };
  try {
    const downloaded = await downloadAndVerifyTarball(
      options.feed,
      archivePath,
      options.fetchImpl ?? fetch,
      {
        stallMs: options.downloadStallTimeoutMs,
        maxDurationMs: options.downloadMaxDurationMs,
      },
    );
    if (options.pinnedPublicKey !== undefined) {
      fingerprintEd25519SpkiBase64(options.pinnedPublicKey);
      const targetArch = options.arch ?? process.arch;
      if (!options.feed.signature || !options.feed.signer) {
        throw new Error("Linux update is missing required signature or signer");
      }
      const payload = formatLinuxReleaseSigningPayload({
        version: options.feed.version,
        arch: targetArch,
        filename: `Overseer-${options.feed.version}-linux-${targetArch}.tar.gz`,
        size: downloaded.size,
        sha256: downloaded.sha256,
      });
      if (
        !verifyLinuxReleaseSignature({
          payload,
          signatureBase64: options.feed.signature,
          expectedPublicKeyBase64: options.pinnedPublicKey,
          expectedSigner: options.feed.signer,
        })
      ) {
        throw new Error("Downloaded Linux update archive failed Ed25519 signature verification");
      }
    }
    const { stdout } = await execFileAsync("tar", ["-tvzf", archivePath, "--numeric-owner"], {
      env: tarEnv,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30_000,
    });
    validateLinuxTarListing(stdout);
    await mkdir(extractDir, { mode: 0o700, recursive: true });
    await execFileAsync(
      "tar",
      ["-xzf", archivePath, "--no-same-owner", "--no-same-permissions", "-C", extractDir],
      { env: tarEnv, timeout: 120_000 },
    );
    await rm(archivePath, { force: true });

    const topEntries = await readdir(extractDir);
    if (topEntries.length !== 1 || topEntries[0] !== "Overseer") {
      throw new Error(`Unexpected top-level archive entries: ${topEntries.join(", ")}`);
    }
    const stagedAppDir = join(extractDir, "Overseer");
    const stagedRootStat = await lstat(stagedAppDir);
    if (!stagedRootStat.isDirectory() || stagedRootStat.isSymbolicLink()) {
      throw new Error("Staged Overseer root is not a directory");
    }
    await verifyExtractedTree(stagedAppDir);

    const appExec = join(stagedAppDir, "overseer");
    const helperExec = join(stagedAppDir, "Helpers/overseerd");
    const pkgJson = join(stagedAppDir, "resources/app/package.json");
    const helperResources = join(stagedAppDir, "Resources/overseerd");
    for (const candidate of [appExec, helperExec]) {
      const stat = await lstat(candidate);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error(`Expected regular executable file at ${candidate}`);
      }
      await access(candidate, constants.X_OK);
    }
    const pkgStat = await lstat(pkgJson);
    if (!pkgStat.isFile() || pkgStat.isSymbolicLink()) {
      throw new Error("Staged Linux update is missing resources/app/package.json");
    }
    const resourcesStat = await lstat(helperResources);
    if (!resourcesStat.isDirectory() || resourcesStat.isSymbolicLink()) {
      throw new Error("Staged Linux update is missing Resources/overseerd");
    }
    return { stageRoot, stagedAppDir };
  } catch (error) {
    await rm(stageRoot, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function swapLinuxInstallDirectory(
  installRoot: string,
  stagedAppDir: string,
): Promise<void> {
  const backupRoot = `${installRoot}.prev-${process.pid}`;
  await rm(backupRoot, { recursive: true, force: true });
  await rename(installRoot, backupRoot);
  try {
    await rename(stagedAppDir, installRoot);
  } catch (error) {
    if (existsSync(backupRoot) && !existsSync(installRoot)) {
      await rename(backupRoot, installRoot).catch(() => undefined);
    }
    throw error;
  }
  await rm(backupRoot, { recursive: true, force: true }).catch(() => undefined);
}

function defaultDesktopRefreshRunner(command: string[], timeoutMs: number): Promise<boolean> {
  const [program, ...args] = command;
  if (!program) return Promise.resolve(false);
  return new Promise((resolvePromise) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise(ok);
    };
    let child;
    try {
      child = spawn(program, args, { stdio: "ignore" });
    } catch {
      finish(false);
      return;
    }
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(false);
    }, timeoutMs);
    timer.unref?.();
    child.once("error", () => finish(false));
    child.once("close", (code, signal) => finish(signal === null && code === 0));
  });
}

export async function refreshLinuxDesktopAfterUpdate(options: {
  installRoot: string;
  homeDir?: string;
  timeoutMs?: number;
  runCommand?: LinuxDesktopRefreshRunner;
}): Promise<{ iconUpdated: boolean; desktopDbUpdated: boolean; iconCacheUpdated: boolean }> {
  let homeDir: string;
  try {
    homeDir = options.homeDir ?? homedir();
  } catch {
    return { iconUpdated: false, desktopDbUpdated: false, iconCacheUpdated: false };
  }
  const timeoutMs = options.timeoutMs ?? DESKTOP_REFRESH_TIMEOUT_MS;
  const runCommand = options.runCommand ?? defaultDesktopRefreshRunner;

  let iconUpdated = false;
  const sourceIcon = join(options.installRoot, "overseer.png");
  const userIconPath = join(homeDir, ".local/share/icons/hicolor/512x512/apps", `${APP_ID}.png`);
  try {
    const [existingUserIcon, updatedAppIcon] = await Promise.all([
      lstat(userIconPath).catch(() => undefined),
      lstat(sourceIcon).catch(() => undefined),
    ]);
    if (existingUserIcon?.isFile() && updatedAppIcon?.isFile()) {
      await copyFile(sourceIcon, userIconPath);
      iconUpdated = true;
    }
  } catch {
    iconUpdated = false;
  }

  const run = async (command: string[]): Promise<boolean> => {
    try {
      return (await runCommand(command, timeoutMs)) === true;
    } catch {
      return false;
    }
  };

  const applicationsDir = join(homeDir, ".local/share/applications");
  const iconThemeDir = join(homeDir, ".local/share/icons/hicolor");
  const [desktopDbUpdated, iconCacheUpdated] = await Promise.all([
    run(["update-desktop-database", applicationsDir]),
    run(["gtk-update-icon-cache", "-f", "-t", iconThemeDir]),
  ]);
  return { iconUpdated, desktopDbUpdated, iconCacheUpdated };
}

async function sweepStaleLinuxUpdateStages(installRoot: string): Promise<void> {
  const parentDir = dirname(installRoot);
  const backupPrefix = `${basename(resolve(installRoot))}.prev-`;
  const entries = await readdir(parentDir).catch(() => [] as string[]);
  for (const name of entries) {
    if (name.startsWith(STAGING_PREFIX) || name.startsWith(backupPrefix)) {
      await rm(join(parentDir, name), { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export function installLinuxReleaseUpdater(
  window: BrowserWindow,
  allowClose: () => void,
  stopDaemon: () => Promise<void>,
  electron: {
    app: Pick<App, "isPackaged" | "getVersion" | "relaunch" | "quit" | "once">;
    ipcMain: Pick<IpcMain, "on">;
  },
  overrides?: {
    updatesOrigin?: string;
    pinnedPublicKey?: string;
    fetchImpl?: typeof fetch;
    platform?: NodeJS.Platform;
    execPath?: string;
    homeDir?: string;
    runDesktopRefreshCommand?: LinuxDesktopRefreshRunner;
    onState?: (state: MacUpdateState) => void;
    pollIntervalMs?: number;
  },
): ReleaseUpdaterController | undefined {
  const { app, ipcMain } = electron;
  const rawOrigin =
    overrides?.updatesOrigin ??
    (typeof OVERSEER_UPDATES_ORIGIN === "string" ? OVERSEER_UPDATES_ORIGIN : "");
  if ((overrides?.platform ?? process.platform) !== "linux" || !app.isPackaged || !rawOrigin) {
    return undefined;
  }

  const pinnedPublicKey = (
    overrides?.pinnedPublicKey ??
    (typeof OVERSEER_LINUX_SIGNING_PUBLIC_KEY === "string" ? OVERSEER_LINUX_SIGNING_PUBLIC_KEY : "")
  ).trim();
  try {
    if (!pinnedPublicKey) {
      throw new Error("Missing pinned OVERSEER_LINUX_SIGNING_PUBLIC_KEY");
    }
    fingerprintEd25519SpkiBase64(pinnedPublicKey);
  } catch (error) {
    console.warn(
      "Overseer Linux updater disabled (fail closed):",
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }

  const fetchImpl = overrides?.fetchImpl ?? fetch;
  const updatesOrigin = rawOrigin.replace(/\/+$/, "");
  let state: MacUpdateState | undefined;
  let checkInFlight = false;
  let installing = false;
  let installingExecPath: string | undefined;
  let readyUpdate:
    | { version: string; installRoot: string; stageRoot: string; stagedAppDir: string }
    | undefined;

  function publish(next: MacUpdateState) {
    state = next;
    console.info(`Overseer update (${app.getVersion()}): ${next}`);
    if (!window.webContents.isDestroyed()) window.webContents.send("release-update-state", state);
    overrides?.onState?.(next);
  }

  function failed(error: unknown) {
    console.warn("Overseer update failed:", error instanceof Error ? error.message : String(error));
    publish("failed");
    if (installing) {
      app.relaunch(installingExecPath ? { execPath: installingExecPath, args: [] } : undefined);
      app.quit();
    }
  }

  async function check() {
    if (
      checkInFlight ||
      installing ||
      state === "checking" ||
      state === "downloading" ||
      state === "ready"
    ) {
      return;
    }
    checkInFlight = true;
    try {
      const installRoot = await resolveWritableLinuxInstallRoot(
        overrides?.execPath ?? process.execPath,
      );
      if (!installRoot) return;
      publish("checking");
      await sweepStaleLinuxUpdateStages(installRoot);
      const feedUrl = `${updatesOrigin}/stable/linux-${process.arch}.json`;
      const response = await fetchImpl(feedUrl, {
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status !== 200) {
        throw new Error(`Linux update feed returned HTTP ${response.status}`);
      }
      const feed = parseLinuxUpdateFeed(
        await response.json(),
        updatesOrigin,
        process.arch,
        pinnedPublicKey,
      );
      if (!isNewerSemver(feed.version, app.getVersion())) {
        publish("current");
        return;
      }
      publish("downloading");
      const staged = await stageLinuxUpdate({
        feed,
        installRoot,
        arch: process.arch,
        pinnedPublicKey,
        fetchImpl,
      });
      readyUpdate = { version: feed.version, installRoot, ...staged };
      publish("ready");
    } catch (error) {
      failed(error);
    } finally {
      checkInFlight = false;
    }
  }

  async function install() {
    if (state !== "ready" || installing || !readyUpdate) return;
    installing = true;
    const pending = readyUpdate;
    installingExecPath = join(pending.installRoot, "overseer");
    try {
      allowClose();
      await stopDaemon();
      await swapLinuxInstallDirectory(pending.installRoot, pending.stagedAppDir);
      await rm(pending.stageRoot, { recursive: true, force: true }).catch(() => undefined);
      await refreshLinuxDesktopAfterUpdate({
        installRoot: pending.installRoot,
        homeDir: overrides?.homeDir,
        runCommand: overrides?.runDesktopRefreshCommand,
      }).catch(() => undefined);
      app.relaunch({ execPath: installingExecPath, args: [] });
      app.quit();
    } catch (error) {
      failed(error);
    }
  }

  window.webContents.on("did-finish-load", () => {
    if (state) window.webContents.send("release-update-state", state);
  });
  ipcMain.on("release-update-check", (event) => {
    if (event.sender === window.webContents) void check();
  });
  ipcMain.on("release-update-install", (event) => {
    if (event.sender !== window.webContents) return;
    void install();
  });

  void check();
  const interval = setInterval(
    () => void check(),
    overrides?.pollIntervalMs ?? RELEASE_UPDATE_POLL_INTERVAL_MS,
  );
  app.once("will-quit", () => clearInterval(interval));
  return {
    check: () => void check(),
    install,
    getState: () => state,
  };
}
