import { createHash } from "node:crypto";
import { lstat, readFile, readdir, readlink, realpath, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

export const INPUT_REGION_DEPENDENCY_COMMIT = "b3f34aa29b0cb2323c135792ccd2117b7405b86f";

export interface InputRegionReleaseAttestation {
  schemaVersion: 1;
  dependencyCommit: string;
  artifactSha256: string;
  electronVersion: "42.3.0";
  highestObservedGlibcVersion: string;
  minimumPackageGlibc: string;
  consumerValidated: true;
  evidence: string[];
}

const STRICT_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const FULL_COMMIT = /^[0-9a-f]{40}$/;
const GLIBC_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function compareGlibc(left: string, right: string): number {
  const [leftMajor, leftMinor] = left.split(".").map(Number);
  const [rightMajor, rightMinor] = right.split(".").map(Number);
  return leftMajor - rightMajor || leftMinor - rightMinor;
}

export interface NativeReleaseIdentity {
  version: string;
  releaseTag: string;
  sourceCommit: string;
  packageRelease: number;
}

export interface NativeReleaseManifest extends NativeReleaseIdentity {
  schemaVersion: 1;
  payloadSha256: string;
}

export function validateNativeReleaseIdentity(identity: NativeReleaseIdentity): void {
  if (!STRICT_VERSION.test(identity.version))
    throw new Error("native package version must be strict X.Y.Z");
  if (identity.releaseTag !== `v${identity.version}`)
    throw new Error("native package tag must exactly match v<version>");
  if (!FULL_COMMIT.test(identity.sourceCommit))
    throw new Error("native package source commit must be a full lowercase Git commit");
  if (!Number.isSafeInteger(identity.packageRelease) || identity.packageRelease < 1)
    throw new Error("native package release must be a positive integer");
}

function mode(entry: Awaited<ReturnType<typeof lstat>>): string {
  return (entry.mode & 0o7777).toString(8).padStart(4, "0");
}

async function payloadRecords(root: string, current = root): Promise<string[]> {
  const records: string[] = [];
  const entries = (await readdir(current, { withFileTypes: true })).toSorted((left, right) =>
    left.name.localeCompare(right.name, "en"),
  );
  for (const entry of entries) {
    const path = join(current, entry.name);
    const relativePath = relative(root, path).split(sep).join("/");
    if (relativePath === "usr/lib/overseer/release.json") continue;
    const metadata = await lstat(path);
    if (metadata.isDirectory()) {
      records.push(`d ${mode(metadata)} ${relativePath}`);
      records.push(...(await payloadRecords(root, path)));
    } else if (metadata.isSymbolicLink()) {
      records.push(`l ${mode(metadata)} ${relativePath} ${await readlink(path)}`);
    } else if (metadata.isFile()) {
      const digest = createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
      records.push(`f ${mode(metadata)} ${relativePath} ${digest}`);
    } else {
      throw new Error(`unsupported package-root entry: ${relativePath}`);
    }
  }
  return records;
}

export async function computeNativePayloadSha256(root: string): Promise<string> {
  const records = await payloadRecords(resolve(root));
  return createHash("sha256")
    .update(`${records.join("\n")}\n`)
    .digest("hex");
}

async function requireMode(path: string, expected: number, label: string): Promise<void> {
  const metadata = await stat(path).catch(() => undefined);
  if (!metadata?.isFile()) throw new Error(`${label} must be a regular file`);
  if ((metadata.mode & 0o7777) !== expected)
    throw new Error(`${label} must have mode ${expected.toString(8)}`);
}

async function assertContainedSymlinks(root: string, current = root): Promise<void> {
  const entries = await readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(current, entry.name);
    const metadata = await lstat(path);
    if (metadata.isDirectory()) {
      await assertContainedSymlinks(root, path);
      continue;
    }
    if (!metadata.isSymbolicLink()) continue;
    const target = resolve(dirname(path), await readlink(path));
    if (target !== root && !target.startsWith(`${root}${sep}`))
      throw new Error(`package-root symlink escapes the payload: ${relative(root, path)}`);
    const resolvedTarget = await realpath(path).catch(() => undefined);
    if (!resolvedTarget || (resolvedTarget !== root && !resolvedTarget.startsWith(`${root}${sep}`)))
      throw new Error(`package-root symlink target is missing or escapes: ${relative(root, path)}`);
  }
}

export async function validateNativePackageRoot(
  packageRoot: string,
  expectedIdentity: NativeReleaseIdentity,
): Promise<NativeReleaseManifest> {
  validateNativeReleaseIdentity(expectedIdentity);
  const root = await realpath(packageRoot);
  const rootEntries = (await readdir(root)).toSorted();
  if (rootEntries.length !== 1 || rootEntries[0] !== "usr")
    throw new Error("native package root may contain only /usr");
  for (const forbidden of ["usr/lib/systemd", "usr/share/systemd", "usr/lib/tmpfiles.d"]) {
    if (await lstat(join(root, forbidden)).catch(() => undefined))
      throw new Error(`native package must not install lifecycle integration: ${forbidden}`);
  }
  await Promise.all([
    requireMode(join(root, "usr/bin/overseer"), 0o755, "desktop launcher"),
    requireMode(join(root, "usr/lib/overseer/overseerd"), 0o755, "optional daemon"),
    requireMode(join(root, "usr/lib/overseer/electron/overseer"), 0o755, "Electron executable"),
    requireMode(join(root, "usr/lib/overseer/electron/chrome-sandbox"), 0o4755, "Electron sandbox"),
    requireMode(
      join(root, "usr/share/applications/com.heliasar.overseer.desktop"),
      0o644,
      "desktop metadata",
    ),
    requireMode(
      join(root, "usr/share/metainfo/com.heliasar.overseer.metainfo.xml"),
      0o644,
      "AppStream metadata",
    ),
    requireMode(
      join(root, "usr/share/icons/hicolor/512x512/apps/com.heliasar.overseer.png"),
      0o644,
      "application icon",
    ),
    requireMode(join(root, "usr/share/licenses/overseer/LICENSE"), 0o644, "package license"),
    requireMode(join(root, "usr/lib/overseer/app/package.json"), 0o644, "desktop payload"),
    requireMode(
      join(
        root,
        "usr/lib/overseer/electron/resources/electron-wayland-clickthrough.linux-x64-gnu.node",
      ),
      0o644,
      "input-region native resource",
    ),
    requireMode(join(root, "usr/lib/overseer/release.json"), 0o644, "release manifest"),
  ]);
  const daemonLink = join(root, "usr/bin/overseerd");
  const daemonLinkMetadata = await lstat(daemonLink).catch(() => undefined);
  if (!daemonLinkMetadata?.isSymbolicLink())
    throw new Error("optional daemon command must be a symlink into /usr/lib/overseer");
  const daemonTarget = await readlink(daemonLink);
  if (daemonTarget !== "../lib/overseer/overseerd")
    throw new Error(`optional daemon command has an unexpected target: ${daemonTarget}`);
  await assertContainedSymlinks(root);

  const manifest = JSON.parse(
    await readFile(join(root, "usr/lib/overseer/release.json"), "utf8"),
  ) as {
    schemaVersion?: number;
    appId?: string;
    version?: string;
    layout?: string;
    nativePackage?: NativeReleaseManifest;
    inputRegions?: {
      dependencyCommit?: string;
      artifactSha256?: string;
      electronVersion?: string;
      releaseAttestation?: InputRegionReleaseAttestation;
    };
  };
  const inputRegions = manifest.inputRegions;
  const releaseAttestation = inputRegions?.releaseAttestation;
  if (
    manifest.schemaVersion !== 2 ||
    manifest.appId !== "com.heliasar.overseer" ||
    manifest.version !== expectedIdentity.version ||
    manifest.layout !== "linux-package-root" ||
    inputRegions?.dependencyCommit !== INPUT_REGION_DEPENDENCY_COMMIT ||
    !/^[0-9a-f]{64}$/.test(inputRegions.artifactSha256 ?? "") ||
    inputRegions.electronVersion !== "42.3.0" ||
    releaseAttestation?.schemaVersion !== 1 ||
    releaseAttestation.consumerValidated !== true ||
    releaseAttestation.dependencyCommit !== inputRegions.dependencyCommit ||
    releaseAttestation.artifactSha256 !== inputRegions.artifactSha256 ||
    releaseAttestation.electronVersion !== inputRegions.electronVersion ||
    !GLIBC_VERSION.test(releaseAttestation.highestObservedGlibcVersion) ||
    !GLIBC_VERSION.test(releaseAttestation.minimumPackageGlibc) ||
    compareGlibc(
      releaseAttestation.highestObservedGlibcVersion,
      releaseAttestation.minimumPackageGlibc,
    ) > 0 ||
    !Array.isArray(releaseAttestation.evidence) ||
    releaseAttestation.evidence.length === 0 ||
    !manifest.nativePackage
  )
    throw new Error("native package release manifest must use schema 2");
  const nativeResource = await readFile(
    join(
      root,
      "usr/lib/overseer/electron/resources/electron-wayland-clickthrough.linux-x64-gnu.node",
    ),
  );
  const nativeResourceSha256 = createHash("sha256").update(nativeResource).digest("hex");
  if (nativeResourceSha256 !== inputRegions.artifactSha256)
    throw new Error("input-region artifact digest does not match release.json");
  const native = manifest.nativePackage;
  if (
    native.schemaVersion !== 1 ||
    native.version !== expectedIdentity.version ||
    native.releaseTag !== expectedIdentity.releaseTag ||
    native.sourceCommit !== expectedIdentity.sourceCommit ||
    native.packageRelease !== expectedIdentity.packageRelease
  )
    throw new Error("native package release identity does not match the expected release");
  const payloadSha256 = await computeNativePayloadSha256(root);
  if (native.payloadSha256 !== payloadSha256)
    throw new Error("native package payload digest does not match release.json");
  return native;
}
