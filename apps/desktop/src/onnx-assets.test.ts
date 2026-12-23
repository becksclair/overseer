import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { handleOnnxAssetRequest, resolveOnnxWasmDirs } from "./onnx-assets.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "overseer-onnx-assets-"));
  tempDirs.push(dir);
  return dir;
}

describe("resolveOnnxWasmDirs", () => {
  test("chooses packaged, Vite dev, and built search orders cleanly", () => {
    expect(
      resolveOnnxWasmDirs({ sourceRoot: "/app", isPackaged: true, isDevRenderer: false }),
    ).toEqual(["/app/dist/onnx-wasm"]);

    expect(
      resolveOnnxWasmDirs({ sourceRoot: "/app", isPackaged: false, isDevRenderer: true }),
    ).toEqual(["/app/node_modules/onnxruntime-web/dist", "/app/dist/onnx-wasm", "/app/assets"]);

    expect(
      resolveOnnxWasmDirs({ sourceRoot: "/app", isPackaged: false, isDevRenderer: false }),
    ).toEqual(["/app/dist/onnx-wasm", "/app/node_modules/onnxruntime-web/dist", "/app/assets"]);
  });
});

describe("handleOnnxAssetRequest", () => {
  test("serves allowlisted local ONNX Runtime WASM files on overseer-onnx://wasm with no-store", async () => {
    const emptyDir = await makeTempDir();
    const assetDir = await makeTempDir();
    await writeFile(path.join(assetDir, "ort-wasm-simd-threaded.mjs"), "export default () => {};");
    await writeFile(
      path.join(assetDir, "ort-wasm-simd-threaded.wasm"),
      Uint8Array.of(0x00, 0x61, 0x73, 0x6d),
    );

    const jsRes = await handleOnnxAssetRequest(
      new Request("overseer-onnx://wasm/ort-wasm-simd-threaded.mjs"),
      [emptyDir, assetDir],
    );
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect(jsRes.headers.get("access-control-allow-origin")).toBe("*");
    expect(jsRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(jsRes.headers.get("cache-control")).toBe("no-store");
    expect(await jsRes.text()).toContain("export default");

    const wasmRes = await handleOnnxAssetRequest(
      new Request("overseer-onnx://wasm/ort-wasm-simd-threaded.wasm"),
      [emptyDir, assetDir],
    );
    expect(wasmRes.status).toBe(200);
    expect(wasmRes.headers.get("content-type")).toBe("application/wasm");
    expect(wasmRes.headers.get("cache-control")).toBe("no-store");
    expect([...new Uint8Array(await wasmRes.arrayBuffer())]).toEqual([0x00, 0x61, 0x73, 0x6d]);
  });

  test("rejects non-allowlisted files, traversal paths, wrong scheme/host, and non-GET requests", async () => {
    const assetDir = await makeTempDir();
    await writeFile(path.join(assetDir, "secret.txt"), "private");

    for (const req of [
      new Request("overseer-onnx://wasm/secret.txt"),
      new Request("overseer-onnx://wasm/../secret.txt"),
      new Request("overseer-onnx://wasm/sub/ort-wasm-simd-threaded.mjs"),
      new Request("overseer-onnx://other/ort-wasm-simd-threaded.mjs"),
      new Request("overseer-asset://wasm/ort-wasm-simd-threaded.mjs"),
      new Request("overseer-onnx://wasm/ort-wasm-simd-threaded.mjs", { method: "POST" }),
    ]) {
      const res = await handleOnnxAssetRequest(req, [assetDir]);
      expect(res.status).toBe(404);
    }
  });
});
