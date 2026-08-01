import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_FILES,
  MAX_ATTACHMENT_TOTAL_BYTES,
} from "@overseer/protocol";

export function attachmentSelectionError(
  files: ReadonlyArray<{ size: number; isFile: boolean }>,
  existing: { count: number; sizeBytes: number } = { count: 0, sizeBytes: 0 },
): string | undefined {
  if (existing.count + files.length > MAX_ATTACHMENT_FILES)
    return `Choose at most ${MAX_ATTACHMENT_FILES} files`;
  if (files.some((file) => !file.isFile || file.size < 0 || file.size > MAX_ATTACHMENT_BYTES))
    return "Each attachment must be a file no larger than 10 MiB";
  if (
    existing.sizeBytes + files.reduce((total, file) => total + file.size, 0) >
    MAX_ATTACHMENT_TOTAL_BYTES
  )
    return "Attachments may total at most 20 MiB";
  return undefined;
}
