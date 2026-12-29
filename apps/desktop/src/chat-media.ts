import { randomUUID } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { mediaFileName } from "@overseer/ui/media-file-name";

/** The picture or video that the owner has open in the chat. */
export type ChatMedia = { url: string; title: string };
type Read = (url: string) => Promise<Response>;
const CONNECTION = "Check the connection, then try again.";

export function isChatMedia(value: unknown): value is ChatMedia {
  const media = value as Partial<ChatMedia> | null | undefined;
  return (
    typeof media?.title === "string" &&
    typeof media.url === "string" &&
    /^(?:overseer-asset:|https:|data:image\/)/.test(media.url)
  );
}

/** Reads the picture or video. Fails, also while it is read, unless this is the whole file. */
export async function openChatMedia(read: Read, { url, title }: ChatMedia) {
  const response = await read(url).catch(() => {
    throw new Error(CONNECTION);
  });
  // 206 is a part of a file.
  if (response.status !== 200 || !response.body)
    throw new Error(`The file is not available (HTTP ${response.status}).`);
  const mime = response.headers.get("content-type")?.split(";", 1)[0]!.trim();
  if (mime?.toLowerCase() === "text/html")
    throw new Error("The address gives a web page instead of the file.");
  return {
    name: mediaFileName(title, mime),
    mime,
    body: response.body.pipeThrough(whole(response)),
  };
}

function whole({ headers }: Response) {
  // The length of a compressed answer is not the length of the file.
  const announced = headers.has("content-encoding") ? null : headers.get("content-length");
  let size = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(block, controller) {
      size += block.byteLength;
      controller.enqueue(block);
    },
    flush() {
      if (size === 0) throw new Error("The file is empty.");
      if (announced !== null && size !== Number(announced))
        throw new Error("The file is not complete. Try again.");
    },
  });
}

/** Writes the whole file or nothing. A name that is taken gets a number. */
export async function saveChatMedia(read: Read, media: ChatMedia, folder: string) {
  const { name, body } = await openChatMedia(read, media);
  await mkdir(folder, { recursive: true });
  const { file, handle } = await createNew(folder, name);
  try {
    await handle.writeFile(body);
    await handle.close();
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(file, { force: true });
    // The name that Chromium has for a connection that was lost on the way.
    if (error instanceof Error && error.message.startsWith("net::"))
      throw new Error(CONNECTION, { cause: error });
    throw error;
  }
  return file;
}

/** A copy for another app, which may read it at any time later. The system clears the folder. */
export const copyForSharing = (read: Read, media: ChatMedia, temporary: string) =>
  saveChatMedia(read, media, path.join(temporary, "overseer-shared", randomUUID()));

async function createNew(folder: string, name: string) {
  const { name: stem, ext } = path.parse(name);
  for (let copy = 0; ; copy++) {
    const file = path.join(folder, copy ? `${stem} (${copy})${ext}` : name);
    try {
      return { file, handle: await open(file, "wx") };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}
