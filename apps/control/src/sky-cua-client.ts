import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { MAX_SNAPSHOT_BYTES } from "./snapshot-store.ts";

export type SkyCuaWindowTarget = { pid: number; windowId: number; bundleId: string };

/** How long a caller waits. */
const CAPTURE_TIMEOUT_MS = 15_000;
/** How long the service may still answer. Its own capture deadline is 50 seconds after queueing. */
const RESPONSE_TIMEOUT_MS = 90_000;
/** A response holds metadata only; the image stays in its private file. */
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
/** sky-cua never encodes a side longer than 4096 pixels. */
const MAX_PIXELS = 4096 * 4096;
const LATE_COPY_POLL_MS = 500;
/** A live capture reads its copy at once, so an older one lost its owner. */
const ORPHAN_AGE_MS = 120_000;

const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
/** sky-cua names a copy `<request>-<uuid>.<format>`, and `.<request>-<uuid>.tmp` while writing. */
const ownedCopy = new RegExp(
  `^(?:(overseer-${uuid})-${uuid}\\.(?:webp|jpg)|\\.(overseer-${uuid})-${uuid}\\.tmp)$`,
);

/** Requests of this process whose copy is still theirs to remove. */
const active = new Set<string>();
let followUp: ReturnType<typeof setTimeout> | undefined;

const targetSchema = z.object({
  pid: z.int32().positive(),
  windowId: z.uint32().positive(),
  bundleId: z.string().regex(/^[A-Za-z0-9._-]{1,255}$/),
});

const healthSchema = z.object({
  type: z.literal("health"),
  ok: z.literal(true),
  service_socket: z.string(),
  protocol_version: z.literal(1),
  capabilities: z.array(z.string()),
  browser_env: z.record(z.string(), z.string()).default({}),
});

/** The response for exactly this request and window; every mismatch is a failed capture. */
function captureSchema(requestId: string, { pid, windowId, bundleId }: SkyCuaWindowTarget) {
  const request = z.literal(requestId);
  const window = z.literal(String(windowId));
  const app = z.literal(bundleId);
  const backend = z.literal("screen_capture_kit");
  const image = {
    mime_type: z.enum(["image/webp", "image/jpeg"]),
    size_bytes: z.int().min(1).max(MAX_IMAGE_BYTES),
  };
  return z.object({
    type: z.literal("appshot_capture"),
    result: z.object({
      request_id: request,
      application: z.object({ app_id: app, pid: z.literal(pid), window_id: window }),
      image: z.object({
        ...image,
        path: z.string(),
        dimensions: z.object({ width: z.int().positive(), height: z.int().positive() }),
      }),
      ax_status: z.literal("unavailable"),
      ax_text: z.never().optional(),
      capture_scope: z.literal("window"),
      capture_backend: backend,
      image_backend: backend,
      appshot: z.object({
        appshot_id: request,
        trigger: z.literal("observe"),
        consistency: z.literal("partial"),
        surface: z.literal("desktop"),
        app_id: app,
        window_id: window,
        semantic_projection: z.object({
          elements: z.array(z.never()),
          focused_app: z.object({ app_id: app, pid: z.literal(pid), window_handle: window }),
        }),
        image: z.object({
          ...image,
          filename: z.string().refine((name) => ownedCopy.exec(name)?.[1] === requestId),
          sha256: z.string().regex(/^[0-9a-f]{64}$/),
          source: z.literal("host_private_artifact"),
          persistence: z.literal("temporary"),
        }),
      }),
    }),
  });
}

/** Deliberately carries no detail: sky-cua errors can name windows, titles and paths. */
export class SkyCuaCaptureError extends Error {
  override readonly name = "SkyCuaCaptureError";

  constructor(message = "The window capture did not complete.") {
    super(message);
  }
}

/**
 * Captures one exact macOS window through a running sky-cua service (`appshot_capture.v1`) and
 * returns it as PNG. `socketPath` is the service's default socket, `~/.cache/sky-cua/service.sock`:
 * only there do its private copies land in the folder this module reads and cleans.
 *
 * The service cannot cancel a capture. A failure or abort returns at once, and the copy that
 * request may still publish is removed in the background.
 */
export async function captureSkyCuaWindow(
  socketPath: string,
  target: SkyCuaWindowTarget,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const exact = targetSchema.safeParse(target).data;
  if (!exact || !isAbsolute(socketPath) || signal.aborted) throw new SkyCuaCaptureError();

  const stop = AbortSignal.any([signal, AbortSignal.timeout(CAPTURE_TIMEOUT_MS)]);
  const stopped = Promise.withResolvers<never>();
  const onStop = () => stopped.reject(new SkyCuaCaptureError());
  stop.addEventListener("abort", onStop, { once: true });
  try {
    return await Promise.race([capture(socketPath, exact, stop), stopped.promise]);
  } catch {
    throw new SkyCuaCaptureError();
  } finally {
    stop.removeEventListener("abort", onStop);
  }
}

/**
 * Removes copies that earlier Overseer processes left behind. Recent ones may belong to a capture
 * in another process, and a request outlives a crashed caller, so one later pass in this process
 * looks again once both have had time to finish.
 */
export async function sweepSkyCuaObservations(): Promise<void> {
  clearTimeout(followUp);
  followUp = setTimeout(
    () => void sweepOrphans().catch(() => undefined),
    RESPONSE_TIMEOUT_MS + ORPHAN_AGE_MS,
  );
  followUp.unref();
  await sweepOrphans();
}

async function sweepOrphans() {
  try {
    await removeCopies(async (requestId, path) => {
      if (active.has(requestId)) return false;
      return Date.now() - (await lstat(path)).mtimeMs >= ORPHAN_AGE_MS;
    });
  } catch (error) {
    if (!isMissing(error))
      throw new SkyCuaCaptureError("Earlier window captures could not be removed.");
  }
}

async function capture(socketPath: string, target: SkyCuaWindowTarget, stop: AbortSignal) {
  await checkService(socketPath, stop);
  stop.throwIfAborted();

  const requestId = `overseer-${randomUUID()}`;
  active.add(requestId);
  let response: unknown;
  try {
    response = await exchange(
      socketPath,
      {
        type: "appshot_capture",
        request_id: requestId,
        target: { pid: target.pid, window_id: String(target.windowId) },
        flags: { include_ax_text: false },
      },
      // Not `stop`: the answer tells when an abandoned capture has published its copy.
      AbortSignal.timeout(RESPONSE_TIMEOUT_MS),
    );
  } catch (error) {
    void removeLateCopy(requestId).finally(() => active.delete(requestId));
    throw error;
  }

  try {
    stop.throwIfAborted();
    const { image, appshot } = captureSchema(requestId, target).parse(response).result;
    if (
      image.mime_type !== appshot.image.mime_type ||
      image.size_bytes !== appshot.image.size_bytes
    )
      throw new SkyCuaCaptureError();

    const encoded = await takeCopy(image.path, appshot.image);
    try {
      const png = await toPng(encoded, image);
      if (!stop.aborted) return png;
      png.fill(0);
      throw new SkyCuaCaptureError();
    } finally {
      encoded.fill(0);
    }
  } catch (error) {
    await removeCopies((owner) => owner === requestId).catch(() => undefined);
    throw error;
  } finally {
    active.delete(requestId);
  }
}

/** Refuses a service whose copies would land elsewhere, before it takes any pixels. */
async function checkService(socketPath: string, stop: AbortSignal) {
  const socket = await lstat(socketPath);
  if (!socket.isSocket() || !isPrivate(socket)) throw new SkyCuaCaptureError();

  const health = healthSchema.parse(await exchange(socketPath, { type: "health" }, stop));
  if (health.service_socket !== socketPath || !health.capabilities.includes("appshot_capture.v1"))
    throw new SkyCuaCaptureError();
  // Unless configured, this socket sits in the service's temporary folder, as its copies do.
  const suffix = "/sky-cua/codex-browser.sock";
  const browser = health.browser_env.SKY_CUA_CODEX_BROWSER_SOCKET_PATH;
  if (browser?.endsWith(suffix) && browser !== `${tmpdir()}${suffix}`)
    throw new SkyCuaCaptureError();
}

/** Sends one NDJSON request on its own connection and returns the one-line answer. */
function exchange(socketPath: string, request: object, signal: AbortSignal): Promise<unknown> {
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const chunks: Buffer[] = [];
  let size = 0;
  const fail = () => reject(new SkyCuaCaptureError());

  const socket = createConnection(socketPath);
  socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
  socket.on("error", fail);
  socket.on("close", fail);
  socket.on("data", (chunk) => {
    if (typeof chunk === "string") return fail();
    size += chunk.length;
    chunks.push(chunk);
    const end = chunk.indexOf("\n");
    if (size > MAX_RESPONSE_BYTES || (end >= 0 && end !== chunk.length - 1)) return fail();
    if (end < 0) return;
    try {
      resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
      fail();
    }
  });
  signal.addEventListener("abort", fail, { once: true });
  if (signal.aborted) fail();

  return promise.finally(() => {
    signal.removeEventListener("abort", fail);
    socket.destroy();
    // Even a pixel-only answer names the window's title.
    for (const chunk of chunks) chunk.fill(0);
  });
}

type Owned = { uid: number; mode: number };
const isOwn = ({ uid }: Owned) => uid === process.geteuid?.();
const isPrivate = (entry: Owned) => isOwn(entry) && (entry.mode & 0o077) === 0;
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** The service's private folder, refused when it is a link or anyone else can change it. */
async function copyFolder() {
  const root = join(tmpdir(), `sky-cua-uid-${process.geteuid?.()}`);
  const folder = join(root, "appshots");
  const parent = await lstat(root);
  const entry = await lstat(folder);
  if (!parent.isDirectory() || !isOwn(parent) || (parent.mode & 0o022) !== 0)
    throw new SkyCuaCaptureError();
  if (!entry.isDirectory() || !isPrivate(entry)) throw new SkyCuaCaptureError();
  return folder;
}

/** Reads the request's copy, which is already gone from disk before its first byte is read. */
async function takeCopy(
  reported: string,
  image: { filename: string; size_bytes: number; sha256: string },
) {
  const path = join(await copyFolder(), image.filename);
  if (reported !== path) throw new SkyCuaCaptureError();

  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  const file = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const entry = await file.stat();
    await unlink(path);
    if (!entry.isFile() || !isOwn(entry) || (entry.mode & 0o777) !== 0o600 || entry.nlink !== 1)
      throw new SkyCuaCaptureError();
    if (entry.size !== image.size_bytes) throw new SkyCuaCaptureError();

    const bytes = Buffer.alloc(entry.size);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (createHash("sha256").update(bytes).digest("hex") === image.sha256) return bytes;
    bytes.fill(0);
    throw new SkyCuaCaptureError();
  } finally {
    await file.close();
  }
}

/** Unlinks the Overseer copies that `select` names, never following a link. */
async function removeCopies(
  select: (requestId: string, path: string) => boolean | Promise<boolean>,
) {
  const folder = await copyFolder();
  let removed = false;
  for (const name of await readdir(folder)) {
    const match = ownedCopy.exec(name);
    const requestId = match?.[1] ?? match?.[2];
    if (!requestId) continue;
    const path = join(folder, name);
    try {
      if (!(await select(requestId, path))) continue;
      await unlink(path);
      removed = true;
    } catch (error) {
      // Another process, or the service renaming a finished copy, got there first.
      if (!isMissing(error)) throw error;
    }
  }
  return removed;
}

/** Without an answer, the service may still be capturing: watch for the copy it would publish. */
async function removeLateCopy(requestId: string) {
  const deadline = Date.now() + RESPONSE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await removeCopies((owner) => owner === requestId).catch(() => false)) return;
    await delay(LATE_COPY_POLL_MS, undefined, { ref: false });
  }
}

async function toPng(
  encoded: Uint8Array,
  expected: { mime_type: string; dimensions: { width: number; height: number } },
) {
  const image = new Bun.Image(encoded, { maxPixels: MAX_PIXELS });
  const { format, width, height } = await image.metadata();
  // Bun decodes by content, so the content must be what sky-cua declared.
  if (`image/${format}` !== expected.mime_type) throw new SkyCuaCaptureError();
  if (width !== expected.dimensions.width || height !== expected.dimensions.height)
    throw new SkyCuaCaptureError();

  const png = await image.png().bytes();
  if (png.byteLength <= MAX_SNAPSHOT_BYTES) return png;
  png.fill(0);
  throw new SkyCuaCaptureError();
}
