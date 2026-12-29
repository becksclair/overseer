import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { lstat, open, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { z } from "zod";
import { normalizeDesktopAppId } from "@overseer/protocol";
import {
  copyFolder,
  displayFolder,
  isMissing,
  isOwn,
  isPrivate,
  ownedCopy,
  removeCopies,
  RESPONSE_TIMEOUT_MS,
  startSkyCuaCleanup,
} from "./sky-cua-client-cleanup.ts";
import { MAX_SNAPSHOT_BYTES } from "./snapshot-store.ts";

export type SkyCuaWindowTarget = {
  pid: number;
  windowId: number;
  bundleId: string;
  /** Optional native compositor window ID (e.g. `kwin:{uuid}` on Linux Wayland). */
  nativeWindowId?: string;
  /** Raw compositor `app_id` observed in `list_windows` when `bundleId` resolved from `wm_class`. */
  nativeAppId?: string;
};

/** Resolves the installed sky-cua daemon socket path for macOS or Linux. */
export function resolveSkyCuaSocketPath(
  env: NodeJS.ProcessEnv = process.env,
  home = env.HOME ?? homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "linux" && env.XDG_RUNTIME_DIR && isAbsolute(env.XDG_RUNTIME_DIR)) {
    const xdgSocket = join(env.XDG_RUNTIME_DIR, "sky-cua", "service.sock");
    if (existsSync(xdgSocket) || !existsSync(join(home, ".cache", "sky-cua", "service.sock"))) {
      return xdgSocket;
    }
  }
  return join(home, ".cache/sky-cua/service.sock");
}

/**
 * The installed client and the home of the desktop it works on. A daemon that runs as a service can
 * have a `HOME` of its own. `SKY_CUA_ROOT` then names the installation of the account.
 */
export function skyCuaClient(env: NodeJS.ProcessEnv = process.env, home = env.HOME ?? homedir()) {
  const root = env.SKY_CUA_ROOT?.trim();
  const named = root && join(root, "bin", "sky-cua-client");
  const isNamed = !!named && existsSync(named);
  const path = isNamed ? named : join(home, ".local/bin/sky-cua-client");
  return {
    path,
    home: isNamed ? userInfo().homedir : home,
    isInstalled: isNamed || existsSync(path),
  };
}

/** Minimal sanitized environment for invoking `sky-cua-client` without leaking daemon credentials. */
export function skyCuaClientEnv(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {
    HOME: home,
    TMPDIR: tmpdir(),
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  };
  if (platform === "linux") {
    for (const key of [
      "XDG_RUNTIME_DIR",
      "WAYLAND_DISPLAY",
      "DISPLAY",
      "DBUS_SESSION_BUS_ADDRESS",
      "XDG_CURRENT_DESKTOP",
      "XDG_SESSION_TYPE",
    ] as const) {
      if (env[key]) base[key] = env[key];
    }
  }
  return base;
}

/** How long a caller waits. */
const CAPTURE_TIMEOUT_MS = 15_000;
/** A response holds metadata only; the image stays in its private file. */
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
/** sky-cua never encodes a side longer than 4096 pixels. */
const MAX_PIXELS = 4096 * 4096;
/** A live capture reads its copy at once, so an older one lost its owner. */
const ORPHAN_AGE_MS = 120_000;

/** Requests of this process whose copy is still theirs to remove. */
const active = new Set<string>();
let followUp: ReturnType<typeof setTimeout> | undefined;

const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";

const targetSchema = z.object({
  pid: z.int32().positive(),
  windowId: z.uint32().positive(),
  bundleId: z.string().regex(/^[A-Za-z0-9._-]{1,255}$/),
  nativeWindowId: z.string().trim().min(1).max(255).optional(),
});

const healthSchema = z.object({
  type: z.literal("health"),
  ok: z.literal(true),
  service_socket: z.string(),
  protocol_version: z.literal(1),
  capabilities: z.array(z.string()),
  desktop_env: z.record(z.string(), z.string()),
  browser_env: z.record(z.string(), z.string()),
});

const CAPTURE_BACKENDS = new Set([
  "screen_capture_kit",
  "portal_pipe_wire",
  "portal_screenshot",
  "x11",
]);

/** The response for exactly this request and window; every mismatch is a failed capture. */
function captureSchema(
  requestId: string,
  { pid, windowId, bundleId, nativeWindowId, nativeAppId }: SkyCuaWindowTarget,
) {
  const request = z.literal(requestId);
  const wireWindow = nativeWindowId ?? String(windowId);
  const window = z.literal(wireWindow);
  const app = nativeWindowId
    ? z
        .string()
        .refine(
          (value) =>
            value === "" ||
            value === bundleId ||
            normalizeDesktopAppId(value) === bundleId ||
            (nativeAppId !== undefined && value === nativeAppId) ||
            value === wireWindow,
        )
        .nullish()
    : z.literal(bundleId);
  const backend = nativeWindowId
    ? z.string().refine((value) => CAPTURE_BACKENDS.has(value))
    : z.literal("screen_capture_kit");
  const focusedApp = nativeWindowId
    ? z
        .object({
          app_id: app,
          pid: z.literal(pid).nullish(),
          window_handle: window.nullish(),
        })
        .nullish()
    : z.object({ app_id: app, pid: z.literal(pid), window_handle: window });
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
      image_backend: nativeWindowId ? backend.optional() : backend,
      appshot: z.object({
        appshot_id: request,
        trigger: z.literal("observe"),
        consistency: z.literal("partial"),
        surface: z.literal("desktop"),
        app_id: app,
        window_id: window,
        semantic_projection: z.object({
          elements: z.array(z.never()),
          focused_app: focusedApp,
        }),
        image: z.object({
          ...image,
          filename: z.string(),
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

type CopyImage = {
  path: string;
  mime_type: string;
  size_bytes: number;
  dimensions: { width: number; height: number };
};
type CopyReference = { filename: string; mime_type: string; size_bytes: number; sha256: string };

/** One capture request whose image comes back as a private copy named after `requestId`. */
export type SkyCuaCapture<T> = {
  request(requestId: string, capabilities: ReadonlySet<string>): object;
  /** Accepts only the answer to exactly this request; anything it throws fails the capture. */
  parse(
    requestId: string,
    response: unknown,
    capabilities: ReadonlySet<string>,
  ): T & { image: CopyImage; copy: CopyReference };
  maxResponseBytes?: number;
};

/**
 * Captures one exact macOS window through a running sky-cua service (`appshot_capture.v1`) and
 * returns it as PNG. `socketPath` is the service's default socket, `~/.cache/sky-cua/service.sock`:
 * only there do its private copies land in the folder this module reads and cleans.
 *
 * `isCurrent` is asked as the capture request is about to be written; unless it returns true then,
 * the service is never asked for pixels. Once asked, it cannot cancel: a failure or abort returns at
 * once, and the copy it may still publish is removed in the background, by a cleanup child if this
 * process ends first.
 */
export async function captureSkyCuaWindow(
  socketPath: string,
  target: SkyCuaWindowTarget,
  signal: AbortSignal,
  isCurrent: () => boolean = () => true,
): Promise<Uint8Array> {
  const exact = targetSchema.safeParse(target).data;
  if (!exact) throw new SkyCuaCaptureError();
  try {
    const { png } = await captureSkyCuaCopy(
      socketPath,
      {
        request: (requestId) => ({
          type: "appshot_capture",
          request_id: requestId,
          target: { pid: exact.pid, window_id: exact.nativeWindowId ?? String(exact.windowId) },
          flags: { include_ax_text: false },
        }),
        parse(requestId, response) {
          const { image, appshot } = captureSchema(requestId, exact).parse(response).result;
          return { image, copy: appshot.image };
        },
      },
      signal,
      isCurrent,
    );
    return png;
  } catch {
    throw new SkyCuaCaptureError();
  }
}

/** The service draws its own pointer, when it shows one, on a second file beside the picture. */
const displayCopy = new RegExp(`^(${uuid})(?:\\.agent-cursor)?(\\.(?:webp|jpg))$`);
const displaySchema = z.object({
  type: z.literal("screenshot"),
  snapshot: z.object({
    environment: z.object({
      displays: z.array(
        z.object({ index: z.int().min(0), name: z.string().nullish(), primary: z.boolean() }),
      ),
    }),
    capture: z.object({
      capture_scope: z.literal("display"),
      display: z.object({ index: z.int().min(0) }),
      logical_rect: z.object({
        x: z.number(),
        y: z.number(),
        width: z.number().positive(),
        height: z.number().positive(),
      }),
      pixel_size: z.object({ width: z.int().positive(), height: z.int().positive() }),
      inspection_image_path: z.string(),
      model_image_format: z.enum(["webp", "jpeg"]),
    }),
  }),
});

/**
 * Takes a picture of one whole display. Unlike a window capture, the service chooses the name of
 * the file, so only its answer can say what to remove: a caller that leaves early is answered at
 * once, and the file is removed when that answer arrives.
 */
export async function captureSkyCuaDisplay(
  socketPath: string,
  index: number,
  signal: AbortSignal,
  isCurrent: () => boolean = () => true,
) {
  const stop = AbortSignal.any([signal, AbortSignal.timeout(CAPTURE_TIMEOUT_MS)]);
  stop.throwIfAborted();
  const { xdgRuntimeDir } = await inspectSkyCuaService(socketPath, stop);
  const answer = exchange(
    socketPath,
    { type: "screenshot", display_target: { display_index: index } },
    AbortSignal.timeout(RESPONSE_TIMEOUT_MS),
    () => !stop.aborted && isCurrent(),
  );
  const picture = answer.then(async (response) => {
    const code = z.object({ type: z.literal("error"), code: z.string() }).safeParse(response);
    if (code.success) return { refused: code.data.code };
    const path = z
      .object({ snapshot: z.object({ capture: z.object({ inspection_image_path: z.string() }) }) })
      .parse(response).snapshot.capture.inspection_image_path;
    const encoded = await takeDisplayCopy(path, xdgRuntimeDir);
    try {
      const { environment, capture: taken } = displaySchema.parse(response).snapshot;
      if (stop.aborted || taken.display.index !== index) throw new SkyCuaCaptureError();
      const declared = {
        mime_type: `image/${taken.model_image_format}`,
        dimensions: taken.pixel_size,
      };
      return {
        ...(await toPng(encoded, declared, "shrink")),
        bounds: taken.logical_rect,
        displays: environment.displays,
      };
    } finally {
      encoded.fill(0);
    }
  });
  const stopped = Promise.withResolvers<never>();
  const onStop = () => stopped.reject(new SkyCuaCaptureError());
  stop.addEventListener("abort", onStop, { once: true });
  if (stop.aborted) onStop();
  try {
    return await Promise.race([picture, stopped.promise]);
  } catch (error) {
    // Nobody takes a picture that arrives after this.
    void picture.then(
      (late) => "png" in late && late.png.fill(0),
      () => {},
    );
    throw error;
  } finally {
    stop.removeEventListener("abort", onStop);
  }
}

/** Reads a display picture from the service's own folder. It is gone from disk before that. */
async function takeDisplayCopy(path: string, xdgRuntimeDir?: string) {
  const name = basename(path);
  const folder = await displayFolder(xdgRuntimeDir);
  const [, id, extension] = displayCopy.exec(name) ?? [];
  if (!id || path !== join(folder, name)) throw new SkyCuaCaptureError();
  const plain = `${id}${extension}`;
  if (plain !== name) await unlink(join(folder, plain)).catch(() => {});
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  const file = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const entry = await file.stat();
    await unlink(path);
    if (!entry.isFile() || !isOwn(entry) || entry.nlink !== 1 || entry.size > MAX_IMAGE_BYTES)
      throw new SkyCuaCaptureError();
    return await file.readFile();
  } finally {
    await file.close();
  }
}

/** The slow parts of a capture. Tests of what is built on captures replace them. */
export const skyCuaCopySteps = { startCleanup: startSkyCuaCleanup, toPng };
export type SkyCuaCopySteps = typeof skyCuaCopySteps;

/** Any capture that answers with a private copy. See `captureSkyCuaWindow` for its lifetime. */
export async function captureSkyCuaCopy<T>(
  socketPath: string,
  spec: SkyCuaCapture<T>,
  signal: AbortSignal,
  isCurrent: () => boolean = () => true,
  steps: SkyCuaCopySteps = skyCuaCopySteps,
) {
  if (!isAbsolute(socketPath) || signal.aborted) throw new SkyCuaCaptureError();

  const stop = AbortSignal.any([signal, AbortSignal.timeout(CAPTURE_TIMEOUT_MS)]);
  const stopped = Promise.withResolvers<never>();
  const onStop = () => stopped.reject(new SkyCuaCaptureError());
  stop.addEventListener("abort", onStop, { once: true });
  try {
    return await Promise.race([capture(socketPath, spec, stop, isCurrent, steps), stopped.promise]);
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
  const roots: Array<string | undefined> = [undefined];
  if (
    process.platform === "linux" &&
    process.env.XDG_RUNTIME_DIR &&
    isAbsolute(process.env.XDG_RUNTIME_DIR)
  ) {
    roots.push(process.env.XDG_RUNTIME_DIR);
  }
  for (const xdgRuntimeDir of roots) {
    try {
      await removeCopies(async (requestId, path) => {
        if (active.has(requestId)) return false;
        return Date.now() - (await lstat(path)).mtimeMs >= ORPHAN_AGE_MS;
      }, xdgRuntimeDir);
    } catch (error) {
      if (!isMissing(error))
        throw new SkyCuaCaptureError("Earlier window captures could not be removed.");
    }
  }
}

async function capture<T>(
  socketPath: string,
  spec: SkyCuaCapture<T>,
  stop: AbortSignal,
  isCurrent: () => boolean,
  steps: SkyCuaCopySteps,
) {
  const { capabilities, xdgRuntimeDir } = await inspectSkyCuaService(socketPath, stop);
  const requestId = `overseer-${randomUUID()}`;
  const cleanup = await steps.startCleanup(requestId, stop, xdgRuntimeDir);

  let sent = false;
  active.add(requestId);
  let response: unknown;
  try {
    response = await exchange(
      socketPath,
      spec.request(requestId, capabilities),
      // Not `stop`: the answer tells when an abandoned capture has published its copy.
      AbortSignal.timeout(RESPONSE_TIMEOUT_MS),
      () => (sent = !stop.aborted && isCurrent()),
      spec.maxResponseBytes,
    );
  } catch (error) {
    // Without an answer, the service may still be capturing.
    if (sent) cleanup.handOver();
    else cleanup.dismiss();
    active.delete(requestId);
    throw error;
  }

  try {
    stop.throwIfAborted();
    const answer = spec.parse(requestId, response, capabilities);
    const { image, copy } = answer;
    // Both window reads and Mac observations must name a finished copy of this request.
    if (ownedCopy.exec(copy.filename)?.[1] !== requestId) throw new SkyCuaCaptureError();
    if (image.mime_type !== copy.mime_type || image.size_bytes !== copy.size_bytes)
      throw new SkyCuaCaptureError();

    const encoded = await takeCopy(image.path, copy, xdgRuntimeDir);
    try {
      const { png } = await steps.toPng(encoded, image);
      if (!stop.aborted) return { png, answer, capabilities, xdgRuntimeDir };
      png.fill(0);
      throw new SkyCuaCaptureError();
    } finally {
      encoded.fill(0);
    }
  } catch (error) {
    await removeCopies((owner) => owner === requestId, xdgRuntimeDir).catch(() => undefined);
    throw error;
  } finally {
    cleanup.dismiss();
    active.delete(requestId);
  }
}

export async function inspectSkyCuaService(socketPath: string, stop: AbortSignal) {
  const socket = await lstat(socketPath);
  if (!socket.isSocket() || !isPrivate(socket)) throw new SkyCuaCaptureError();

  const health = healthSchema.parse(await exchange(socketPath, { type: "health" }, stop));
  if (health.service_socket !== socketPath || !health.capabilities.includes("appshot_capture.v1"))
    throw new SkyCuaCaptureError();
  // The service does not report its temporary folder, but its browser socket sits there by default.
  // One configured elsewhere proves nothing about the copies, so it is refused too.
  let xdgRuntimeDir: string | undefined;
  const reportedXdg = health.desktop_env.XDG_RUNTIME_DIR;
  if (reportedXdg !== undefined) {
    if (
      process.platform !== "linux" ||
      !isAbsolute(reportedXdg) ||
      reportedXdg !== process.env.XDG_RUNTIME_DIR ||
      health.browser_env.SKY_CUA_CODEX_BROWSER_SOCKET_PATH !==
        join(reportedXdg, "sky-cua/codex-browser.sock")
    ) {
      throw new SkyCuaCaptureError();
    }
    xdgRuntimeDir = reportedXdg;
  } else if (
    health.browser_env.SKY_CUA_CODEX_BROWSER_SOCKET_PATH !==
    join(tmpdir(), "sky-cua/codex-browser.sock")
  ) {
    throw new SkyCuaCaptureError();
  }
  // The service creates the folder with its first capture.
  await copyFolder(xdgRuntimeDir).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
  });
  return { capabilities: new Set(health.capabilities), xdgRuntimeDir };
}

/**
 * Refuses a service whose copies would land elsewhere, before it takes any pixels. Returns what the
 * service can do. Its health reports no release version.
 */
export async function checkSkyCuaService(socketPath: string, stop: AbortSignal) {
  const { capabilities } = await inspectSkyCuaService(socketPath, stop);
  return capabilities;
}

/**
 * Sends one NDJSON request on its own connection and returns the one-line answer. `maySend` has the
 * last word, once connected. `withdraw` closes only the sending side, for a request that the
 * service then stops and still answers.
 */
export function exchange(
  socketPath: string,
  request: object,
  signal: AbortSignal,
  maySend: () => boolean = () => true,
  maxResponseBytes = MAX_RESPONSE_BYTES,
  withdraw?: AbortSignal,
): Promise<unknown> {
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const chunks: Buffer[] = [];
  let size = 0;
  const fail = () => reject(new SkyCuaCaptureError());

  const socket = createConnection(socketPath);
  socket.on("connect", () => {
    try {
      if (!maySend()) return fail();
    } catch {
      return fail();
    }
    socket.write(`${JSON.stringify(request)}\n`);
  });
  socket.on("error", fail);
  socket.on("close", fail);
  socket.on("data", (chunk) => {
    if (typeof chunk === "string") return fail();
    size += chunk.length;
    chunks.push(chunk);
    const end = chunk.indexOf("\n");
    if (size > maxResponseBytes || (end >= 0 && end !== chunk.length - 1)) return fail();
    if (end < 0) return;
    try {
      resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
      fail();
    }
  });
  signal.addEventListener("abort", fail, { once: true });
  if (signal.aborted) fail();
  const onWithdraw = () => void socket.end();
  withdraw?.addEventListener("abort", onWithdraw, { once: true });

  return promise.finally(() => {
    signal.removeEventListener("abort", fail);
    withdraw?.removeEventListener("abort", onWithdraw);
    socket.destroy();
    // Even a pixel-only answer names the window's title.
    for (const chunk of chunks) chunk.fill(0);
  });
}

/** Reads the request's copy, which is already gone from disk before its first byte is read. */
async function takeCopy(
  reported: string,
  image: { filename: string; size_bytes: number; sha256: string },
  xdgRuntimeDir?: string,
) {
  const path = join(await copyFolder(xdgRuntimeDir), image.filename);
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

/** Copies the service makes on its own after a launch, an activation or a refused action. */
const serviceCopy = new RegExp(`^(?:destination|recovery)-${uuid}-${uuid}\\.(?:webp|jpg)$`);

/** Removes one such copy that an answer to this process named. The service keeps it for an hour. */
export async function removeSkyCuaServiceCopy(filename: string, xdgRuntimeDir?: string) {
  if (!serviceCopy.test(filename)) return;
  const path = join(await copyFolder(xdgRuntimeDir), filename);
  const entry = await lstat(path);
  if (entry.isFile() && isOwn(entry)) await unlink(path);
}

/**
 * An observation has to keep its size, because input is aimed in its pixels. Nothing is aimed at a
 * picture of a whole display, so one that comes out too large is made smaller instead of lost.
 */
async function toPng(
  encoded: Uint8Array,
  expected: { mime_type: string; dimensions: { width: number; height: number } },
  tooLarge: "refuse" | "shrink" = "refuse",
) {
  const image = new Bun.Image(encoded, { maxPixels: MAX_PIXELS });
  const { format, width, height } = await image.metadata();
  // Bun decodes by content, so the content must be what sky-cua declared.
  if (`image/${format}` !== expected.mime_type) throw new SkyCuaCaptureError();
  if (width !== expected.dimensions.width || height !== expected.dimensions.height)
    throw new SkyCuaCaptureError();

  for (let scale = 1; scale > 0.1; scale *= 0.8) {
    const size = { width: Math.round(width * scale), height: Math.round(height * scale) };
    const fitted =
      scale === 1
        ? image
        : new Bun.Image(encoded, { maxPixels: MAX_PIXELS }).resize(size.width, size.height);
    const png = await fitted.png().bytes();
    if (png.byteLength <= MAX_SNAPSHOT_BYTES) return { png, ...size };
    png.fill(0);
    if (tooLarge === "refuse") break;
  }
  throw new SkyCuaCaptureError();
}
