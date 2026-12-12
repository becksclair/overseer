import { createHash } from "node:crypto";
import { z } from "zod";
import type { ContainedDirectory } from "./contained-directory.ts";

export const desktopPluginName = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/);

export const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

export async function readDraftFile(
  directory: ContainedDirectory,
  path: string,
  limit: number,
  installed: boolean,
) {
  await using file = await directory.openFile(path);
  const before = await file.stat();
  if (
    before.size > limit ||
    before.nlink !== 1 ||
    (installed && (before.uid !== process.getuid!() || (before.mode & 0o077) !== 0))
  )
    throw new Error("Invalid draft file");
  const buffer = Buffer.alloc(limit + 1);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
    if (!bytesRead) break;
    length += bytesRead;
  }
  const after = await file.stat();
  if (length !== before.size || after.nlink !== 1 || after.ctimeMs !== before.ctimeMs)
    throw new Error("Changed draft file");
  return buffer.subarray(0, length);
}

export const draftDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function draftText(text: string) {
  if (
    !text.trim() ||
    /^(?:---|\+\+\+|;;;|\{)/u.test(text.trimStart()) ||
    /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u.test(
      text.replaceAll("\n", "").replaceAll("\t", ""),
    ) ||
    /untrusted_data/iu.test(text)
  )
    throw new Error("Expected plain text");
  // The desktop composer trims the submitted instruction.
  return text.trim();
}
