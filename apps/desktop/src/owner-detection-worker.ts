import * as ort from "onnxruntime-web/wasm";
import { DEFAULT_ONNX_WASM_PATH } from "./camera-affect-owner-gate.ts";
import { brighten, FINDER_SIZE, finderInput, readFaces } from "./face-finder.ts";
import { DETECTOR_LIMIT } from "./owner-detector.ts";
import { replyToRenderer } from "./owner-inference.ts";

type Input = { model: string } | { frame: VideoFrame; width: number; height: number };

ort.env.wasm.wasmPaths = DEFAULT_ONNX_WASM_PATH;
ort.env.wasm.numThreads = 1;
let ready: Promise<ort.InferenceSession> | undefined;
const canvas = new OffscreenCanvas(1, 1);
const context = canvas.getContext("2d", { willReadFrequently: true })!;

self.addEventListener("message", async ({ data }: MessageEvent<Input>) => {
  try {
    if ("model" in data) {
      ready = ort.InferenceSession.create(DEFAULT_ONNX_WASM_PATH + data.model, {
        logSeverityLevel: 3,
        executionProviders: ["wasm"],
      });
      await ready;
      return;
    }
    const session = await ready;
    if (!session) throw new Error("Missing face finder");
    const scale = FINDER_SIZE / Math.max(data.width, data.height);
    const width = Math.round(data.width * scale);
    const height = Math.round(data.height * scale);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    context.drawImage(data.frame, 0, 0, width, height);
    const { data: rgba } = context.getImageData(0, 0, width, height);
    const dark = brighten(rgba);
    const input = finderInput(rgba, width, height);
    const outputs = await session.run({
      input: new ort.Tensor("float32", input, [1, 3, FINDER_SIZE, FINDER_SIZE]),
    });
    const { faces, faint } = readFaces(
      outputs as Parameters<typeof readFaces>[0],
      width,
      height,
      DETECTOR_LIMIT,
    );
    // The caller aligns faces on its own picture, which can have another size.
    for (const { transform } of faces) {
      transform.a *= scale;
      transform.b *= scale;
      transform.c *= scale;
      transform.d *= scale;
    }
    replyToRenderer({ faces, ...(dark ? { faint } : {}) });
  } catch {
    replyToRenderer("model" in data ? null : false);
  } finally {
    if ("frame" in data) data.frame.close();
  }
});
