import {
  chmod,
  cp,
  lstat,
  lutimes,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import {
  type NativeReleaseIdentity,
  validateNativePackageRoot,
  validateNativeReleaseIdentity,
} from "./native-package-contract.ts";

const projectRoot = resolve(import.meta.dir, "..");
const outputRoot = resolve(projectRoot, "dist/native/debian");

function valueAfter(args: string[], flag: string): string {
  const index = args.indexOf(flag);
  if (index === -1 || !args[index + 1]) throw new Error(`missing required argument: ${flag}`);
  return args[index + 1];
}

async function listFiles(root: string, current = root): Promise<string[]> {
  const files: string[] = [];
  const entries = (await readdir(current, { withFileTypes: true })).toSorted((left, right) =>
    left.name.localeCompare(right.name, "en"),
  );
  for (const entry of entries) {
    const path = join(current, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(root, path)));
    else if (entry.isFile()) files.push(relative(root, path).split(sep).join("/"));
  }
  return files;
}

async function normalizeTimes(root: string, epoch: number): Promise<void> {
  const date = new Date(epoch * 1000);
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) await normalizeTimes(path, epoch);
    if (entry.isSymbolicLink()) await lutimes(path, date, date);
    else await utimes(path, date, date);
  }
  await utimes(root, date, date);
}

async function installedSizeKiB(root: string): Promise<number> {
  let bytes = 0;
  for (const path of await listFiles(root)) bytes += (await stat(join(root, path))).size;
  return Math.ceil(bytes / 1024);
}

function assertOutputPath(path: string): string {
  const output = resolve(path);
  if (!output.startsWith(`${outputRoot}${sep}`))
    throw new Error(`Debian package output must be below ${outputRoot}`);
  return output;
}

async function assertSafeOutput(output: string): Promise<void> {
  let current = resolve(projectRoot, "dist");
  const parentParts = relative(current, dirname(output)).split(sep).filter(Boolean);
  for (const part of parentParts) {
    current = join(current, part);
    const entry = await lstat(current).catch(() => undefined);
    if (!entry) break;
    if (entry.isSymbolicLink())
      throw new Error(`Debian package output parent cannot be a symlink: ${current}`);
    if (!entry.isDirectory())
      throw new Error(`Debian package output parent must be a directory: ${current}`);
  }
  if ((await lstat(output).catch(() => undefined))?.isSymbolicLink())
    throw new Error(`Debian package output cannot be a symlink: ${output}`);
}

export async function buildDebianPackage(args: string[]): Promise<string> {
  const releaseRoot = resolve(valueAfter(args, "--root"));
  const identity: NativeReleaseIdentity = {
    version: valueAfter(args, "--version"),
    releaseTag: valueAfter(args, "--release-tag"),
    sourceCommit: valueAfter(args, "--source-commit"),
    packageRelease: Number(valueAfter(args, "--package-release")),
  };
  validateNativeReleaseIdentity(identity);
  await validateNativePackageRoot(releaseRoot, identity);
  const output = assertOutputPath(
    args.includes("--output")
      ? valueAfter(args, "--output")
      : join(outputRoot, `overseer_${identity.version}-${identity.packageRelease}_amd64.deb`),
  );
  const epoch = Number(process.env.SOURCE_DATE_EPOCH);
  if (!Number.isSafeInteger(epoch) || epoch < 1)
    throw new Error("SOURCE_DATE_EPOCH must be a positive integer");
  await assertSafeOutput(output);
  const temporary = await mkdtemp(join(tmpdir(), "overseer-debian-package-"));
  try {
    const packageRoot = join(temporary, "package");
    await cp(releaseRoot, packageRoot, {
      recursive: true,
      preserveTimestamps: false,
      verbatimSymlinks: true,
    });
    await chmod(packageRoot, 0o755);
    const sandboxPath = join(packageRoot, "usr/lib/overseer/electron/chrome-sandbox");
    const sandboxMode = Bun.spawnSync(["chmod", "4755", sandboxPath]);
    if (!sandboxMode.success) throw new Error("failed to preserve Electron sandbox mode");
    await validateNativePackageRoot(packageRoot, identity);
    const debian = join(packageRoot, "DEBIAN");
    await mkdir(debian, { recursive: true });
    const template = await readFile(join(projectRoot, "packaging/debian/control.in"), "utf8");
    const control = template
      .replaceAll("@VERSION@", identity.version)
      .replaceAll("@RELEASE@", String(identity.packageRelease))
      .replaceAll("@INSTALLED_SIZE@", String(await installedSizeKiB(join(packageRoot, "usr"))));
    await writeFile(join(debian, "control"), control, { mode: 0o644 });
    const md5Lines: string[] = [];
    for (const path of await listFiles(join(packageRoot, "usr"))) {
      const digest = createHash("md5")
        .update(await readFile(join(packageRoot, "usr", path)))
        .digest("hex");
      md5Lines.push(`${digest}  usr/${path}`);
    }
    await writeFile(join(debian, "md5sums"), `${md5Lines.join("\n")}\n`, { mode: 0o644 });
    await normalizeTimes(packageRoot, epoch);
    await mkdir(dirname(output), { recursive: true });
    const result = Bun.spawnSync(
      [
        "dpkg-deb",
        "--build",
        "--root-owner-group",
        "--uniform-compression",
        "-Zxz",
        "-z9",
        packageRoot,
        output,
      ],
      {
        cwd: projectRoot,
        stdout: "inherit",
        stderr: "inherit",
        env: { ...process.env, SOURCE_DATE_EPOCH: String(epoch) },
      },
    );
    if (!result.success) throw new Error(`dpkg-deb failed with exit code ${result.exitCode}`);
    return output;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await buildDebianPackage(process.argv.slice(2))
    .then((output) => process.stdout.write(`${output}\n`))
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
