import { createWriteStream } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { ContainedDirectory, ContainedFileError as ImportError } from "./contained-directory.ts";
import {
  checkDesktopCapacity,
  checkDesktopRoot,
  desktopReceipt,
  publishDesktopPackage,
  stageDesktopReceipt,
} from "./portable-command-drafts.ts";
import { agentManifest, manifestPaths } from "./portable-plugins-schema.ts";
import {
  portablePluginImportPaths,
  readPortablePluginManifest,
  readPortableSkill,
} from "./portable-plugins.ts";
import { selectSkill, stageSkillReceipt } from "./portable-skill-drafts.ts";

const usage =
  "Usage: overseerd plugins import SOURCE [--preview] [--root DIRECTORY | [--desktop-commands] [--desktop-skill skills/NAME/SKILL.md]]";
const ignoreDiagnostic = () => {};
const standardSkill = /^skills\/[^/.][^/]*\/SKILL\.md$/;

async function entry(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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

export async function planPortablePluginImport(
  source: string,
  destinationRoot: string,
  desktopCommands = false,
  desktopSkill?: string,
) {
  const root = await realpath(source);
  using directory = new ContainedDirectory(root);
  const selected = await readPortablePluginManifest(root, ignoreDiagnostic, async (path) => {
    await using file = await directory.openFile(relative(root, path));
    return await file.readFile("utf8");
  });
  if (!selected) throw new ImportError("The source has no readable compatible plugin manifest.");

  const { format, manifest } = selected;
  const { name, version, description } = manifest;
  const destination = join(destinationRoot, name);
  if (desktopCommands || desktopSkill !== undefined) checkDesktopRoot(destinationRoot);
  await checkCollision(destinationRoot, name);

  const paths = await portablePluginImportPaths(root, manifest, ignoreDiagnostic, format);
  const documents = [];
  for (const path of paths.skills) {
    if (!standardSkill.test(path)) continue;
    await using file = await directory.openFile(path);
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
    const file = await directory.openFile(path);
    await file.close();
    documents.push(path);
  }

  const receipt = desktopCommands ? await desktopReceipt(directory, name, documents) : undefined;
  const skill =
    desktopSkill === undefined
      ? undefined
      : await selectSkill(directory, name, documents, desktopSkill);
  const draftCount = (receipt?.commands.length ?? 0) + (skill ? 1 : 0);
  if (receipt || skill) await checkDesktopCapacity(destinationRoot, draftCount);
  return {
    source: root,
    sourceIdentity: directory.identity(),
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
    receipt,
    skill,
    draftCount,
  };
}

export async function installPortablePlugin(
  plan: Awaited<ReturnType<typeof planPortablePluginImport>>,
) {
  const { destinationRoot, source, sourceIdentity, format, manifest, documents } = plan;
  using input = new ContainedDirectory(source);
  const { dev, ino } = input.identity();
  if (dev !== sourceIdentity.dev || ino !== sourceIdentity.ino)
    throw new ImportError("The source package changed before import.");

  const desktop = plan.receipt || plan.skill;
  if (desktop) checkDesktopRoot(destinationRoot);
  await mkdir(destinationRoot, { recursive: true, mode: 0o700 });
  await checkCollision(destinationRoot, manifest.name);
  const root = desktop ? destinationRoot : await realpath(destinationRoot);
  using output = new ContainedDirectory(root);
  const staging = await mkdtemp(join(root, ".overseer-import-"));

  try {
    for (const path of documents) {
      const target = join(staging, path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await using file = await input.openFile(path);
      await pipeline(
        file.createReadStream({ autoClose: false }),
        createWriteStream(target, { flags: "wx", mode: 0o600 }),
      );
      if (standardSkill.test(path)) {
        await using copied = await open(target);
        await readPortableSkill(copied, path);
      }
    }
    if (plan.receipt) await stageDesktopReceipt(staging, plan.receipt);
    if (plan.skill) await stageSkillReceipt(staging, plan.skill);
    const target = join(staging, manifestPaths[format]);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    // Finish the manifest privately, then publish the whole package as a single catalog entry.
    const staged = `${target}.importing`;
    await writeFile(staged, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await rename(staged, target);
    const publish = () => output.publish(basename(staging), manifest.name);
    if (desktop) await publishDesktopPackage(root, plan.draftCount, publish);
    else publish();
  } catch (error) {
    await rm(staging, { force: true, recursive: true });
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new ImportError(`The destination path for "${manifest.name}" already exists.`);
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
        options: {
          "desktop-commands": { type: "boolean" },
          "desktop-skill": { type: "string", multiple: true },
          root: { type: "string", multiple: true },
          preview: { type: "boolean" },
        },
      });
    } catch {
      throw new ImportError(usage);
    }
    const [source] = parsed.positionals;
    const roots = parsed.values.root ?? [];
    const skills = parsed.values["desktop-skill"] ?? [];
    if (
      !source?.trim() ||
      parsed.positionals.length !== 1 ||
      roots.length > 1 ||
      skills.length > 1 ||
      ((parsed.values["desktop-commands"] || skills.length) && roots.length !== 0) ||
      roots.some((root) => !root.trim())
    )
      throw new ImportError(usage);

    const preview = parsed.values.preview ?? false;
    const root = resolve(roots[0] ?? join(homedir(), ".overseer", "plugins"));
    const plan = await planPortablePluginImport(
      source,
      root,
      parsed.values["desktop-commands"],
      skills[0],
    );
    if (!preview) await installPortablePlugin(plan);
    console.log(
      JSON.stringify(
        {
          preview,
          ...(plan.receipt && {
            desktopCommands: plan.receipt.commands.map(({ path }) => basename(path, ".md")),
          }),
          ...(plan.skill && { desktopSkill: plan.skill.path }),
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
