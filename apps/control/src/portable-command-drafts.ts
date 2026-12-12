import { mkdir, opendir, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ContainedDirectory, ContainedFileError as ImportError } from "./contained-directory.ts";
import {
  desktopPluginName,
  digest,
  draftDecoder,
  draftText,
  readDraftFile,
} from "./portable-draft-text.ts";
import { installedSkill, skillDraft } from "./portable-skill-drafts.ts";

const receiptFile = ".overseer-commands.json";
const commandPath = /^commands\/([a-zA-Z0-9][a-zA-Z0-9_.-]{0,63})\.md$/;
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const receiptSchema = z.strictObject({
  version: z.literal(1),
  plugin: desktopPluginName,
  commands: z.array(z.strictObject({ path: z.string().regex(commandPath), digest: hash })).max(64),
});

async function draft(directory: ContainedDirectory, path: string, installed: boolean) {
  const bytes = await readDraftFile(directory, path, 4096, installed);
  return { text: draftText(draftDecoder.decode(bytes)), digest: digest(bytes) };
}

export async function desktopReceipt(directory: ContainedDirectory, name: string, files: string[]) {
  const commands = [];
  for (const path of files) {
    if (!commandPath.test(path)) continue;
    const value = await draft(directory, path, false).catch(() => undefined);
    if (value) commands.push({ path, digest: value.digest });
  }
  if (commands.length > 64)
    throw new ImportError("Select at most 64 desktop commands per package.");
  return receiptSchema.parse({ version: 1, plugin: name, commands });
}

export async function stageDesktopReceipt(root: string, receipt: z.infer<typeof receiptSchema>) {
  using directory = new ContainedDirectory(root);
  for (const { path, digest: pin } of receipt.commands) {
    if ((await draft(directory, path, true)).digest !== pin)
      throw new Error("Command changed during import");
  }
  await writeFile(join(root, receiptFile), JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
}

async function readReceipt(directory: ContainedDirectory) {
  const bytes = await readDraftFile(directory, receiptFile, 16384, true);
  return receiptSchema.parse(JSON.parse(bytes.toString("utf8")));
}

// The chooser opens the original path without following links. Preview may precede mkdir.
export function checkDesktopRoot(root: string) {
  try {
    new ContainedDirectory(root)[Symbol.dispose]();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new ImportError("Desktop commands require a local plugin directory without symlinks.");
  }
}

const capacityError =
  "Desktop imports allow up to 256 packages and 256 commands and skills combined. Move unused desktop packages out of the plugins directory first.";

// Never run general plugin discovery or take a path from the renderer.
async function installedDrafts(root: string, selection?: string, incoming?: number) {
  checkDesktopRoot(root);
  const entries = [];
  let children;
  try {
    children = await opendir(root);
  } catch (error) {
    if (!selection && (error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let packages = incoming === undefined ? 0 : 1;
  for await (const child of children) {
    if (!child.isDirectory() || !desktopPluginName.safeParse(child.name).success) continue;
    try {
      using directory = new ContainedDirectory(join(root, child.name));
      directory.requirePrivate();
      const receipt = await readReceipt(directory).catch(() => undefined);
      const commands = receipt?.plugin === child.name ? receipt.commands : undefined;
      const skill = await installedSkill(directory, child.name).catch(() => undefined);
      if (!commands && !skill) continue;
      packages++;
      for (const { path, digest: pin } of commands ?? []) {
        const label = child.name + " / " + commandPath.exec(path)![1];
        const id = digest(label + ":" + pin);
        if (selection === id) {
          const value = await draft(directory, path, true);
          if (value.digest === pin) return value.text;
        }
        entries.push({ label, id });
      }
      if (skill) {
        const label = "Skill · " + child.name + " / " + skill.path.split("/")[1];
        const id = digest(label + ":" + skill.digest);
        if (selection === id) return await skillDraft(directory, skill);
        entries.push({ label, id });
      }
    } catch {
      // Unmarked, malformed or no longer private packages are unavailable.
    }
    if (packages > 256 || entries.length + (incoming ?? 0) > 256)
      throw new ImportError(capacityError);
  }
  if (selection) throw new Error("Unavailable selection");
  return entries.toSorted((a, b) => a.label.localeCompare(b.label));
}

export async function checkDesktopCapacity(root: string, count: number) {
  await installedDrafts(root, undefined, count);
}

// Serialize the final capacity check and no-replace rename across concurrent imports.
export async function publishDesktopPackage(root: string, count: number, publish: () => void) {
  const lock = join(root, ".overseer-desktop-import");
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new ImportError("Another desktop import is pending. Retry after it finishes.");
  }
  try {
    await checkDesktopCapacity(root, count);
    publish();
  } finally {
    await rmdir(lock);
  }
}

export async function desktopCommandsCommand(args: string[]) {
  try {
    const [selection] = z.array(hash).max(1).parse(args);
    console.log(
      JSON.stringify(await installedDrafts(join(homedir(), ".overseer", "plugins"), selection)),
    );
  } catch {
    console.error("Could not verify local desktop commands.");
    process.exitCode = 1;
  }
}
