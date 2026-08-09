import {
  verifyImmutableReleaseReadback,
  validateArtifactName,
} from "./release-candidate-contract.ts";

function valueAfter(args: string[], flag: string): string {
  const index = args.indexOf(flag);
  if (index === -1 || !args[index + 1]) throw new Error(`missing required argument: ${flag}`);
  return args[index + 1];
}

function repeatedValues(args: string[], flag: string): string[] | undefined {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag) {
      if (!args[index + 1]) throw new Error(`missing value for ${flag}`);
      validateArtifactName(args[index + 1]);
      values.push(args[index + 1]);
      index += 1;
    }
  }
  return values.length ? values : undefined;
}

export async function verifyImmutableReleaseReadbackFromArgs(args: string[]): Promise<void> {
  await verifyImmutableReleaseReadback({
    sourceDir: valueAfter(args, "--source-dir"),
    readbackDir: valueAfter(args, "--readback-dir"),
    publicKeyPath: valueAfter(args, "--public-key"),
    artifactNames: repeatedValues(args, "--artifact-name"),
  });
  process.stdout.write("immutable release readback verified\n");
}

if (import.meta.main) {
  await verifyImmutableReleaseReadbackFromArgs(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
