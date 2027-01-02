import { createHash } from "node:crypto";
import { basename, join, parse } from "node:path";
import { readFile } from "node:fs/promises";
import { atomicWriteFile0600 } from "./private-file.ts";

function pictureFolder(spool: string, session: string) {
  return join(spool, "pictures", createHash("sha256").update(session).digest("hex"));
}

export function picturePath(spool: string, session: string, id: string) {
  if (/^picture-[0-9a-f-]{36}-\d+$/.test(id))
    return join(pictureFolder(spool, session), id + ".png");
}

const jpegPath = (path: string) => path.replace(/\.png$/, ".jpg");

export async function pictureAsset(path: string, gallery = false) {
  const jpeg = jpegPath(path);
  if (await Bun.file(jpeg).exists()) {
    const filename = await Bun.file(jpeg + ".name")
      .text()
      .catch(() => basename(jpeg));
    if (gallery && (await Bun.file(jpeg + ".heic").exists()))
      return {
        path: jpeg + ".heic",
        filename: parse(filename).name + ".heic",
        mime: "image/heic" as const,
      };
    return { path: jpeg, filename, mime: "image/jpeg" as const };
  }
  return { path, filename: basename(path), mime: "image/png" as const };
}

export async function pictureFile(spool: string, session: string, id: string, gallery = false) {
  const path = picturePath(spool, session, id);
  if (path) {
    const asset = await pictureAsset(path, gallery);
    return { filename: asset.filename, mime: asset.mime, bytes: await readFile(asset.path) };
  }
}

const previewOf = (input: string | Buffer) =>
  new Bun.Image(input)
    .resize(1440, 1440, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 88 })
    .buffer();

export async function picturePreview(path: string) {
  const asset = await pictureAsset(path);
  const preview = Bun.file(asset.path + ".webp");
  const bytes = (await preview.exists()) ? await preview.bytes() : await previewOf(asset.path);
  const { width, height } = await new Bun.Image(bytes).metadata();
  return { mimeType: "image/webp", data: Buffer.from(bytes).toString("base64"), width, height };
}

export async function saveGalleryCopy(path: string, bytes: Buffer) {
  await atomicWriteFile0600(jpegPath(path) + ".heic", bytes);
}

export async function savePicture(path: string, bytes: Buffer, sourceName?: string) {
  const { width, height, format } = await new Bun.Image(bytes).metadata();
  if (format !== "jpeg" && format !== "png")
    throw new Error("The provider returned " + format + " instead of the requested picture.");
  if (format === "jpeg") {
    path = jpegPath(path);
    if (sourceName)
      await atomicWriteFile0600(path + ".name", parse(sourceName).name + " (edited).jpg");
  }
  await atomicWriteFile0600(path, bytes);
  // A missing thumbnail never costs the owner the original.
  try {
    const preview = await previewOf(bytes);
    if (preview.length < bytes.length) await atomicWriteFile0600(path + ".webp", preview);
  } catch {
    /* The app can show the original. */
  }
  return { width, height };
}
