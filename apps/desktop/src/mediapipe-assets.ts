import { readFile } from "node:fs/promises";
import path from "node:path";

const MEDIAPIPE_WASM_FILES = new Map<string, string>([
  ["vision_wasm_internal.js", "application/javascript; charset=utf-8"],
  ["vision_wasm_internal.wasm", "application/wasm"],
]);

/**
 * Serves only the static MediaPipe WASM asset allowlist for `overseer-asset://mediapipe/<file>`.
 * Rejects any other host, method, path depth, or filename with 404.
 */
export async function handleMediapipeAssetRequest(
  request: Request,
  mediapipeWasmDirs: readonly string[],
): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split("/");
  if (request.method !== "GET" || url.host !== "mediapipe" || parts.length !== 2)
    return new Response(null, { status: 404 });
  const filename = parts[1] ?? "";
  const contentType = MEDIAPIPE_WASM_FILES.get(filename);
  if (!contentType) return new Response(null, { status: 404 });

  for (const dir of mediapipeWasmDirs) {
    try {
      const bytes = await readFile(path.join(dir, filename));
      return new Response(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
        status: 200,
        headers: {
          "content-type": contentType,
          "access-control-allow-origin": "*",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "cache-control": "public, max-age=31536000, immutable",
        },
      });
    } catch {
      // Try next local WASM asset directory.
    }
  }
  return new Response(null, { status: 404 });
}
