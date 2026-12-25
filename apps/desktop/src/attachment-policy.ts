import {
  attachmentMetadataSchema,
  type AttachmentMetadata,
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

/**
 * Header values must be Latin-1, so a filename such as まとめ.md would make the request throw.
 * The daemon decodes X-Filename-Encoded, the same header Android sends.
 */
export function attachmentUploadHeaders(upload: {
  clientId: string;
  connectionEpoch: number;
  filename: string;
}): Record<string, string> {
  return {
    "Content-Type": "application/octet-stream",
    "X-Client-Id": upload.clientId,
    "X-Connection-Epoch": String(upload.connectionEpoch),
    "X-Filename-Encoded": encodeURIComponent(upload.filename),
  };
}

/** The attachment an upload response carries; anything without a usable ID is a failed upload. */
export function uploadedAttachment(body: unknown): AttachmentMetadata {
  const parsed = attachmentMetadataSchema.safeParse(
    (body as { attachment?: unknown } | undefined)?.attachment,
  );
  if (!parsed.success) throw new Error("The daemon returned no usable attachment");
  return parsed.data;
}

/** Why the composer can't send yet; a draft never goes out without a file it shows. */
export function composerSendBlock(
  files: Iterable<{ state: "uploading" | "ready" | "failed" | "missing" }>,
): string | undefined {
  const states = new Set(Array.from(files, ({ state }) => state));
  if (states.has("failed"))
    return "Remove failed attachments to send. Add them again if you still need them.";
  if (states.has("missing")) return "Add missing files again or remove them, then send.";
  return states.has("uploading") ? "Wait for attachments to finish uploading" : undefined;
}
