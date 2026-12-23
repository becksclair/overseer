/**
 * Slim local face detection wrapper over MediaPipe Face Landmarker.
 *
 * Detects up to `numFaces` (default 3) face landmark sets and normalized bounding boxes with
 * blendshapes and transformation matrices disabled. Everything stays strictly in memory.
 */
import type { SceneMs } from "@overseer/camera-vision";

export interface FaceLandmark {
  x: number;
  y: number;
  z?: number;
  visibility?: number;
}

/** Axis-aligned face bounding box in normalized [0, 1] frame coordinates. */
export interface FaceBox {
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
}

export type LandmarkerFrameSource =
  | VideoFrame
  | HTMLVideoElement
  | HTMLCanvasElement
  | OffscreenCanvas
  | ImageBitmap
  | HTMLImageElement
  | Record<string, unknown>;

export interface LandmarkerFrame {
  faceLandmarks: readonly (readonly FaceLandmark[])[];
  faceConfidences?: readonly number[];
}

export interface FaceLandmarkerBackend {
  detectForVideo(source: LandmarkerFrameSource, timestampMs: number): LandmarkerFrame;
  close?(): void;
}

export interface FaceDetectionInput {
  source: LandmarkerFrameSource;
  width: number;
  height: number;
  atMs: SceneMs;
}

export interface DetectedFace {
  index: number;
  confidence: number;
  landmarks: readonly FaceLandmark[];
  faceBox: FaceBox;
}

export interface FaceDetectionResult {
  atMs: SceneMs;
  /** Detected faces sorted largest first; indices match positions in this array. */
  faces: readonly DetectedFace[];
  facePresent: boolean;
}

export interface FaceDetectorOptions {
  backend: FaceLandmarkerBackend;
  /** Maximum number of faces kept from the landmarker result (default 3). */
  maxFaces?: number;
  defaultConfidence?: number;
}

export interface FaceDetector {
  detect(input: FaceDetectionInput): FaceDetectionResult;
  close(): void;
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function faceBoxFromLandmarks(landmarks: readonly FaceLandmark[]): FaceBox | undefined {
  let xMin = Infinity;
  let yMin = Infinity;
  let xMax = -Infinity;
  let yMax = -Infinity;
  let count = 0;
  for (const landmark of landmarks) {
    if (!Number.isFinite(landmark.x) || !Number.isFinite(landmark.y)) continue;
    xMin = Math.min(xMin, landmark.x);
    yMin = Math.min(yMin, landmark.y);
    xMax = Math.max(xMax, landmark.x);
    yMax = Math.max(yMax, landmark.y);
    count += 1;
  }
  if (count === 0) return undefined;
  return { xMin, yMin, xMax, yMax };
}

function boxArea(box: FaceBox): number {
  return Math.max(0, box.xMax - box.xMin) * Math.max(0, box.yMax - box.yMin);
}

export function createFaceDetector(options: FaceDetectorOptions): FaceDetector {
  const { backend } = options;
  const maxFaces = Math.max(1, options.maxFaces ?? 3);
  const defaultConfidence = clamp01(options.defaultConfidence ?? 0.9);
  let lastTimestamp = -Infinity;

  return {
    detect(input: FaceDetectionInput): FaceDetectionResult {
      const candidate = Number.isFinite(input.atMs) && input.atMs >= 0 ? input.atMs : 0;
      const timestamp = candidate > lastTimestamp ? candidate : lastTimestamp + 1;
      lastTimestamp = timestamp;

      const raw = backend.detectForVideo(input.source, timestamp);
      const landmarkSets = raw.faceLandmarks ?? [];
      const count = Math.min(landmarkSets.length, maxFaces);
      const faces: DetectedFace[] = [];

      for (let i = 0; i < count; i += 1) {
        const landmarks = landmarkSets[i];
        if (!landmarks || landmarks.length === 0) continue;
        const faceBox = faceBoxFromLandmarks(landmarks);
        if (!faceBox) continue;
        const confidence = clamp01(finiteOr(raw.faceConfidences?.[i], defaultConfidence));
        faces.push({
          index: faces.length,
          confidence,
          landmarks,
          faceBox,
        });
      }

      faces.sort((left, right) => boxArea(right.faceBox) - boxArea(left.faceBox));
      for (let index = 0; index < faces.length; index += 1) faces[index]!.index = index;

      return {
        atMs: input.atMs,
        faces,
        facePresent: faces.length > 0,
      };
    },

    close() {
      backend.close?.();
    },
  };
}

interface MediaPipeFaceLandmarkerInstance {
  detectForVideo(
    source: unknown,
    timestampMs: number,
  ): {
    faceLandmarks?: FaceLandmark[][];
  };
  close?(): void;
}

interface MediaPipeTasksModule {
  FilesetResolver: { forVisionTasks(path?: string): Promise<unknown> };
  FaceLandmarker: {
    createFromOptions(
      vision: unknown,
      options: Record<string, unknown>,
    ): Promise<MediaPipeFaceLandmarkerInstance>;
  };
}

export interface MediaPipeFaceLandmarkerOptions {
  modelAssetPath?: string;
  modelAssetBuffer?: Uint8Array;
  wasmLoaderPath?: string;
  delegate?: "GPU" | "CPU";
  numFaces?: number;
  minFaceDetectionConfidence?: number;
  minFacePresenceConfidence?: number;
  minTrackingConfidence?: number;
  moduleLoader?: () => Promise<unknown>;
}

const DEFAULT_MEDIAPIPE_WASM_PATH = "overseer-mediapipe://wasm";

/**
 * Serializes `FaceLandmarker.createFromOptions` calls because `@mediapipe/tasks-vision`
 * communicates through global `self.ModuleFactory` / `self.Module` during script load and clears
 * them on completion; overlapping calls from rapid camera toggles would race and fail.
 */
let landmarkerInitQueue: Promise<void> = Promise.resolve();

function serializeLandmarkerInit<T>(work: () => Promise<T>): Promise<T> {
  const next = landmarkerInitQueue.then(work, work);
  landmarkerInitQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function unwrapModule<T>(module: unknown): T {
  if (module && typeof module === "object" && "default" in module) {
    const candidate = module as { default?: unknown; FaceLandmarker?: unknown };
    if (!candidate.FaceLandmarker && candidate.default) return candidate.default as T;
  }
  return module as T;
}

/**
 * Runtime factory for MediaPipe Face Landmarker in VIDEO mode with blendshapes and transformation
 * matrices disabled. Uses bundled `@mediapipe/tasks-vision` and local `overseer-mediapipe://wasm`
 * assets (zero remote CDN fetch), falling back from GPU to CPU automatically.
 */
export async function loadMediaPipeFaceLandmarker(
  options: MediaPipeFaceLandmarkerOptions = {},
): Promise<FaceLandmarkerBackend> {
  if (!options.modelAssetPath && !options.modelAssetBuffer) {
    throw new Error("loadMediaPipeFaceLandmarker requires modelAssetPath or modelAssetBuffer");
  }
  const loader = options.moduleLoader ?? (() => import("@mediapipe/tasks-vision"));
  const tasks = unwrapModule<MediaPipeTasksModule>(await loader());
  if (!tasks?.FilesetResolver?.forVisionTasks || !tasks?.FaceLandmarker?.createFromOptions) {
    throw new Error("@mediapipe/tasks-vision module is missing FaceLandmarker or FilesetResolver");
  }

  const vision = await tasks.FilesetResolver.forVisionTasks(
    options.wasmLoaderPath ?? DEFAULT_MEDIAPIPE_WASM_PATH,
  );

  const buildCreateOptions = (delegate: "GPU" | "CPU"): Record<string, unknown> => {
    const baseOptions: Record<string, unknown> = { delegate };
    if (options.modelAssetPath) baseOptions.modelAssetPath = options.modelAssetPath;
    if (options.modelAssetBuffer) {
      // Copy buffer on each attempt because MediaPipe transfers/detaches the underlying ArrayBuffer.
      baseOptions.modelAssetBuffer = new Uint8Array(options.modelAssetBuffer);
    }
    const createOptions: Record<string, unknown> = {
      baseOptions,
      runningMode: "VIDEO",
      numFaces: options.numFaces ?? 3,
      outputFaceBlendshapes: false,
      outputFacialTransformationMatrixes: false,
    };
    if (options.minFaceDetectionConfidence !== undefined) {
      createOptions.minFaceDetectionConfidence = options.minFaceDetectionConfidence;
    }
    if (options.minFacePresenceConfidence !== undefined) {
      createOptions.minFacePresenceConfidence = options.minFacePresenceConfidence;
    }
    if (options.minTrackingConfidence !== undefined) {
      createOptions.minTrackingConfidence = options.minTrackingConfidence;
    }
    return createOptions;
  };

  const landmarker = await serializeLandmarkerInit(async () => {
    if (options.delegate) {
      return tasks.FaceLandmarker.createFromOptions(vision, buildCreateOptions(options.delegate));
    }
    try {
      return await tasks.FaceLandmarker.createFromOptions(vision, buildCreateOptions("GPU"));
    } catch {
      return tasks.FaceLandmarker.createFromOptions(vision, buildCreateOptions("CPU"));
    }
  });
  return {
    detectForVideo(source, timestampMs) {
      const result = landmarker.detectForVideo(source, timestampMs);
      return {
        faceLandmarks: result.faceLandmarks ?? [],
      };
    },
    close() {
      landmarker.close?.();
    },
  };
}
