import { createHash } from "node:crypto";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { atomicWriteFile0600 } from "./private-file.ts";

function pictureFolder(spool: string, session: string) {
  return join(spool, "pictures", createHash("sha256").update(session).digest("hex"));
}

export function picturePath(spool: string, session: string, id: string) {
  if (/^picture-[0-9a-f-]{36}-\d+$/.test(id))
    return join(pictureFolder(spool, session), id + ".png");
}

export async function pictureFile(spool: string, session: string, id: string) {
  const path = picturePath(spool, session, id);
  if (path) return { filename: id + ".png", mime: "image/png", bytes: await readFile(path) };
}

export async function savePicture(path: string, bytes: Buffer) {
  const { width, height, format } = await new Bun.Image(bytes).metadata();
  if (format !== "png")
    throw new Error("The provider returned " + format + " instead of the requested PNG.");
  await atomicWriteFile0600(path, bytes);
  // A missing thumbnail never costs the owner the original.
  try {
    const preview = await new Bun.Image(bytes)
      .resize(1440, 1440, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 88 })
      .buffer();
    if (preview.length < bytes.length) await atomicWriteFile0600(path + ".webp", preview);
  } catch {
    /* The app can show the PNG itself. */
  }
  return { width, height };
}
