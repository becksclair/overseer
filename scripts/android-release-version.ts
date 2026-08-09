import { $ } from "bun";
import { resolve } from "node:path";
import projectPackage from "../package.json";

const STRICT_RELEASE_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const FULL_COMMIT = /^[0-9a-f]{40}$/;
const MAX_COMPONENT = 999n;
const MAX_MAJOR = 2099n;
const projectRoot = resolve(import.meta.dir, "..");

export interface AndroidReleaseIdentity {
  releaseTag: string;
  sourceCommit: string;
  versionName: string;
  versionCode: number;
}

export interface AndroidReleaseSourceState {
  headCommit: string;
  tagCommit: string;
  dirty: boolean;
}

function required(value: string | undefined, label: string): string {
  if (!value) throw new Error(`${label} is required`);
  return value;
}

export function resolveAndroidReleaseIdentity(
  releaseTag: string | undefined,
  sourceCommit: string | undefined,
  projectVersion = projectPackage.version,
): AndroidReleaseIdentity {
  const tag = required(releaseTag, "release tag");
  const commit = required(sourceCommit, "source commit");
  const match = STRICT_RELEASE_TAG.exec(tag);
  if (!match) throw new Error("release tag must be strict vX.Y.Z");
  if (!FULL_COMMIT.test(commit))
    throw new Error("source commit must be 40 lowercase hexadecimal characters");

  const versionName = tag.slice(1);
  if (versionName !== projectVersion)
    throw new Error("release tag must match package.json version");

  const major = BigInt(match[1]!);
  const minor = BigInt(match[2]!);
  const patch = BigInt(match[3]!);
  if (major > MAX_MAJOR || minor > MAX_COMPONENT || patch > MAX_COMPONENT)
    throw new Error("release version exceeds the Android versionCode component limits");

  const versionCode = 1n + major * 1_000_000n + minor * 1_000n + patch;
  if (versionCode > 2_100_000_000n)
    throw new Error("release version exceeds the Android versionCode limit");

  return { releaseTag: tag, sourceCommit: commit, versionName, versionCode: Number(versionCode) };
}

export function verifyAndroidReleaseSource(
  identity: AndroidReleaseIdentity,
  state: AndroidReleaseSourceState,
): void {
  if (state.headCommit !== identity.sourceCommit)
    throw new Error("source commit must match the exact checked-out commit");
  if (state.tagCommit !== identity.sourceCommit)
    throw new Error("release tag must resolve to the source commit");
  if (state.dirty) throw new Error("Android release source checkout must be clean");
}

async function git(args: string[]): Promise<string> {
  const result = await $`git ${args}`.cwd(projectRoot).quiet().nothrow();
  if (result.exitCode !== 0)
    throw new Error(`cannot inspect Android release source: git ${args[0]}`);
  return result.text().trim();
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

export async function inspectAndroidReleaseIdentity(
  args: string[],
): Promise<AndroidReleaseIdentity> {
  const identity = resolveAndroidReleaseIdentity(
    valueAfter(args, "--release-tag"),
    valueAfter(args, "--source-commit"),
  );
  verifyAndroidReleaseSource(identity, {
    headCommit: await git(["rev-parse", "HEAD"]),
    tagCommit: await git(["rev-parse", `${identity.releaseTag}^{commit}`]),
    dirty: (await git(["status", "--porcelain", "--untracked-files=all"])) !== "",
  });
  return identity;
}

if (import.meta.main) {
  const identity = await inspectAndroidReleaseIdentity(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(identity)}\n`);
}
