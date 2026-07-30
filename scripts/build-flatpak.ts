import { lstat, mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isReleaseVersion } from "./stage-linux-release.ts";

const projectRoot = resolve(import.meta.dir, "..");
const flatpakRoot = resolve(projectRoot, "dist/flatpak");
const manifest = resolve(projectRoot, "packaging/flatpak/com.heliasar.overseer.yml");

export interface FlatpakBuildPlan {
  version: string;
  releaseInput: string;
  buildDirectory: string;
  stateDirectory: string;
  repository: string;
  bundle: string;
  dependencyStore: string;
  commands: string[][];
}

function valueAfter(args: string[], flag: string): string {
  const index = args.indexOf(flag);
  if (index === -1) throw new Error(`missing required argument: ${flag}`);
  const value = args[index + 1];
  if (!value) throw new Error(`missing required argument: ${flag}`);
  return value;
}

function belowFlatpakRoot(path: string): string {
  const candidate = resolve(path);
  if (!candidate.startsWith(`${flatpakRoot}${sep}`)) {
    throw new Error(`Flatpak output must be below ${flatpakRoot}`);
  }
  return candidate;
}

export async function assertSafeFlatpakOutput(output: string): Promise<void> {
  let current = resolve(projectRoot, "dist");
  const parentParts = relative(current, dirname(output)).split(sep).filter(Boolean);
  for (const part of parentParts) {
    current = join(current, part);
    const entry = await lstat(current).catch(() => undefined);
    if (!entry) break;
    if (entry.isSymbolicLink())
      throw new Error(`Flatpak output parent cannot be a symlink: ${current}`);
    if (!entry.isDirectory())
      throw new Error(`Flatpak output parent must be a directory: ${current}`);
  }
}

export function createFlatpakBuildPlan(args: string[]): FlatpakBuildPlan {
  const version = valueAfter(args, "--version");
  if (!isReleaseVersion(version)) throw new Error(`Flatpak version must be SemVer: ${version}`);
  const releaseInput = resolve(projectRoot, "dist/release/flatpak-input");
  const buildDirectory = belowFlatpakRoot(join(flatpakRoot, "build"));
  const stateDirectory = belowFlatpakRoot(join(flatpakRoot, "state"));
  const repository = belowFlatpakRoot(join(flatpakRoot, "repo"));
  const explicitStore = process.env.FLATPAK_USER_DIR || undefined;
  const cacheHome = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  if (explicitStore && !isAbsolute(explicitStore)) {
    throw new Error("FLATPAK_USER_DIR must be an absolute path");
  }
  if (!isAbsolute(cacheHome)) throw new Error("XDG_CACHE_HOME must be an absolute path");
  const dependencyStore = explicitStore
    ? resolve(explicitStore)
    : resolve(cacheHome, "overseer-flatpak/flatpak-user");
  const bundle = belowFlatpakRoot(
    args.includes("--output")
      ? valueAfter(args, "--output")
      : join(flatpakRoot, `com.heliasar.overseer-${version}.flatpak`),
  );
  return {
    version,
    releaseInput,
    buildDirectory,
    stateDirectory,
    repository,
    bundle,
    dependencyStore,
    commands: [
      ["bun", "run", "release:build", "--version", version, "--output", releaseInput],
      [
        "flatpak",
        "remote-add",
        "--user",
        "--if-not-exists",
        "--from",
        "flathub",
        "https://dl.flathub.org/repo/flathub.flatpakrepo",
      ],
      [
        "flatpak-builder",
        "--force-clean",
        "--disable-rofiles-fuse",
        "--default-branch=stable",
        "--user",
        "--install-deps-from=flathub",
        `--state-dir=${stateDirectory}`,
        `--repo=${repository}`,
        buildDirectory,
        manifest,
      ],
      [
        "flatpak",
        "build-bundle",
        repository,
        bundle,
        "com.heliasar.overseer",
        "stable",
        "--runtime-repo=https://dl.flathub.org/repo/flathub.flatpakrepo",
      ],
    ],
  };
}

function run(command: string[], dependencyStore: string): void {
  const result = Bun.spawnSync(command, {
    cwd: projectRoot,
    env: { ...process.env, FLATPAK_USER_DIR: dependencyStore },
    stdout: "inherit",
    stderr: "inherit",
  });
  if (!result.success) {
    throw new Error(`Flatpak build command failed (${result.exitCode}): ${command.join(" ")}`);
  }
}

export async function buildFlatpak(args: string[]): Promise<FlatpakBuildPlan> {
  const plan = createFlatpakBuildPlan(args);
  await assertSafeFlatpakOutput(plan.bundle);
  await Promise.all([
    mkdir(flatpakRoot, { recursive: true }),
    mkdir(plan.dependencyStore, { recursive: true }),
  ]);
  await Promise.all([
    rm(plan.buildDirectory, { recursive: true, force: true }),
    rm(plan.repository, { recursive: true, force: true }),
    rm(plan.bundle, { force: true }),
  ]);
  for (const command of plan.commands) run(command, plan.dependencyStore);
  process.stdout.write(`built private Flatpak ${plan.bundle}\n`);
  return plan;
}

if (import.meta.main) {
  await buildFlatpak(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
