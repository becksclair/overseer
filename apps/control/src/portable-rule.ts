import { createHash } from "node:crypto";
import { realpath, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { ContainedDirectory } from "./contained-directory.ts";
import { readPortablePluginManifest } from "./portable-plugins.ts";

const maxRuleBytes = 4096;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const absolute = z.string().refine(isAbsolute);
const rule = z.string().regex(/^rules\/[a-zA-Z0-9][a-zA-Z0-9_.-]*\.md$/);
const command = z.union([
  z.tuple([z.literal("preview"), absolute, rule]),
  z.tuple([z.literal("import"), absolute, rule, digest, absolute]),
]);
const usage =
  "Usage: overseerd plugins rule preview PACKAGE rules/NAME.md | import PACKAGE rules/NAME.md REVISION DIRECTORY";
const revisionOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const decode = (bytes: Buffer) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

async function readBounded(
  directory: ContainedDirectory,
  path: string,
  limit: number,
  snapshot = false,
) {
  await using file = await directory.openFile(path);
  const before = await file.stat();
  if (
    before.size > limit ||
    before.nlink !== 1 ||
    (snapshot && (before.uid !== process.getuid!() || (before.mode & 0o7777) !== 0o400))
  )
    throw new Error("Invalid file");
  const buffer = Buffer.alloc(limit + 1);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
    if (!bytesRead) break;
    length += bytesRead;
  }
  const after = await file.stat();
  if (length !== before.size || after.nlink !== 1 || after.ctimeMs !== before.ctimeMs)
    throw new Error("File changed");
  return buffer.subarray(0, length);
}

function plainText(bytes: Buffer) {
  const text = decode(bytes);
  if (
    !text.trim() ||
    /^(?:---|\+\+\+|;;;|\{)/u.test(text.trimStart()) ||
    /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u.test(
      text.replaceAll("\n", "").replaceAll("\t", ""),
    ) ||
    /untrusted_data/iu.test(text)
  )
    throw new Error("Expected plain text");
  return text;
}

/** The owner supplies the pin. Never derive it from a resolved link or a directory scan. */
export async function readBrainRule(selection: string) {
  const path = absolute.parse(selection);
  const expected = /\/([a-f0-9]{64})\.rule$/.exec(path)?.[1];
  if (!expected) throw new Error("Invalid selection");
  using directory = new ContainedDirectory(dirname(path));
  directory.requirePrivate();
  const bytes = await readBounded(directory, basename(path), maxRuleBytes, true);
  if (revisionOf(bytes) !== expected) throw new Error("Changed rule");
  return plainText(bytes);
}

async function sourceBytes(root: string, path: string) {
  using directory = new ContainedDirectory(root);
  const selected = await readPortablePluginManifest(
    root,
    () => {},
    async (file) => decode(await readBounded(directory, relative(root, file), 65536)),
  );
  // Cursor overrides replace the default rules directory. Do not expand arbitrary declarations.
  if (!selected || (selected.format === "cursor" && selected.manifest.rules !== undefined))
    throw new Error("Unsupported package");
  return await readBounded(directory, path, maxRuleBytes);
}

async function publish(sourceRoot: string, destination: string, revision: string, bytes: Buffer) {
  const root = await realpath(destination);
  const fromPackage = relative(sourceRoot, root);
  if (fromPackage !== ".." && !fromPackage.startsWith("../"))
    throw new Error("Choose a destination outside the source package");
  using directory = new ContainedDirectory(root);
  directory.requirePrivate();
  const name = `${revision}.rule`;
  const temporary = `.${crypto.randomUUID()}.tmp`;
  const staged = join(root, temporary);
  await writeFile(staged, bytes, { flag: "wx", mode: 0o400 });
  try {
    directory.publish(temporary, name);
  } catch (error) {
    await unlink(staged);
    throw error;
  }
  return join(root, name);
}

export async function portableRuleCommand(args: string[]) {
  const parsed = command.safeParse(args);
  if (!parsed.success) {
    console.error(usage);
    process.exitCode = 1;
    return;
  }
  try {
    const [action, source, path, expected, destination] = parsed.data;
    const root = await realpath(source);
    const bytes = await sourceBytes(root, path);
    const revision = revisionOf(bytes);
    const text = plainText(bytes);
    if (action === "preview") {
      console.log(JSON.stringify({ text, revision }));
      return;
    }
    if (revision !== expected) throw new Error("Changed rule");
    const snapshot = await publish(root, destination, revision, bytes);
    console.log(JSON.stringify({ snapshot, revision }));
  } catch {
    console.error(
      "Could not verify or copy the rule. Check the package, revision and private destination. Existing files are never replaced.",
    );
    process.exitCode = 1;
  }
}
