import {
  DEFAULT_SFACE_MODEL_NAME,
  validateOwnerEmbedding,
  type OwnerEmbedding,
} from "@overseer/camera-vision";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface PairedOwnerFiles {
  /** The private folder of the daemon. */
  directory: string;
  modelPaths: string[];
}

export const SHARED_FACE_FILE = "shared-owner-face.json";

/** What a phone can compare faces with, or nothing. */
export function usableFace(value: unknown): OwnerEmbedding | null {
  const profile = validateOwnerEmbedding(value);
  return profile?.model === DEFAULT_SFACE_MODEL_NAME && profile.dims === 128 ? profile : null;
}

/** The face profile that the owner shares with their phones, if nobody else can read or swap it. */
export async function sharedFace(directory: string) {
  try {
    const path = join(directory, SHARED_FACE_FILE);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
        return null;
      const raw = JSON.parse(await file.readFile("utf8"));
      if (typeof raw?.revision !== "string" || !/^[A-Za-z0-9-]+$/u.test(raw.revision)) return null;
      const current = await lstat(path);
      if (current.ino !== info.ino || current.dev !== info.dev) return null;
      const profile = usableFace(raw);
      return profile ? { profile, revision: raw.revision as string } : null;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

/** Keeps a copy for the phones on this computer, readable by its account alone. */
export async function shareFace(directory: string, profile: OwnerEmbedding): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, SHARED_FACE_FILE);
  const staging = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const text = JSON.stringify({ ...profile, revision: randomUUID() });
    await writeFile(staging, text, { mode: 0o600, flag: "wx" });
    await rename(staging, path);
  } catch (error) {
    await rm(staging, { force: true }).catch(() => undefined);
    throw error;
  }
}

export const unshareFace = (directory: string) =>
  rm(join(directory, SHARED_FACE_FILE), { force: true });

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
  const shared = await sharedFace(files.directory);
  if (!authorized()) return denied();
  if (!model)
    return Response.json(
      shared ? { enrolled: true, ...shared } : { enrolled: false, profile: null, revision: null },
      { headers },
    );
  if (!shared) return denied();

  for (const path of files.modelPaths) {
    const bytes = await readModel(path).catch(() => null);
    if (!bytes) continue;
    if ((await sharedFace(files.directory))?.revision !== shared.revision || !authorized())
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
