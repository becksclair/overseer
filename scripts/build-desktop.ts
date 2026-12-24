import { createHash } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const projectRoot = resolve(import.meta.dir, "..");
export const EWC_NATIVE_NAME = "electron-wayland-clickthrough.linux-x64-gnu.node";
export const EWC_PREBUILT_REPO = "becksclair/electron-wayland-clickthrough";
export const EWC_PREBUILT_TAG = "v0.2.0";
export const EWC_PREBUILT_SHA256 =
  "68a91274cc37e017d52cfac60c2ed1aa6f1b76a9125e1050541dbb4cb4dcbec3";
const EWC_DOWNLOAD_TIMEOUT_MS = 60_000;

export interface ResolveLinuxClickthroughOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  projectRootDir?: string;
  expectedSha256?: string;
}

export interface EnsureLinuxClickthroughOptions extends ResolveLinuxClickthroughOptions {
  findGh?: () => string | null;
  runGhDownload?: (command: string[]) => Promise<boolean>;
}

function isExistingFileSync(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isVerifiedCachedFileSync(filePath: string, expectedSha256: string): boolean {
  try {
    if (!lstatSync(filePath).isFile()) return false;
    const digest = createHash("sha256").update(readFileSync(filePath)).digest("hex");
    return digest === expectedSha256;
  } catch {
    return false;
  }
}

export function pinnedLinuxClickthroughCachePath(homeDir = homedir()): string {
  return resolve(
    homeDir,
    ".local",
    "lib",
    "electron-wayland-clickthrough",
    EWC_PREBUILT_TAG,
    EWC_NATIVE_NAME,
  );
}

export function resolveLinuxClickthroughArtifact(
  options: ResolveLinuxClickthroughOptions = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  if (platform !== "linux" || arch !== "x64") return undefined;

  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const rootDir = options.projectRootDir ?? projectRoot;
  const expectedSha256 = options.expectedSha256 ?? EWC_PREBUILT_SHA256;

  const localCandidates = [
    env.EWC_NATIVE_PATH,
    resolve(
      rootDir,
      "..",
      "electron-wayland-clickthrough",
      "packages",
      "linux-x64-gnu",
      EWC_NATIVE_NAME,
    ),
    resolve(homeDir, ".local", "lib", "electron-wayland-clickthrough", EWC_NATIVE_NAME),
    resolve(
      homeDir,
      "projects",
      "electron-wayland-clickthrough",
      "packages",
      "linux-x64-gnu",
      EWC_NATIVE_NAME,
    ),
  ].filter((candidate): candidate is string => Boolean(candidate));

  const localMatch = localCandidates.find((candidate) => isExistingFileSync(candidate));
  if (localMatch) return localMatch;

  const cachePath = pinnedLinuxClickthroughCachePath(homeDir);
  if (isVerifiedCachedFileSync(cachePath, expectedSha256)) return cachePath;
  return undefined;
}

async function defaultRunGhDownload(command: string[]): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const child = Bun.spawn(command, {
      cwd: projectRoot,
      env: { ...process.env, GH_PROMPT_DISABLED: "1" },
      stdout: "ignore",
      stderr: "ignore",
    });
    const timedOut = new Promise<"timeout">((resolveTimeout) => {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolveTimeout("timeout");
      }, EWC_DOWNLOAD_TIMEOUT_MS);
      timer.unref?.();
    });
    const outcome = await Promise.race([child.exited, timedOut]);
    if (outcome === "timeout") {
      await child.exited.catch(() => undefined);
      return false;
    }
    return outcome === 0;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function ensureLinuxClickthroughArtifact(
  options: EnsureLinuxClickthroughOptions = {},
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  if (platform !== "linux" || arch !== "x64") return undefined;

  const resolved = resolveLinuxClickthroughArtifact(options);
  if (resolved) return resolved;

  const env = options.env ?? process.env;
  if (env.EWC_PREBUILT_DOWNLOAD === "0") return undefined;

  const ghExecutable = (options.findGh ?? (() => Bun.which("gh")))();
  if (!ghExecutable) return undefined;

  const homeDir = options.homeDir ?? homedir();
  const expectedSha256 = options.expectedSha256 ?? EWC_PREBUILT_SHA256;
  const cachePath = pinnedLinuxClickthroughCachePath(homeDir);
  const cacheDir = resolve(cachePath, "..");
  const runDownload = options.runGhDownload ?? defaultRunGhDownload;

  try {
    await mkdir(cacheDir, { recursive: true });
    const tempDir = await mkdtemp(join(cacheDir, ".ewc-download-"));
    try {
      const downloaded = await runDownload([
        ghExecutable,
        "release",
        "download",
        EWC_PREBUILT_TAG,
        "--repo",
        EWC_PREBUILT_REPO,
        "--pattern",
        EWC_NATIVE_NAME,
        "--dir",
        tempDir,
      ]);
      if (!downloaded) return undefined;

      const downloadedPath = join(tempDir, EWC_NATIVE_NAME);
      const info = await lstat(downloadedPath).catch(() => undefined);
      if (!info?.isFile()) return undefined;

      const digest = createHash("sha256")
        .update(await readFile(downloadedPath))
        .digest("hex");
      if (digest !== expectedSha256) {
        console.warn(
          `Discarded downloaded ${EWC_NATIVE_NAME}: SHA-256 ${digest} does not match pinned ${expectedSha256}`,
        );
        return undefined;
      }

      await chmod(downloadedPath, 0o755);
      await rename(downloadedPath, cachePath);
      return cachePath;
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  } catch {
    return undefined;
  }
}

/** Names the sources a build was made from. `desktop-freshness.ts` writes it once a build is done. */
export const BUILT_FROM = ".sources";

export interface DesktopBuildOutputs {
  outputRoot: string;
  rendererOutputRoot?: string;
  /** Update origin for publishable builds. Empty leaves the updater off. */
  updatesOrigin?: string;
  /** Base64 SPKI DER Ed25519 public key pinned into publishable Linux builds. */
  linuxSigningPublicKey?: string;
}

async function runAsync(command: string[]): Promise<void> {
  const child = Bun.spawn(command, {
    cwd: projectRoot,
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await child.exited;
  if (exitCode !== 0)
    throw new Error(`desktop build command failed (${exitCode}): ${command.join(" ")}`);
}

async function runAll<T>(tasks: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(tasks);
  const values: T[] = [];
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
    values.push(result.value);
  }
  return values;
}

export async function buildDesktopMainArtifacts(
  outputRootInput: string,
  updatesOrigin = "",
  linuxSigningPublicKey = "",
): Promise<void> {
  const outputRoot = resolve(outputRootInput);
  await mkdir(outputRoot, { recursive: true });
  await rm(join(outputRoot, BUILT_FROM), { force: true });
  if (process.platform === "darwin") {
    const source = resolve(projectRoot, "apps/desktop/native/mac-location");
    const helper = resolve(outputRoot, "Overseer Location.app");
    const executable = resolve(helper, "Contents/MacOS/Overseer Location");
    await mkdir(resolve(helper, "Contents/MacOS"), { recursive: true });
    await copyFile(resolve(source, "Info.plist"), resolve(helper, "Contents/Info.plist"));
    await runAsync([
      "xcrun",
      "swiftc",
      "-target",
      `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos13.0`,
      resolve(source, "Location.swift"),
      "-o",
      executable,
    ]);
    await runAsync(["codesign", "--force", "--sign", "-", helper]);
    const snapshotSource = resolve(projectRoot, "apps/desktop/native/mac-snapshot/SnapShot.swift");
    const snapshotBin = resolve(outputRoot, "overseer-snapshot");
    await runAsync([
      "xcrun",
      "swiftc",
      "-O",
      "-target",
      `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos13.0`,
      snapshotSource,
      "-o",
      snapshotBin,
    ]);
  }
  if (process.platform === "linux" && process.arch === "x64") {
    const clickthroughArtifact = await ensureLinuxClickthroughArtifact();
    if (clickthroughArtifact) {
      await copyFile(clickthroughArtifact, resolve(outputRoot, EWC_NATIVE_NAME));
    }
  }
  await copyFile(
    resolve(projectRoot, "assets/branding/overseer-orb-icon.png"),
    resolve(outputRoot, "app-icon.png"),
  );
  await copyFile(
    resolve(projectRoot, "assets/branding/overseer-mac-icon.png"),
    resolve(outputRoot, "dock-icon.png"),
  );
  // macOS menu-bar glyph; Electron picks the @2x file and treats "Template" names as templates.
  for (const suffix of ["", "@2x"])
    await copyFile(
      resolve(projectRoot, `assets/branding/overseer-trayTemplate${suffix}.png`),
      resolve(outputRoot, `trayTemplate${suffix}.png`),
    );
  await runAll([
    runAsync([
      "bun",
      "build",
      "apps/desktop/src/main.ts",
      "--target=node",
      "--format=cjs",
      "--external=electron",
      `--define=OVERSEER_UPDATES_ORIGIN=${JSON.stringify(updatesOrigin)}`,
      `--define=OVERSEER_LINUX_SIGNING_PUBLIC_KEY=${JSON.stringify(linuxSigningPublicKey)}`,
      `--outfile=${resolve(outputRoot, "main.cjs")}`,
    ]),
    runAsync([
      "bun",
      "build",
      "apps/desktop/src/preload.ts",
      "--target=node",
      "--format=cjs",
      "--external=electron",
      `--outfile=${resolve(outputRoot, "preload.cjs")}`,
    ]),
    runAsync([
      "bun",
      "build",
      "apps/desktop/src/bubble-preload.ts",
      "--target=node",
      "--format=cjs",
      "--external=electron",
      `--outfile=${resolve(outputRoot, "bubble-preload.cjs")}`,
    ]),
  ]);
}

export function cameraWorkerCommand(
  outputRoot: string,
  worker: "owner-detection-worker" | "owner-face-worker" | "head-following-worker",
) {
  return [
    "bun",
    "build",
    `apps/desktop/src/${worker}.ts`,
    "--target=browser",
    "--format=esm",
    `--outdir=${outputRoot}`,
  ];
}

export async function buildDesktopRendererArtifacts(
  rendererOutputRootInput: string,
): Promise<void> {
  const rendererOutputRoot = resolve(rendererOutputRootInput);
  await mkdir(rendererOutputRoot, { recursive: true });
  await copyFile(
    Bun.resolveSync("@fontsource-variable/inter/LICENSE", resolve(projectRoot, "apps/desktop")),
    resolve(rendererOutputRoot, "Inter-OFL.txt"),
  );
  const mediapipePkg = resolve(
    Bun.resolveSync("@mediapipe/tasks-vision/package.json", resolve(projectRoot, "apps/desktop")),
    "..",
  );
  const mediapipeOut = resolve(rendererOutputRoot, "mediapipe-wasm");
  await mkdir(mediapipeOut, { recursive: true });
  for (const filename of ["vision_wasm_internal.js", "vision_wasm_internal.wasm"]) {
    await copyFile(resolve(mediapipePkg, "wasm", filename), resolve(mediapipeOut, filename));
  }
  const onnxPkg = resolve(
    Bun.resolveSync("onnxruntime-web/package.json", resolve(projectRoot, "apps/desktop")),
    "..",
  );
  const onnxOut = resolve(rendererOutputRoot, "onnx-wasm");
  await mkdir(onnxOut, { recursive: true });
  for (const filename of ["ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"]) {
    await copyFile(resolve(onnxPkg, "dist", filename), resolve(onnxOut, filename));
  }
  for (const filename of [
    "face_detection_yunet_2023mar.onnx",
    "face_detection_yunet_LICENSE.txt",
    "object_tracking_vittrack_2023sep.onnx",
    "object_tracking_vittrack_LICENSE.txt",
  ])
    await copyFile(
      resolve(projectRoot, "apps/desktop/assets", filename),
      resolve(onnxOut, filename),
    );
  await runAll([
    runAsync(cameraWorkerCommand(rendererOutputRoot, "owner-detection-worker")),
    runAsync(cameraWorkerCommand(rendererOutputRoot, "owner-face-worker")),
    runAsync(cameraWorkerCommand(rendererOutputRoot, "head-following-worker")),
    runAsync([
      "bun",
      "build",
      "apps/desktop/src/desktop-app.ts",
      "apps/desktop/src/desktop-shell.tsx",
      "apps/desktop/src/bubble-app.ts",
      "apps/desktop/src/desktop-speech-worklet.ts",
      "apps/desktop/src/opening-audio-worklet.ts",
      "--target=browser",
      `--outdir=${rendererOutputRoot}`,
    ]),
  ]);
}

export async function buildDesktopArtifacts(outputs: DesktopBuildOutputs): Promise<void> {
  const outputRoot = resolve(outputs.outputRoot);
  const rendererOutputRoot = resolve(outputs.rendererOutputRoot ?? outputRoot);
  await mkdir(outputRoot, { recursive: true });
  if (rendererOutputRoot !== outputRoot) {
    await mkdir(rendererOutputRoot, { recursive: true });
  }
  await runAll([
    buildDesktopMainArtifacts(outputRoot, outputs.updatesOrigin, outputs.linuxSigningPublicKey),
    buildDesktopRendererArtifacts(rendererOutputRoot),
  ]);
}

if (import.meta.main) {
  const output = process.argv[2];
  if (!output) throw new Error("desktop build output root is required");
  await buildDesktopArtifacts({
    outputRoot: isAbsolute(output) ? output : resolve(process.cwd(), output),
  });
}
