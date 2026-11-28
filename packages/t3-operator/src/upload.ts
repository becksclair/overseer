import { T3McpClient, T3McpError } from "./mcp-client.ts";

export async function uploadAttachments(
  client: T3McpClient,
  attachments: Array<{ filename: string; mime: string; bytes: Uint8Array }>,
) {
  const uploaded = [];
  for (const attachment of attachments) {
    // T3's image attachment variant accepts four raster types. Other decodable images
    // (for example AVIF) travel as file attachments with their original MIME type.
    const type = ["image/gif", "image/jpeg", "image/png", "image/webp"].includes(attachment.mime)
      ? "image"
      : "file";
    const prepared = await client.call<{
      attachmentId: string;
      uploadUrl?: string;
      relativeUrl?: string;
    }>("t3_attachment_prepare_upload", {
      upload: {
        type,
        name: attachment.filename,
        mimeType: attachment.mime,
        sizeBytes: attachment.bytes.length,
      },
    });
    const url =
      prepared.uploadUrl ??
      (prepared.relativeUrl ? new URL(prepared.relativeUrl, client.origin).href : "");
    if (!url) throw new T3McpError("attachment upload: T3 returned no upload URL", "definite");
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": attachment.mime },
      body: new Uint8Array(attachment.bytes),
      signal: AbortSignal.timeout(60_000),
    }).catch((error: unknown) => {
      throw new T3McpError(
        `attachment upload: ${error instanceof Error ? error.message : String(error)}`,
        "definite",
      );
    });
    if (!response.ok)
      throw new T3McpError(`attachment upload: HTTP ${response.status}`, "definite");
    uploaded.push({
      type,
      id: prepared.attachmentId,
      name: attachment.filename,
      mimeType: attachment.mime,
      sizeBytes: attachment.bytes.length,
    });
  }
  return uploaded;
}
