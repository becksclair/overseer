import * as ort from "onnxruntime-web/wasm";
import { DEFAULT_ONNX_WASM_PATH } from "./camera-affect-owner-gate.ts";
import {
  faceOn,
  headAround,
  headWith,
  LOOKS_SIZE,
  looksInput,
  readHead,
  SAME_HEAD,
  SEARCH_SIZE,
  searchAround,
  searchInput,
  type HeadBox,
} from "./head-follower.ts";
import type { FaceBox } from "./face-detection.ts";
import { replyToRenderer } from "./owner-inference.ts";

type Input =
  | { model: string }
  /**
   * With `face`, that head is the one to follow from now on. `near` is a better place to search
   * around than the last answer, which a hand can pull along.
   */
  | { frame: VideoFrame; width: number; height: number; face?: FaceBox; near?: FaceBox };

ort.env.wasm.wasmPaths = DEFAULT_ONNX_WASM_PATH;
ort.env.wasm.numThreads = 1;
let ready: Promise<ort.InferenceSession> | undefined;
let followed: { looks: ort.Tensor; around: HeadBox } | undefined;
const canvas = new OffscreenCanvas(1, 1);
const context = canvas.getContext("2d", { willReadFrequently: true })!;

const tensor = (input: Float32Array, size: number) =>
  new ort.Tensor("float32", input, [1, 3, size, size]);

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
    if (!session) throw new Error("Missing head follower");
    const { frame, width, height, face, near } = data;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    context.drawImage(frame, 0, 0, width, height);
    const picture = { rgba: context.getImageData(0, 0, width, height).data, width, height };
    if (face) {
      const head = headAround(face, picture);
      followed = { around: head, looks: tensor(looksInput(picture, head), LOOKS_SIZE) };
      replyToRenderer({});
      return;
    }
    if (!followed) throw new Error("No head to follow");
    if (near) followed.around = headWith(near, picture);
    const outputs = await session.run({
      template: followed.looks,
      search: tensor(searchInput(picture, followed.around), SEARCH_SIZE),
    });
    const { head, score } = readHead(outputs as Parameters<typeof readHead>[0], followed.around);
    if (score >= SAME_HEAD) followed.around = searchAround(followed.around, head);
    replyToRenderer({ head: score >= SAME_HEAD ? faceOn(head, picture) : null });
  } catch {
    replyToRenderer("model" in data ? null : false);
  } finally {
    if ("frame" in data) data.frame.close();
  }
});
