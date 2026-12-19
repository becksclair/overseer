import { copyFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

const projectRoot = resolve(import.meta.dir, "..");
const EWC_NATIVE_NAME = "electron-wayland-clickthrough.linux-x64-gnu.node";

function resolveLinuxClickthroughArtifact(): string | undefined {
  if (process.platform !== "linux" || process.arch !== "x64") return undefined;
  const candidates = [
    process.env.EWC_NATIVE_PATH,
    resolve(
      projectRoot,
      "..",
      "electron-wayland-clickthrough",
      "packages",
      "linux-x64-gnu",
      EWC_NATIVE_NAME,
    ),
    resolve(homedir(), ".local", "lib", "electron-wayland-clickthrough", EWC_NATIVE_NAME),
    resolve(
      homedir(),
      "projects",
      "electron-wayland-clickthrough",
      "packages",
      "linux-x64-gnu",
      EWC_NATIVE_NAME,
    ),
  ].filter((candidate): candidate is string => Boolean(candidate));
  return candidates.find((candidate) => existsSync(candidate));
}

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
    const clickthroughArtifact = resolveLinuxClickthroughArtifact();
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
  await runAsync([
    "bun",
    "build",
    "apps/desktop/src/desktop-app.ts",
    "apps/desktop/src/desktop-shell.tsx",
    "apps/desktop/src/bubble-app.ts",
    "apps/desktop/src/gemini-audio-worklet.ts",
    "apps/desktop/src/desktop-speech-worklet.ts",
    "--target=browser",
    `--outdir=${rendererOutputRoot}`,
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
