import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  INPUT_REGION_DEPENDENCY_COMMIT,
  type NativeReleaseIdentity,
  validateNativePackageRoot,
  validateNativeReleaseIdentity,
} from "./native-package-contract.ts";

function valueAfter(args: string[], flag: string): string {
  const index = args.indexOf(flag);
  if (index === -1 || !args[index + 1]) throw new Error(`missing required argument: ${flag}`);
  return args[index + 1];
}

function valuesAfter(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1]) values.push(args[index + 1]);
  }
  if (!values.length) throw new Error(`missing required argument: ${flag}`);
  return values;
}

async function sha256(path: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

export async function writeNativeReleaseMetadata(args: string[]): Promise<string[]> {
  const projectRoot = resolve(import.meta.dir, "..");
  const output = resolve(valueAfter(args, "--output"));
  const root = resolve(valueAfter(args, "--root"));
  const identity: NativeReleaseIdentity = {
    version: valueAfter(args, "--version"),
    releaseTag: valueAfter(args, "--release-tag"),
    sourceCommit: valueAfter(args, "--source-commit"),
    packageRelease: Number(valueAfter(args, "--package-release")),
  };
  validateNativeReleaseIdentity(identity);
  const nativeManifest = await validateNativePackageRoot(root, identity);
  const archBuildEnvironment = JSON.parse(
    await readFile(join(projectRoot, "packaging/arch/build-environment.json"), "utf8"),
  ) as { image: string; repositorySnapshot: string };
  if (
    !/^archlinux@sha256:[0-9a-f]{64}$/.test(archBuildEnvironment.image) ||
    !/^\d{4}\/\d{2}\/\d{2}$/.test(archBuildEnvironment.repositorySnapshot)
  )
    throw new Error("Arch build environment must use immutable inputs");
  const artifacts = valuesAfter(args, "--artifact").map((path) => resolve(path));
  const checksumArtifacts = args.includes("--checksum-artifact")
    ? valuesAfter(args, "--checksum-artifact").map((path) => resolve(path))
    : artifacts;
  const subjects = await Promise.all(
    artifacts.map(async (path) => ({
      name: basename(path),
      digest: { sha256: await sha256(path) },
    })),
  );
  const sortedSubjects = subjects.toSorted((left, right) =>
    left.name.localeCompare(right.name, "en"),
  );
  if (new Set(subjects.map(({ name }) => name)).size !== subjects.length)
    throw new Error("native release artifact basenames must be unique");
  await mkdir(output, { recursive: true });
  const provenancePath = join(output, "overseer-native-provenance.json");
  const provenance = {
    _type: "https://in-toto.io/Statement/v1",
    subject: sortedSubjects,
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: {
      buildDefinition: {
        buildType: "https://heliasar.com/overseer/native-linux-packaging/v1",
        externalParameters: {
          ...identity,
          payloadSha256: nativeManifest.payloadSha256,
          archBuildEnvironment,
          nativeDependencyBuildEnvironment: {
            rustVersion: "1.88.0",
            rustArchiveSha256: "7b5437c1d18a174faae253a18eac22c32288dccfc09ff78d5ee99b7467e21bca",
          },
        },
        internalParameters: {},
        resolvedDependencies: [
          {
            uri: "git+ssh://git.heliasar.com/bex/overseer.git",
            digest: { gitCommit: identity.sourceCommit },
          },
          {
            uri: "git+ssh://git.heliasar.com/bex/electron-wayland-clickthrough.git",
            digest: { gitCommit: INPUT_REGION_DEPENDENCY_COMMIT },
          },
          {
            uri: "https://static.rust-lang.org/dist/2025-06-26/rust-1.88.0-x86_64-unknown-linux-gnu.tar.xz",
            digest: {
              sha256: "7b5437c1d18a174faae253a18eac22c32288dccfc09ff78d5ee99b7467e21bca",
            },
          },
        ],
      },
      runDetails: {
        builder: {
          id: "https://git.heliasar.com/bex/overseer/.gitea/workflows/native-packages.yml",
        },
        metadata: { invocationId: `${identity.releaseTag}:${identity.sourceCommit}` },
        byproducts: [],
      },
    },
  };
  await writeFile(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`, { mode: 0o644 });
  const artifactSet = new Set(artifacts);
  if (checksumArtifacts.some((path) => !artifactSet.has(path)))
    throw new Error("checksum artifacts must also be provenance subjects");
  const checksumTargets = [...checksumArtifacts, provenancePath].toSorted((left, right) =>
    basename(left).localeCompare(basename(right), "en"),
  );
  const checksumPath = join(output, "SHA256SUMS");
  const lines = await Promise.all(
    checksumTargets.map(async (path) => `${await sha256(path)}  ${basename(path)}`),
  );
  await writeFile(checksumPath, `${lines.join("\n")}\n`, { mode: 0o644 });
  return [provenancePath, checksumPath];
}

if (import.meta.main) {
  await writeNativeReleaseMetadata(process.argv.slice(2))
    .then((paths) => process.stdout.write(`${paths.join("\n")}\n`))
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
