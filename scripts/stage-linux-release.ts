import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { buildDesktopArtifacts } from "./build-desktop.ts";

const APP_ID = "com.heliasar.overseer";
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
  rendererHtml: string;
  rendererBundle: string;
  rendererStyles: string;
  spikeRunner: string;
  audioWorklet: string;
  daemonExecutable: string;
  electronRuntime: string;
  metadataRoot: string;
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
  await Promise.all([
    requireFile(inputs.desktopMain, "desktop main bundle"),
    requireFile(inputs.preload, "desktop preload"),
    requireFile(inputs.rendererHtml, "desktop renderer HTML"),
    requireFile(inputs.rendererBundle, "desktop renderer bundle"),
    requireFile(inputs.rendererStyles, "desktop renderer styles"),
    requireFile(inputs.spikeRunner, "desktop spike runner"),
    requireFile(inputs.audioWorklet, "desktop Gemini audio worklet"),
    requireFile(inputs.daemonExecutable, "daemon executable"),
    requireDirectory(inputs.electronRuntime, "Electron runtime"),
    requireFile(join(inputs.electronRuntime, "electron"), "Electron executable"),
    requireFile(join(inputs.metadataRoot, `${APP_ID}.desktop`), "desktop entry"),
    requireFile(join(inputs.metadataRoot, `${APP_ID}.metainfo.xml`), "AppStream metadata"),
  ]);

  const projectRoot = resolve(import.meta.dir, "..");
  await assertSafeOutput(projectRoot, inputs.output);
  const parent = dirname(resolve(inputs.output));
  await mkdir(parent, { recursive: true });
  const temporary = await mkdtemp(join(parent, ".linux-stage-"));

  try {
    const libRoot = join(temporary, "usr/lib/overseer");
    const appRoot = join(libRoot, "app");
    await copyFile(inputs.desktopMain, join(appRoot, "main.cjs"), 0o644);
    await copyFile(inputs.preload, join(appRoot, "dist/preload.cjs"), 0o644);
    await copyFile(inputs.rendererHtml, join(appRoot, "renderer.html"), 0o644);
    await copyFile(inputs.rendererBundle, join(appRoot, "dist/desktop-app.js"), 0o644);
    await copyFile(inputs.rendererStyles, join(appRoot, "dist/desktop-app.css"), 0o644);
    await copyFile(inputs.spikeRunner, join(appRoot, "dist/spike-runner.js"), 0o644);
    await copyFile(inputs.audioWorklet, join(appRoot, "dist/gemini-audio-worklet.js"), 0o644);
    await writeFile(
      join(appRoot, "package.json"),
      `${JSON.stringify({ name: "@overseer/desktop-release", version: inputs.version, private: true, main: "main.cjs", desktopName: `${APP_ID}.desktop` }, null, 2)}\n`,
      { mode: 0o644 },
    );
    await copyFile(inputs.daemonExecutable, join(libRoot, "overseerd"), 0o755);
    await cp(inputs.electronRuntime, join(libRoot, "electron"), {
      recursive: true,
      force: true,
      preserveTimestamps: false,
    });
    const sandboxPath = join(libRoot, "electron/chrome-sandbox");
    const sandboxMode = Bun.spawnSync(["chmod", "4755", sandboxPath]);
    if (!sandboxMode.success) throw new Error("failed to set the Electron sandbox mode");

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
    await mkdir(join(temporary, "usr/bin"), { recursive: true });
    const launcherPath = join(temporary, "usr/bin/overseer");
    await writeFile(
      launcherPath,
      '#!/bin/sh\nexec /usr/lib/overseer/electron/electron /usr/lib/overseer/app "$@"\n',
      { mode: 0o755 },
    );
    await chmod(launcherPath, 0o755);
    await writeFile(
      join(libRoot, "release.json"),
      `${JSON.stringify({ schemaVersion: 1, appId: APP_ID, version: inputs.version, layout: "linux-package-root" }, null, 2)}\n`,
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

async function buildAndStage(args: string[]) {
  const projectRoot = resolve(import.meta.dir, "..");
  const version = valueAfter(args, "--version");
  const output = resolve(
    projectRoot,
    args.includes("--output") ? valueAfter(args, "--output") : `dist/release/linux-x64-${version}`,
  );
  await assertSafeOutput(projectRoot, output);
  const buildRoot = await mkdtemp(join(tmpdir(), "overseer-linux-build-"));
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
      rendererHtml: join(projectRoot, "apps/desktop/renderer.html"),
      rendererBundle: join(buildRoot, "renderer/desktop-app.js"),
      rendererStyles: join(buildRoot, "renderer/desktop-app.css"),
      spikeRunner: join(buildRoot, "renderer/spike-runner.js"),
      audioWorklet: join(buildRoot, "renderer/gemini-audio-worklet.js"),
      daemonExecutable: join(buildRoot, "overseerd"),
      electronRuntime: join(projectRoot, "apps/desktop/node_modules/electron/dist"),
      metadataRoot: join(projectRoot, "packaging/linux"),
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
