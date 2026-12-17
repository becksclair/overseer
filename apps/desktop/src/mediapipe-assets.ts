import { readFile } from "node:fs/promises";
import path from "node:path";

const MEDIAPIPE_WASM_FILES = new Map<string, string>([
  ["vision_wasm_internal.js", "application/javascript; charset=utf-8"],
  ["vision_wasm_internal.wasm", "application/wasm"],
]);

/**
 * Selects local MediaPipe WASM asset directories matching the current Electron runtime mode so
 * Vite dev mode never pairs newer `node_modules` JS with a stale `dist/mediapipe-wasm` copy.
 */
export function resolveMediapipeWasmDirs(options: {
  sourceRoot: string;
  isPackaged: boolean;
  isDevRenderer: boolean;
}): string[] {
  const distDir = path.join(options.sourceRoot, "dist", "mediapipe-wasm");
  if (options.isPackaged) return [distDir];
  const nodeModulesDir = path.join(
    options.sourceRoot,
    "node_modules",
    "@mediapipe",
    "tasks-vision",
    "wasm",
  );
  return options.isDevRenderer ? [nodeModulesDir, distDir] : [distDir, nodeModulesDir];
}

/**
 * Serves only the static MediaPipe WASM asset allowlist for `overseer-mediapipe://wasm/<file>`.
 * Isolated on its own custom scheme so `overseer-asset://session/...` keeps its narrower privileges.
 */
export async function handleMediapipeAssetRequest(
  request: Request,
  mediapipeWasmDirs: readonly string[],
): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split("/");
  if (
    request.method !== "GET" ||
    url.protocol !== "overseer-mediapipe:" ||
    url.host !== "wasm" ||
    parts.length !== 2
  )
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
          "cache-control": "no-store",
        },
      });
    } catch {
      // Try next local WASM asset directory.
    }
  }
  return new Response(null, { status: 404 });
}
