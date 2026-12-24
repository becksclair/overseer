import { createInferenceWorker } from "./owner-inference.ts";
import { createHeadPlace } from "./head-place.ts";
import type { FoundFace } from "./face-finder.ts";
import type { DetectedFace, FaceBox, FaceDetectionInput } from "./face-detection.ts";

// One overflow slot above the wire limit. A saturated detector cannot establish uniqueness.
export const DETECTOR_LIMIT = 33;

const FACES = "face_detection_yunet_2023mar.onnx";
const HEADS = "object_tracking_vittrack_2023sep.onnx";

interface Localization {
  faces: readonly (FoundFace | DetectedFace)[];
  /** Places in a dark picture that may be a face. They are never compared or followed. */
  faint?: readonly FaceBox[];
  /** Where the face of the followed head is, null while it is out of sight. */
  head?: FaceBox | null;
  /** The face is covered, and `head` is where it was before that. */
  covered?: boolean;
  /** Where to draw the mark of that head. */
  mark?: FaceBox;
}
export interface OwnerDetector {
  detect(input: FaceDetectionInput): Localization | Promise<Localization>;
  /** Follows the head with this face from this picture on, or nobody. */
  follow(input: FaceDetectionInput, face: FaceBox | null): void;
  close(): void;
}

function send<Result>(
  worker: ReturnType<typeof createInferenceWorker<Result>>,
  { source, atMs, width, height }: FaceDetectionInput,
  where: { face?: FaceBox; near?: FaceBox } = {},
) {
  const frame = new VideoFrame(source as HTMLCanvasElement, {
    timestamp: Math.round(atMs * 1000),
  });
  try {
    return worker.run({ frame, width, height, ...where }, [frame]);
  } finally {
    frame.close();
  }
}

/** Both models look at the same picture at the same time. */
export function createOwnerDetector(): OwnerDetector {
  const finder = createInferenceWorker<{ faces: FoundFace[]; faint?: FaceBox[] }>(
    "owner-detection-worker",
    {
      model: FACES,
    },
  );
  const follower = createInferenceWorker<{ head?: FaceBox | null }>("head-following-worker", {
    model: HEADS,
  });
  /** Settles once the follower knows which head to look for. */
  let started: Promise<unknown> | undefined;
  let place: ReturnType<typeof createHeadPlace> | undefined;
  /** Where the face of the followed head is for sure, to search around. */
  let near: FaceBox | undefined;

  return {
    async detect(input) {
      const faces = send(finder, input);
      const head = started
        ?.then(() => send(follower, input, near ? { near } : {}))
        .catch(() => undefined);
      const following = place;
      const [found, followed] = await Promise.all([faces, head]);
      if (!following || followed?.head === undefined) return found;
      const seen = following.see(followed.head, found.faces, input.atMs);
      if (following === place) near = seen.around;
      return { ...found, head: seen.box, covered: seen.covered, mark: seen.mark };
    },
    follow(input, face) {
      started = place = near = undefined;
      if (!face || !follower.available()) return;
      started = send(follower, input, { face });
      place = createHeadPlace(face, input.atMs);
      started.catch(() => {});
    },
    close() {
      finder.close();
      follower.close();
    },
  };
}
