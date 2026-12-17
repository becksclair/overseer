import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { handleMediapipeAssetRequest, resolveMediapipeWasmDirs } from "./mediapipe-assets.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "overseer-mediapipe-assets-"));
  tempDirs.push(dir);
  return dir;
}

describe("resolveMediapipeWasmDirs", () => {
  test("chooses packaged, Vite dev, and built search orders cleanly", () => {
    expect(
      resolveMediapipeWasmDirs({ sourceRoot: "/app", isPackaged: true, isDevRenderer: false }),
    ).toEqual(["/app/dist/mediapipe-wasm"]);

    expect(
      resolveMediapipeWasmDirs({ sourceRoot: "/app", isPackaged: false, isDevRenderer: true }),
    ).toEqual(["/app/node_modules/@mediapipe/tasks-vision/wasm", "/app/dist/mediapipe-wasm"]);

    expect(
      resolveMediapipeWasmDirs({ sourceRoot: "/app", isPackaged: false, isDevRenderer: false }),
    ).toEqual(["/app/dist/mediapipe-wasm", "/app/node_modules/@mediapipe/tasks-vision/wasm"]);
  });
});

describe("handleMediapipeAssetRequest", () => {
  test("serves allowlisted local MediaPipe WASM files on overseer-mediapipe://wasm with no-store", async () => {
    const emptyDir = await makeTempDir();
    const assetDir = await makeTempDir();
    await writeFile(
      path.join(assetDir, "vision_wasm_internal.js"),
      "self.ModuleFactory = () => {};",
    );
    await writeFile(
      path.join(assetDir, "vision_wasm_internal.wasm"),
      Uint8Array.of(0x00, 0x61, 0x73, 0x6d),
    );

    const jsRes = await handleMediapipeAssetRequest(
      new Request("overseer-mediapipe://wasm/vision_wasm_internal.js"),
      [emptyDir, assetDir],
    );
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect(jsRes.headers.get("access-control-allow-origin")).toBe("*");
    expect(jsRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(jsRes.headers.get("cache-control")).toBe("no-store");
    expect(await jsRes.text()).toContain("ModuleFactory");

    const wasmRes = await handleMediapipeAssetRequest(
      new Request("overseer-mediapipe://wasm/vision_wasm_internal.wasm"),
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
      new Request("overseer-mediapipe://wasm/secret.txt"),
      new Request("overseer-mediapipe://wasm/../secret.txt"),
      new Request("overseer-mediapipe://wasm/sub/vision_wasm_internal.js"),
      new Request("overseer-mediapipe://other/vision_wasm_internal.js"),
      new Request("overseer-asset://wasm/vision_wasm_internal.js"),
      new Request("overseer-mediapipe://wasm/vision_wasm_internal.js", { method: "POST" }),
    ]) {
      const res = await handleMediapipeAssetRequest(req, [assetDir]);
      expect(res.status).toBe(404);
    }
  });
});
