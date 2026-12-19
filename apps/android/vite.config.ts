import { copyFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";

const require = createRequire(import.meta.url);

const ORT_WASM_FILES = ["ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"] as const;

function copyOnnxWasmAssets(): Plugin {
  let outDir = "";

  return {
    name: "overseer-copy-onnx-wasm-assets",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    writeBundle() {
      const targetDir = path.join(outDir, "ort-wasm");
      mkdirSync(targetDir, { recursive: true });
      for (const file of ORT_WASM_FILES) {
        const source = require.resolve(`onnxruntime-web/${file}`);
        copyFileSync(source, path.join(targetDir, file));
      }
    },
  };
}

const ORT_DIST_DIR = path.dirname(require.resolve("onnxruntime-web/ort-wasm-simd-threaded.mjs"));

export default defineConfig({
  resolve: {
    alias: {
      // Resolve `@overseer/camera-vision`'s lazy `import("onnxruntime-web/wasm")` against
      // `apps/android`'s installed `onnxruntime-web` extern-wasm ESM entry (`./ort-wasm/`).
      "onnxruntime-web/wasm": path.join(ORT_DIST_DIR, "ort.wasm.min.mjs"),
    },
  },
  plugins: [copyOnnxWasmAssets()],
});
