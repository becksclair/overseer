import { randomUUID } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { mediaFileName } from "@overseer/ui/media-file-name";

/** The picture or video that the owner has open in the chat. */
export type ChatMedia = { url: string; title: string };
type Read = (url: string) => Promise<Response>;

export function isChatMedia(value: unknown): value is ChatMedia {
  const media = value as Partial<ChatMedia> | null | undefined;
  return (
    typeof media?.title === "string" &&
    typeof media.url === "string" &&
    /^(?:overseer-asset:|https:|data:image\/)/.test(media.url)
  );
}

export async function openChatMedia(read: Read, { url, title }: ChatMedia) {
  const response = await read(url).catch(() => {
    throw new Error("Check the connection, then try again.");
  });
  if (!response.ok || !response.body)
    throw new Error(`The file is not available (HTTP ${response.status}).`);
  const mime = response.headers.get("content-type")?.split(";", 1)[0]!.trim();
  return { name: mediaFileName(title, mime), mime, body: response.body };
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
