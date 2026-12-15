import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { lstat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { MAX_SNAPSHOT_BYTES } from "./snapshot-store.ts";

export type SkyCuaWindowTarget = { pid: number; windowId: number; bundleId: string };

/** How long a caller waits. A cold sky-cua service alone may take 24 seconds to start. */
const CAPTURE_TIMEOUT_MS = 30_000;
/** How long the client may still answer: its own 60-second read limit plus one service restart. */
const OBSERVE_TIMEOUT_MS = 90_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** sky-cua never encodes a side longer than 4096 pixels. */
const MAX_PIXELS = 4096 * 4096;

const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
/** The only name sky-cua gives an MCP observation: `observe-<request>-<artifact>.<format>`. */
const artifactName = new RegExp(`^observe-${uuid}-${uuid}\\.(?:webp|jpg)$`);

const targetSchema = z.object({
  pid: z.int32().positive(),
  windowId: z.uint32().positive(),
  bundleId: z.string().regex(/^[A-Za-z0-9._-]{1,255}$/),
});

const artifactSchema = z.object({
  structuredContent: z.object({
    result: z.object({ image: z.object({ filename: z.string().regex(artifactName) }) }),
  }),
});

/** The response sky-cua must give for exactly `target`; every mismatch is a failed capture. */
function observationSchema({ pid, windowId, bundleId }: SkyCuaWindowTarget) {
  const window = z.literal(String(windowId));
  const app = z.literal(bundleId);
  return z.object({
    isError: z.literal(false),
    content: z.tuple([
      z.object({ type: z.literal("text") }),
      z.object({
        type: z.literal("image"),
        mimeType: z.enum(["image/webp", "image/jpeg"]),
        data: z.base64().min(1),
      }),
    ]),
    structuredContent: z.object({
      tool: z.literal("observe"),
      branch: z.literal("desktop"),
      result: z.object({
        surface: z.literal("desktop"),
        window_id: window,
        app_id: app,
        capture_scope: z.literal("window"),
        capture_backend: z.literal("screen_capture_kit"),
        semantic_projection: z.object({
          focused_app: z.object({ pid: z.literal(pid), window_handle: window, app_id: app }),
        }),
      }),
    }),
  });
}

/** Deliberately carries no detail: sky-cua errors can name windows, titles and paths. */
export class SkyCuaCaptureError extends Error {
  override readonly name = "SkyCuaCaptureError";

  constructor() {
    super("The window capture did not complete.");
  }
}

/**
 * Captures one exact macOS window through the sky-cua client's MCP `observe` tool and returns it
 * as PNG. sky-cua keeps its own copy of every observation for an hour, so success also means that
 * copy was removed. An abort returns at once; an observation already requested is still followed
 * to its end in the background, because only its response names the copy to remove.
 */
export async function captureSkyCuaWindow(
  clientPath: string,
  target: SkyCuaWindowTarget,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const exact = targetSchema.safeParse(target).data;
  if (!exact || !isAbsolute(clientPath) || signal.aborted) throw new SkyCuaCaptureError();

  const stop = AbortSignal.any([signal, AbortSignal.timeout(CAPTURE_TIMEOUT_MS)]);
  const stopped = Promise.withResolvers<never>();
  const onStop = () => stopped.reject(new SkyCuaCaptureError());
  stop.addEventListener("abort", onStop, { once: true });
  try {
    return await Promise.race([observe(clientPath, exact, stop), stopped.promise]);
  } catch {
    throw new SkyCuaCaptureError();
  } finally {
    stop.removeEventListener("abort", onStop);
  }
}

async function observe(clientPath: string, target: SkyCuaWindowTarget, stop: AbortSignal) {
  // The SDK passes on only HOME, LOGNAME, PATH, SHELL, TERM and USER besides these. By default the
  // client refuses a running service with another TMPDIR, so the copy lands where we remove it.
  const transport = new StdioClientTransport({
    command: clientPath,
    args: ["mcp"],
    cwd: "/",
    env: { TMPDIR: tmpdir(), SKY_CUA_MODEL_SUPPORTS_IMAGES: "true" },
    stderr: "ignore",
    maxBufferSize: MAX_RESPONSE_BYTES,
  });
  const client = new Client({ name: "overseerd", version: "1" });
  let response: unknown;
  try {
    await client.connect(transport, { signal: stop, timeout: CAPTURE_TIMEOUT_MS });
    stop.throwIfAborted();
    response = await client.callTool(
      {
        name: "observe",
        arguments: {
          surface: "desktop",
          window_id: String(target.windowId),
          pid: target.pid,
          app_id: target.bundleId,
          // Metadata only: leaves the accessibility tree out of the response.
          element_limit: 0,
        },
      },
      undefined,
      { timeout: OBSERVE_TIMEOUT_MS },
    );
    // Even a response for the wrong window left a copy behind.
    await removeArtifact(artifactSchema.parse(response).structuredContent.result.image.filename);
  } finally {
    await client.close().catch(() => undefined);
  }

  stop.throwIfAborted();
  const [, image] = observationSchema(target).parse(response).content;
  return toPng(Buffer.from(image.data, "base64"), image.mimeType);
}

/**
 * Removes sky-cua's copy from its fixed artifact folder. The response supplies only a checked file
 * name, never a folder, and the copy is never opened.
 */
async function removeArtifact(filename: string) {
  const uid = process.geteuid?.();
  const root = join(tmpdir(), `sky-cua-uid-${uid}`);
  const appshots = join(root, "appshots");
  const artifact = join(appshots, filename);
  for (const folder of [root, appshots]) {
    const entry = await lstat(folder);
    if (!entry.isDirectory() || entry.uid !== uid) throw new SkyCuaCaptureError();
  }
  const entry = await lstat(artifact);
  if (!entry.isFile() || entry.uid !== uid) throw new SkyCuaCaptureError();
  await unlink(artifact);
}

async function toPng(bytes: Uint8Array, mimeType: string) {
  const image = new Bun.Image(bytes, { maxPixels: MAX_PIXELS });
  // Bun decodes by content, so the content must be the format sky-cua declared.
  if (`image/${(await image.metadata()).format}` !== mimeType) throw new SkyCuaCaptureError();
  const png = await image.png().bytes();
  if (png.byteLength > MAX_SNAPSHOT_BYTES) throw new SkyCuaCaptureError();
  return png;
}
