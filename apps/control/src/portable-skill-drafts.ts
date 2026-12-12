import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ContainedDirectory, ContainedFileError } from "./contained-directory.ts";
import {
  desktopPluginName,
  digest,
  draftDecoder,
  draftText,
  readDraftFile,
} from "./portable-draft-text.ts";
import { skillMetadata } from "./portable-plugins-schema.ts";

const receiptFile = ".overseer-skill.json";
const receiptSchema = z.strictObject({
  version: z.literal(1),
  plugin: desktopPluginName,
  path: z.string().regex(/^skills\/[a-z0-9][a-z0-9-]{0,63}\/SKILL\.md$/),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});
type Receipt = z.infer<typeof receiptSchema>;

// The catalog supports richer documents. A draft accepts only two simple YAML
// fields and literal prose, never a provider's template or execution syntax.
export function skillBody(bytes: Buffer, path: string) {
  const text = draftDecoder.decode(bytes);
  const [start, first, second, end, ...lines] = text.split("\n");
  const field = /^(name|description): [\p{L}\p{N}"'][^\p{C}\p{Zl}\p{Zp}]*$/u;
  if (
    start !== "---" ||
    end !== "---" ||
    !first ||
    !second ||
    !field.test(first) ||
    !field.test(second)
  )
    throw new Error("Expected simple skill metadata");
  const metadata = skillMetadata.strict().parse(Bun.YAML.parse(first + "\n" + second));
  if (path !== `skills/${metadata.name}/SKILL.md`) throw new Error("Skill name mismatch");

  const body = draftText(lines.join("\n"));
  // A small prose alphabet excludes interpolation, file references, code and markup directives.
  if (!/^[\p{L}\p{N}\p{M} \n.,:;?¿'"‘’“”()…#*–—-]+$/u.test(body) || /^ *---/m.test(body))
    throw new Error("Expected literal skill text");
  return body;
}

export async function selectSkill(
  directory: ContainedDirectory,
  plugin: string,
  documents: string[],
  path: string,
) {
  if (!desktopPluginName.safeParse(plugin).success)
    throw new ContainedFileError("The package name is unsupported by the desktop chooser.");
  try {
    if (!documents.includes(path)) throw new Error("Unknown skill");
    const bytes = await readDraftFile(directory, path, 4096, false);
    const receipt = receiptSchema.parse({ version: 1, plugin, path, digest: digest(bytes) });
    skillBody(bytes, path);
    return receipt;
  } catch {
    throw new ContainedFileError(
      "Choose one catalogued skills/NAME/SKILL.md with a matching name, description and plain text (4096 bytes maximum).",
    );
  }
}

export async function skillDraft(directory: ContainedDirectory, receipt: Receipt) {
  const bytes = await readDraftFile(directory, receipt.path, 4096, true);
  if (digest(bytes) !== receipt.digest) throw new Error("Skill changed during import or preview");
  return skillBody(bytes, receipt.path);
}

export async function stageSkillReceipt(root: string, receipt: Receipt) {
  using directory = new ContainedDirectory(root);
  await skillDraft(directory, receipt);
  await writeFile(join(root, receiptFile), JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
}

export async function installedSkill(directory: ContainedDirectory, plugin: string) {
  const bytes = await readDraftFile(directory, receiptFile, 1024, true);
  const receipt = receiptSchema.parse(JSON.parse(bytes.toString("utf8")));
  return receipt.plugin === plugin ? receipt : undefined;
}
