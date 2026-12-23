import {
  computeSimilarityTransform112,
  extract5KeypointsFromFaceLandmarks,
} from "@overseer/camera-vision";
import {
  createFaceDetector,
  loadMediaPipeFaceLandmarker,
  type FaceDetector,
} from "./face-detection.ts";
import { DETECTOR_LIMIT } from "./owner-detector.ts";
import { replyToRenderer } from "./owner-inference.ts";

type Input =
  | { modelAssetBuffer: Uint8Array }
  | { frame: VideoFrame; width: number; height: number; atMs: number };
let ready: Promise<FaceDetector> | undefined;
async function initialize(modelAssetBuffer: Uint8Array) {
  const backend = await loadMediaPipeFaceLandmarker({
    modelAssetBuffer,
    numFaces: DETECTOR_LIMIT,
    delegate: "CPU",
  });
  return createFaceDetector({ backend, maxFaces: DETECTOR_LIMIT });
}

self.addEventListener("message", async ({ data }: MessageEvent<Input>) => {
  try {
    if ("modelAssetBuffer" in data) {
      ready = initialize(data.modelAssetBuffer);
      await ready;
      return;
    }
    const { frame, width, height, atMs } = data;
    const detector = await ready;
    if (!detector) throw new Error("Missing detector");
    const result = detector.detect({ source: frame, width, height, atMs });
    const faces = result.faces.map(({ landmarks, faceBox }) => ({
      faceBox,
      transform: computeSimilarityTransform112(
        extract5KeypointsFromFaceLandmarks(landmarks, width, height),
      ),
    }));
    replyToRenderer({ faces });
  } catch {
    replyToRenderer("modelAssetBuffer" in data ? null : false);
  } finally {
    if ("frame" in data) data.frame.close();
  }
});
