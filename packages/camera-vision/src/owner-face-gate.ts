/**
 * Shared local owner-only face alignment, SFace/ArcFace embedding, and owner matching.
 *
 * All platforms (Desktop, Android, iOS) share this exact 112x112 5-keypoint ArcFace/SFace
 * template, cosine similarity math, `OwnerEmbedding` v1 validation, and `0.42` threshold contract.
 * Embeddings and aligned crops remain strictly in transient on-device memory and are never logged.
 */
import type { SceneMs } from "./contract.ts";
import type { OwnerEmbedding, OwnerFaceBox, OwnerGateResult } from "./owner-identity.ts";

export const DEFAULT_OWNER_MATCH_THRESHOLD = 0.42;
export const DEFAULT_OWNER_MATCH_MARGIN = 0.05;
export const DEFAULT_OWNER_REVERIFY_INTERVAL_MS = 500;
export const DEFAULT_OWNER_TRACKING_IOU_THRESHOLD = 0.45;
export const DEFAULT_OWNER_STICKY_SLACK = 0.03;
export const DEFAULT_OWNER_OCCLUSION_GRACE_MS = 1_000;

export const FACE_CROP_SIZE = 112;
export const FACE_CROP_PIXELS = FACE_CROP_SIZE * FACE_CROP_SIZE;
export const FACE_CROP_RGB_BYTES = FACE_CROP_PIXELS * 3;
export const OWNER_EMBEDDING_VERSION = 1 as const;
export const DEFAULT_SFACE_MODEL_NAME = "face_recognition_sface_2021dec.onnx";

export interface Point2 {
  x: number;
  y: number;
}

export interface FaceLandmark {
  x: number;
  y: number;
  z?: number;
  visibility?: number;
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

export interface PackAlignedRgb112Options {
  layout?: FaceCropLayout;
  normalize?: FaceCropNormalization;
  /** Optional reusable destination buffer of length 112 * 112 * 3. */
  out?: Float32Array;
}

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

function normalizeChannelValue(value: number, normalization: FaceCropNormalization): number {
  if (normalization === "raw") return value;
  if (normalization === "zeroToOne") return value / 255;
  return (value - 127.5) / 127.5;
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
  const out = options.out ?? new Float32Array(FACE_CROP_RGB_BYTES);
  if (out.length !== FACE_CROP_RGB_BYTES) {
    throw new Error(`Face crop output buffer must have length ${FACE_CROP_RGB_BYTES}`);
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
        const normalized = normalizeChannelValue(value, normalization);
        const destination =
          layout === "NCHW" ? channel * FACE_CROP_PIXELS + pixelOffset : pixelOffset * 3 + channel;
        out[destination] = normalized;
      }
    }
  }
  return out;
}

/**
 * Packs a native 112x112x3 interleaved RGB buffer (37,632 bytes) directly into an NCHW/NHWC
 * Float32Array matching `warpFaceCrop112` byte-for-byte. Defaults to SFace `"raw"` (0..255 RGB)
 * in `NCHW` `[1, 3, 112, 112]` layout.
 */
export function packAlignedRgb112ToTensor(
  rgb: Uint8Array | Uint8ClampedArray,
  options: PackAlignedRgb112Options = {},
): Float32Array {
  if (rgb.length !== FACE_CROP_RGB_BYTES) {
    throw new Error(`Aligned RGB crop must have length ${FACE_CROP_RGB_BYTES}`);
  }
  const layout = options.layout ?? "NCHW";
  const normalization = options.normalize ?? "raw";
  const out = options.out ?? new Float32Array(FACE_CROP_RGB_BYTES);
  if (out.length !== FACE_CROP_RGB_BYTES) {
    throw new Error(`Face crop output buffer must have length ${FACE_CROP_RGB_BYTES}`);
  }

  if (layout === "NCHW") {
    const gBase = FACE_CROP_PIXELS;
    const bBase = FACE_CROP_PIXELS * 2;
    for (let pixel = 0; pixel < FACE_CROP_PIXELS; pixel += 1) {
      const src = pixel * 3;
      out[pixel] = normalizeChannelValue(rgb[src]!, normalization);
      out[gBase + pixel] = normalizeChannelValue(rgb[src + 1]!, normalization);
      out[bBase + pixel] = normalizeChannelValue(rgb[src + 2]!, normalization);
    }
  } else {
    for (let index = 0; index < FACE_CROP_RGB_BYTES; index += 1) {
      out[index] = normalizeChannelValue(rgb[index]!, normalization);
    }
  }
  return out;
}

export function boundingBoxIou(a: OwnerFaceBox, b: OwnerFaceBox): number {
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
  /** Independent inference sessions available for desktop tensors. Native crop storage is serial. */
  readonly concurrency?: number;
  readonly model?: string;
  /** Input pixel normalization expected by this model (SFace uses `"raw"` 0..255 RGB). */
  readonly normalize?: FaceCropNormalization;
  embed(tensor: Float32Array): Promise<readonly number[]> | readonly number[];
  close?(): Promise<void> | void;
}

/**
 * Packs a native 112x112x3 RGB crop into an NCHW tensor matching the embedder's expected
 * normalization (defaulting to SFace `"raw"` 0..255 RGB) and embeds it.
 */
export function embedAlignedCrop112(
  embedder: FaceEmbedder,
  rgb: Uint8Array | Uint8ClampedArray,
  options: { normalize?: FaceCropNormalization; out?: Float32Array } = {},
): Promise<readonly number[]> | readonly number[] {
  const normalize =
    options.normalize ??
    embedder.normalize ??
    (embedder.model && !embedder.model.toLowerCase().includes("sface") ? "minusOneToOne" : "raw");
  const tensor = packAlignedRgb112ToTensor(rgb, {
    layout: "NCHW",
    normalize,
    ...(options.out ? { out: options.out } : {}),
  });
  return embedder.embed(tensor);
}

export interface AlignedOwnerTrack {
  box: OwnerFaceBox;
  similarity: number;
  lastMatchedAtMs: SceneMs;
  verifiedAtMs: SceneMs;
}

export interface AlignedOwnerVerification {
  atMs: SceneMs;
  boxes: OwnerFaceBox[];
  similarities: number[];
}

export interface AlignedOwnerMatchState {
  lastVerifyAtMs: number | undefined;
  verification: AlignedOwnerVerification | undefined;
  matchedTrack: AlignedOwnerTrack | undefined;
}

export function createAlignedOwnerMatchState(): AlignedOwnerMatchState {
  return {
    lastVerifyAtMs: undefined,
    verification: undefined,
    matchedTrack: undefined,
  };
}

export function resetAlignedOwnerMatchState(state: AlignedOwnerMatchState): void {
  state.lastVerifyAtMs = undefined;
  state.verification = undefined;
  state.matchedTrack = undefined;
}

export interface MatchAlignedFaceCropsInput {
  /** Desktop alignment writes an NCHW tensor directly, avoiding a second RGB conversion. */
  tensorForFace?: (index: number) => Float32Array;
  atMs: SceneMs;
  faceCount?: number;
  boxes: readonly OwnerFaceBox[];
  cropsRgb112?: readonly (Uint8Array | Uint8ClampedArray | null | undefined)[];
  embedding: OwnerEmbedding | null;
  embedder: FaceEmbedder | null | undefined;
  threshold?: number;
  margin?: number;
  reverifyIntervalMs?: number;
  trackingIouThreshold?: number;
  occlusionGraceMs?: number;
  state?: AlignedOwnerMatchState;
}

export interface AlignedOwnerMatchResult extends OwnerGateResult {
  ownerBox?: OwnerFaceBox;
  /** True when the ONNX embedder was invoked on this frame. */
  didEmbed: boolean;
}

function similarityAgainstNormalized(
  vector: readonly number[] | ArrayLike<number>,
  ownerVector: readonly number[],
): number {
  if (!vector || vector.length !== ownerVector.length) return -1;
  let norm = 0;
  for (let index = 0; index < vector.length; index += 1) {
    const value = vector[index];
    if (typeof value !== "number" || !Number.isFinite(value)) return -1;
    norm += value * value;
  }
  if (!(norm > 0)) return -1;
  return cosineSimilarity(l2Normalize(vector), ownerVector);
}

function findTrackedBox(
  boxes: readonly OwnerFaceBox[],
  target: OwnerFaceBox,
  iouThreshold: number,
): { index: number; iou: number } | undefined {
  let best: { index: number; iou: number } | undefined;
  for (let index = 0; index < boxes.length; index += 1) {
    const iou = boundingBoxIou(target, boxes[index]!);
    if (iou >= iouThreshold && (!best || iou > best.iou)) {
      best = { index, iou };
    }
  }
  return best;
}

/**
 * Matches native-aligned crops against the enrolled owner. Always verify a solo crop directly.
 * Groups can track boxes between verifications, but a fresh failure or tie invalidates tracking.
 */
export async function matchAlignedFaceCropsToOwner(
  input: MatchAlignedFaceCropsInput,
): Promise<AlignedOwnerMatchResult> {
  const faceCount = input.faceCount ?? Math.max(input.boxes.length, input.cropsRgb112?.length ?? 0);
  if (!Number.isSafeInteger(faceCount) || faceCount < 1) {
    if (input.state) resetAlignedOwnerMatchState(input.state);
    return { status: "no_face", faceCount: 0, didEmbed: false };
  }

  if (faceCount === 1 && input.state) resetAlignedOwnerMatchState(input.state);
  const state = faceCount === 1 ? undefined : input.state;
  const embedding = validateOwnerEmbedding(input.embedding);
  if (!embedding || !input.embedder) {
    return { status: "unenrolled", faceCount, didEmbed: false };
  }

  const threshold = input.threshold ?? DEFAULT_OWNER_MATCH_THRESHOLD;
  const margin = input.margin ?? DEFAULT_OWNER_MATCH_MARGIN;
  const reverifyIntervalMs = Math.max(
    0,
    input.reverifyIntervalMs ?? DEFAULT_OWNER_REVERIFY_INTERVAL_MS,
  );
  const trackingIouThreshold = clamp01(
    input.trackingIouThreshold ?? DEFAULT_OWNER_TRACKING_IOU_THRESHOLD,
  );
  const occlusionGraceMs = Math.max(0, input.occlusionGraceMs ?? DEFAULT_OWNER_OCCLUSION_GRACE_MS);
  const maxVerifyAgeMs = Math.max(reverifyIntervalMs * 2, reverifyIntervalMs + occlusionGraceMs);

  if (state) {
    if (
      state.verification &&
      (input.atMs - state.verification.atMs > maxVerifyAgeMs ||
        input.atMs < state.verification.atMs)
    ) {
      state.verification = undefined;
    }
    if (
      state.matchedTrack &&
      (input.atMs - state.matchedTrack.verifiedAtMs > maxVerifyAgeMs ||
        input.atMs < state.matchedTrack.verifiedAtMs)
    ) {
      state.matchedTrack = undefined;
    }
  }

  const crops = input.cropsRgb112;
  const hasAnyCrop = Boolean(
    crops && crops.some((crop) => crop && crop.length === FACE_CROP_RGB_BYTES),
  );
  const due =
    !state ||
    state.lastVerifyAtMs === undefined ||
    input.atMs < state.lastVerifyAtMs ||
    input.atMs - state.lastVerifyAtMs >= reverifyIntervalMs;

  let didEmbed = false;
  let freshVerification = false;
  if (due && state) resetAlignedOwnerMatchState(state);
  let verification = state?.verification;

  if (due && ((hasAnyCrop && crops) || input.tensorForFace)) {
    const count = Math.min(crops?.length ?? faceCount, faceCount);
    const similarities = Array.from({ length: count }, () => Number.NaN);
    const verifiedBoxes = Array.from(
      { length: count },
      (_, index) => input.boxes[index] ?? { xMin: 0, yMin: 0, xMax: 0, yMax: 0 },
    );
    const embedder = input.embedder;
    const makeTensor = input.tensorForFace;
    if (makeTensor) {
      const capacity = Math.max(1, Math.floor(embedder.concurrency ?? 1));
      for (let start = 0; start < count; start += capacity) {
        didEmbed = true;
        const results = await Promise.allSettled(
          Array.from({ length: Math.min(count - start, capacity) }, async (_, i) => {
            const index = start + i;
            const vector = await embedder.embed(makeTensor(index));
            similarities[index] = similarityAgainstNormalized(vector, embedding.vector);
          }),
        );
        if (results.some((r) => r.status === "rejected"))
          return { status: "non_owner", faceCount, didEmbed };
      }
    } else {
      const reusableTensor = new Float32Array(FACE_CROP_RGB_BYTES);
      for (let index = 0; index < count; index += 1) {
        const crop = crops?.[index];
        if (crop?.length !== FACE_CROP_RGB_BYTES) continue;
        didEmbed = true;
        try {
          const vector = await embedAlignedCrop112(embedder, crop, { out: reusableTensor });
          similarities[index] = similarityAgainstNormalized(vector, embedding.vector);
        } catch {
          return { status: "non_owner", faceCount, didEmbed };
        }
      }
    }

    if (didEmbed) {
      freshVerification = true;
      if (similarities.some((value) => Number.isFinite(value) && value > -1)) {
        verification = { atMs: input.atMs, boxes: verifiedBoxes, similarities };
        if (state) {
          state.verification = verification;
          state.lastVerifyAtMs = input.atMs;
        }
      } else if (state) {
        state.verification = undefined;
        state.lastVerifyAtMs = undefined;
      }
    }
  }

  const bestByFace = new Map<number, number>();
  if (verification) {
    if (freshVerification) {
      for (let index = 0; index < verification.similarities.length; index += 1) {
        const similarity = verification.similarities[index];
        if (similarity === undefined || !Number.isFinite(similarity)) continue;
        bestByFace.set(index, similarity);
      }
    } else if (input.boxes.length > 0) {
      for (let entry = 0; entry < verification.boxes.length; entry += 1) {
        const similarity = verification.similarities[entry];
        if (similarity === undefined || !Number.isFinite(similarity)) continue;
        const matched = findTrackedBox(
          input.boxes,
          verification.boxes[entry]!,
          trackingIouThreshold,
        );
        if (!matched) continue;
        const existing = bestByFace.get(matched.index);
        if (existing === undefined || similarity > existing) {
          bestByFace.set(matched.index, similarity);
        }
      }
    }
  }

  const candidates = Array.from(bestByFace.entries())
    .map(([faceIndex, similarity]) => ({ faceIndex, similarity }))
    .toSorted((left, right) => right.similarity - left.similarity);
  const top = candidates[0];
  const second = candidates[1];
  const bestSimilarity = top?.similarity;

  const matchedTrack = state?.matchedTrack;
  const trackedNow =
    matchedTrack && input.boxes.length > 0
      ? findTrackedBox(input.boxes, matchedTrack.box, trackingIouThreshold)
      : undefined;

  let accepted: { faceIndex: number; similarity: number } | undefined;
  if (top && top.similarity >= threshold) {
    const marginOk = !second || top.similarity - second.similarity >= margin;
    if (marginOk) accepted = top;
  }

  if (
    !freshVerification &&
    !accepted &&
    matchedTrack &&
    matchedTrack.similarity >= threshold &&
    trackedNow
  ) {
    accepted = { faceIndex: trackedNow.index, similarity: matchedTrack.similarity };
  }

  if (accepted && accepted.faceIndex < faceCount) {
    const ownerBox = input.boxes[accepted.faceIndex];
    if (state && ownerBox) {
      state.matchedTrack = {
        box: ownerBox,
        similarity: accepted.similarity,
        lastMatchedAtMs: input.atMs,
        verifiedAtMs: verification?.atMs ?? matchedTrack?.verifiedAtMs ?? input.atMs,
      };
    }
    return {
      status: "matched",
      similarity: accepted.similarity,
      faceCount,
      ownerFaceIndex: accepted.faceIndex,
      ...(ownerBox ? { ownerBox } : {}),
      didEmbed,
    };
  }

  if (freshVerification && state) {
    resetAlignedOwnerMatchState(state);
  } else if (
    state?.matchedTrack &&
    input.atMs - state.matchedTrack.lastMatchedAtMs > occlusionGraceMs
  ) {
    state.matchedTrack = undefined;
    state.verification = undefined;
  }

  return {
    status: "non_owner",
    ...(bestSimilarity !== undefined ? { similarity: bestSimilarity } : {}),
    faceCount,
    didEmbed,
  };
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
  faceBox: OwnerFaceBox;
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
  const margin = options.margin ?? DEFAULT_OWNER_MATCH_MARGIN;
  const reverifyIntervalMs = Math.max(
    0,
    options.reverifyIntervalMs ?? DEFAULT_OWNER_REVERIFY_INTERVAL_MS,
  );
  const trackingIouThreshold = clamp01(
    options.trackingIouThreshold ?? DEFAULT_OWNER_TRACKING_IOU_THRESHOLD,
  );
  const stickySlack = Math.max(0, options.stickySlack ?? DEFAULT_OWNER_STICKY_SLACK);
  const occlusionGraceMs = Math.max(
    0,
    options.occlusionGraceMs ?? DEFAULT_OWNER_OCCLUSION_GRACE_MS,
  );
  const maxVerifyAgeMs = Math.max(reverifyIntervalMs * 2, reverifyIntervalMs + occlusionGraceMs);

  let enabled = options.enabled ?? true;
  let embedding = validateOwnerEmbedding(options.embedding ?? null);
  let lastVerifyAtMs: number | undefined;
  let lastAppliedVerifyToken: number | undefined;
  let verification:
    | { token: number; atMs: SceneMs; boxes: OwnerFaceBox[]; similarities: number[] }
    | undefined;
  let pending: { token: number; boxes: OwnerFaceBox[]; promise: Promise<void> } | undefined;
  let tokenSeq = 0;
  let generation = 0;
  let matchedTrack:
    | { box: OwnerFaceBox; similarity: number; lastMatchedAtMs: SceneMs; verifiedAtMs: SceneMs }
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
    return similarityAgainstNormalized(vector, embedding.vector);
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
    box: OwnerFaceBox,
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
        if (marginOk) accepted = top;
      }

      const freshVerification =
        verification !== undefined && verification.token !== lastAppliedVerifyToken;
      if (freshVerification && verification) {
        lastAppliedVerifyToken = verification.token;
      }

      if (
        !freshVerification &&
        !accepted &&
        matchedTrack &&
        matchedTrack.similarity >= threshold &&
        trackedNow &&
        !second
      ) {
        accepted = { faceIndex: trackedNow.index, similarity: matchedTrack.similarity };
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
      embedding = validateOwnerEmbedding(next);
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
  wasmPaths?: string | Record<string, string>;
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

function defaultOnnxWasmLoader(): Promise<unknown> {
  const specifier: string = "onnxruntime-web/wasm";
  return import(specifier);
}

/**
 * Lazy loader for an ONNX face embedding model via `onnxruntime-web/wasm`.
 * The input tensor is the 112x112 NCHW crop produced by `warpFaceCrop112` or
 * `packAlignedRgb112ToTensor`.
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
        const loader = options.moduleLoader ?? defaultOnnxWasmLoader;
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
