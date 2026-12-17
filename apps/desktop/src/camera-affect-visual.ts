/**
 * Layer 1 visual feature extraction for the local camera affect-awareness pipeline.
 *
 * Wraps MediaPipe Face Landmarker (or an injected test backend) and converts its raw output
 * into the typed visual cues in `@overseer/camera-affect`. Everything stays in memory: no frames,
 * landmarks, blendshapes, or embeddings are logged or persisted here.
 */
import {
  BLENDSHAPE_NAMES,
  type BlendshapeName,
  type BlendshapeScores,
  type GazeDirection,
  type HandFaceCue,
  type HeadPose,
  type OwnerGateResult,
  type SceneMs,
  type VisualSample,
} from "@overseer/camera-affect";

export interface FaceLandmark {
  x: number;
  y: number;
  z?: number;
  visibility?: number;
}

export interface BlendshapeCategory {
  categoryName?: string;
  displayName?: string;
  score?: number;
}

/** Axis-aligned face bounding box in normalized [0, 1] frame coordinates. */
export interface FaceBox {
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
}

export interface FaceTransformMatrix {
  data: ArrayLike<number>;
}

export type MatrixInput = ArrayLike<number> | FaceTransformMatrix;

export type LandmarkerFrameSource =
  | HTMLVideoElement
  | HTMLCanvasElement
  | OffscreenCanvas
  | ImageBitmap
  | HTMLImageElement
  | Record<string, unknown>;

export interface LandmarkerFrame {
  faceLandmarks: readonly (readonly FaceLandmark[])[];
  faceBlendshapes?: readonly ({ categories?: readonly BlendshapeCategory[] } | undefined)[];
  facialTransformationMatrixes?: readonly (MatrixInput | undefined)[];
  faceConfidences?: readonly number[];
}

export interface FaceLandmarkerBackend {
  detectForVideo(source: LandmarkerFrameSource, timestampMs: number): LandmarkerFrame;
  close?(): void;
}

export interface VisualFrameInput {
  source: LandmarkerFrameSource;
  width: number;
  height: number;
  /** RGBA pixels of the same frame, needed when the owner gate re-verifies an embedding. */
  rgba?: Uint8ClampedArray | Uint8Array;
  atMs: SceneMs;
}

export interface DetectedFace {
  index: number;
  confidence: number;
  landmarks: readonly FaceLandmark[];
  faceBox: FaceBox;
  blendshapes: BlendshapeScores;
  headPose: HeadPose;
  gaze: GazeDirection;
  eyeOpenness: number;
  handFace: HandFaceCue;
  matrix?: readonly number[];
}

export interface VisualFrameAnalysis {
  atMs: SceneMs;
  /** Detected faces sorted largest first; indices match positions in this array. */
  faces: readonly DetectedFace[];
  facePresent: boolean;
  confidence: number;
  handFace: HandFaceCue;
}

export interface VisualAffectExtractorOptions {
  backend: FaceLandmarkerBackend;
  /** Maximum number of faces kept from the landmarker result (default 3). */
  maxFaces?: number;
  defaultConfidence?: number;
}

export interface VisualAffectExtractor {
  extract(input: VisualFrameInput): VisualFrameAnalysis;
  close(): void;
}

const CANONICAL_BLENDSHAPES = new Set<string>(BLENDSHAPE_NAMES);
const GAZE_ON_SCREEN_LIMIT = 0.6;

const LEFT_EYE_LANDMARKS = [33, 160, 158, 133, 153, 144] as const;
const RIGHT_EYE_LANDMARKS = [362, 385, 387, 263, 373, 380] as const;
const EYE_VISIBILITY_LANDMARKS = [33, 133, 362, 263, 159, 145, 386, 374] as const;
const MOUTH_VISIBILITY_LANDMARKS = [13, 14, 61, 291, 0, 17] as const;
const EAR_CLOSED = 0.08;
const EAR_OPEN = 0.28;
const FACE_SHRINK_OCCLUSION_RATIO = 0.75;

const EMPTY_HAND_FACE_CUE: HandFaceCue = Object.freeze({
  handNearFace: false,
  handCoveringEyes: false,
  handCoveringMouth: false,
  headInHands: false,
  confidence: 0,
});

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function toDegrees(radians: number): number {
  return (radians * 180) / Math.PI;
}

function distance(a: FaceLandmark, b: FaceLandmark): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Maps MediaPipe `Category[]` into all 52 canonical blendshape channels in [0, 1]. */
export function extractBlendshapes(
  categories: readonly BlendshapeCategory[] = [],
): BlendshapeScores {
  const scores: Record<string, number> = {};
  for (const name of BLENDSHAPE_NAMES) scores[name] = 0;
  for (const category of categories) {
    const name = category.categoryName;
    if (!name || !CANONICAL_BLENDSHAPES.has(name)) continue;
    const score = category.score;
    if (typeof score !== "number" || !Number.isFinite(score)) continue;
    scores[name] = clamp01(score);
  }
  return scores as BlendshapeScores;
}

function matrixData(matrix: MatrixInput): ArrayLike<number> {
  const maybeWrapped = matrix as FaceTransformMatrix;
  if (maybeWrapped && typeof maybeWrapped === "object" && "data" in maybeWrapped) {
    return maybeWrapped.data;
  }
  return matrix as ArrayLike<number>;
}

function matrixToArray(matrix: MatrixInput | undefined): number[] | undefined {
  if (!matrix) return undefined;
  const data = matrixData(matrix);
  if (!data || data.length < 12) return undefined;
  const values = Array.from({ length: 16 }, () => 0);
  for (let index = 0; index < 16; index += 1) {
    values[index] = finiteOr(data[index], 0);
  }
  return values;
}

/**
 * Converts MediaPipe's 4x4 column-major facial transformation matrix into head pose degrees.
 *
 * The matrix maps the canonical face frame (X toward the subject's left/viewer right, Y up,
 * Z out toward the camera) into camera coordinates, so `m(row, col) = data[col * 4 + row]`.
 * Decomposition follows `R = Rz(roll) * Ry(-yaw) * Rx(pitch)` with:
 * - pitch > 0 when the chin drops (head tilted down),
 * - yaw > 0 when the head turns toward the subject's right,
 * - roll > 0 when the head tilts toward the subject's right shoulder.
 */
export function headPoseFromMatrix(matrix: MatrixInput): HeadPose {
  const data = matrixData(matrix);
  if (!data || data.length < 12) return { pitchDeg: 0, yawDeg: 0, rollDeg: 0 };

  const m = (row: number, col: number): number => {
    const value = Number(data[col * 4 + row]);
    return Number.isFinite(value) ? value : 0;
  };

  const r20 = m(2, 0);
  const r21 = m(2, 1);
  const r22 = m(2, 2);
  const r00 = m(0, 0);
  const r10 = m(1, 0);

  const yawDeg = toDegrees(Math.asin(clamp(r20, -1, 1)));
  const pitchDeg = toDegrees(Math.atan2(r21, r22));
  const rollDeg = toDegrees(Math.atan2(r10, r00));
  return { pitchDeg, yawDeg, rollDeg };
}

/** Derives a normalized gaze vector from MediaPipe eye-look blendshapes. */
export function gazeFromBlendshapes(blendshapes: BlendshapeScores): GazeDirection {
  const score = (name: BlendshapeName): number => clamp01(blendshapes[name] ?? 0);

  // Viewer/image coordinates: +x is viewer right (subject's left), +y is down.
  const x = clamp(
    (score("eyeLookOutLeft") +
      score("eyeLookInRight") -
      score("eyeLookInLeft") -
      score("eyeLookOutRight")) /
      2,
    -1,
    1,
  );
  const y = clamp(
    (score("eyeLookDownLeft") +
      score("eyeLookDownRight") -
      score("eyeLookUpLeft") -
      score("eyeLookUpRight")) /
      2,
    -1,
    1,
  );
  const onScreen = Math.abs(x) <= GAZE_ON_SCREEN_LIMIT && Math.abs(y) <= GAZE_ON_SCREEN_LIMIT;
  return { x, y, onScreen };
}

function eyeAspectRatio(
  landmarks: readonly FaceLandmark[],
  indices: readonly [number, number, number, number, number, number],
): number | undefined {
  const [cornerA, upperA, upperB, cornerB, lowerA, lowerB] = indices;
  const points = [
    landmarks[cornerA],
    landmarks[upperA],
    landmarks[upperB],
    landmarks[cornerB],
    landmarks[lowerA],
    landmarks[lowerB],
  ];
  for (const point of points) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return undefined;
  }
  const cornerDistance = distance(points[0]!, points[3]!);
  if (cornerDistance <= 1e-9) return undefined;
  const vertical = distance(points[1]!, points[5]!) + distance(points[2]!, points[4]!);
  return vertical / (2 * cornerDistance);
}

function earOpenness(ear: number): number {
  return clamp01((ear - EAR_CLOSED) / (EAR_OPEN - EAR_CLOSED));
}

/**
 * Derives eye openness in [0, 1] from blink blendshapes, preferring Eye Aspect Ratio (EAR)
 * when the 468+ face mesh landmarks are available.
 */
export function eyeOpennessFromBlendshapes(
  blendshapes: BlendshapeScores,
  landmarks?: readonly FaceLandmark[],
): number {
  const blinkAverage =
    (clamp01(blendshapes.eyeBlinkLeft ?? 0) + clamp01(blendshapes.eyeBlinkRight ?? 0)) / 2;
  const blinkOpenness = clamp01(1 - blinkAverage);

  if (landmarks && landmarks.length > RIGHT_EYE_LANDMARKS[3]) {
    const left = eyeAspectRatio(landmarks, LEFT_EYE_LANDMARKS);
    const right = eyeAspectRatio(landmarks, RIGHT_EYE_LANDMARKS);
    if (left !== undefined || right !== undefined) {
      const values = [left, right].filter((value): value is number => value !== undefined);
      const meanEar = values.reduce((sum, value) => sum + value, 0) / values.length;
      return earOpenness(meanEar);
    }
  }
  return blinkOpenness;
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

function averageVisibility(
  landmarks: readonly FaceLandmark[],
  indices: readonly number[],
): number | undefined {
  let sum = 0;
  let count = 0;
  for (const index of indices) {
    const value = landmarks[index]?.visibility;
    if (typeof value === "number" && Number.isFinite(value)) {
      sum += clamp01(value);
      count += 1;
    }
  }
  return count > 0 ? sum / count : undefined;
}

/**
 * Conservatively infers hand-to-face occlusion cues from landmark geometry, optional landmark
 * visibility, and a previous face box. Missing landmarks never fabricate a cue.
 */
export function handFaceCueFromLandmarks(
  landmarks: readonly FaceLandmark[] | undefined,
  prevFaceBox?: FaceBox,
  headPose?: HeadPose,
): HandFaceCue {
  if (!landmarks || landmarks.length < 20) return { ...EMPTY_HAND_FACE_CUE };
  const box = faceBoxFromLandmarks(landmarks);
  if (!box) return { ...EMPTY_HAND_FACE_CUE };
  const width = box.xMax - box.xMin;
  const height = box.yMax - box.yMin;
  if (!(width > 0) || !(height > 0)) return { ...EMPTY_HAND_FACE_CUE };

  let handNearFace = false;
  let handCoveringEyes = false;
  let handCoveringMouth = false;
  let confidence = 0;

  const eyeVisibility = averageVisibility(landmarks, EYE_VISIBILITY_LANDMARKS);
  if (eyeVisibility !== undefined && eyeVisibility < 0.35) {
    handCoveringEyes = true;
    confidence = Math.max(confidence, clamp01(0.55 + (0.35 - eyeVisibility) * 0.6));
  }
  const mouthVisibility = averageVisibility(landmarks, MOUTH_VISIBILITY_LANDMARKS);
  if (mouthVisibility !== undefined && mouthVisibility < 0.35) {
    handCoveringMouth = true;
    confidence = Math.max(confidence, clamp01(0.55 + (0.35 - mouthVisibility) * 0.6));
  }
  if (handCoveringEyes || handCoveringMouth) handNearFace = true;

  if (prevFaceBox) {
    const prevWidth = prevFaceBox.xMax - prevFaceBox.xMin;
    const prevHeight = prevFaceBox.yMax - prevFaceBox.yMin;
    if (prevWidth > 0 && prevHeight > 0) {
      const linearRatio = Math.min(width / prevWidth, height / prevHeight);
      if (linearRatio < FACE_SHRINK_OCCLUSION_RATIO) {
        const shrink = FACE_SHRINK_OCCLUSION_RATIO - linearRatio;
        handNearFace = true;
        confidence = Math.max(confidence, clamp01(shrink / 0.35));
      }
    }
  }

  if (handNearFace) {
    const gap = (first: number, second: number): number | undefined => {
      const a = landmarks[first];
      const b = landmarks[second];
      return a && b ? distance(a, b) : undefined;
    };
    const gaps = [gap(159, 145), gap(386, 374)].filter(
      (value): value is number => value !== undefined,
    );
    if (gaps.length > 0) {
      const meanGap = gaps.reduce((sum, value) => sum + value, 0) / gaps.length / height;
      if (meanGap < 0.02) {
        handCoveringEyes = true;
        confidence = Math.max(confidence, 0.55);
      }
    }
    const mouthGap = gap(13, 14);
    if (mouthGap !== undefined && mouthGap / height < 0.02) {
      handCoveringMouth = true;
      confidence = Math.max(confidence, 0.5);
    }
  }

  let headInHands = false;
  if (headPose && headPose.pitchDeg >= 20 && (handNearFace || handCoveringEyes)) {
    headInHands = true;
    confidence = Math.max(confidence, clamp01(0.55 + ((headPose.pitchDeg - 20) / 50) * 0.3));
  }

  return {
    handNearFace,
    handCoveringEyes,
    handCoveringMouth,
    headInHands,
    confidence: clamp01(confidence),
  };
}

export function createVisualAffectExtractor(
  options: VisualAffectExtractorOptions,
): VisualAffectExtractor {
  const { backend } = options;
  const maxFaces = Math.max(1, options.maxFaces ?? 3);
  const defaultConfidence = clamp01(options.defaultConfidence ?? 0.9);
  let lastTimestamp = -Infinity;
  let prevPrimaryBox: FaceBox | undefined;

  return {
    extract(input: VisualFrameInput): VisualFrameAnalysis {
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

        const matrix = matrixToArray(raw.facialTransformationMatrixes?.[i]);
        const blendshapes = extractBlendshapes(raw.faceBlendshapes?.[i]?.categories ?? []);
        const headPose = matrix
          ? headPoseFromMatrix(matrix)
          : { pitchDeg: 0, yawDeg: 0, rollDeg: 0 };
        const handFace = handFaceCueFromLandmarks(landmarks, prevPrimaryBox, headPose);
        const confidence = clamp01(finiteOr(raw.faceConfidences?.[i], defaultConfidence));

        faces.push({
          index: faces.length,
          confidence,
          landmarks,
          faceBox,
          blendshapes,
          headPose,
          gaze: gazeFromBlendshapes(blendshapes),
          eyeOpenness: eyeOpennessFromBlendshapes(blendshapes, landmarks),
          handFace,
          ...(matrix ? { matrix } : {}),
        });
      }

      faces.sort((left, right) => boxArea(right.faceBox) - boxArea(left.faceBox));
      for (let index = 0; index < faces.length; index += 1) faces[index]!.index = index;

      const primary = faces[0];
      prevPrimaryBox = primary ? primary.faceBox : undefined;
      const confidence = faces.reduce((max, face) => Math.max(max, face.confidence), 0);

      return {
        atMs: input.atMs,
        faces,
        facePresent: faces.length > 0,
        confidence,
        handFace: primary ? primary.handFace : { ...EMPTY_HAND_FACE_CUE },
      };
    },

    close() {
      backend.close?.();
    },
  };
}

/**
 * Converts a raw analysis and owner-gate verdict into a `VisualSample`.
 * Facial features are populated only when the gate status is `matched` or `disabled`.
 */
export function visualSampleForGate(
  analysis: VisualFrameAnalysis,
  ownerGate: OwnerGateResult,
): VisualSample {
  const allowed = ownerGate.status === "matched" || ownerGate.status === "disabled";
  if (!allowed) {
    return {
      atMs: analysis.atMs,
      ownerGate,
      facePresent: false,
      confidence: 0,
    };
  }

  const faceIndex = ownerGate.status === "matched" ? ownerGate.ownerFaceIndex : 0;
  const face = faceIndex !== undefined ? analysis.faces[faceIndex] : undefined;
  if (!face) {
    return {
      atMs: analysis.atMs,
      ownerGate,
      facePresent: false,
      confidence: 0,
    };
  }

  return {
    atMs: analysis.atMs,
    ownerGate,
    facePresent: true,
    confidence: face.confidence,
    blendshapes: face.blendshapes,
    headPose: face.headPose,
    gaze: face.gaze,
    handFace: face.handFace,
    eyeOpenness: face.eyeOpenness,
  };
}

interface MediaPipeFaceLandmarkerInstance {
  detectForVideo(
    source: unknown,
    timestampMs: number,
  ): {
    faceLandmarks?: FaceLandmark[][];
    faceBlendshapes?: { categories?: BlendshapeCategory[] }[];
    facialTransformationMatrixes?: (FaceTransformMatrix | number[])[];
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
 * Runtime factory for MediaPipe Face Landmarker in VIDEO mode. Uses bundled `@mediapipe/tasks-vision`
 * and local `overseer-mediapipe://wasm` assets (zero remote CDN fetch), falling back from GPU
 * to CPU delegate automatically when `delegate` is not explicitly pinned.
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
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true,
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
        faceBlendshapes: result.faceBlendshapes,
        facialTransformationMatrixes: result.facialTransformationMatrixes,
      };
    },
    close() {
      landmarker.close?.();
    },
  };
}
