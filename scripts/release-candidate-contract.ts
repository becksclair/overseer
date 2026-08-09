import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import {
  computeNativePayloadSha256,
  type InputRegionReleaseAttestation,
  type NativeReleaseIdentity,
  validateNativePackageRoot,
} from "./native-package-contract.ts";

export const RELEASE_CANDIDATE_SCHEMA_VERSION = 1 as const;

export const REQUIRED_VALIDATIONS = [
  "canonical-payload-reproducible",
  "arch-package-reproducible",
  "arch-installed-runtime-cleanup",
  "debian-package-reproducible",
  "debian12-installed-runtime-cleanup",
  "ubuntu2404-installed-runtime-cleanup",
  "debian-signature-idempotency",
  "saga-publisher-preflight",
  "saga-service-reproducible",
] as const;

const FULL_COMMIT = /^[0-9a-f]{40}$/;
const STRICT_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const POSITIVE_INTEGER = /^[1-9]\d*$/;
const SHA256 = /^[0-9a-f]{64}$/;
const DIGEST_PIN = /^[A-Za-z0-9._/-]+@sha256:[0-9a-f]{64}$/;
const SAFE_ARTIFACT_NAME = /^[A-Za-z0-9][A-Za-z0-9._+@=-]*$/;
const SAFE_ENV_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface CandidateArtifact {
  name: string;
  size: number;
  sha256: string;
}

export interface CandidateEnvironmentIdentity {
  name: string;
  value: string;
}

export interface ReleaseCandidate {
  schemaVersion: typeof RELEASE_CANDIDATE_SCHEMA_VERSION;
  sourceCommit: string;
  version: string;
  releaseTag: string;
  sourceDateEpoch: number;
  packageRelease: number;
  nativeRootSha256: string;
  ewc: InputRegionReleaseAttestation;
  environmentIdentities: CandidateEnvironmentIdentity[];
  artifacts: CandidateArtifact[];
  requiredValidations: string[];
}

export interface CandidateIdentity extends NativeReleaseIdentity {
  sourceDateEpoch: number;
}

function assertStrictIdentity(identity: CandidateIdentity): void {
  if (!FULL_COMMIT.test(identity.sourceCommit))
    throw new Error("source commit must be 40 lowercase hexadecimal characters");
  if (!STRICT_VERSION.test(identity.version)) throw new Error("version must be strict X.Y.Z");
  if (identity.releaseTag !== `v${identity.version}`)
    throw new Error("release tag must exactly match v<version>");
  if (!Number.isSafeInteger(identity.packageRelease) || identity.packageRelease < 1)
    throw new Error("package release must be a positive integer");
  if (!Number.isSafeInteger(identity.sourceDateEpoch) || identity.sourceDateEpoch < 1)
    throw new Error("source date epoch must be a positive integer");
}

export function validateArtifactName(name: string): void {
  if (
    name === "." ||
    name === ".." ||
    !SAFE_ARTIFACT_NAME.test(name) ||
    name.includes("..") ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0")
  )
    throw new Error(`artifact name is not a safe top-level name: ${name}`);
}

export function classifyImmutableReleaseArtifact(
  name: string,
): { kind: "bytes" } | { kind: "detached-signature"; target: string } {
  validateArtifactName(name);
  if (name.endsWith(".asc") && name !== "overseer-release-key.asc") {
    const target = name.slice(0, -4);
    validateArtifactName(target);
    return { kind: "detached-signature", target };
  }
  return { kind: "bytes" };
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.byteLength === right.byteLength && left.every((value, index) => value === right[index])
  );
}

async function topLevelFiles(rootInput: string): Promise<string[]> {
  const root = resolve(rootInput);
  const metadata = await lstat(root).catch(() => undefined);
  if (!metadata?.isDirectory() || metadata.isSymbolicLink())
    throw new Error(`artifact directory must be a real directory: ${root}`);
  const names: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    validateArtifactName(entry.name);
    const path = join(root, entry.name);
    const actual = await lstat(path);
    if (actual.isSymbolicLink() || !actual.isFile())
      throw new Error(`artifact directory may contain only regular files: ${entry.name}`);
    names.push(entry.name);
  }
  return names.toSorted((left, right) => left.localeCompare(right, "en"));
}

export async function enumerateAttestedArtifactNames(candidatePath: string): Promise<string[]> {
  const candidate = await readCandidate(candidatePath);
  return candidate.artifacts.map(({ name }) => name);
}

async function sha256File(path: string): Promise<{ size: number; sha256: string }> {
  const bytes = await readFile(path);
  return {
    size: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

async function readAttestation(pathInput: string): Promise<InputRegionReleaseAttestation> {
  const path = resolve(pathInput);
  const value = JSON.parse(await readFile(path, "utf8")) as Partial<InputRegionReleaseAttestation>;
  if (
    value.schemaVersion !== 1 ||
    !FULL_COMMIT.test(value.dependencyCommit ?? "") ||
    !SHA256.test(value.artifactSha256 ?? "") ||
    value.electronVersion !== "42.3.0" ||
    !/^\d+\.\d+$/.test(value.highestObservedGlibcVersion ?? "") ||
    !/^\d+\.\d+$/.test(value.minimumPackageGlibc ?? "") ||
    value.consumerValidated !== true ||
    !Array.isArray(value.evidence) ||
    value.evidence.length === 0 ||
    value.evidence.some((entry) => typeof entry !== "string" || entry.length === 0)
  )
    throw new Error("input-region release attestation is invalid");
  return value as InputRegionReleaseAttestation;
}

function validateEnvironmentIdentities(
  identities: readonly CandidateEnvironmentIdentity[],
): CandidateEnvironmentIdentity[] {
  if (identities.length === 0) throw new Error("at least one environment identity is required");
  const names = new Set<string>();
  for (const identity of identities) {
    if (!SAFE_ENV_NAME.test(identity.name) || names.has(identity.name))
      throw new Error(`environment identity name is invalid or duplicated: ${identity.name}`);
    if (!DIGEST_PIN.test(identity.value))
      throw new Error(`environment identity must be digest-pinned: ${identity.name}`);
    names.add(identity.name);
  }
  return identities
    .map((identity) => ({ ...identity }))
    .toSorted((left, right) => left.name.localeCompare(right.name, "en"));
}

function validateArtifacts(artifacts: readonly CandidateArtifact[]): CandidateArtifact[] {
  const names = new Set<string>();
  for (const artifact of artifacts) {
    validateArtifactName(artifact.name);
    if (names.has(artifact.name)) throw new Error(`duplicate artifact name: ${artifact.name}`);
    if (!Number.isSafeInteger(artifact.size) || artifact.size < 0)
      throw new Error(`artifact size is invalid: ${artifact.name}`);
    if (!SHA256.test(artifact.sha256))
      throw new Error(`artifact digest is invalid: ${artifact.name}`);
    names.add(artifact.name);
  }
  return artifacts
    .map((artifact) => ({ ...artifact }))
    .toSorted((left, right) => left.name.localeCompare(right.name, "en"));
}

function validateRequiredValidations(validations: readonly string[]): string[] {
  if (
    validations.length !== REQUIRED_VALIDATIONS.length ||
    new Set(validations).size !== validations.length ||
    validations.join("\n") !== REQUIRED_VALIDATIONS.join("\n")
  )
    throw new Error("candidate required validations do not exactly match the release contract");
  return [...REQUIRED_VALIDATIONS];
}

export function validateReleaseCandidate(candidate: ReleaseCandidate): void {
  if (candidate.schemaVersion !== RELEASE_CANDIDATE_SCHEMA_VERSION)
    throw new Error("unsupported release candidate schema version");
  assertStrictIdentity(candidate);
  if (!SHA256.test(candidate.nativeRootSha256)) throw new Error("native root digest is invalid");
  if (
    JSON.stringify(validateEnvironmentIdentities(candidate.environmentIdentities)) !==
    JSON.stringify(candidate.environmentIdentities)
  )
    throw new Error("candidate environment identities must be sorted canonically");
  if (
    JSON.stringify(validateArtifacts(candidate.artifacts)) !== JSON.stringify(candidate.artifacts)
  )
    throw new Error("candidate artifacts must be sorted canonically");
  validateRequiredValidations(candidate.requiredValidations);
  const attestation = candidate.ewc;
  if (
    attestation.schemaVersion !== 1 ||
    !FULL_COMMIT.test(attestation.dependencyCommit) ||
    !SHA256.test(attestation.artifactSha256) ||
    attestation.electronVersion !== "42.3.0" ||
    attestation.consumerValidated !== true ||
    !Array.isArray(attestation.evidence) ||
    attestation.evidence.length === 0
  )
    throw new Error("candidate EWC attestation is invalid");
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .toSorted(([left], [right]) => left.localeCompare(right, "en"))
        .map(([key, child]) => [key, canonicalize(child)]),
    );
  }
  return value;
}

export function serializeReleaseCandidate(candidate: ReleaseCandidate): string {
  validateReleaseCandidate(candidate);
  return `${JSON.stringify(canonicalize(candidate), null, 2)}\n`;
}

export async function readCandidate(pathInput: string): Promise<ReleaseCandidate> {
  const path = resolve(pathInput);
  const metadata = await lstat(path).catch(() => undefined);
  if (!metadata?.isFile() || metadata.isSymbolicLink())
    throw new Error(`release candidate must be a regular file: ${path}`);
  const source = await readFile(path, "utf8");
  const candidate = JSON.parse(source) as ReleaseCandidate;
  validateReleaseCandidate(candidate);
  if (source !== serializeReleaseCandidate(candidate))
    throw new Error("release candidate JSON is not in canonical deterministic form");
  return candidate;
}

export interface WriteReleaseCandidateOptions {
  output: string;
  artifactDir: string;
  nativeRoot: string;
  attestationPath: string;
  identity: CandidateIdentity;
  environmentIdentities: CandidateEnvironmentIdentity[];
}

export async function writeReleaseCandidate(
  options: WriteReleaseCandidateOptions,
): Promise<ReleaseCandidate> {
  const artifactDir = resolve(options.artifactDir);
  const output = resolve(options.output);
  const relativeOutput = relative(artifactDir, output);
  if (!relativeOutput || (!relativeOutput.startsWith(`..${sep}`) && relativeOutput !== ".."))
    throw new Error("candidate output must be outside artifact directory");
  assertStrictIdentity(options.identity);
  const environmentIdentities = validateEnvironmentIdentities(options.environmentIdentities);
  const ewc = await readAttestation(options.attestationPath);
  const nativeRoot = resolve(options.nativeRoot);
  await validateNativePackageRoot(nativeRoot, options.identity);
  const nativeRootSha256 = await computeNativePayloadSha256(nativeRoot);
  const names = await topLevelFiles(artifactDir);
  const artifacts = await Promise.all(
    names.map(async (name) => {
      const digest = await sha256File(join(artifactDir, name));
      return { name, size: digest.size, sha256: digest.sha256 };
    }),
  );
  const candidate: ReleaseCandidate = {
    schemaVersion: RELEASE_CANDIDATE_SCHEMA_VERSION,
    sourceCommit: options.identity.sourceCommit,
    version: options.identity.version,
    releaseTag: options.identity.releaseTag,
    sourceDateEpoch: options.identity.sourceDateEpoch,
    packageRelease: options.identity.packageRelease,
    nativeRootSha256,
    ewc,
    environmentIdentities,
    artifacts,
    requiredValidations: [...REQUIRED_VALIDATIONS],
  };
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, serializeReleaseCandidate(candidate), { mode: 0o644 });
  return candidate;
}

export interface VerifyReleaseCandidateOptions {
  candidate: string;
  artifactDir: string;
  nativeRoot: string;
  attestationPath: string;
  identity: CandidateIdentity;
  expectedEnvironmentIdentities: CandidateEnvironmentIdentity[];
}

export async function verifyReleaseCandidate(
  options: VerifyReleaseCandidateOptions,
): Promise<ReleaseCandidate> {
  const candidate = await readCandidate(options.candidate);
  if (
    candidate.sourceCommit !== options.identity.sourceCommit ||
    candidate.version !== options.identity.version ||
    candidate.releaseTag !== options.identity.releaseTag ||
    candidate.packageRelease !== options.identity.packageRelease ||
    candidate.sourceDateEpoch !== options.identity.sourceDateEpoch
  )
    throw new Error("release candidate identity does not match expected values");
  const attestation = await readAttestation(options.attestationPath);
  if (JSON.stringify(canonicalize(attestation)) !== JSON.stringify(canonicalize(candidate.ewc)))
    throw new Error("release candidate EWC attestation does not match the committed attestation");
  const expectedEnvironmentIdentities = validateEnvironmentIdentities(
    options.expectedEnvironmentIdentities,
  );
  if (
    JSON.stringify(expectedEnvironmentIdentities) !==
    JSON.stringify(validateEnvironmentIdentities(candidate.environmentIdentities))
  )
    throw new Error("release candidate environment identities do not match expected values");
  const nativeRoot = resolve(options.nativeRoot);
  await validateNativePackageRoot(nativeRoot, options.identity);
  const nativeRootSha256 = await computeNativePayloadSha256(nativeRoot);
  if (nativeRootSha256 !== candidate.nativeRootSha256)
    throw new Error("native root digest does not match release candidate");
  const names = await topLevelFiles(options.artifactDir);
  const expected = new Map(candidate.artifacts.map((artifact) => [artifact.name, artifact]));
  if (names.length !== expected.size || names.some((name) => !expected.has(name)))
    throw new Error("artifact directory does not exactly match release candidate");
  for (const name of names) {
    const actual = await sha256File(join(resolve(options.artifactDir), name));
    const expectedArtifact = expected.get(name)!;
    if (actual.size !== expectedArtifact.size || actual.sha256 !== expectedArtifact.sha256)
      throw new Error(`artifact changed since candidate was written: ${name}`);
  }
  return candidate;
}

async function runGpg(args: string[], homedir: string): Promise<void> {
  const result = Bun.spawnSync(["gpg", "--batch", "--no-options", "--homedir", homedir, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!result.success)
    throw new Error(`gpg failed: ${result.stderr.toString().trim() || `exit ${result.exitCode}`}`);
}

export interface ImmutableReleaseReadbackOptions {
  sourceDir: string;
  readbackDir: string;
  publicKeyPath: string;
  artifactNames?: readonly string[];
}

export async function verifyImmutableReleaseReadback(
  options: ImmutableReleaseReadbackOptions,
): Promise<void> {
  const sourceNames = await topLevelFiles(options.sourceDir);
  const readbackNames = await topLevelFiles(options.readbackDir);
  const names = options.artifactNames
    ? validateArtifacts(
        options.artifactNames.map((name) => ({ name, size: 0, sha256: "0".repeat(64) })),
      ).map(({ name }) => name)
    : sourceNames;
  if (
    sourceNames.length !== names.length ||
    readbackNames.length !== names.length ||
    sourceNames.some((name) => !names.includes(name)) ||
    readbackNames.some((name) => !names.includes(name))
  )
    throw new Error(
      "immutable release readback artifact set does not exactly match expected names",
    );
  const publicKey = resolve(options.publicKeyPath);
  const publicKeyMetadata = await lstat(publicKey).catch(() => undefined);
  if (!publicKeyMetadata?.isFile() || publicKeyMetadata.isSymbolicLink())
    throw new Error("immutable release public key must be a regular file");
  const keyName = basename(publicKey);
  if (names.includes("overseer-release-key.asc")) {
    const sourceKey = await readFile(join(resolve(options.sourceDir), "overseer-release-key.asc"));
    if (!bytesEqual(sourceKey, await readFile(publicKey)))
      throw new Error("provided public key does not byte-match overseer-release-key.asc");
  } else if (keyName === "overseer-release-key.asc") {
    throw new Error("immutable release artifact set is missing overseer-release-key.asc");
  }
  const homedir = await mkdtemp(join(tmpdir(), "overseer-release-gpg-"));
  try {
    await chmod(homedir, 0o700);
    await runGpg(["--import", publicKey], homedir);
    for (const name of names) {
      const classified = classifyImmutableReleaseArtifact(name);
      const sourcePath = join(resolve(options.sourceDir), name);
      const readbackPath = join(resolve(options.readbackDir), name);
      if (classified.kind === "bytes") {
        if (!bytesEqual(await readFile(sourcePath), await readFile(readbackPath)))
          throw new Error(`immutable release byte artifact changed: ${name}`);
        continue;
      }
      const target = join(resolve(options.readbackDir), classified.target);
      const targetMetadata = await lstat(target).catch(() => undefined);
      if (!targetMetadata?.isFile() || targetMetadata.isSymbolicLink())
        throw new Error(
          `detached signature target is missing or not a regular file: ${classified.target}`,
        );
      await runGpg(["--verify", readbackPath, target], homedir);
    }
  } finally {
    await rm(homedir, { recursive: true, force: true });
  }
}

export function parseEnvironmentIdentity(value: string): CandidateEnvironmentIdentity {
  const separator = value.indexOf("=");
  if (separator <= 0 || separator === value.length - 1)
    throw new Error("environment identity must use NAME=IMAGE@sha256:DIGEST");
  return { name: value.slice(0, separator), value: value.slice(separator + 1) };
}

export function parseCandidateIdentity(args: string[]): CandidateIdentity {
  const valueAfter = (flag: string): string => {
    const index = args.indexOf(flag);
    if (index === -1 || !args[index + 1]) throw new Error(`missing required argument: ${flag}`);
    return args[index + 1];
  };
  const sourceDateEpochText = valueAfter("--source-date-epoch");
  const sourceDateEpoch = Number(sourceDateEpochText);
  if (!Number.isSafeInteger(sourceDateEpoch) || !POSITIVE_INTEGER.test(sourceDateEpochText))
    throw new Error("source date epoch must be a positive integer");
  return {
    sourceCommit: valueAfter("--source-commit"),
    version: valueAfter("--version"),
    releaseTag: valueAfter("--release-tag"),
    packageRelease: Number(valueAfter("--package-release")),
    sourceDateEpoch,
  };
}
