import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  computeNativePayloadSha256,
  type NativeReleaseIdentity,
} from "./native-package-contract.ts";
import {
  REQUIRED_VALIDATIONS,
  enumerateAttestedArtifactNames,
  validateArtifactName,
  validateReleaseCandidate,
  verifyReleaseCandidate,
  writeReleaseCandidate,
} from "./release-candidate-contract.ts";

const projectRoot = resolve(import.meta.dir, "..");
const temporaryPaths: string[] = [];
const identity: NativeReleaseIdentity = {
  version: "1.2.3",
  releaseTag: "v1.2.3",
  sourceCommit: "0123456789abcdef0123456789abcdef01234567",
  packageRelease: 1,
};

afterEach(async () => {
  await Promise.all(
    temporaryPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function nativeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "overseer-candidate-native-"));
  temporaryPaths.push(root);
  const files: Array<[string, number]> = [
    ["usr/bin/overseer", 0o755],
    ["usr/lib/overseer/overseerd", 0o755],
    ["usr/lib/overseer/electron/overseer", 0o755],
    ["usr/lib/overseer/electron/chrome-sandbox", 0o4755],
    ["usr/lib/overseer/app/package.json", 0o644],
    ["usr/lib/overseer/electron/resources/electron-wayland-clickthrough.linux-x64-gnu.node", 0o644],
    ["usr/share/applications/com.heliasar.overseer.desktop", 0o644],
    ["usr/share/metainfo/com.heliasar.overseer.metainfo.xml", 0o644],
    ["usr/share/icons/hicolor/512x512/apps/com.heliasar.overseer.png", 0o644],
    ["usr/share/licenses/overseer/LICENSE", 0o644],
  ];
  for (const [path, mode] of files) {
    const destination = join(root, path);
    await mkdir(resolve(destination, ".."), { recursive: true });
    await writeFile(destination, `${path}\n`, { mode });
    await chmod(destination, mode);
    if (mode === 0o4755) {
      const result = Bun.spawnSync(["chmod", "4755", destination]);
      if (!result.success) throw new Error("failed to prepare sandbox mode");
    }
  }
  await symlink("../lib/overseer/overseerd", join(root, "usr/bin/overseerd"));
  const artifact = await readFile(
    join(
      root,
      "usr/lib/overseer/electron/resources/electron-wayland-clickthrough.linux-x64-gnu.node",
    ),
  );
  const artifactSha256 = new Bun.CryptoHasher("sha256").update(artifact).digest("hex");
  await writeFile(
    join(root, "usr/lib/overseer/release.json"),
    `${JSON.stringify(
      {
        schemaVersion: 2,
        appId: "com.heliasar.overseer",
        version: identity.version,
        layout: "linux-package-root",
        inputRegions: {
          dependencyCommit: "b3f34aa29b0cb2323c135792ccd2117b7405b86f",
          artifactSha256,
          electronVersion: "42.3.0",
          releaseAttestation: {
            schemaVersion: 1,
            dependencyCommit: "b3f34aa29b0cb2323c135792ccd2117b7405b86f",
            artifactSha256,
            electronVersion: "42.3.0",
            highestObservedGlibcVersion: "2.34",
            minimumPackageGlibc: "2.36",
            consumerValidated: true,
            evidence: ["candidate-contract-test"],
          },
        },
        nativePackage: {
          schemaVersion: 1,
          ...identity,
          payloadSha256: await computeNativePayloadSha256(root),
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o644 },
  );
  return root;
}

describe("release candidate contract", () => {
  test("writes deterministic identity, attestation, environments, and artifact set", async () => {
    const root = await nativeRoot();
    const artifactDir = await mkdtemp(join(tmpdir(), "overseer-candidate-artifacts-"));
    const outputDir = await mkdtemp(join(tmpdir(), "overseer-candidate-output-"));
    temporaryPaths.push(artifactDir, outputDir);
    await writeFile(join(artifactDir, "overseer_1.2.3-1_amd64.deb"), "debian\n");
    await writeFile(join(artifactDir, "overseer-1.2.3-1-x86_64.pkg.tar.zst"), "arch\n");
    await writeFile(join(artifactDir, "overseer-release-key.asc"), "armored key\n");
    const options = {
      output: join(outputDir, "candidate-release.json"),
      artifactDir,
      nativeRoot: root,
      attestationPath: join(projectRoot, "packaging/linux/input-region-release-attestation.json"),
      identity: { ...identity, sourceDateEpoch: 1700000000 },
      environmentIdentities: [
        { name: "ubuntu2404", value: "ubuntu@sha256:" + "b".repeat(64) },
        { name: "arch", value: "archlinux@sha256:" + "a".repeat(64) },
      ],
    } as const;
    await writeReleaseCandidate(options);
    const first = await readFile(options.output);
    await writeReleaseCandidate(options);
    expect(await readFile(options.output)).toEqual(first);
    expect(await enumerateAttestedArtifactNames(options.output)).toEqual([
      "overseer_1.2.3-1_amd64.deb",
      "overseer-1.2.3-1-x86_64.pkg.tar.zst",
      "overseer-release-key.asc",
    ]);
    await expect(
      verifyReleaseCandidate({
        candidate: options.output,
        artifactDir,
        nativeRoot: root,
        attestationPath: options.attestationPath,
        identity: options.identity,
        expectedEnvironmentIdentities: [...options.environmentIdentities],
      }),
    ).resolves.toBeDefined();
    const candidate = JSON.parse(first.toString());
    expect(candidate.requiredValidations).toEqual(REQUIRED_VALIDATIONS);
    expect(candidate.sourceDateEpoch).toBe(1700000000);
    validateReleaseCandidate(candidate);
  });

  test("fails closed on artifact mutation, extras, and unsafe names", async () => {
    const root = await nativeRoot();
    const artifactDir = await mkdtemp(join(tmpdir(), "overseer-candidate-artifacts-"));
    const outputDir = await mkdtemp(join(tmpdir(), "overseer-candidate-output-"));
    temporaryPaths.push(artifactDir, outputDir);
    await writeFile(join(artifactDir, "payload.deb"), "payload\n");
    const options = {
      output: join(outputDir, "candidate-release.json"),
      artifactDir,
      nativeRoot: root,
      attestationPath: join(projectRoot, "packaging/linux/input-region-release-attestation.json"),
      identity: { ...identity, sourceDateEpoch: 1700000000 },
      environmentIdentities: [{ name: "arch", value: "archlinux@sha256:" + "a".repeat(64) }],
    } as const;
    await writeReleaseCandidate(options);
    await writeFile(join(artifactDir, "extra.deb"), "extra\n");
    await expect(
      verifyReleaseCandidate({
        candidate: options.output,
        artifactDir,
        nativeRoot: root,
        attestationPath: options.attestationPath,
        identity: options.identity,
        expectedEnvironmentIdentities: [...options.environmentIdentities],
      }),
    ).rejects.toThrow("does not exactly match");
    await rm(join(artifactDir, "extra.deb"));
    await writeFile(join(artifactDir, "payload.deb"), "mutated\n");
    await expect(
      verifyReleaseCandidate({
        candidate: options.output,
        artifactDir,
        nativeRoot: root,
        attestationPath: options.attestationPath,
        identity: options.identity,
        expectedEnvironmentIdentities: [...options.environmentIdentities],
      }),
    ).rejects.toThrow("artifact changed");
    await writeFile(join(artifactDir, "payload.deb"), "payload\n");
    await expect(
      verifyReleaseCandidate({
        candidate: options.output,
        artifactDir,
        nativeRoot: root,
        attestationPath: options.attestationPath,
        identity: options.identity,
        expectedEnvironmentIdentities: [
          { name: "different", value: "debian@sha256:" + "d".repeat(64) },
        ],
      }),
    ).rejects.toThrow("environment identities");
    expect(() => validateArtifactName("../escape")).toThrow("safe top-level");
  });
});
