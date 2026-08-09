import {
  enumerateAttestedArtifactNames,
  parseEnvironmentIdentity,
  parseCandidateIdentity,
  verifyReleaseCandidate,
} from "./release-candidate-contract.ts";

function valueAfter(args: string[], flag: string): string {
  const index = args.indexOf(flag);
  if (index === -1 || !args[index + 1]) throw new Error(`missing required argument: ${flag}`);
  return args[index + 1];
}

function repeatedValues(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag) {
      if (!args[index + 1]) throw new Error(`missing value for ${flag}`);
      values.push(args[index + 1]);
      index += 1;
    }
  }
  if (!values.length) throw new Error(`missing required argument: ${flag}`);
  return values;
}

export async function verifyReleaseCandidateFromArgs(args: string[]): Promise<void> {
  const candidatePath = valueAfter(args, "--candidate");
  if (args.includes("--list-artifacts")) {
    const names = await enumerateAttestedArtifactNames(candidatePath);
    process.stdout.write(`${names.join("\n")}${names.length ? "\n" : ""}`);
    return;
  }
  const candidate = await verifyReleaseCandidate({
    candidate: candidatePath,
    artifactDir: valueAfter(args, "--artifact-dir"),
    nativeRoot: valueAfter(args, "--native-root"),
    attestationPath: args.includes("--attestation")
      ? valueAfter(args, "--attestation")
      : "packaging/linux/input-region-release-attestation.json",
    identity: parseCandidateIdentity(args),
    expectedEnvironmentIdentities: repeatedValues(args, "--env-identity").map(
      parseEnvironmentIdentity,
    ),
  });
  process.stdout.write(`${candidate.artifacts.length} attested artifacts verified\n`);
}

if (import.meta.main) {
  await verifyReleaseCandidateFromArgs(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
