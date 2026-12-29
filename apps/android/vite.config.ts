import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import { DEFAULT_SFACE_MODEL_NAME } from "../../packages/camera-vision/src/owner-face-gate.ts";

const SFACE_SHA256 = "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79";
const SFACE_SOURCE = `https://media.githubusercontent.com/media/opencv/opencv_zoo/48b10fa505aeb51fbd127fc60a5c660040e823b7/models/face_recognition_sface/${DEFAULT_SFACE_MODEL_NAME}`;

/** A server that sends nothing for this long has gone away; a slow one keeps sending. */
const SILENCE_MS = 30_000;

async function downloadSFace(): Promise<Uint8Array> {
  const silent = new AbortController();
  const timer = setTimeout(() => silent.abort(new Error("The SFace download stopped")), SILENCE_MS);
  try {
    const response = await fetch(SFACE_SOURCE, { signal: silent.signal });
    if (!response.ok) throw new Error(`Failed to download SFace (HTTP ${response.status})`);

    const parts: Uint8Array[] = [];
    for await (const part of response.body!) {
      timer.refresh();
      parts.push(part);
    }
    return Buffer.concat(parts);
  } finally {
    clearTimeout(timer);
  }
}

function bundleSFace(): Plugin {
  return {
    name: "overseer-bundle-sface",
    apply: "build",
    async buildStart() {
      const local = path.join(homedir(), ".overseer", "models", DEFAULT_SFACE_MODEL_NAME);
      let source: Uint8Array;
      if (existsSync(local)) {
        source = readFileSync(local);
      } else {
        // A connection that breaks off in the middle of the 37 MB is no reason to give the build up.
        source = await downloadSFace().catch(downloadSFace).catch(downloadSFace);
      }
      if (createHash("sha256").update(source).digest("hex") !== SFACE_SHA256) {
        throw new Error(`Unexpected SFace model checksum for ${DEFAULT_SFACE_MODEL_NAME}`);
      }

      this.emitFile({ type: "asset", fileName: `models/${DEFAULT_SFACE_MODEL_NAME}`, source });
      this.emitFile({
        type: "asset",
        fileName: "licenses/SFace-Apache-2.0.txt",
        source: readFileSync(new URL("./src/SFace-Apache-2.0.txt", import.meta.url)),
      });
    },
  };
}

export default defineConfig({
  resolve: { dedupe: ["onnxruntime-web"] },
  plugins: [bundleSFace()],
});
