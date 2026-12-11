import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { agentManifest, manifestPaths } from "./portable-plugins-schema.ts";
import {
  portablePluginImportPaths,
  readPortablePluginManifest,
  readPortableSkill,
} from "./portable-plugins.ts";

const usage = "Usage: overseerd plugins import SOURCE [--preview] [--root DIRECTORY]";
const ignoreDiagnostic = () => {};
const standardSkill = /^skills\/[^/.][^/]*\/SKILL\.md$/;

class ImportError extends Error {}

async function entry(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function openPackageFile(root: string, path: string) {
  const local = relative(root, path);
  if (!local || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local))
    throw new ImportError("Cannot import a file outside the selected package.");
  if ((await realpath(path)) !== path) throw new ImportError("Cannot import a symbolic link.");

  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat();
    const named = await lstat(path);
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      !named.isFile() ||
      named.dev !== opened.dev ||
      named.ino !== opened.ino ||
      (await realpath(path)) !== path
    )
      throw new ImportError("Cannot import a linked, non-regular or replaced file.");
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function checkCollision(root: string, name: string) {
  if (await entry(join(root, name)))
    throw new ImportError(`The destination path for "${name}" already exists.`);
  if (!(await entry(root))) return;

  const resolvedRoot = await realpath(root);
  const directories = [
    resolvedRoot,
    ...(await readdir(resolvedRoot, { withFileTypes: true }))
      .filter((child) => child.isDirectory() && !child.name.startsWith("."))
      .map((child) => join(resolvedRoot, child.name)),
  ];
  for (const directory of directories) {
    const existing = await readPortablePluginManifest(directory, ignoreDiagnostic);
    if (existing?.manifest.name === name)
      throw new ImportError(`A plugin named "${name}" already exists in the destination root.`);
  }
}

export async function planPortablePluginImport(source: string, destinationRoot: string) {
  const root = await realpath(source);
  const selected = await readPortablePluginManifest(root, ignoreDiagnostic, async (path) => {
    await using file = await openPackageFile(root, path);
    return await file.readFile("utf8");
  });
  if (!selected) throw new ImportError("The source has no readable compatible plugin manifest.");

  const { format, manifest } = selected;
  const { name, version, description } = manifest;
  const destination = join(destinationRoot, name);
  await checkCollision(destinationRoot, name);

  const paths = await portablePluginImportPaths(root, manifest, ignoreDiagnostic, format);
  const documents = [];
  for (const path of paths.skills.filter((path) => standardSkill.test(path))) {
    await using file = await openPackageFile(root, join(root, path));
    try {
      await readPortableSkill(file, path);
    } catch {
      continue; // Invalid skill metadata is skipped by discovery too.
    }
    documents.push(path);
  }
  for (const path of paths.commands) {
    if (
      !path.startsWith("commands/") ||
      !/\.(?:md|mdc|markdown)$/.test(path) ||
      path.split("/").some((part) => part.startsWith("."))
    )
      continue;
    await using file = await openPackageFile(root, join(root, path));
    documents.push(path);
  }

  return {
    source: root,
    destinationRoot,
    destination,
    format,
    manifest: {
      ...(format === "agent" && { $schema: agentManifest.shape.$schema.value }),
      name,
      version,
      description,
    },
    documents: documents.toSorted(),
  };
}

export async function installPortablePlugin(
  plan: Awaited<ReturnType<typeof planPortablePluginImport>>,
) {
  const { destination, destinationRoot, source, format, manifest, documents } = plan;
  await mkdir(destinationRoot, { recursive: true, mode: 0o700 });
  await checkCollision(destinationRoot, manifest.name);
  try {
    await mkdir(destination, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new ImportError(`The destination path for "${manifest.name}" already exists.`);
    throw error;
  }

  try {
    for (const path of documents) {
      const target = join(destination, path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await using file = await openPackageFile(source, join(source, path));
      await pipeline(
        file.createReadStream({ autoClose: false }),
        createWriteStream(target, { flags: "wx", mode: 0o600 }),
      );
      if (standardSkill.test(path)) {
        await using copied = await open(target);
        await readPortableSkill(copied, path);
      }
    }
    const target = join(destination, manifestPaths[format]);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    // Discovery only sees packages with a manifest. Publish it after all documents are ready.
    const staged = `${target}.importing`;
    await writeFile(staged, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await rename(staged, target);
  } catch (error) {
    await rm(destination, { force: true, recursive: true });
    throw error;
  }
}

export async function portablePluginImportCommand(args: string[]) {
  try {
    if (args.length === 1 && args[0] === "--help") {
      console.log(usage);
      return;
    }

    let parsed;
    try {
      parsed = parseArgs({
        args,
        allowPositionals: true,
        options: { root: { type: "string", multiple: true }, preview: { type: "boolean" } },
      });
    } catch {
      throw new ImportError(usage);
    }
    const [source] = parsed.positionals;
    const roots = parsed.values.root ?? [];
    if (
      !source?.trim() ||
      parsed.positionals.length !== 1 ||
      roots.length > 1 ||
      roots.some((root) => !root.trim())
    )
      throw new ImportError(usage);

    const preview = parsed.values.preview ?? false;
    const root = resolve(roots[0] ?? join(homedir(), ".overseer", "plugins"));
    const plan = await planPortablePluginImport(source, root);
    if (!preview) await installPortablePlugin(plan);
    console.log(
      JSON.stringify(
        {
          preview,
          name: plan.manifest.name,
          format: plan.format,
          destination: plan.destination,
          files: [manifestPaths[plan.format], ...plan.documents],
        },
        null,
        2,
      ),
    );
  } catch (error) {
    const message = error instanceof ImportError ? error.message : "The plugin import failed.";
    console.error(`overseerd plugins import: ${message}`);
    process.exitCode = 1;
  }
}
