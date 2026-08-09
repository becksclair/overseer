import { resolve } from "node:path";
import { validateNativePackageRoot } from "./native-package-contract.ts";

function valueAfter(args: string[], flag: string): string {
  const index = args.indexOf(flag);
  if (index === -1 || !args[index + 1]) throw new Error(`missing required argument: ${flag}`);
  return args[index + 1];
}

export async function validateNativePackageRootFromArgs(args: string[]): Promise<void> {
  const root = resolve(valueAfter(args, "--root"));
  const version = valueAfter(args, "--version");
  const manifest = await validateNativePackageRoot(root, {
    version,
    releaseTag: valueAfter(args, "--release-tag"),
    sourceCommit: valueAfter(args, "--source-commit"),
    packageRelease: Number(valueAfter(args, "--package-release")),
  });
  process.stdout.write(`${manifest.payloadSha256}  ${root}\n`);
}

if (import.meta.main) {
  await validateNativePackageRootFromArgs(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
