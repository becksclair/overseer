import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { buildDesktopArtifacts } from "./build-desktop.ts";
import {
  computeNativePayloadSha256,
  INPUT_REGION_DEPENDENCY_COMMIT,
  type InputRegionReleaseAttestation,
  type NativeReleaseIdentity,
  validateNativeReleaseIdentity,
} from "./native-package-contract.ts";
import inputRegionReleaseAttestation from "../packaging/linux/input-region-release-attestation.json";

const APP_ID = "com.heliasar.overseer";
export { INPUT_REGION_DEPENDENCY_COMMIT } from "./native-package-contract.ts";
const RELEASE_VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function isReleaseVersion(version: string): boolean {
  return RELEASE_VERSION.test(version);
}

export interface LinuxReleaseInputs {
  version: string;
  output: string;
  desktopMain: string;
  preload: string;
  bubblePreload: string;
  rendererHtml: string;
  bubbleHtml: string;
  rendererBundle: string;
  rendererStyles: string;
  rendererShellBundle: string;
  rendererShellStyles: string;
  bubbleBundle: string;
  bubbleStyles: string;
  spikeRunner: string;
  audioWorklet: string;
  appIcon: string;
  daemonExecutable: string;
  personasRoot: string;
  electronRuntime: string;
  inputRegionNative: string;
  inputRegionInspection: InputRegionInspection;
  inputRegionReleaseAttestation?: InputRegionReleaseAttestation;
  metadataRoot: string;
  nativeRelease?: NativeReleaseIdentity;
}

export interface InputRegionInspection {
  dependencyCommit: string;
  artifactSha256: string;
  electronVersion: "42.3.0";
  producerMinimumGlibc: string | null;
  producerPublicationReady: boolean;
  highestObservedGlibcVersion: string;
}

function glibcParts(version: string): [number, number] {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!match) throw new Error("input-region compatibility version is invalid");
  return [Number(match[1]), Number(match[2])];
}

function compareGlibc(left: string, right: string): number {
  const [leftMajor, leftMinor] = glibcParts(left);
  const [rightMajor, rightMinor] = glibcParts(right);
  return leftMajor - rightMajor || leftMinor - rightMinor;
}

export function verifyInputRegionReleaseAttestation(
  inspection: InputRegionInspection,
  attestation: InputRegionReleaseAttestation,
): void {
  if (
    attestation.schemaVersion !== 1 ||
    attestation.consumerValidated !== true ||
    attestation.dependencyCommit !== inspection.dependencyCommit ||
    attestation.artifactSha256 !== inspection.artifactSha256 ||
    attestation.electronVersion !== inspection.electronVersion ||
    attestation.highestObservedGlibcVersion !== inspection.highestObservedGlibcVersion ||
    !Array.isArray(attestation.evidence) ||
    attestation.evidence.length === 0 ||
    attestation.evidence.some((entry) => typeof entry !== "string" || !entry)
  )
    throw new Error(
      "native release input-region attestation does not match the inspected artifact",
    );
  if (compareGlibc(attestation.highestObservedGlibcVersion, attestation.minimumPackageGlibc) > 0)
    throw new Error("native release input-region artifact exceeds the package glibc baseline");
}

async function verifyInputRegionInspection(
  artifact: string,
  inspection: InputRegionInspection,
): Promise<Uint8Array> {
  const bytes = await readFile(artifact);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (inspection.artifactSha256 !== digest)
    throw new Error("input-region inspection does not match the native artifact bytes");
  if (inspection.dependencyCommit !== INPUT_REGION_DEPENDENCY_COMMIT)
    throw new Error(
      "input-region inspection dependency commit does not match the consumer snapshot",
    );
  if (inspection.electronVersion !== "42.3.0")
    throw new Error("input-region inspection compatibility metadata is invalid");
  if (
    inspection.producerMinimumGlibc !== null &&
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(inspection.producerMinimumGlibc)
  )
    throw new Error("input-region inspection compatibility metadata is invalid");
  glibcParts(inspection.highestObservedGlibcVersion);
  return bytes;
}

async function requireFile(path: string, label: string) {
  const entry = await stat(path).catch(() => undefined);
  if (!entry?.isFile()) throw new Error(`${label} must be a file: ${path}`);
}

async function requireDirectory(path: string, label: string) {
  const entry = await stat(path).catch(() => undefined);
  if (!entry?.isDirectory()) throw new Error(`${label} must be a directory: ${path}`);
}

async function assertSafeOutput(projectRoot: string, output: string) {
  const releaseRoot = resolve(projectRoot, "dist/release");
  const resolvedOutput = resolve(output);
  if (!resolvedOutput.startsWith(`${releaseRoot}${sep}`)) {
    throw new Error(`release output must be below ${releaseRoot}`);
  }
  let current = resolve(projectRoot, "dist");
  const parentParts = [
    "",
    ...relative(current, dirname(resolvedOutput)).split(sep).filter(Boolean),
  ];
  for (const part of parentParts) {
    if (part) current = join(current, part);
    const entry = await lstat(current).catch(() => undefined);
    if (!entry) break;
    if (entry.isSymbolicLink())
      throw new Error(`release output parent cannot be a symlink: ${current}`);
    if (!entry.isDirectory())
      throw new Error(`release output parent must be a directory: ${current}`);
  }
  await mkdir(releaseRoot, { recursive: true });
}

async function copyFile(source: string, destination: string, mode?: number) {
  await mkdir(dirname(destination), { recursive: true });
  await cp(source, destination, { force: true });
  if (mode !== undefined) await chmod(destination, mode);
}

export async function stageLinuxRelease(inputs: LinuxReleaseInputs) {
  if (!isReleaseVersion(inputs.version)) {
    throw new Error(`release version must be SemVer: ${inputs.version}`);
  }
  if (inputs.nativeRelease) {
    validateNativeReleaseIdentity(inputs.nativeRelease);
    if (inputs.nativeRelease.version !== inputs.version)
      throw new Error("native release identity version must match the staged payload");
    if (!inputs.inputRegionReleaseAttestation)
      throw new Error("native release requires an input-region consumer attestation");
    verifyInputRegionReleaseAttestation(
      inputs.inputRegionInspection,
      inputs.inputRegionReleaseAttestation,
    );
  }
  await Promise.all([
    requireFile(inputs.desktopMain, "desktop main bundle"),
    requireFile(inputs.preload, "desktop preload"),
    requireFile(inputs.bubblePreload, "voice bubble preload"),
    requireFile(inputs.rendererHtml, "desktop renderer HTML"),
    requireFile(inputs.bubbleHtml, "voice bubble renderer HTML"),
    requireFile(inputs.rendererBundle, "desktop renderer bundle"),
    requireFile(inputs.rendererStyles, "desktop renderer styles"),
    requireFile(inputs.rendererShellBundle, "desktop shell bundle"),
    requireFile(inputs.rendererShellStyles, "desktop shell styles"),
    requireFile(inputs.bubbleBundle, "voice bubble renderer bundle"),
    requireFile(inputs.bubbleStyles, "voice bubble renderer styles"),
    requireFile(inputs.spikeRunner, "desktop spike runner"),
    requireFile(inputs.audioWorklet, "desktop Gemini audio worklet"),
    requireFile(inputs.appIcon, "application icon"),
    requireFile(inputs.daemonExecutable, "daemon executable"),
    requireDirectory(inputs.personasRoot, "persona packages"),
    requireDirectory(inputs.electronRuntime, "Electron runtime"),
    requireFile(join(inputs.electronRuntime, "electron"), "Electron executable"),
    requireFile(inputs.inputRegionNative, "Electron Wayland Clickthrough native artifact"),
    requireFile(join(inputs.metadataRoot, `${APP_ID}.desktop`), "desktop entry"),
    requireFile(join(inputs.metadataRoot, `${APP_ID}.metainfo.xml`), "AppStream metadata"),
    requireFile(join(inputs.metadataRoot, "LICENSE"), "package license"),
  ]);
  const inputRegionNativeBytes = await verifyInputRegionInspection(
    inputs.inputRegionNative,
    inputs.inputRegionInspection,
  );

  const projectRoot = resolve(import.meta.dir, "..");
  await assertSafeOutput(projectRoot, inputs.output);
  const parent = dirname(resolve(inputs.output));
  await mkdir(parent, { recursive: true });
  const temporary = await mkdtemp(join(parent, ".linux-stage-"));
  await chmod(temporary, 0o755);

  try {
    const libRoot = join(temporary, "usr/lib/overseer");
    const appRoot = join(libRoot, "app");
    await copyFile(inputs.desktopMain, join(appRoot, "main.cjs"), 0o644);
    await copyFile(inputs.preload, join(appRoot, "dist/preload.cjs"), 0o644);
    await copyFile(inputs.bubblePreload, join(appRoot, "dist/bubble-preload.cjs"), 0o644);
    await copyFile(inputs.rendererHtml, join(appRoot, "renderer.html"), 0o644);
    await copyFile(inputs.bubbleHtml, join(appRoot, "bubble.html"), 0o644);
    await copyFile(inputs.rendererBundle, join(appRoot, "dist/desktop-app.js"), 0o644);
    await copyFile(inputs.rendererStyles, join(appRoot, "dist/desktop-app.css"), 0o644);
    await copyFile(inputs.rendererShellBundle, join(appRoot, "dist/desktop-shell.js"), 0o644);
    await copyFile(inputs.rendererShellStyles, join(appRoot, "dist/desktop-shell.css"), 0o644);
    await copyFile(inputs.bubbleBundle, join(appRoot, "dist/bubble-app.js"), 0o644);
    await copyFile(inputs.bubbleStyles, join(appRoot, "dist/bubble-app.css"), 0o644);
    await copyFile(inputs.spikeRunner, join(appRoot, "dist/spike-runner.js"), 0o644);
    await copyFile(inputs.audioWorklet, join(appRoot, "dist/gemini-audio-worklet.js"), 0o644);
    await copyFile(inputs.appIcon, join(appRoot, "dist/app-icon.png"), 0o644);
    await writeFile(
      join(appRoot, "package.json"),
      `${JSON.stringify({ name: "@overseer/desktop-release", version: inputs.version, private: true, main: "main.cjs", desktopName: `${APP_ID}.desktop` }, null, 2)}\n`,
      { mode: 0o644 },
    );
    await copyFile(inputs.daemonExecutable, join(libRoot, "overseerd"), 0o755);
    await cp(inputs.personasRoot, join(libRoot, "personas"), {
      recursive: true,
      force: true,
      preserveTimestamps: false,
      verbatimSymlinks: true,
    });
    await cp(inputs.electronRuntime, join(libRoot, "electron"), {
      recursive: true,
      force: true,
      preserveTimestamps: false,
      verbatimSymlinks: true,
    });
    await rename(join(libRoot, "electron/electron"), join(libRoot, "electron/overseer"));
    await mkdir(join(libRoot, "electron/resources"), { recursive: true });
    await symlink("../../app", join(libRoot, "electron/resources/app"));
    const sandboxPath = join(libRoot, "electron/chrome-sandbox");
    const sandboxMode = Bun.spawnSync(["chmod", "4755", sandboxPath]);
    if (!sandboxMode.success) throw new Error("failed to set the Electron sandbox mode");
    const inputRegionDestination = join(
      libRoot,
      "electron/resources/electron-wayland-clickthrough.linux-x64-gnu.node",
    );
    await mkdir(dirname(inputRegionDestination), { recursive: true });
    await writeFile(inputRegionDestination, inputRegionNativeBytes, { mode: 0o644 });

    await copyFile(
      join(inputs.metadataRoot, `${APP_ID}.desktop`),
      join(temporary, `usr/share/applications/${APP_ID}.desktop`),
      0o644,
    );
    await copyFile(
      join(inputs.metadataRoot, `${APP_ID}.metainfo.xml`),
      join(temporary, `usr/share/metainfo/${APP_ID}.metainfo.xml`),
      0o644,
    );
    await copyFile(
      inputs.appIcon,
      join(temporary, `usr/share/icons/hicolor/512x512/apps/${APP_ID}.png`),
      0o644,
    );
    await copyFile(
      join(inputs.metadataRoot, "LICENSE"),
      join(temporary, "usr/share/licenses/overseer/LICENSE"),
      0o644,
    );
    await mkdir(join(temporary, "usr/bin"), { recursive: true });
    const launcherPath = join(temporary, "usr/bin/overseer");
    await writeFile(
      launcherPath,
      '#!/bin/sh\nset -eu\n: "${OVERSEER_CONTROL_TOKEN:?OVERSEER_CONTROL_TOKEN is required for Saga}"\nexport OVERSEER_RUNTIME_ENVIRONMENT=production\nexec /usr/lib/overseer/electron/overseer "$@"\n',
      { mode: 0o755 },
    );
    await chmod(launcherPath, 0o755);
    await symlink("../lib/overseer/overseerd", join(temporary, "usr/bin/overseerd"));
    const nativePackage = inputs.nativeRelease
      ? {
          schemaVersion: 1,
          ...inputs.nativeRelease,
          payloadSha256: await computeNativePayloadSha256(temporary),
        }
      : undefined;
    await writeFile(
      join(libRoot, "release.json"),
      `${JSON.stringify(
        {
          schemaVersion: 2,
          appId: APP_ID,
          version: inputs.version,
          layout: "linux-package-root",
          inputRegions: {
            ...inputs.inputRegionInspection,
            ...(inputs.inputRegionReleaseAttestation
              ? { releaseAttestation: inputs.inputRegionReleaseAttestation }
              : {}),
            nativeResource: "electron-wayland-clickthrough.linux-x64-gnu.node",
          },
          ...(nativePackage ? { nativePackage } : {}),
        },
        null,
        2,
      )}\n`,
      { mode: 0o644 },
    );

    const resolvedOutput = resolve(inputs.output);
    const previous = `${resolvedOutput}.previous-${randomUUID()}`;
    const hadPrevious = Boolean(await lstat(resolvedOutput).catch(() => undefined));
    if (hadPrevious) await rename(resolvedOutput, previous);
    try {
      await rename(temporary, resolvedOutput);
    } catch (error) {
      if (hadPrevious) await rename(previous, resolvedOutput);
      throw error;
    }
    if (hadPrevious) await rm(previous, { recursive: true, force: true });
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
}

function valueAfter(args: string[], flag: string) {
  const index = args.indexOf(flag);
  if (index === -1 || !args[index + 1]) throw new Error(`missing required argument: ${flag}`);
  return args[index + 1];
}

export function assertCleanInputRegionDependency(status: string): void {
  if (status.trim())
    throw new Error("input-region dependency checkout must be clean before release staging");
}

async function buildAndStage(args: string[]) {
  const projectRoot = resolve(import.meta.dir, "..");
  const version = valueAfter(args, "--version");
  const nativeFlags = ["--source-commit", "--release-tag", "--package-release"];
  const nativeFlagCount = nativeFlags.filter((flag) => args.includes(flag)).length;
  if (nativeFlagCount !== 0 && nativeFlagCount !== nativeFlags.length)
    throw new Error("native release identity arguments must be supplied together");
  const nativeRelease = nativeFlagCount
    ? {
        version,
        sourceCommit: valueAfter(args, "--source-commit"),
        releaseTag: valueAfter(args, "--release-tag"),
        packageRelease: Number(valueAfter(args, "--package-release")),
      }
    : undefined;
  if (nativeRelease) validateNativeReleaseIdentity(nativeRelease);
  const inputRegionNative = process.env.EWC_NATIVE_ARTIFACT;
  if (!inputRegionNative)
    throw new Error("EWC_NATIVE_ARTIFACT must name the inspected private native artifact");
  const resolvedInputRegionNative = resolve(inputRegionNative);
  const dependencyRoot = resolve(dirname(resolvedInputRegionNative), "../..");
  const expectedArtifact = resolve(
    dependencyRoot,
    "packages/linux-x64-gnu/electron-wayland-clickthrough.linux-x64-gnu.node",
  );
  if ((await realpath(resolvedInputRegionNative)) !== (await realpath(expectedArtifact)))
    throw new Error("EWC_NATIVE_ARTIFACT must be the dependency workspace's inspected artifact");
  const statusProcess = Bun.spawnSync(
    ["git", "status", "--porcelain=v1", "--untracked-files=all"],
    { cwd: dependencyRoot, stdout: "pipe", stderr: "inherit" },
  );
  if (!statusProcess.success) throw new Error("input-region dependency status is unavailable");
  assertCleanInputRegionDependency(statusProcess.stdout.toString());
  const nativeStatBefore = await stat(resolvedInputRegionNative);
  const inspectionProcess = Bun.spawnSync(["bun", "run", "inspect:native"], {
    cwd: dependencyRoot,
    stdout: "pipe",
    stderr: "inherit",
  });
  if (!inspectionProcess.success) throw new Error("input-region native inspection failed");
  const inspectionReport = JSON.parse(inspectionProcess.stdout.toString());
  if (
    inspectionReport?.kind !== "native-artifact-inspection" ||
    typeof inspectionReport?.metadata?.publicationReady !== "boolean" ||
    (inspectionReport?.metadata?.minimumGlibc !== null &&
      typeof inspectionReport?.metadata?.minimumGlibc !== "string") ||
    !inspectionReport?.metadata?.electronVersions?.includes("42.3.0") ||
    typeof inspectionReport?.elf?.highestObservedGlibcVersion !== "string"
  )
    throw new Error("input-region native inspection report is incompatible");
  const commitProcess = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
    cwd: dependencyRoot,
    stdout: "pipe",
    stderr: "inherit",
  });
  if (!commitProcess.success) throw new Error("input-region dependency commit is unavailable");
  const dependencyCommit = commitProcess.stdout.toString().trim();
  if (dependencyCommit !== INPUT_REGION_DEPENDENCY_COMMIT)
    throw new Error("input-region dependency commit does not match the consumer snapshot");
  const inspectedNativeBytes = await readFile(resolvedInputRegionNative);
  const nativeStatAfter = await stat(resolvedInputRegionNative);
  if (
    nativeStatBefore.dev !== nativeStatAfter.dev ||
    nativeStatBefore.ino !== nativeStatAfter.ino ||
    nativeStatBefore.size !== nativeStatAfter.size ||
    nativeStatBefore.mtimeMs !== nativeStatAfter.mtimeMs ||
    nativeStatBefore.ctimeMs !== nativeStatAfter.ctimeMs
  )
    throw new Error("input-region native artifact changed during inspection");
  const inputRegionInspection: InputRegionInspection = {
    dependencyCommit,
    artifactSha256: createHash("sha256").update(inspectedNativeBytes).digest("hex"),
    electronVersion: "42.3.0",
    producerMinimumGlibc: inspectionReport.metadata.minimumGlibc,
    producerPublicationReady: inspectionReport.metadata.publicationReady,
    highestObservedGlibcVersion: inspectionReport.elf.highestObservedGlibcVersion,
  };
  const releaseAttestation = inputRegionReleaseAttestation as InputRegionReleaseAttestation;
  if (nativeRelease) verifyInputRegionReleaseAttestation(inputRegionInspection, releaseAttestation);
  const output = resolve(
    projectRoot,
    args.includes("--output") ? valueAfter(args, "--output") : `dist/release/linux-x64-${version}`,
  );
  await assertSafeOutput(projectRoot, output);
  const buildRoot = await mkdtemp(join(tmpdir(), "overseer-linux-build-"));
  const inputRegionSnapshot = join(buildRoot, "electron-wayland-clickthrough.linux-x64-gnu.node");
  await writeFile(inputRegionSnapshot, inspectedNativeBytes, { mode: 0o644 });
  const run = (command: string[]) => {
    const result = Bun.spawnSync(command, {
      cwd: projectRoot,
      stdout: "inherit",
      stderr: "inherit",
    });
    if (!result.success)
      throw new Error(`build command failed (${result.exitCode}): ${command.join(" ")}`);
  };

  try {
    await buildDesktopArtifacts({
      outputRoot: buildRoot,
      rendererOutputRoot: join(buildRoot, "renderer"),
    });
    run([
      "bun",
      "build",
      "--compile",
      "apps/control/src/main.ts",
      `--outfile=${join(buildRoot, "overseerd")}`,
    ]);
    await stageLinuxRelease({
      version,
      output,
      desktopMain: join(buildRoot, "main.cjs"),
      preload: join(buildRoot, "preload.cjs"),
      bubblePreload: join(buildRoot, "bubble-preload.cjs"),
      rendererHtml: join(projectRoot, "apps/desktop/renderer.html"),
      bubbleHtml: join(projectRoot, "apps/desktop/bubble.html"),
      rendererBundle: join(buildRoot, "renderer/desktop-app.js"),
      rendererStyles: join(buildRoot, "renderer/desktop-app.css"),
      rendererShellBundle: join(buildRoot, "renderer/desktop-shell.js"),
      rendererShellStyles: join(buildRoot, "renderer/desktop-shell.css"),
      bubbleBundle: join(buildRoot, "renderer/bubble-app.js"),
      bubbleStyles: join(buildRoot, "renderer/bubble-app.css"),
      spikeRunner: join(buildRoot, "renderer/spike-runner.js"),
      audioWorklet: join(buildRoot, "renderer/gemini-audio-worklet.js"),
      appIcon: join(buildRoot, "app-icon.png"),
      daemonExecutable: join(buildRoot, "overseerd"),
      personasRoot: join(projectRoot, "packages/personas/personas"),
      electronRuntime: join(projectRoot, "apps/desktop/node_modules/electron/dist"),
      inputRegionNative: inputRegionSnapshot,
      inputRegionInspection,
      inputRegionReleaseAttestation: nativeRelease ? releaseAttestation : undefined,
      metadataRoot: join(projectRoot, "packaging/linux"),
      nativeRelease,
    });
    const manifest = JSON.parse(
      await readFile(join(output, "usr/lib/overseer/release.json"), "utf8"),
    );
    process.stdout.write(
      `staged ${manifest.appId} ${manifest.version} at ${relative(projectRoot, output)}\n`,
    );
  } finally {
    await rm(buildRoot, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await buildAndStage(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
