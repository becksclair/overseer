/**
 * Local opt-in owner-only face gate for multi-person owner-identity hinting.
 *
 * Faces are aligned to a 112x112 similarity crop, embedded locally (ONNX ArcFace/SFace-style model
 * or an injected embedder), and compared by cosine similarity against the locally stored owner
 * embedding. Embeddings are re-verified at ~2 Hz while in-between frames track the matched face by
 * bounding-box IoU. Embedding vectors are never logged.
 */
import type { OwnerEmbedding, OwnerGateResult, SceneMs } from "@overseer/camera-vision";
import type { FaceBox, FaceLandmark } from "./face-detection.ts";

export const DEFAULT_OWNER_MATCH_THRESHOLD = 0.42;

export interface Point2 {
  x: number;
  y: number;
}

export interface FaceKeypoints {
  /** Eye on the viewer's left of the image (subject's right eye). */
  leftEye: Point2;
  /** Eye on the viewer's right of the image (subject's left eye). */
  rightEye: Point2;
  noseTip: Point2;
  mouthLeft: Point2;
  mouthRight: Point2;
}

export interface Affine2D {
  a: number;
  b: number;
  tx: number;
  c: number;
  d: number;
  ty: number;
}

export type FaceCropLayout = "NHWC" | "NCHW";
export type FaceCropNormalization = "minusOneToOne" | "zeroToOne" | "raw";

export interface WarpFaceCropOptions {
  layout?: FaceCropLayout;
  normalize?: FaceCropNormalization;
  /** Optional reusable destination buffer of length 112 * 112 * 3. */
  out?: Float32Array;
}

export const FACE_CROP_SIZE = 112;
export const FACE_CROP_PIXELS = FACE_CROP_SIZE * FACE_CROP_SIZE;
export const OWNER_EMBEDDING_VERSION = 1 as const;

/** Standard ArcFace/SFace 112x112 five-point template (image-left eye first). */
export const ARCFACE_112_TEMPLATE: readonly [Point2, Point2, Point2, Point2, Point2] = [
  { x: 38.2946, y: 51.6963 },
  { x: 73.5318, y: 51.5014 },
  { x: 56.0252, y: 71.7366 },
  { x: 41.5493, y: 92.3655 },
  { x: 70.7299, y: 92.2041 },
];

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

export function l2Normalize(vec: ArrayLike<number>): number[] {
  let sumSquares = 0;
  for (let index = 0; index < vec.length; index += 1) {
    const value = vec[index] ?? 0;
    if (Number.isFinite(value)) sumSquares += value * value;
  }
  const norm = Math.sqrt(sumSquares);
  const result = Array.from({ length: vec.length }, () => 0);
  if (!(norm > 0)) {
    for (let index = 0; index < vec.length; index += 1) result[index] = 0;
    return result;
  }
  for (let index = 0; index < vec.length; index += 1) {
    const value = vec[index] ?? 0;
    result[index] = Number.isFinite(value) ? value / norm : 0;
  }
  return result;
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index] ?? 0;
    const right = b[index] ?? 0;
    if (!Number.isFinite(left) || !Number.isFinite(right)) return 0;
    dot += left * right;
    normA += left * left;
    normB += right * right;
  }
  if (!(normA > 0) || !(normB > 0)) return 0;
  return clamp(dot / Math.sqrt(normA * normB), -1, 1);
}

function pointFromLandmark(
  landmarks: readonly FaceLandmark[],
  index: number,
  width: number,
  height: number,
): Point2 | undefined {
  const landmark = landmarks[index];
  if (!landmark || !Number.isFinite(landmark.x) || !Number.isFinite(landmark.y)) return undefined;
  return { x: landmark.x * width, y: landmark.y * height };
}

function midpoint(a: Point2 | undefined, b: Point2 | undefined): Point2 | undefined {
  if (!a || !b) return a ?? b;
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/**
 * Extracts the five alignment keypoints in pixel coordinates from MediaPipe 478 landmarks.
 * Iris centers (468, 473) are preferred for eye centers with eye-corner midpoints as fallback.
 */
export function extract5KeypointsFromFaceLandmarks(
  landmarks478: readonly FaceLandmark[],
  width = 1,
  height = 1,
): FaceKeypoints {
  const leftEye =
    pointFromLandmark(landmarks478, 468, width, height) ??
    midpoint(
      pointFromLandmark(landmarks478, 33, width, height),
      pointFromLandmark(landmarks478, 133, width, height),
    );
  const rightEye =
    pointFromLandmark(landmarks478, 473, width, height) ??
    midpoint(
      pointFromLandmark(landmarks478, 362, width, height),
      pointFromLandmark(landmarks478, 263, width, height),
    );
  const noseTip =
    pointFromLandmark(landmarks478, 1, width, height) ??
    pointFromLandmark(landmarks478, 4, width, height);
  const mouthLeft = pointFromLandmark(landmarks478, 61, width, height);
  const mouthRight = pointFromLandmark(landmarks478, 291, width, height);

  if (!leftEye || !rightEye || !noseTip || !mouthLeft || !mouthRight) {
    throw new Error("Face landmarks do not contain the five alignment keypoints");
  }
  return { leftEye, rightEye, noseTip, mouthLeft, mouthRight };
}

function isFaceKeypoints(keypoints: FaceKeypoints | readonly Point2[]): keypoints is FaceKeypoints {
  return !Array.isArray(keypoints) && typeof (keypoints as FaceKeypoints).leftEye === "object";
}

function orderedKeypoints(keypoints: FaceKeypoints | readonly Point2[]): readonly Point2[] {
  if (!isFaceKeypoints(keypoints)) return keypoints;
  return [
    keypoints.leftEye,
    keypoints.rightEye,
    keypoints.noseTip,
    keypoints.mouthLeft,
    keypoints.mouthRight,
  ];
}

/** Least-squares 2D similarity transform aligning source keypoints to the 112x112 template. */
export function computeSimilarityTransform112(
  keypoints: FaceKeypoints | readonly Point2[],
): Affine2D {
  const points = orderedKeypoints(keypoints);
  const count = Math.min(points.length, ARCFACE_112_TEMPLATE.length);
  if (count < 2) throw new Error("At least two keypoints are required for alignment");

  let sourceMeanX = 0;
  let sourceMeanY = 0;
  let targetMeanX = 0;
  let targetMeanY = 0;
  for (let index = 0; index < count; index += 1) {
    const source = points[index]!;
    const target = ARCFACE_112_TEMPLATE[index]!;
    if (
      !Number.isFinite(source.x) ||
      !Number.isFinite(source.y) ||
      !Number.isFinite(target.x) ||
      !Number.isFinite(target.y)
    ) {
      throw new Error("Face keypoints must be finite");
    }
    sourceMeanX += source.x;
    sourceMeanY += source.y;
    targetMeanX += target.x;
    targetMeanY += target.y;
  }
  sourceMeanX /= count;
  sourceMeanY /= count;
  targetMeanX /= count;
  targetMeanY /= count;

  let denominator = 0;
  let uNumerator = 0;
  let vNumerator = 0;
  for (let index = 0; index < count; index += 1) {
    const source = points[index]!;
    const target = ARCFACE_112_TEMPLATE[index]!;
    const px = source.x - sourceMeanX;
    const py = source.y - sourceMeanY;
    const qx = target.x - targetMeanX;
    const qy = target.y - targetMeanY;
    denominator += px * px + py * py;
    uNumerator += px * qx + py * qy;
    vNumerator += px * qy - py * qx;
  }
  if (!(denominator > 1e-9)) throw new Error("Degenerate face keypoints");

  // q = [[u, -v], [v, u]] p + t
  const u = uNumerator / denominator;
  const v = vNumerator / denominator;
  return {
    a: u,
    b: -v,
    c: v,
    d: u,
    tx: targetMeanX - (u * sourceMeanX - v * sourceMeanY),
    ty: targetMeanY - (v * sourceMeanX + u * sourceMeanY),
  };
}

export function applyAffine(matrix: Affine2D, x: number, y: number): Point2 {
  return {
    x: matrix.a * x + matrix.b * y + matrix.tx,
    y: matrix.c * x + matrix.d * y + matrix.ty,
  };
}

export function invertAffine(matrix: Affine2D): Affine2D {
  const determinant = matrix.a * matrix.d - matrix.b * matrix.c;
  if (Math.abs(determinant) < 1e-12) throw new Error("Affine matrix is not invertible");
  return {
    a: matrix.d / determinant,
    b: -matrix.b / determinant,
    tx: (matrix.b * matrix.ty - matrix.d * matrix.tx) / determinant,
    c: -matrix.c / determinant,
    d: matrix.a / determinant,
    ty: (matrix.c * matrix.tx - matrix.a * matrix.ty) / determinant,
  };
}

/**
 * Bilinear-warped 112x112 RGB face crop from RGBA pixels. Defaults to a normalized NCHW float
 * tensor (`(pixel - 127.5) / 127.5`) ready for an ONNX face embedder. Reuses `options.out` when
 * provided.
 */
export function warpFaceCrop112(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  matrix: Affine2D,
  options: WarpFaceCropOptions = {},
): Float32Array {
  const layout = options.layout ?? "NCHW";
  const normalization = options.normalize ?? "minusOneToOne";
  const out = options.out ?? new Float32Array(FACE_CROP_PIXELS * 3);
  if (out.length !== FACE_CROP_PIXELS * 3) {
    throw new Error(`Face crop output buffer must have length ${FACE_CROP_PIXELS * 3}`);
  }
  if (!(width > 0) || !(height > 0)) throw new Error("Frame dimensions must be positive");
  if (rgba.length < width * height * 4) throw new Error("RGBA buffer is smaller than frame size");

  const inverse = invertAffine(matrix);
  const sample = (x: number, y: number, channel: number): number => {
    if (x < 0 || y < 0 || x >= width || y >= height) return 0;
    return rgba[(y * width + x) * 4 + channel] ?? 0;
  };

  for (let dy = 0; dy < FACE_CROP_SIZE; dy += 1) {
    for (let dx = 0; dx < FACE_CROP_SIZE; dx += 1) {
      const sx = inverse.a * dx + inverse.b * dy + inverse.tx;
      const sy = inverse.c * dx + inverse.d * dy + inverse.ty;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w01 = fx * (1 - fy);
      const w10 = (1 - fx) * fy;
      const w11 = fx * fy;
      const pixelOffset = dy * FACE_CROP_SIZE + dx;

      for (let channel = 0; channel < 3; channel += 1) {
        const value =
          w00 * sample(x0, y0, channel) +
          w01 * sample(x0 + 1, y0, channel) +
          w10 * sample(x0, y0 + 1, channel) +
          w11 * sample(x0 + 1, y0 + 1, channel);
        const normalized =
          normalization === "raw"
            ? value
            : normalization === "zeroToOne"
              ? value / 255
              : (value - 127.5) / 127.5;
        const destination =
          layout === "NCHW" ? channel * FACE_CROP_PIXELS + pixelOffset : pixelOffset * 3 + channel;
        out[destination] = normalized;
      }
    }
  }
  return out;
}

export function boundingBoxIou(a: FaceBox, b: FaceBox): number {
  const xMin = Math.max(a.xMin, b.xMin);
  const yMin = Math.max(a.yMin, b.yMin);
  const xMax = Math.min(a.xMax, b.xMax);
  const yMax = Math.min(a.yMax, b.yMax);
  const intersectionWidth = Math.max(0, xMax - xMin);
  const intersectionHeight = Math.max(0, yMax - yMin);
  const intersection = intersectionWidth * intersectionHeight;
  if (intersection <= 0) return 0;
  const areaA = Math.max(0, a.xMax - a.xMin) * Math.max(0, a.yMax - a.yMin);
  const areaB = Math.max(0, b.xMax - b.xMin) * Math.max(0, b.yMax - b.yMin);
  const union = areaA + areaB - intersection;
  return union > 0 ? intersection / union : 0;
}

export interface FaceEmbedder {
  readonly model?: string;
  /** Input pixel normalization expected by this model (SFace uses `"raw"` 0..255 RGB). */
  readonly normalize?: FaceCropNormalization;
  embed(tensor: Float32Array): Promise<readonly number[]> | readonly number[];
  close?(): Promise<void> | void;
}

export interface OwnerFaceGateOptions {
  embedder?: FaceEmbedder;
  embedding?: OwnerEmbedding | null;
  enabled?: boolean;
  threshold?: number;
  margin?: number;
  reverifyIntervalMs?: number;
  trackingIouThreshold?: number;
  stickySlack?: number;
  occlusionGraceMs?: number;
}

export interface OwnerGateFace {
  landmarks: readonly FaceLandmark[];
  faceBox: FaceBox;
  confidence?: number;
}

export interface OwnerGateFrame {
  atMs: SceneMs;
  faces: readonly OwnerGateFace[];
  width: number;
  height: number;
  rgba?: Uint8ClampedArray | Uint8Array;
}

export interface OwnerFaceGate {
  evaluate(frame: OwnerGateFrame): OwnerGateResult;
  whenIdle(): Promise<void>;
  needsPixels(atMs: number): boolean;
  setEmbedding(embedding: OwnerEmbedding | null): void;
  setEnabled(enabled: boolean): void;
  reset(): void;
  isEnabled(): boolean;
  currentEmbedding(): OwnerEmbedding | null;
}

function validateEmbeddingVector(
  embedding: OwnerEmbedding | null | undefined,
): OwnerEmbedding | null {
  if (!embedding) return null;
  if (embedding.version !== OWNER_EMBEDDING_VERSION) return null;
  if (!Array.isArray(embedding.vector) && !ArrayBuffer.isView(embedding.vector)) return null;
  if (embedding.vector.length !== embedding.dims || embedding.dims <= 0) return null;
  let norm = 0;
  for (let index = 0; index < embedding.vector.length; index += 1) {
    const value = embedding.vector[index];
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    norm += value * value;
  }
  if (!(norm > 0)) return null;
  return { ...embedding, vector: l2Normalize(embedding.vector) };
}

function isUsableFace(face: OwnerGateFace): boolean {
  return face.landmarks.length >= 292;
}

function isThenable<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export function createOwnerFaceGate(options: OwnerFaceGateOptions = {}): OwnerFaceGate {
  const embedder = options.embedder;
  const threshold = options.threshold ?? DEFAULT_OWNER_MATCH_THRESHOLD;
  const margin = options.margin ?? 0.05;
  const reverifyIntervalMs = Math.max(0, options.reverifyIntervalMs ?? 500);
  const trackingIouThreshold = clamp01(options.trackingIouThreshold ?? 0.45);
  const stickySlack = Math.max(0, options.stickySlack ?? 0.03);
  const occlusionGraceMs = Math.max(0, options.occlusionGraceMs ?? 1_000);
  const maxVerifyAgeMs = Math.max(reverifyIntervalMs * 2, reverifyIntervalMs + occlusionGraceMs);

  let enabled = options.enabled ?? true;
  let embedding = validateEmbeddingVector(options.embedding ?? null);
  let lastVerifyAtMs: number | undefined;
  let lastAppliedVerifyToken: number | undefined;
  let verification:
    | { token: number; atMs: SceneMs; boxes: FaceBox[]; similarities: number[] }
    | undefined;
  let pending: { token: number; boxes: FaceBox[]; promise: Promise<void> } | undefined;
  let tokenSeq = 0;
  let generation = 0;
  let matchedTrack:
    | { box: FaceBox; similarity: number; lastMatchedAtMs: SceneMs; verifiedAtMs: SceneMs }
    | undefined;

  const resetTransient = () => {
    generation += 1;
    lastVerifyAtMs = undefined;
    lastAppliedVerifyToken = undefined;
    verification = undefined;
    pending = undefined;
    matchedTrack = undefined;
  };

  const similarityFor = (vector: readonly number[] | ArrayLike<number>): number => {
    if (!embedding) return -1;
    if (!vector || vector.length !== embedding.vector.length) return -1;
    let norm = 0;
    for (let index = 0; index < vector.length; index += 1) {
      const value = vector[index];
      if (typeof value !== "number" || !Number.isFinite(value)) return -1;
      norm += value * value;
    }
    if (!(norm > 0)) return -1;
    return cosineSimilarity(l2Normalize(vector), embedding.vector);
  };

  const startVerification = (frame: OwnerGateFrame, usableIndices: readonly number[]): void => {
    if (!embedder || !embedding || !frame.rgba) return;
    const token = ++tokenSeq;
    const boxes = usableIndices.map((index) => frame.faces[index]!.faceBox);
    const currentGeneration = generation;
    let results: Array<readonly number[] | Promise<readonly number[]>>;
    try {
      results = usableIndices.map((faceIndex) => {
        const face = frame.faces[faceIndex]!;
        const keypoints = extract5KeypointsFromFaceLandmarks(
          face.landmarks,
          frame.width,
          frame.height,
        );
        const matrix = computeSimilarityTransform112(keypoints);
        const tensor = warpFaceCrop112(frame.rgba!, frame.width, frame.height, matrix, {
          layout: "NCHW",
          normalize: embedder.normalize ?? "minusOneToOne",
        });
        return embedder.embed(tensor);
      });
    } catch {
      return;
    }

    lastVerifyAtMs = frame.atMs;
    if (results.every((result) => !isThenable(result))) {
      const similarities = results.map((result) => similarityFor(result as readonly number[]));
      pending = undefined;
      if (similarities.some((value) => Number.isFinite(value) && value > -1)) {
        verification = { token, atMs: frame.atMs, boxes, similarities };
      } else {
        lastVerifyAtMs = undefined;
      }
      return;
    }

    const promise = Promise.all(results.map((result) => Promise.resolve(result)))
      .then((vectors) => vectors.map((vector) => similarityFor(vector)))
      .then(
        (similarities) => {
          if (currentGeneration !== generation || pending?.token !== token) return;
          pending = undefined;
          if (similarities.some((value) => Number.isFinite(value) && value > -1)) {
            verification = { token, atMs: frame.atMs, boxes, similarities };
          } else {
            lastVerifyAtMs = undefined;
          }
        },
        () => {
          if (currentGeneration !== generation || pending?.token !== token) return;
          pending = undefined;
          lastVerifyAtMs = undefined;
        },
      );
    pending = { token, boxes, promise };
  };

  const findTrackedFace = (
    faces: readonly OwnerGateFace[],
    usableIndices: readonly number[],
    box: FaceBox,
  ): { index: number; iou: number } | undefined => {
    let best: { index: number; iou: number } | undefined;
    for (const index of usableIndices) {
      const iou = boundingBoxIou(box, faces[index]!.faceBox);
      if (iou >= trackingIouThreshold && (!best || iou > best.iou)) {
        best = { index, iou };
      }
    }
    return best;
  };

  return {
    evaluate(frame: OwnerGateFrame): OwnerGateResult {
      const faceCount = frame.faces.length;
      if (!enabled) return { status: "disabled", faceCount };
      if (!embedding || !embedder) return { status: "unenrolled", faceCount };

      if (faceCount === 0) {
        if (
          matchedTrack &&
          frame.atMs - matchedTrack.lastMatchedAtMs <= occlusionGraceMs &&
          frame.atMs - matchedTrack.verifiedAtMs <= maxVerifyAgeMs &&
          frame.atMs >= matchedTrack.verifiedAtMs
        ) {
          return { status: "occluded", faceCount };
        }
        matchedTrack = undefined;
        verification = undefined;
        lastAppliedVerifyToken = undefined;
        if (pending) {
          generation += 1;
          pending = undefined;
        }
        lastVerifyAtMs = undefined;
        return { status: "no_face", faceCount };
      }

      if (
        verification &&
        (frame.atMs - verification.atMs > maxVerifyAgeMs || frame.atMs < verification.atMs)
      ) {
        verification = undefined;
        lastAppliedVerifyToken = undefined;
      }
      if (
        matchedTrack &&
        (frame.atMs - matchedTrack.verifiedAtMs > maxVerifyAgeMs ||
          frame.atMs < matchedTrack.verifiedAtMs)
      ) {
        matchedTrack = undefined;
      }

      const usableIndices: number[] = [];
      for (let index = 0; index < frame.faces.length; index += 1) {
        if (isUsableFace(frame.faces[index]!)) usableIndices.push(index);
      }
      if (usableIndices.length === 0) return { status: "occluded", faceCount };

      const due =
        !pending &&
        (lastVerifyAtMs === undefined || frame.atMs - lastVerifyAtMs >= reverifyIntervalMs);
      if (due && frame.rgba && frame.width > 0 && frame.height > 0) {
        startVerification(frame, usableIndices);
      }

      // Map the most recent verification result onto the current frame by IoU.
      const bestByFace = new Map<number, number>();
      if (verification) {
        for (let entry = 0; entry < verification.boxes.length; entry += 1) {
          const similarity = verification.similarities[entry];
          if (similarity === undefined || !Number.isFinite(similarity)) continue;
          const box = verification.boxes[entry]!;
          const matched = findTrackedFace(frame.faces, usableIndices, box);
          if (!matched) continue;
          const existing = bestByFace.get(matched.index);
          if (existing === undefined || similarity > existing) {
            bestByFace.set(matched.index, similarity);
          }
        }
      }

      const candidates = Array.from(bestByFace.entries())
        .map(([faceIndex, similarity]) => ({ faceIndex, similarity }))
        .toSorted((left, right) => right.similarity - left.similarity);
      const top = candidates[0];
      const second = candidates[1];
      const bestSimilarity = top?.similarity;

      const trackedNow = matchedTrack
        ? findTrackedFace(frame.faces, usableIndices, matchedTrack.box)
        : undefined;

      let accepted: { faceIndex: number; similarity: number } | undefined;
      if (top && top.similarity >= threshold) {
        const marginOk = !second || top.similarity - second.similarity >= margin;
        const stickySame =
          matchedTrack !== undefined &&
          matchedTrack.similarity >= threshold &&
          trackedNow?.index === top.faceIndex;
        if (marginOk || stickySame) accepted = top;
      }

      const freshVerification =
        verification !== undefined && verification.token !== lastAppliedVerifyToken;
      if (freshVerification && verification) {
        lastAppliedVerifyToken = verification.token;
      }

      if (!accepted && matchedTrack && matchedTrack.similarity >= threshold && trackedNow) {
        const trackedSimilarity = bestByFace.get(trackedNow.index);
        const rejectedByVerification =
          freshVerification && (trackedSimilarity === undefined || trackedSimilarity < threshold);
        if (!rejectedByVerification) {
          accepted = { faceIndex: trackedNow.index, similarity: matchedTrack.similarity };
        }
      }

      if (accepted) {
        const box = frame.faces[accepted.faceIndex]!.faceBox;
        matchedTrack = {
          box,
          similarity: accepted.similarity,
          lastMatchedAtMs: frame.atMs,
          verifiedAtMs: verification?.atMs ?? matchedTrack?.verifiedAtMs ?? frame.atMs,
        };
        return {
          status: "matched",
          similarity: accepted.similarity,
          faceCount,
          ownerFaceIndex: accepted.faceIndex,
        };
      }

      if (freshVerification) {
        matchedTrack = undefined;
      } else if (matchedTrack && frame.atMs - matchedTrack.lastMatchedAtMs <= occlusionGraceMs) {
        const stillClose = matchedTrack.similarity >= threshold - stickySlack;
        if (stillClose) {
          return {
            status: "occluded",
            ...(bestSimilarity !== undefined ? { similarity: bestSimilarity } : {}),
            faceCount,
          };
        }
      }

      if (matchedTrack && frame.atMs - matchedTrack.lastMatchedAtMs > occlusionGraceMs) {
        matchedTrack = undefined;
        verification = undefined;
        lastAppliedVerifyToken = undefined;
      }

      return {
        status: "non_owner",
        ...(bestSimilarity !== undefined ? { similarity: bestSimilarity } : {}),
        faceCount,
      };
    },

    whenIdle(): Promise<void> {
      return pending?.promise ?? Promise.resolve();
    },

    needsPixels(atMs: SceneMs): boolean {
      if (!enabled || !embedding || !embedder) return false;
      if (pending) return false;
      if (lastVerifyAtMs === undefined) return true;
      return atMs - lastVerifyAtMs >= reverifyIntervalMs;
    },

    setEmbedding(next: OwnerEmbedding | null): void {
      embedding = validateEmbeddingVector(next);
      resetTransient();
    },

    setEnabled(next: boolean): void {
      if (enabled === next) return;
      enabled = next;
      resetTransient();
    },

    reset(): void {
      resetTransient();
    },

    isEnabled(): boolean {
      return enabled;
    },

    currentEmbedding(): OwnerEmbedding | null {
      return embedding;
    },
  };
}

export interface OwnerEnrollerOptions {
  minSamples?: number;
  /** Maximum allowed cosine distance (1 - similarity) of a sample from the running mean. */
  maxConsistencySpread?: number;
  model?: string;
  dims?: number;
  now?: () => Date;
}

export type OwnerEnrollRejectedReason = "degenerate" | "dimension-mismatch" | "inconsistent";

export interface OwnerEnrollSampleResult {
  accepted: boolean;
  count: number;
  reason?: OwnerEnrollRejectedReason;
  spread?: number;
}

export interface OwnerEnrollerProgress {
  count: number;
  required: number;
  ready: boolean;
}

export interface OwnerEnroller {
  addSample(embedding: readonly number[]): OwnerEnrollSampleResult;
  build(): OwnerEmbedding | null;
  reset(): void;
  progress(): OwnerEnrollerProgress;
}

export function createOwnerEnroller(options: OwnerEnrollerOptions = {}): OwnerEnroller {
  const minSamples = Math.max(1, Math.floor(options.minSamples ?? 5));
  const maxConsistencySpread = Math.max(0, options.maxConsistencySpread ?? 0.25);
  const model = options.model ?? "onnx-face-embedding";
  const expectedDims = options.dims;
  const now = options.now ?? (() => new Date());

  let samples: number[][] = [];
  let mean: number[] | undefined;
  let dims: number | undefined = expectedDims;

  return {
    addSample(raw: readonly number[]): OwnerEnrollSampleResult {
      if (!raw || raw.length === 0) {
        return { accepted: false, count: samples.length, reason: "degenerate" };
      }
      for (let index = 0; index < raw.length; index += 1) {
        const value = raw[index];
        if (typeof value !== "number" || !Number.isFinite(value)) {
          return { accepted: false, count: samples.length, reason: "degenerate" };
        }
      }
      let norm = 0;
      for (let index = 0; index < raw.length; index += 1) norm += raw[index]! * raw[index]!;
      if (!(norm > 0)) {
        return { accepted: false, count: samples.length, reason: "degenerate" };
      }
      if (dims === undefined) dims = raw.length;
      if (raw.length !== dims) {
        return { accepted: false, count: samples.length, reason: "dimension-mismatch" };
      }
      const normalized = l2Normalize(raw);
      if (mean) {
        const spread = 1 - cosineSimilarity(normalized, mean);
        if (spread > maxConsistencySpread) {
          return { accepted: false, count: samples.length, reason: "inconsistent", spread };
        }
      }
      samples.push(normalized);
      const sum = Array.from({ length: dims }, () => 0);
      for (const sample of samples) {
        for (let index = 0; index < dims; index += 1) sum[index]! += sample[index]!;
      }
      mean = l2Normalize(sum);
      return { accepted: true, count: samples.length };
    },

    build(): OwnerEmbedding | null {
      if (!mean || dims === undefined || samples.length < minSamples) return null;
      const vector = l2Normalize(mean);
      let norm = 0;
      for (const value of vector) norm += value * value;
      if (!(norm > 0)) return null;
      return {
        version: OWNER_EMBEDDING_VERSION,
        model,
        dims,
        vector: Object.freeze(vector),
        enrolledAt: now().toISOString(),
      };
    },

    reset(): void {
      samples = [];
      mean = undefined;
      dims = expectedDims;
    },

    progress(): OwnerEnrollerProgress {
      return { count: samples.length, required: minSamples, ready: samples.length >= minSamples };
    },
  };
}

export interface OwnerEmbeddingFs {
  mkdir(path: string, options: { recursive: boolean; mode?: number }): Promise<unknown>;
  writeFile(
    path: string,
    data: string,
    options: { encoding: "utf8"; mode: number },
  ): Promise<unknown>;
  rename(oldPath: string, newPath: string): Promise<unknown>;
  readFile(path: string, options: { encoding: "utf8" }): Promise<string>;
  unlink(path: string): Promise<unknown>;
  chmod?(path: string, mode: number): Promise<unknown>;
}

async function nodeOwnerEmbeddingFs(): Promise<OwnerEmbeddingFs> {
  const fs = await import("node:fs/promises");
  return {
    mkdir: (path, options) => fs.mkdir(path, options),
    writeFile: (path, data, options) => fs.writeFile(path, data, options),
    rename: (oldPath, newPath) => fs.rename(oldPath, newPath),
    readFile: (path, options) => fs.readFile(path, options),
    unlink: (path) => fs.unlink(path),
    chmod: (path, mode) => fs.chmod(path, mode),
  };
}

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function directoryOf(path: string): string {
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (slash < 0) return ".";
  if (slash === 0) return path.slice(0, 1);
  return path.slice(0, slash);
}

export function validateOwnerEmbedding(value: unknown): OwnerEmbedding | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.version !== OWNER_EMBEDDING_VERSION) return null;
  if (typeof record.model !== "string" || record.model.length === 0) return null;
  if (typeof record.dims !== "number" || !Number.isInteger(record.dims) || record.dims <= 0) {
    return null;
  }
  if (typeof record.enrolledAt !== "string") return null;
  const rawVector = record.vector;
  if (!Array.isArray(rawVector) && !ArrayBuffer.isView(rawVector)) return null;
  const vectorLike = rawVector as ArrayLike<unknown>;
  if (vectorLike.length !== record.dims) return null;
  const vector = Array.from({ length: record.dims }, () => 0);
  let norm = 0;
  for (let index = 0; index < record.dims; index += 1) {
    const component = vectorLike[index];
    if (typeof component !== "number" || !Number.isFinite(component)) return null;
    vector[index] = component;
    norm += component * component;
  }
  if (!(norm > 0)) return null;
  return {
    version: OWNER_EMBEDDING_VERSION,
    model: record.model,
    dims: record.dims,
    vector: Object.freeze(l2Normalize(vector)),
    enrolledAt: record.enrolledAt,
  };
}

/** Atomically persists the owner embedding locally with 0600 permissions; never logs vectors. */
export async function saveOwnerEmbedding(
  path: string,
  embedding: OwnerEmbedding,
  options: { fs?: OwnerEmbeddingFs; pairedRevision?: string } = {},
): Promise<void> {
  const validated = validateOwnerEmbedding(embedding);
  if (!validated) throw new Error("Invalid owner embedding");
  const fs = options.fs ?? (await nodeOwnerEmbeddingFs());
  await fs.mkdir(directoryOf(path), { recursive: true, mode: 0o700 });
  const tempPath = `${path}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fs.writeFile(
      tempPath,
      JSON.stringify({ ...validated, pairedRevision: options.pairedRevision }),
      { encoding: "utf8", mode: 0o600 },
    );
    await fs.chmod?.(tempPath, 0o600);
    await fs.rename(tempPath, path);
    await fs.chmod?.(path, 0o600);
  } catch (error) {
    try {
      await fs.unlink(tempPath);
    } catch {
      // The temporary file may never have been created.
    }
    throw error;
  }
}

export async function loadOwnerEmbedding(
  path: string,
  options: { fs?: OwnerEmbeddingFs } = {},
): Promise<(OwnerEmbedding & { pairedRevision?: string }) | null> {
  const fs = options.fs ?? (await nodeOwnerEmbeddingFs());
  let text: string;
  try {
    text = await fs.readFile(path, { encoding: "utf8" });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const profile = validateOwnerEmbedding(parsed);
  return profile &&
    parsed &&
    typeof parsed === "object" &&
    "pairedRevision" in parsed &&
    typeof parsed.pairedRevision === "string"
    ? { ...profile, pairedRevision: parsed.pairedRevision }
    : profile;
}

export async function deleteOwnerEmbedding(
  path: string,
  options: { fs?: OwnerEmbeddingFs } = {},
): Promise<boolean> {
  const fs = options.fs ?? (await nodeOwnerEmbeddingFs());
  try {
    await fs.unlink(path);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

export interface OnnxTensorLike {
  data?: ArrayLike<number>;
}

export interface OnnxSessionLike {
  readonly inputNames?: readonly string[];
  readonly outputNames?: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, OnnxTensorLike | undefined>>;
  release?(): Promise<void> | void;
}

export interface OnnxRuntimeLike {
  env?: {
    wasm?: {
      wasmPaths?: string | Record<string, string>;
      numThreads?: number;
      proxy?: boolean;
    };
  };
  Tensor: new (type: "float32", data: Float32Array, dims: readonly number[]) => unknown;
  InferenceSession: {
    create(model: string | Uint8Array, options?: Record<string, unknown>): Promise<OnnxSessionLike>;
  };
}

export interface OnnxFaceEmbedderOptions {
  modelUrl?: string;
  modelBytes?: Uint8Array;
  modelName?: string;
  normalize?: FaceCropNormalization;
  wasmPaths?: string;
  inputName?: string;
  outputName?: string;
  executionProviders?: readonly string[];
  moduleLoader?: () => Promise<unknown>;
  session?: OnnxSessionLike;
  runtime?: OnnxRuntimeLike;
  sessionOptions?: Record<string, unknown>;
}

export interface OnnxFaceEmbedder extends FaceEmbedder {
  readonly model: string;
  readonly normalize: FaceCropNormalization;
  ready(): Promise<void>;
  close(): Promise<void>;
}

const DEFAULT_ONNX_WASM_PATH = "overseer-onnx://wasm/";

function defaultModelName(modelUrl: string | undefined): string {
  if (!modelUrl) return "onnx-face-embedding";
  const clean = modelUrl.split(/[?#]/)[0] ?? modelUrl;
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const name = slash >= 0 ? clean.slice(slash + 1) : clean;
  return name || "onnx-face-embedding";
}

function defaultNormalizationForModel(modelName: string): FaceCropNormalization {
  // OpenCV Zoo SFace bakes `(x - 127.5) / 128` inside the ONNX graph and expects raw 0..255 RGB.
  return modelName.toLowerCase().includes("sface") ? "raw" : "minusOneToOne";
}

function unwrapRuntimeModule(module: unknown): OnnxRuntimeLike {
  if (module && typeof module === "object" && "default" in module) {
    const candidate = module as { default?: unknown; InferenceSession?: unknown; Tensor?: unknown };
    if (!candidate.InferenceSession && !candidate.Tensor && candidate.default) {
      return candidate.default as OnnxRuntimeLike;
    }
  }
  return module as OnnxRuntimeLike;
}

/**
 * Lazy loader for an ONNX face embedding model via bundled `onnxruntime-web/wasm` and local
 * `overseer-onnx://wasm/` assets (zero remote CDN fetch).
 * The input tensor is the 112x112 NCHW crop produced by `warpFaceCrop112`.
 */
export function loadOnnxFaceEmbedder(options: OnnxFaceEmbedderOptions = {}): OnnxFaceEmbedder {
  const model = options.modelName ?? defaultModelName(options.modelUrl);
  const normalize = options.normalize ?? defaultNormalizationForModel(model);
  let runtime: OnnxRuntimeLike | undefined = options.runtime;
  let runtimePromise: Promise<OnnxRuntimeLike> | undefined;
  let session: OnnxSessionLike | undefined = options.session;
  let sessionPromise: Promise<OnnxSessionLike> | undefined;
  let opQueue: Promise<void> = Promise.resolve();
  let closePromise: Promise<void> | undefined;
  let closed = false;

  const enqueueOp = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = opQueue.then(fn, fn);
    opQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const loadRuntime = (): Promise<OnnxRuntimeLike> => {
    if (runtime) return Promise.resolve(runtime);
    if (runtimePromise) return runtimePromise;
    const pendingRuntime = Promise.resolve()
      .then(() => {
        const loader = options.moduleLoader ?? (() => import("onnxruntime-web/wasm"));
        return loader();
      })
      .then((module) => {
        const loaded = unwrapRuntimeModule(module);
        if (
          !loaded ||
          typeof loaded.Tensor !== "function" ||
          typeof loaded.InferenceSession?.create !== "function"
        ) {
          throw new Error("onnxruntime-web module is missing Tensor or InferenceSession");
        }
        if (loaded.env?.wasm) {
          loaded.env.wasm.wasmPaths = options.wasmPaths ?? DEFAULT_ONNX_WASM_PATH;
          loaded.env.wasm.numThreads = 1;
          loaded.env.wasm.proxy = false;
        }
        runtime = loaded;
        return loaded;
      })
      .catch((error) => {
        if (runtimePromise === pendingRuntime) runtimePromise = undefined;
        throw error;
      });
    runtimePromise = pendingRuntime;
    return pendingRuntime;
  };

  const ensureSession = async (): Promise<{
    runtime: OnnxRuntimeLike;
    session: OnnxSessionLike;
  }> => {
    const loadedRuntime = await loadRuntime();
    if (closed) throw new Error("Face embedder is closed");
    if (session) return { runtime: loadedRuntime, session };
    if (sessionPromise) {
      const resolved = await sessionPromise;
      if (closed) throw new Error("Face embedder is closed");
      return { runtime: loadedRuntime, session: resolved };
    }
    const modelSource = options.modelBytes ? new Uint8Array(options.modelBytes) : options.modelUrl;
    if (!modelSource) throw new Error("loadOnnxFaceEmbedder requires modelUrl or modelBytes");
    const sessionOptions: Record<string, unknown> = {
      logSeverityLevel: 3,
      ...(options.executionProviders
        ? { executionProviders: [...options.executionProviders] }
        : { executionProviders: ["wasm"] }),
      ...options.sessionOptions,
    };
    const pending = loadedRuntime.InferenceSession.create(modelSource, sessionOptions);
    sessionPromise = pending;
    try {
      const created = await pending;
      session = created;
      if (closed) throw new Error("Face embedder is closed");
      return { runtime: loadedRuntime, session: created };
    } catch (error) {
      if (sessionPromise === pending && !session) sessionPromise = undefined;
      throw error;
    }
  };

  return {
    model,
    normalize,
    embed(tensor: Float32Array): Promise<readonly number[]> {
      if (closed) return Promise.reject(new Error("Face embedder is closed"));
      return enqueueOp(async () => {
        if (closed) throw new Error("Face embedder is closed");
        const { runtime: ort, session: activeSession } = await ensureSession();
        if (closed) throw new Error("Face embedder is closed");
        const inputTensor = new ort.Tensor("float32", tensor, [
          1,
          3,
          FACE_CROP_SIZE,
          FACE_CROP_SIZE,
        ]);
        const resolvedInputName = options.inputName ?? activeSession.inputNames?.[0] ?? "input";
        const outputs = await activeSession.run({ [resolvedInputName]: inputTensor });
        const outputKey =
          options.outputName ??
          activeSession.outputNames?.[0] ??
          Object.keys(outputs).find((key) => outputs[key]?.data !== undefined);
        if (!outputKey) throw new Error("Face embedder returned no output tensor");
        const data = outputs[outputKey]?.data;
        if (!data || data.length === 0) throw new Error("Face embedder returned an empty output");
        const result = Array.from({ length: data.length }, () => 0);
        for (let index = 0; index < data.length; index += 1) {
          const value = data[index];
          if (typeof value !== "number" || !Number.isFinite(value)) {
            throw new Error("Face embedder output contains non-finite values");
          }
          result[index] = value;
        }
        return result;
      });
    },

    ready(): Promise<void> {
      if (closed) return Promise.reject(new Error("Face embedder is closed"));
      return enqueueOp(async () => {
        if (closed) throw new Error("Face embedder is closed");
        await ensureSession();
      });
    },

    close(): Promise<void> {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = enqueueOp(async () => {
        const active = session;
        session = undefined;
        sessionPromise = undefined;
        if (active?.release) await active.release();
      });
      return closePromise;
    },
  };
}
