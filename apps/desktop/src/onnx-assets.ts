import { readFile } from "node:fs/promises";
import path from "node:path";

const ONNX_WASM_FILES = new Map<string, string>([
  ["ort-wasm-simd-threaded.mjs", "application/javascript; charset=utf-8"],
  ["ort-wasm-simd-threaded.wasm", "application/wasm"],
  ["face_detection_yunet_2023mar.onnx", "application/octet-stream"],
  ["object_tracking_vittrack_2023sep.onnx", "application/octet-stream"],
]);

/**
 * Selects local ONNX Runtime Web WASM and camera model directories matching the current Electron runtime mode
 * so Vite dev mode never pairs newer `node_modules` JS with a stale `dist/onnx-wasm` copy.
 */
export function resolveOnnxWasmDirs(options: {
  sourceRoot: string;
  isPackaged: boolean;
  isDevRenderer: boolean;
}): string[] {
  const distDir = path.join(options.sourceRoot, "dist", "onnx-wasm");
  if (options.isPackaged) return [distDir];
  const nodeModulesDir = path.join(options.sourceRoot, "node_modules", "onnxruntime-web", "dist");
  return [
    ...(options.isDevRenderer ? [nodeModulesDir, distDir] : [distDir, nodeModulesDir]),
    path.join(options.sourceRoot, "assets"),
  ];
}

/**
 * Serves only the static ONNX Runtime Web WASM allowlist for `overseer-onnx://wasm/<file>`.
 * Isolated on its own custom scheme so `overseer-asset://session/...` keeps its narrower privileges.
 */
export async function handleOnnxAssetRequest(
  request: Request,
  onnxWasmDirs: readonly string[],
): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split("/");
  if (
    request.method !== "GET" ||
    url.protocol !== "overseer-onnx:" ||
    url.host !== "wasm" ||
    parts.length !== 2
  )
    return new Response(null, { status: 404 });
  const filename = parts[1] ?? "";
  const contentType = ONNX_WASM_FILES.get(filename);
  if (!contentType) return new Response(null, { status: 404 });

  for (const dir of onnxWasmDirs) {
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
