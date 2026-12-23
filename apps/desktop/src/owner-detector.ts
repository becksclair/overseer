import { createInferenceWorker } from "./owner-inference.ts";
import type { Affine2D } from "@overseer/camera-vision";
import type { DetectedFace, FaceBox, FaceDetectionInput } from "./face-detection.ts";

// One overflow slot above the wire limit. A saturated detector cannot establish uniqueness.
export const DETECTOR_LIMIT = 33;

export interface LocalizedFace {
  faceBox: FaceBox;
  transform: Affine2D;
}

interface Localization {
  faces: readonly (LocalizedFace | DetectedFace)[];
}
export interface OwnerDetector {
  detect(input: FaceDetectionInput): Localization | Promise<Localization>;
  close(): void;
}

export function createOwnerDetector(modelAssetBuffer: Uint8Array) {
  const session = createInferenceWorker<{ faces: LocalizedFace[] }>("owner-detection-worker", {
    modelAssetBuffer,
  });
  return {
    detect({ source, atMs, width, height }: FaceDetectionInput) {
      const frame = new VideoFrame(source as HTMLCanvasElement, {
        timestamp: Math.round(atMs * 1000),
      });
      try {
        return session.run({ frame, atMs, width, height }, [frame]);
      } finally {
        frame.close();
      }
    },
    close: session.close,
  };
}
