import { validateOwnerEmbedding } from "@overseer/camera-vision";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, lstat } from "node:fs/promises";
import { join } from "node:path";

export interface PairedOwnerFiles {
  desktopDirectory: string;
  modelPaths: string[];
}

// The owned daemon reads the desktop's single atomic enrollment. A local-only
// enrollment (including every pre-upgrade profile) has no sharing revision.
async function sharedEnrollment(directory: string) {
  try {
    const path = join(directory, "camera-owner-embedding.json");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
        return null;
      const raw = JSON.parse(await file.readFile("utf8"));
      if (typeof raw?.pairedRevision !== "string" || !raw.pairedRevision) return null;
      // The desktop replaces the file atomically on consent changes.
      const current = await lstat(path);
      if (current.ino !== info.ino || current.dev !== info.dev) return null;
      const profile = validateOwnerEmbedding(raw);
      return profile ? { profile, revision: raw.pairedRevision as string } : null;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

async function readModel(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) return null;
    return await file.readFile();
  } finally {
    await file.close();
  }
}

export async function pairedOwnerResponse(
  files: PairedOwnerFiles,
  model: boolean,
  ifNoneMatch: string | null,
  authorized: () => boolean,
): Promise<Response> {
  const headers = new Headers({ "Cache-Control": "no-store" });
  const denied = () => new Response(null, { status: 403, headers });
  if (!authorized()) return denied();
  const shared = await sharedEnrollment(files.desktopDirectory);
  if (!authorized()) return denied();
  if (!model)
    return Response.json(
      shared ? { enrolled: true, ...shared } : { enrolled: false, profile: null, revision: null },
      { headers },
    );
  if (!shared) return denied();

  // Use only the same trusted model locations as desktop. No request or
  // enrollment field is ever used to select a file path.
  for (const path of files.modelPaths) {
    const bytes = await readModel(path).catch(() => null);
    if (!bytes) continue;
    if (
      (await sharedEnrollment(files.desktopDirectory))?.revision !== shared.revision ||
      !authorized()
    )
      return denied();
    const etag = `"${createHash("sha256").update(bytes).digest("hex")}"`;
    headers.set("ETag", etag);
    headers.set("Content-Type", "application/octet-stream");
    headers.set("X-Overseer-Model-Name", "face_recognition_sface_2021dec.onnx");
    return ifNoneMatch === etag
      ? new Response(null, { status: 304, headers })
      : new Response(bytes, { headers });
  }
  return new Response(null, { status: 404, headers });
}
