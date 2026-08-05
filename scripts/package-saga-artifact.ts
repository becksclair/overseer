import { createHash, randomUUID } from "node:crypto";
import { chmod, cp, lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import projectPackage from "../package.json";

const SERVICE_ID = "overseer";
const PLATFORM = "linux-amd64";
const FULL_COMMIT = /^[0-9a-f]{40}$/;
const STRICT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function valueAfter(args: string[], flag: string): string {
  const index = args.indexOf(flag);
  const value = index === -1 ? undefined : args[index + 1];
  if (!value) throw new Error(`missing required argument: ${flag}`);
  return value;
}

async function run(command: string[], cwd: string): Promise<void> {
  const process = Bun.spawn(command, { cwd, stdout: "inherit", stderr: "inherit" });
  const exitCode = await process.exited;
  if (exitCode !== 0) throw new Error(`command failed (${exitCode}): ${command.join(" ")}`);
}

export async function requireRealDirectoryChain(root: string, target: string): Promise<void> {
  const path = relative(root, target);
  if (!path || path.startsWith(`..${sep}`) || path === "..")
    throw new Error("artifact directory must be a repository descendant");
  let current = root;
  for (const component of path.split(sep)) {
    current = join(current, component);
    try {
      const metadata = await lstat(current);
      if (metadata.isSymbolicLink() || !metadata.isDirectory())
        throw new Error(`artifact directory must be a real directory: ${current}`);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      await mkdir(current, { mode: 0o755 });
    }
  }
}

async function personaPackageSha256(personasRoot: string): Promise<string> {
  const files = [
    "base/live.md",
    "base/operator.md",
    "base/persona.json",
    "sky/live.md",
    "sky/operator.md",
    "sky/persona.json",
  ];
  const digest = createHash("sha256");
  for (const path of files) {
    digest
      .update(path)
      .update("\0")
      .update(await readFile(join(personasRoot, path)))
      .update("\0");
  }
  return digest.digest("hex");
}

async function packageArtifact(args: string[]): Promise<void> {
  if (Bun.version !== "1.3.14") throw new Error("Saga artifacts require the pinned Bun 1.3.14");
  if (process.platform !== "linux" || process.arch !== "x64")
    throw new Error("Saga artifacts must be built on linux/amd64");
  if (!STRICT_SEMVER.test(projectPackage.version))
    throw new Error("package.json version must be strict X.Y.Z SemVer");

  const sourceCommit = valueAfter(args, "--source-commit");
  if (!FULL_COMMIT.test(sourceCommit))
    throw new Error("source commit must be 40 lowercase hexadecimal characters");
  const expectedName = `${SERVICE_ID}-${PLATFORM}-${sourceCommit}.tar.gz`;
  const projectRoot = resolve(import.meta.dir, "..");
  const defaultOutput = join(projectRoot, "dist/saga", expectedName);
  const output = resolve(args.includes("--output") ? valueAfter(args, "--output") : defaultOutput);
  if (basename(output) !== expectedName)
    throw new Error(`artifact filename must be ${expectedName}`);
  const projectRelative = relative(projectRoot, output);
  if (
    projectRelative.startsWith(`..${sep}`) ||
    (dirname(output) !== projectRoot &&
      !output.startsWith(`${join(projectRoot, "dist/saga")}${sep}`))
  )
    throw new Error("artifact output must be the repository root or below dist/saga");

  const buildRoot = join(projectRoot, "dist/saga/build");
  const stageParent = join(buildRoot, "stage");
  const archiveRoot = join(stageParent, SERVICE_ID);
  const personasRoot = join(projectRoot, "packages/personas/personas");
  await requireRealDirectoryChain(projectRoot, join(projectRoot, "dist/saga"));
  if (dirname(output) !== projectRoot)
    await requireRealDirectoryChain(projectRoot, dirname(output));
  await rm(buildRoot, { recursive: true, force: true });
  await mkdir(archiveRoot, { recursive: true, mode: 0o755 });

  let archivePartial: string | undefined;
  let sidecarPartial: string | undefined;
  try {
    await run(
      [
        "bun",
        "build",
        "--compile",
        "--target=bun-linux-x64-baseline",
        "apps/control/src/main.ts",
        `--outfile=${join(archiveRoot, "overseerd")}`,
      ],
      projectRoot,
    );
    await chmod(join(archiveRoot, "overseerd"), 0o755);
    await cp(personasRoot, join(archiveRoot, "personas"), {
      recursive: true,
      force: true,
      preserveTimestamps: false,
    });
    for (const directory of ["personas", "personas/base", "personas/sky"])
      await chmod(join(archiveRoot, directory), 0o755);
    for (const file of [
      "personas/base/live.md",
      "personas/base/operator.md",
      "personas/base/persona.json",
      "personas/sky/live.md",
      "personas/sky/operator.md",
      "personas/sky/persona.json",
    ])
      await chmod(join(archiveRoot, file), 0o644);

    const manifest = {
      auth_probe_path: "/v1/sessions",
      executable: "overseerd",
      health_path: "/health",
      persona_package_sha256: await personaPackageSha256(personasRoot),
      platform: PLATFORM,
      runtime_assets: ["personas"],
      schema_version: "saga-binary-service-artifact/v1",
      service_id: SERVICE_ID,
      source_commit: sourceCommit,
      version: projectPackage.version,
    };
    await writeFile(
      join(archiveRoot, "artifact.json"),
      `${JSON.stringify(manifest, Object.keys(manifest).toSorted())}\n`,
      { mode: 0o644 },
    );

    const tarPath = join(buildRoot, `${SERVICE_ID}.tar`);
    await run(
      [
        "tar",
        "--format=ustar",
        "--sort=name",
        "--mtime=@0",
        "--owner=0",
        "--group=0",
        "--numeric-owner",
        "-C",
        stageParent,
        "-cf",
        tarPath,
        SERVICE_ID,
      ],
      projectRoot,
    );
    archivePartial = `${output}.partial-${randomUUID()}`;
    const gzip = Bun.spawn(["gzip", "-n", "-c", tarPath], {
      cwd: projectRoot,
      stdout: Bun.file(archivePartial),
      stderr: "inherit",
    });
    if ((await gzip.exited) !== 0) throw new Error("deterministic gzip compression failed");
    await rename(archivePartial, output);
    const digest = createHash("sha256")
      .update(await readFile(output))
      .digest("hex");
    sidecarPartial = `${output}.sha256.partial-${randomUUID()}`;
    await writeFile(sidecarPartial, `${digest}  ${expectedName}\n`, { mode: 0o644, flag: "wx" });
    await rename(sidecarPartial, `${output}.sha256`);

    await run(
      ["python3", "scripts/validate-saga-artifact.py", output, sourceCommit, digest, "--smoke"],
      projectRoot,
    );
    const size = (await stat(output)).size;
    process.stdout.write(`${expectedName} ${digest} ${size}\n`);
  } finally {
    if (archivePartial) await rm(archivePartial, { force: true });
    if (sidecarPartial) await rm(sidecarPartial, { force: true });
    await rm(buildRoot, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await packageArtifact(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
