import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  computeNativePayloadSha256,
  type NativeReleaseIdentity,
  validateNativePackageRoot,
} from "./native-package-contract.ts";
import { buildDebianPackage } from "./build-debian-package.ts";
import { writeNativeReleaseMetadata } from "./write-native-release-metadata.ts";

const temporaryPaths: string[] = [];
const projectRoot = resolve(import.meta.dir, "..");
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

async function packageRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "overseer-native-contract-"));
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
      if (!result.success) throw new Error("failed to prepare sandbox fixture mode");
    }
  }
  await symlink("../lib/overseer/overseerd", join(root, "usr/bin/overseerd"));
  const nativeArtifact = await readFile(
    join(
      root,
      "usr/lib/overseer/electron/resources/electron-wayland-clickthrough.linux-x64-gnu.node",
    ),
  );
  const artifactSha256 = new Bun.CryptoHasher("sha256").update(nativeArtifact).digest("hex");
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
            evidence: ["test-runtime-evidence"],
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

describe("native package contract", () => {
  test("binds exact layout, modes, inactive daemon, and immutable release identity", async () => {
    const root = await packageRoot();
    await expect(validateNativePackageRoot(root, identity)).resolves.toMatchObject(identity);

    await writeFile(join(root, "usr/lib/overseer/overseerd"), "tampered\n", { mode: 0o755 });
    await expect(validateNativePackageRoot(root, identity)).rejects.toThrow(
      "payload digest does not match",
    );
  });

  test("rejects lifecycle integration in the single bundled package", async () => {
    const root = await packageRoot();
    await mkdir(join(root, "usr/lib/systemd/system"), { recursive: true });
    await writeFile(join(root, "usr/lib/systemd/system/overseerd.service"), "[Service]\n");
    await expect(validateNativePackageRoot(root, identity)).rejects.toThrow(
      "must not install lifecycle integration",
    );
  });

  test("rejects an attested native artifact above the package glibc baseline", async () => {
    const root = await packageRoot();
    const releasePath = join(root, "usr/lib/overseer/release.json");
    const release = JSON.parse(await readFile(releasePath, "utf8"));
    release.inputRegions.releaseAttestation.highestObservedGlibcVersion = "2.37";
    await writeFile(releasePath, `${JSON.stringify(release, null, 2)}\n`, { mode: 0o644 });
    await expect(validateNativePackageRoot(root, identity)).rejects.toThrow(
      "native package release manifest must use schema 2",
    );
  });

  test("builds a reproducible Debian wrapper without maintainer lifecycle scripts", async () => {
    const root = await packageRoot();
    const outputRoot = resolve(projectRoot, "dist/native/debian/test-contract");
    temporaryPaths.push(outputRoot);
    const first = join(outputRoot, "a/overseer_1.2.3-1_amd64.deb");
    const second = join(outputRoot, "b/overseer_1.2.3-1_amd64.deb");
    const previousEpoch = process.env.SOURCE_DATE_EPOCH;
    process.env.SOURCE_DATE_EPOCH = "1700000000";
    try {
      const common = [
        "--root",
        root,
        "--version",
        identity.version,
        "--release-tag",
        identity.releaseTag,
        "--source-commit",
        identity.sourceCommit,
        "--package-release",
        String(identity.packageRelease),
      ];
      const external = await mkdtemp(join(tmpdir(), "overseer-debian-output-external-"));
      const outputLink = resolve(projectRoot, "dist/native/debian/test-contract-link");
      temporaryPaths.push(external, outputLink);
      await mkdir(resolve(outputLink, ".."), { recursive: true });
      await symlink(external, outputLink);
      await expect(
        buildDebianPackage([...common, "--output", join(outputLink, "escaped.deb")]),
      ).rejects.toThrow("output parent cannot be a symlink");
      await buildDebianPackage([...common, "--output", first]);
      await Bun.sleep(1_100);
      await buildDebianPackage([...common, "--output", second]);
      expect(await readFile(first)).toEqual(await readFile(second));
      const control = Bun.spawnSync(["dpkg-deb", "--field", first], { stdout: "pipe" });
      expect(control.success).toBe(true);
      expect(control.stdout.toString()).toContain("Package: overseer");
      expect(control.stdout.toString()).toContain("Version: 1.2.3-1");
      const controlRoot = join(outputRoot, "control");
      const extractRoot = join(outputRoot, "extract");
      await mkdir(controlRoot, { recursive: true });
      await mkdir(extractRoot, { recursive: true });
      expect(Bun.spawnSync(["dpkg-deb", "--control", first, controlRoot]).success).toBe(true);
      expect((await (await import("node:fs/promises")).readdir(controlRoot)).toSorted()).toEqual([
        "control",
        "md5sums",
      ]);
      expect(Bun.spawnSync(["dpkg-deb", "--extract", first, extractRoot]).success).toBe(true);
      const contents = Bun.spawnSync(["dpkg-deb", "--contents", first], { stdout: "pipe" });
      expect(contents.success).toBe(true);
      expect(contents.stdout.toString()).toMatch(
        /-rwsr-xr-x .*\.\/usr\/lib\/overseer\/electron\/chrome-sandbox/,
      );
      // Unprivileged dpkg-deb extraction deliberately clears setuid; a root package install does not.
      expect(
        Bun.spawnSync([
          "chmod",
          "4755",
          join(extractRoot, "usr/lib/overseer/electron/chrome-sandbox"),
        ]).success,
      ).toBe(true);
      const extractedValidation = await validateNativePackageRoot(extractRoot, identity).catch(
        (error) => error,
      );
      if (extractedValidation instanceof Error) throw extractedValidation;
      expect(extractedValidation).toMatchObject(identity);
      const archArtifact = join(outputRoot, "overseer-1.2.3-1-x86_64.pkg.tar.zst");
      await writeFile(archArtifact, "unsigned Arch fixture\n");
      await writeNativeReleaseMetadata([
        ...common,
        "--output",
        outputRoot,
        "--artifact",
        first,
        "--artifact",
        archArtifact,
        "--checksum-artifact",
        first,
      ]);
      const checksums = await readFile(join(outputRoot, "SHA256SUMS"), "utf8");
      expect(checksums).toContain("overseer_1.2.3-1_amd64.deb");
      expect(checksums).toContain("overseer-native-provenance.json");
      expect(checksums).not.toContain("pkg.tar.zst");
      const provenance = JSON.parse(
        await readFile(join(outputRoot, "overseer-native-provenance.json"), "utf8"),
      ) as {
        subject: Array<{ name: string }>;
        predicate: {
          buildDefinition: {
            externalParameters: {
              archBuildEnvironment: { image: string };
              nativeDependencyBuildEnvironment: {
                rustVersion: string;
                rustArchiveSha256: string;
              };
            };
            resolvedDependencies: Array<{
              uri: string;
              digest: { gitCommit?: string; sha256?: string };
            }>;
          };
        };
      };
      expect(provenance.subject.map(({ name }) => name)).toEqual([
        "overseer_1.2.3-1_amd64.deb",
        "overseer-1.2.3-1-x86_64.pkg.tar.zst",
      ]);
      expect(
        provenance.predicate.buildDefinition.resolvedDependencies.map(
          ({ digest }) => digest.gitCommit,
        ),
      ).toContain("b3f34aa29b0cb2323c135792ccd2117b7405b86f");
      expect(provenance.predicate.buildDefinition.resolvedDependencies).toContainEqual({
        uri: "https://static.rust-lang.org/dist/2026-04-16/rust-1.95.0-x86_64-unknown-linux-gnu.tar.xz",
        digest: {
          sha256: "2e0338f18ecbaa4a0f631b9e80e8b8e26bb6fe77dd5454fba8a70cf96c1e84a1",
        },
      });
      expect(
        provenance.predicate.buildDefinition.externalParameters.archBuildEnvironment.image,
      ).toMatch(/^archlinux@sha256:[0-9a-f]{64}$/);
      expect(
        provenance.predicate.buildDefinition.externalParameters.nativeDependencyBuildEnvironment,
      ).toEqual({
        rustVersion: "1.95.0",
        rustArchiveSha256: "2e0338f18ecbaa4a0f631b9e80e8b8e26bb6fe77dd5454fba8a70cf96c1e84a1",
      });
      const nativeDependencyBuildEnvironment =
        provenance.predicate.buildDefinition.externalParameters.nativeDependencyBuildEnvironment;
      const releaseWorkflow = await readFile(
        resolve(projectRoot, ".gitea/workflows/native-packages.yml"),
        "utf8",
      );
      expect(releaseWorkflow).toContain(
        `rust-${nativeDependencyBuildEnvironment.rustVersion}-x86_64-unknown-linux-gnu.tar.xz`,
      );
      expect(releaseWorkflow).toContain(nativeDependencyBuildEnvironment.rustArchiveSha256);
    } finally {
      if (previousEpoch === undefined) delete process.env.SOURCE_DATE_EPOCH;
      else process.env.SOURCE_DATE_EPOCH = previousEpoch;
    }
  });
});
