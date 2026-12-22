import { replyToRenderer } from "./owner-inference.ts";
import { loadOnnxFaceEmbedder } from "./camera-affect-owner-gate.ts";

let embedder: ReturnType<typeof loadOnnxFaceEmbedder> | undefined;
type Input = { modelBytes: Uint8Array; modelName: string } | { tensor: Float32Array };

self.addEventListener("message", async ({ data }: MessageEvent<Input>) => {
  try {
    if ("modelBytes" in data) {
      embedder = loadOnnxFaceEmbedder(data);
      await embedder.ready();
      return;
    }
    if (!embedder) throw new Error("Missing model");
    replyToRenderer(await embedder.embed(data.tensor));
  } catch {
    replyToRenderer("modelBytes" in data ? null : false);
  }
});
