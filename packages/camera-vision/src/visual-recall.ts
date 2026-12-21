import { changeBetween, sharpness } from "./change-filter.ts";
import type { CameraFrame, LumaPlane, SceneMs } from "./contract.ts";
import type { FrameBuffer, NormalizedCropRect } from "./frame-buffer.ts";
import type { RecallMoment, RecallPlan, RecallRegion } from "./recall-plan.ts";

export type { NormalizedCropRect };

/** One timestamped conversation turn or topic marker used to anchor historical visual recall. */
export interface TranscriptAnchor {
  text: string;
  /** Timestamp in the same clock as `nowMs` (scene ms or session/wall ms). */
  atMs: number;
  speaker?: string;
}

export type TemporalAnchorKind =
  | "relative_time"
  | "transcript_before"
  | "transcript_during"
  | "transcript_after"
  | "just_now"
  | "earlier_general"
  | "none";

export type HistoryAvailabilityStatus = "available" | "expired" | "partial";

export interface ResolveTemporalAnchorOptions {
  /** Oldest frame timestamp still retained in the in-memory `FrameBuffer`. */
  oldestRetainedAtMs?: number;
  /** Buffer keyframe retention horizon in ms (defaults to 600,000 ms = 10 minutes). */
  retentionMs?: number;
  /** Minimum half-window width around a resolved point timestamp (defaults to 10,000 ms). */
  minWindowHalfWidthMs?: number;
  /** Maximum half-window width around a resolved point timestamp (defaults to 30,000 ms). */
  maxWindowHalfWidthMs?: number;
}

export interface TemporalAnchorResult {
  matched: boolean;
  kind: TemporalAnchorKind;
  /** Target time window `[windowStartMs, windowEndMs]` in the `nowMs` clock. */
  windowStartMs: number;
  windowEndMs: number;
  /** Primary resolved reference timestamp, when a specific point or discussion was anchored. */
  anchorAtMs?: number;
  /** Primary transcript entry when `kind` is `transcript_*`. */
  matchedTranscriptAnchor?: TranscriptAnchor;
  /** Whether the resolved window is retained in RAM or predates the oldest retained frame. */
  historyStatus: HistoryAvailabilityStatus;
  /** Oldest retained frame timestamp supplied by the caller. */
  oldestRetainedAtMs?: number;
  /** Honest diagnostic explaining why a window is expired or partially expired. */
  diagnostic?: string;
}

export interface RankableFrame {
  frame: CameraFrame;
  luma?: LumaPlane;
  sharpness?: number;
  visualSignature?: Uint8Array;
}

export interface PixelCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
  label: string;
}

export interface SelectedRecallFrame {
  frame: CameraFrame;
  sharpness: number;
  /** Minimum visual distance from previously chosen frames at selection time (1 for first pick). */
  visualDistance: number;
  isCrop?: boolean;
  cropRegion?: NormalizedCropRect;
}

export interface SelectDistinctSharpFramesOptions {
  /** Maximum number of frames to return (default 8). */
  maxFrames?: number;
  /** Minimum normalized visual distance [0..1] to avoid near-duplicate frames (default 0.06). */
  minVisualDistance?: number;
  /** Optional minimum time separation between distinct picks in ms (default 0). */
  minTimeGapMs?: number;
  /** Whether to always include the latest candidate frame (default false). */
  includeLatest?: boolean;
  /** Optional target timestamp to break ties toward the anchored moment. */
  targetAtMs?: number;
  /**
   * When true, fill remaining slots with near-duplicates if fewer than `maxFrames` distinct frames
   * exist. Defaults to `false` so blurry/near-identical duplicates are suppressed.
   */
  fillWithNearDuplicates?: boolean;
}

export interface OcrDetailIntent {
  isOcrOrFineDetail: boolean;
  /** Where the plan placed the detail, when the user said. */
  region?: RecallRegion;
  preferFullResolution: boolean;
  suggestedCrops: readonly NormalizedCropRect[];
}

export type FrameCropper = (
  frame: CameraFrame,
  region: NormalizedCropRect,
) => CameraFrame | Uint8Array | undefined | Promise<CameraFrame | Uint8Array | undefined>;

export interface RecallFromBufferOptions {
  /** What the question asks to see, as a model understood it (`planRecall`). */
  plan: RecallPlan;
  nowMs: SceneMs;
  transcriptAnchors?: readonly TranscriptAnchor[];
  maxFrames?: number;
  minVisualDistance?: number;
  /** Force high-res full-frame / region crops, or supply explicit crop rectangle(s). */
  highResCrop?: boolean | NormalizedCropRect | readonly NormalizedCropRect[];
  /** Optional platform/native cropper to materialize high-res JPEG crop tiles. */
  cropFrame?: FrameCropper;
  /** Optional latest luma plane to auto-focus OCR crops onto the highest-detail tile. */
  focusLuma?: LumaPlane;
  /** Optional upper bound on frames returned when no temporal anchor narrows the window. */
  generalLookbackIncludeLatest?: boolean;
}

export interface BufferRecallResult {
  temporalAnchor: TemporalAnchorResult;
  ocrIntent: OcrDetailIntent;
  historyStatus: HistoryAvailabilityStatus | "empty";
  oldestRetainedAtMs?: number;
  diagnostic?: string;
  /** Chronological oldest-first frames to inspect (empty when `historyStatus === "expired"`). */
  frames: readonly CameraFrame[];
  /** Ranked selection details for telemetry and debugging. */
  selected: readonly SelectedRecallFrame[];
  /** Planned or materialized high-resolution OCR crop regions. */
  cropRegions: readonly NormalizedCropRect[];
  /** Number of cropped detail tiles actually materialized via `cropFrame`. */
  materializedCropCount: number;
  /** True when full-resolution un-downscaled frames were prioritized for OCR/small text. */
  highResMode: boolean;
}

const DEFAULT_RETENTION_MS = 600_000;
const DEFAULT_MIN_HALF_WIDTH_MS = 10_000;
const DEFAULT_MAX_HALF_WIDTH_MS = 30_000;
const DEFAULT_MAX_RECALL_FRAMES = 8;
const DEFAULT_MIN_VISUAL_DISTANCE = 0.06;
const TRANSCRIPT_BEFORE_SPAN_MS = 60_000;
const TRANSCRIPT_AFTER_SPAN_MS = 60_000;
const TRANSCRIPT_DURING_PAD_MS = 15_000;

function formatRetentionMinutes(retentionMs: number): string {
  const minutes = Math.round(retentionMs / 60_000);
  return minutes === 1 ? "1-minute" : `${minutes}-minute`;
}

function formatClockSeconds(ms: number): string {
  const clamped = Math.max(0, Math.round(ms / 1_000));
  const minutes = Math.floor(clamped / 60);
  const seconds = clamped % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function evaluateHistoryStatus(
  windowStartMs: number,
  windowEndMs: number,
  oldestRetainedAtMs: number | undefined,
  retentionMs: number,
  momentLabel?: string,
): { historyStatus: HistoryAvailabilityStatus; diagnostic?: string } {
  if (oldestRetainedAtMs === undefined) return { historyStatus: "available" };
  const retentionLabel = formatRetentionMinutes(retentionMs);
  const label = momentLabel ? ` (${momentLabel})` : "";

  if (windowEndMs < oldestRetainedAtMs) {
    return {
      historyStatus: "expired",
      diagnostic: `Requested window${label} predates the ${retentionLabel} in-memory frame buffer (oldest retained frame is at ${formatClockSeconds(oldestRetainedAtMs)}).`,
    };
  }
  if (windowStartMs < oldestRetainedAtMs && windowEndMs >= oldestRetainedAtMs) {
    return {
      historyStatus: "partial",
      diagnostic: `Requested window${label} starts before the ${retentionLabel} in-memory frame buffer (oldest retained frame is at ${formatClockSeconds(oldestRetainedAtMs)}); only later frames in the window remain available.`,
    };
  }
  return { historyStatus: "available" };
}

/** A short log label for a planned moment. Never shown as the user's words. */
function describeMoment(moment: RecallMoment): string {
  switch (moment.kind) {
    case "seconds_ago":
      return `${formatClockSeconds(moment.seconds * 1_000)} ago`;
    case "conversation":
      return `${moment.relation} conversation turn${moment.anchors.length === 1 ? "" : "s"} ${moment.anchors.join(", ")}`;
    case "just_now":
      return "just now";
    case "earlier":
      return "earlier";
    case "unspecified":
      return "now";
  }
}

/**
 * Turns a planned moment (`RecallPlan.moment`, chosen by a model from the user's question) into a
 * target window `[windowStartMs, windowEndMs]` in the `nowMs` clock, explicitly flagging expired
 * history when the window predates `oldestRetainedAtMs`. Conversation moments name entries of
 * `transcriptAnchors` by index.
 */
export function resolveTemporalAnchor(
  moment: RecallMoment,
  transcriptAnchors: readonly TranscriptAnchor[] | undefined,
  nowMs: number,
  options: ResolveTemporalAnchorOptions = {},
): TemporalAnchorResult {
  const retentionMs =
    typeof options.retentionMs === "number" &&
    Number.isFinite(options.retentionMs) &&
    options.retentionMs > 0
      ? options.retentionMs
      : DEFAULT_RETENTION_MS;
  const oldestRetainedAtMs =
    typeof options.oldestRetainedAtMs === "number" &&
    Number.isFinite(options.oldestRetainedAtMs) &&
    options.oldestRetainedAtMs >= 0
      ? options.oldestRetainedAtMs
      : undefined;
  const minHalf =
    typeof options.minWindowHalfWidthMs === "number" &&
    Number.isFinite(options.minWindowHalfWidthMs) &&
    options.minWindowHalfWidthMs >= 0
      ? options.minWindowHalfWidthMs
      : DEFAULT_MIN_HALF_WIDTH_MS;
  const rawMaxHalf =
    typeof options.maxWindowHalfWidthMs === "number" &&
    Number.isFinite(options.maxWindowHalfWidthMs) &&
    options.maxWindowHalfWidthMs >= 0
      ? options.maxWindowHalfWidthMs
      : DEFAULT_MAX_HALF_WIDTH_MS;
  const maxHalf = Math.max(minHalf, rawMaxHalf);

  if (!Number.isFinite(nowMs) || nowMs < 0) {
    return {
      matched: false,
      kind: "none",
      windowStartMs: oldestRetainedAtMs ?? 0,
      windowEndMs: oldestRetainedAtMs ?? 0,
      historyStatus: "available",
      ...(oldestRetainedAtMs !== undefined ? { oldestRetainedAtMs } : {}),
    };
  }

  const unmatched = (diagnostic?: string): TemporalAnchorResult => ({
    matched: false,
    kind: "none",
    windowStartMs: oldestRetainedAtMs ?? 0,
    windowEndMs: nowMs,
    historyStatus: "available",
    ...(oldestRetainedAtMs !== undefined ? { oldestRetainedAtMs } : {}),
    ...(diagnostic ? { diagnostic } : {}),
  });
  const withStatus = (
    result: Omit<TemporalAnchorResult, "historyStatus" | "oldestRetainedAtMs" | "diagnostic">,
  ): TemporalAnchorResult => {
    const status = evaluateHistoryStatus(
      result.windowStartMs,
      result.windowEndMs,
      oldestRetainedAtMs,
      retentionMs,
      describeMoment(moment),
    );
    return {
      ...result,
      historyStatus: status.historyStatus,
      ...(oldestRetainedAtMs !== undefined ? { oldestRetainedAtMs } : {}),
      ...(status.diagnostic ? { diagnostic: status.diagnostic } : {}),
    };
  };

  switch (moment.kind) {
    case "seconds_ago": {
      if (!Number.isFinite(moment.seconds) || moment.seconds < 0) return unmatched();
      const offsetMs = Math.round(moment.seconds * 1_000);
      const anchorAtMs = nowMs - offsetMs;
      const halfWidthMs = Math.min(maxHalf, Math.max(minHalf, Math.round(offsetMs * 0.25)));
      return withStatus({
        matched: true,
        kind: "relative_time",
        windowStartMs: anchorAtMs - halfWidthMs,
        windowEndMs: Math.min(nowMs, anchorAtMs + halfWidthMs),
        anchorAtMs,
      });
    }

    case "conversation": {
      const chosen = moment.anchors.flatMap((index) => {
        const anchor = transcriptAnchors?.[index];
        return anchor && Number.isFinite(anchor.atMs) ? [anchor] : [];
      });
      if (chosen.length === 0) {
        return unmatched(
          "The planned conversation moment names no turn in the supplied transcript, so the window was not narrowed.",
        );
      }
      const earliest = chosen.reduce((a, b) => (b.atMs < a.atMs ? b : a));
      const latest = chosen.reduce((a, b) => (b.atMs > a.atMs ? b : a));
      const spanStartMs = earliest.atMs;
      const spanEndMs = latest.atMs;
      if (moment.relation === "before") {
        return withStatus({
          matched: true,
          kind: "transcript_before",
          windowStartMs: spanStartMs - TRANSCRIPT_BEFORE_SPAN_MS,
          windowEndMs: spanStartMs,
          anchorAtMs: spanStartMs,
          matchedTranscriptAnchor: earliest,
        });
      }
      if (moment.relation === "after") {
        return withStatus({
          matched: true,
          kind: "transcript_after",
          windowStartMs: spanEndMs,
          windowEndMs: Math.min(nowMs, spanEndMs + TRANSCRIPT_AFTER_SPAN_MS),
          anchorAtMs: spanEndMs,
          matchedTranscriptAnchor: latest,
        });
      }
      return withStatus({
        matched: true,
        kind: "transcript_during",
        windowStartMs: spanStartMs - TRANSCRIPT_DURING_PAD_MS,
        windowEndMs: Math.min(nowMs, spanEndMs + TRANSCRIPT_DURING_PAD_MS),
        anchorAtMs: Math.round((spanStartMs + spanEndMs) / 2),
        matchedTranscriptAnchor: chosen[0]!,
      });
    }

    case "just_now":
      return {
        matched: true,
        kind: "just_now",
        windowStartMs: Math.max(oldestRetainedAtMs ?? 0, nowMs - 15_000),
        windowEndMs: nowMs,
        anchorAtMs: nowMs,
        historyStatus: "available",
        ...(oldestRetainedAtMs !== undefined ? { oldestRetainedAtMs } : {}),
      };

    case "earlier":
      return {
        matched: true,
        kind: "earlier_general",
        windowStartMs: oldestRetainedAtMs ?? 0,
        windowEndMs: nowMs,
        historyStatus: "available",
        ...(oldestRetainedAtMs !== undefined ? { oldestRetainedAtMs } : {}),
      };

    case "unspecified":
      return unmatched();
  }
}

function isValidLuma(luma: LumaPlane, exactLength = false): boolean {
  const { width, height, data } = luma;
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return false;
  }
  const expected = width * height;
  if (!Number.isFinite(expected) || expected <= 0) return false;
  return exactLength ? data.length === expected : data.length >= expected;
}

/**
 * Downsamples a `LumaPlane` into a compact mean-centered `gridSize x gridSize` grayscale signature
 * (default 64 bytes) for fast, low-memory visual distinctiveness comparisons across retained frames.
 */
export function computeVisualSignature(luma: LumaPlane, gridSize = 8): Uint8Array {
  const safeGrid = Number.isFinite(gridSize) && gridSize > 0 ? gridSize : 8;
  const size = Math.max(2, Math.min(16, Math.floor(safeGrid)));
  if (!isValidLuma(luma)) {
    return new Uint8Array(size * size).fill(128);
  }
  const { width, height, data } = luma;
  const cells = new Float32Array(size * size);

  let mean = 0;
  for (let gy = 0; gy < size; gy += 1) {
    const y0 = Math.floor((gy * height) / size);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / size));
    for (let gx = 0; gx < size; gx += 1) {
      const x0 = Math.floor((gx * width) / size);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / size));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1 && y < height; y += 1) {
        const row = y * width;
        for (let x = x0; x < x1 && x < width; x += 1) {
          sum += data[row + x]!;
          count += 1;
        }
      }
      const avg = count > 0 ? sum / count : 0;
      cells[gy * size + gx] = avg;
      mean += avg;
    }
  }
  mean /= cells.length;

  const signature = new Uint8Array(cells.length);
  for (let i = 0; i < cells.length; i += 1) {
    // Shift mean to 128 so exposure/brightness drift cancels out cleanly.
    signature[i] = Math.max(0, Math.min(255, Math.round(cells[i]! - mean + 128)));
  }
  return signature;
}

/** Extracts the entropy-coded JPEG scan payload (after SOS `0xFF 0xDA`), or returns raw bytes. */
function extractJpegScanBytes(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return bytes;
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd9) break; // EOI
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // standalone
    if (offset + 1 >= bytes.length) break;
    const segmentLength = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (segmentLength < 2) break;
    if (marker === 0xda) {
      // SOS header ends at offset + segmentLength; scan payload follows until EOI.
      const scanStart = Math.min(bytes.length, offset + segmentLength);
      const scanEnd =
        bytes.length >= 2 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9
          ? bytes.length - 2
          : bytes.length;
      if (scanEnd > scanStart) return bytes.subarray(scanStart, scanEnd);
      break;
    }
    offset += segmentLength;
  }
  return bytes;
}

/**
 * Pure-JS fallback sharpness/detail score when no `LumaPlane` is attached to a `CameraFrame`.
 * Combines JPEG compressed bytes-per-pixel density with byte-level gradient & Shannon entropy:
 * sharper high-frequency text/edges produce more AC DCT coefficients and higher byte entropy than
 * flat or motion-blurred frames of the same dimensions.
 */
function scoreJpegBytesSharpness(frame: CameraFrame): number {
  if (
    !Number.isFinite(frame.width) ||
    !Number.isFinite(frame.height) ||
    frame.width <= 0 ||
    frame.height <= 0
  ) {
    return 0;
  }
  const pixels = frame.width * frame.height;
  if (!Number.isFinite(pixels) || pixels <= 0) return 0;

  const payload = extractJpegScanBytes(frame.bytes);
  if (payload.length === 0) return 0;

  const bytesPerPixel = payload.length / pixels;

  // Sample up to 4096 bytes evenly to keep scoring O(1) even on multi-megapixel frames.
  const stride = Math.max(1, Math.floor(payload.length / 4096));
  const hist = new Uint32Array(256);
  let sampleCount = 0;
  let gradientSum = 0;
  let prev = payload[0]!;
  for (let i = 0; i < payload.length; i += stride) {
    const value = payload[i]!;
    hist[value] = hist[value]! + 1;
    if (sampleCount > 0) gradientSum += Math.abs(value - prev);
    prev = value;
    sampleCount += 1;
  }

  let entropy = 0;
  for (let b = 0; b < 256; b += 1) {
    const count = hist[b]!;
    if (count === 0) continue;
    const p = count / sampleCount;
    entropy -= p * Math.log2(p);
  }
  const normalizedEntropy = entropy / 8; // [0..1]
  const meanGradient = sampleCount > 1 ? gradientSum / (sampleCount - 1) / 255 : 0; // [0..1]

  // Scale into a range comparable to Laplacian variance scores while strictly rewarding higher
  // detail density, entropy, and byte-level variation.
  return (normalizedEntropy * 0.55 + meanGradient * 0.45) * (1 + bytesPerPixel * 24) * 500;
}

function isRankableFrame(input: CameraFrame | RankableFrame): input is RankableFrame {
  return "frame" in input && input.frame !== undefined;
}

/**
 * Scores frame sharpness locally with zero model calls:
 * 1. Precomputed `sharpness` when supplied.
 * 2. Exact 4-neighbour Laplacian variance via `sharpness(luma)` when a `LumaPlane` is present.
 * 3. Lightweight pure-JS JPEG scan-density + byte-entropy/gradient proxy otherwise.
 */
export function scoreFrameSharpness(input: CameraFrame | RankableFrame): number {
  if (isRankableFrame(input)) {
    if (
      typeof input.sharpness === "number" &&
      Number.isFinite(input.sharpness) &&
      input.sharpness >= 0
    ) {
      return input.sharpness;
    }
    if (input.luma && isValidLuma(input.luma, true)) {
      const score = sharpness(input.luma);
      if (Number.isFinite(score) && score >= 0) return score;
    }
    const fallback = scoreJpegBytesSharpness(input.frame);
    return Number.isFinite(fallback) && fallback >= 0 ? fallback : 0;
  }
  const score = scoreJpegBytesSharpness(input);
  return Number.isFinite(score) && score >= 0 ? score : 0;
}

function signatureDistance(a: Uint8Array, b: Uint8Array): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return 1;
  let totalDiff = 0;
  let maxBlockDiff = 0;
  const side = Math.round(Math.sqrt(a.length));
  const use2x2 = side * side === a.length && side >= 4;

  for (let i = 0; i < a.length; i += 1) {
    totalDiff += Math.abs(a[i]! - b[i]!);
  }
  const meanDiff = totalDiff / (a.length * 255);

  if (use2x2) {
    for (let y = 0; y < side - 1; y += 2) {
      for (let x = 0; x < side - 1; x += 2) {
        const block =
          (Math.abs(a[y * side + x]! - b[y * side + x]!) +
            Math.abs(a[y * side + x + 1]! - b[y * side + x + 1]!) +
            Math.abs(a[(y + 1) * side + x]! - b[(y + 1) * side + x]!) +
            Math.abs(a[(y + 1) * side + x + 1]! - b[(y + 1) * side + x + 1]!)) /
          (4 * 255);
        if (block > maxBlockDiff) maxBlockDiff = block;
      }
    }
    return Math.min(1, meanDiff * 0.4 + maxBlockDiff * 0.6);
  }
  return Math.min(1, meanDiff);
}

function byteStreamDistance(a: Uint8Array, b: Uint8Array): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0 || b.length === 0) return 1;
  const lenRatio = Math.abs(a.length - b.length) / Math.max(a.length, b.length);
  const samples = 64;
  let diff = 0;
  for (let i = 0; i < samples; i += 1) {
    const idxA = Math.min(a.length - 1, Math.floor((i * a.length) / samples));
    const idxB = Math.min(b.length - 1, Math.floor((i * b.length) / samples));
    diff += Math.abs(a[idxA]! - b[idxB]!) / 255;
  }
  const sampleDiff = diff / samples;
  return Math.min(1, lenRatio * 0.35 + sampleDiff * 0.65);
}

/** Estimates normalized visual distance in `[0, 1]` between two candidate frames. */
export function visualDistanceBetween(a: RankableFrame, b: RankableFrame): number {
  if (
    a.luma &&
    b.luma &&
    isValidLuma(a.luma, true) &&
    isValidLuma(b.luma, true) &&
    a.luma.width === b.luma.width &&
    a.luma.height === b.luma.height
  ) {
    return changeBetween(a.luma, b.luma, 2);
  }
  if (a.visualSignature && b.visualSignature) {
    return signatureDistance(a.visualSignature, b.visualSignature);
  }
  if (a.luma && isValidLuma(a.luma) && b.visualSignature) {
    const side = Math.round(Math.sqrt(b.visualSignature.length));
    return signatureDistance(computeVisualSignature(a.luma, side), b.visualSignature);
  }
  if (a.visualSignature && b.luma && isValidLuma(b.luma)) {
    const side = Math.round(Math.sqrt(a.visualSignature.length));
    return signatureDistance(a.visualSignature, computeVisualSignature(b.luma, side));
  }
  return byteStreamDistance(a.frame.bytes, b.frame.bytes);
}

/**
 * Selects up to `maxFrames` sharp, visually distinct frames from `candidates`, returned in strict
 * chronological order (oldest-first). Suppresses near-duplicate blurry clusters so vision tokens
 * go to the clearest distinct views inside the target temporal window.
 */
export function selectDistinctSharpFrames(
  candidates: readonly RankableFrame[],
  options: SelectDistinctSharpFramesOptions = {},
): readonly SelectedRecallFrame[] {
  const maxFrames =
    typeof options.maxFrames === "number" &&
    Number.isFinite(options.maxFrames) &&
    options.maxFrames > 0
      ? Math.max(1, Math.floor(options.maxFrames))
      : DEFAULT_MAX_RECALL_FRAMES;
  if (candidates.length === 0) return [];

  const validCandidates = candidates.filter(
    (item) => Number.isFinite(item.frame.atMs) && item.frame.atMs >= 0,
  );
  if (validCandidates.length === 0) return [];

  const minVisualDistance =
    typeof options.minVisualDistance === "number" &&
    Number.isFinite(options.minVisualDistance) &&
    options.minVisualDistance >= 0
      ? options.minVisualDistance
      : DEFAULT_MIN_VISUAL_DISTANCE;
  const minTimeGapMs =
    typeof options.minTimeGapMs === "number" &&
    Number.isFinite(options.minTimeGapMs) &&
    options.minTimeGapMs >= 0
      ? options.minTimeGapMs
      : 0;
  const includeLatest = options.includeLatest === true;
  const targetAtMs =
    typeof options.targetAtMs === "number" && Number.isFinite(options.targetAtMs)
      ? options.targetAtMs
      : undefined;
  const fillWithNearDuplicates = options.fillWithNearDuplicates === true;

  const sorted = validCandidates.toSorted((a, b) => a.frame.atMs - b.frame.atMs);
  const scores = new Float64Array(sorted.length);
  let maxSharpness = 1e-6;
  for (let i = 0; i < sorted.length; i += 1) {
    const rawScore = scoreFrameSharpness(sorted[i]!);
    const safeScore = Number.isFinite(rawScore) && rawScore >= 0 ? rawScore : 0;
    scores[i] = safeScore;
    if (safeScore > maxSharpness) maxSharpness = safeScore;
  }
  const firstMs = sorted[0]!.frame.atMs;
  const lastMs = sorted[sorted.length - 1]!.frame.atMs;
  const rawSpan = lastMs - firstMs;
  const spanMs = Number.isFinite(rawSpan) && rawSpan > 0 ? rawSpan : 1;

  const chosenIndices: number[] = [];
  const chosenSet = new Set<number>();
  const chosenMeta = new Map<number, { sharpness: number; visualDistance: number }>();
  const minDistToChosen = new Float64Array(sorted.length).fill(1);

  const pickIndex = (index: number, distance: number) => {
    chosenIndices.push(index);
    chosenSet.add(index);
    chosenMeta.set(index, { sharpness: scores[index]!, visualDistance: distance });
    const picked = sorted[index]!;
    for (let i = 0; i < sorted.length; i += 1) {
      if (chosenSet.has(i)) continue;
      const dist = visualDistanceBetween(sorted[i]!, picked);
      const safeDist = Number.isFinite(dist) ? Math.max(0, Math.min(1, dist)) : 1;
      if (safeDist < minDistToChosen[i]!) minDistToChosen[i] = safeDist;
    }
  };

  if (includeLatest) {
    pickIndex(sorted.length - 1, 1);
  }

  while (chosenIndices.length < maxFrames) {
    let bestIdx = -1;
    let bestScore = Number.NEGATIVE_INFINITY;

    for (let i = 0; i < sorted.length; i += 1) {
      if (chosenSet.has(i)) continue;
      const dist = minDistToChosen[i]!;
      if (chosenIndices.length > 0 && dist < minVisualDistance) continue;

      if (minTimeGapMs > 0 && chosenIndices.length > 0) {
        const atMs = sorted[i]!.frame.atMs;
        let tooClose = false;
        for (const pickedIdx of chosenIndices) {
          if (Math.abs(sorted[pickedIdx]!.frame.atMs - atMs) < minTimeGapMs) {
            tooClose = true;
            break;
          }
        }
        if (tooClose) continue;
      }

      const normSharp = scores[i]! / maxSharpness;
      let temporalBonus = 0;
      if (targetAtMs !== undefined) {
        const distFromTarget = Math.abs(sorted[i]!.frame.atMs - targetAtMs);
        temporalBonus = Math.max(0, 1 - distFromTarget / spanMs);
      } else if (chosenIndices.length > 0) {
        let minGap = Number.POSITIVE_INFINITY;
        const atMs = sorted[i]!.frame.atMs;
        for (const pickedIdx of chosenIndices) {
          const gap = Math.abs(sorted[pickedIdx]!.frame.atMs - atMs);
          if (gap < minGap) minGap = gap;
        }
        temporalBonus = Math.min(1, minGap / spanMs);
      }

      const combined = normSharp * 0.65 + dist * 0.25 + temporalBonus * 0.1;
      if (combined > bestScore) {
        bestScore = combined;
        bestIdx = i;
      }
    }

    if (bestIdx >= 0) {
      pickIndex(bestIdx, minDistToChosen[bestIdx]!);
      continue;
    }

    if (!fillWithNearDuplicates || chosenIndices.length === 0) break;

    // Optional fallback fill when caller explicitly asks to pad up to maxFrames.
    let fallbackIdx = -1;
    let fallbackScore = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < sorted.length; i += 1) {
      if (chosenSet.has(i)) continue;
      const score = (scores[i]! / maxSharpness) * 0.7 + minDistToChosen[i]! * 0.3;
      if (score > fallbackScore) {
        fallbackScore = score;
        fallbackIdx = i;
      }
    }
    if (fallbackIdx < 0) break;
    pickIndex(fallbackIdx, minDistToChosen[fallbackIdx]!);
  }

  return chosenIndices
    .toSorted((a, b) => sorted[a]!.frame.atMs - sorted[b]!.frame.atMs)
    .map((index) => {
      const meta = chosenMeta.get(index)!;
      return {
        frame: sorted[index]!.frame,
        sharpness: meta.sharpness,
        visualDistance: meta.visualDistance,
      };
    });
}

const REGION_RECTS: Record<RecallRegion, NormalizedCropRect> = {
  "top-left": { x: 0, y: 0, width: 0.6, height: 0.6, label: "top-left" },
  "top-right": { x: 0.4, y: 0, width: 0.6, height: 0.6, label: "top-right" },
  "bottom-left": { x: 0, y: 0.4, width: 0.6, height: 0.6, label: "bottom-left" },
  "bottom-right": { x: 0.4, y: 0.4, width: 0.6, height: 0.6, label: "bottom-right" },
  top: { x: 0, y: 0, width: 1, height: 0.6, label: "top" },
  bottom: { x: 0, y: 0.4, width: 1, height: 0.6, label: "bottom" },
  left: { x: 0, y: 0, width: 0.6, height: 1, label: "left" },
  right: { x: 0.4, y: 0, width: 0.6, height: 1, label: "right" },
  center: { x: 0.15, y: 0.15, width: 0.7, height: 0.7, label: "center" },
};

/**
 * Turns the plan's fine-detail judgment into full-resolution preference and focused crop regions:
 * the region the user named, then the center.
 */
export function detailIntentFromPlan(
  plan: Pick<RecallPlan, "fineDetail" | "region">,
): OcrDetailIntent {
  if (!plan.fineDetail) {
    return { isOcrOrFineDetail: false, preferFullResolution: false, suggestedCrops: [] };
  }
  const center = { ...REGION_RECTS.center };
  const hinted =
    plan.region && plan.region !== "center" ? { ...REGION_RECTS[plan.region] } : undefined;
  return {
    isOcrOrFineDetail: true,
    ...(plan.region ? { region: plan.region } : {}),
    preferFullResolution: true,
    suggestedCrops: hinted ? [hinted, center] : [center],
  };
}

/**
 * Finds the highest-edge-energy tile inside a `LumaPlane` (typically where sharp text, labels,
 * or error dialogs sit) and returns a normalized crop rectangle centered on it.
 */
export function detectHighDetailCropRect(luma: LumaPlane): NormalizedCropRect {
  const { width, height, data } = luma;
  if (!isValidLuma(luma) || width < 4 || height < 4) {
    return { x: 0.15, y: 0.15, width: 0.7, height: 0.7, label: "center" };
  }

  const grid = 3;
  let bestGx = 1;
  let bestGy = 1;
  let bestEnergy = -1;

  for (let gy = 0; gy < grid; gy += 1) {
    const y0 = Math.max(1, Math.floor((gy * height) / grid));
    const y1 = Math.min(height - 1, Math.floor(((gy + 1) * height) / grid));
    for (let gx = 0; gx < grid; gx += 1) {
      const x0 = Math.max(1, Math.floor((gx * width) / grid));
      const x1 = Math.min(width - 1, Math.floor(((gx + 1) * width) / grid));
      let energy = 0;
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        const row = y * width;
        for (let x = x0; x < x1; x += 1) {
          const idx = row + x;
          const lap =
            data[idx - width]! +
            data[idx + width]! +
            data[idx - 1]! +
            data[idx + 1]! -
            4 * data[idx]!;
          energy += lap * lap;
          count += 1;
        }
      }
      const meanEnergy = count > 0 ? energy / count : 0;
      if (meanEnergy > bestEnergy) {
        bestEnergy = meanEnergy;
        bestGx = gx;
        bestGy = gy;
      }
    }
  }

  const cropWidth = 0.6;
  const cropHeight = 0.6;
  const centerX = (bestGx + 0.5) / grid;
  const centerY = (bestGy + 0.5) / grid;
  const x = Math.max(0, Math.min(1 - cropWidth, Math.round((centerX - cropWidth / 2) * 100) / 100));
  const y = Math.max(
    0,
    Math.min(1 - cropHeight, Math.round((centerY - cropHeight / 2) * 100) / 100),
  );
  return { x, y, width: cropWidth, height: cropHeight, label: "high-detail" };
}

/** Converts a normalized `[0..1]` crop rectangle into clamped pixel coordinates for a frame. */
export function toPixelCropRect(
  frame: Pick<CameraFrame, "width" | "height">,
  region: NormalizedCropRect,
): PixelCropRect {
  const safeW =
    Number.isFinite(frame.width) && frame.width > 0 ? Math.max(1, Math.round(frame.width)) : 1;
  const safeH =
    Number.isFinite(frame.height) && frame.height > 0 ? Math.max(1, Math.round(frame.height)) : 1;
  const rawX = Number.isFinite(region.x) ? region.x : 0;
  const rawY = Number.isFinite(region.y) ? region.y : 0;
  const rawW = Number.isFinite(region.width) && region.width > 0 ? region.width : 1;
  const rawH = Number.isFinite(region.height) && region.height > 0 ? region.height : 1;
  const clampedX = Math.max(0, Math.min(0.99, rawX));
  const clampedY = Math.max(0, Math.min(0.99, rawY));
  const clampedW = Math.max(0.01, Math.min(1 - clampedX, rawW));
  const clampedH = Math.max(0.01, Math.min(1 - clampedY, rawH));

  const x = Math.min(safeW - 1, Math.floor(clampedX * safeW));
  const y = Math.min(safeH - 1, Math.floor(clampedY * safeH));
  const width = Math.max(1, Math.min(safeW - x, Math.round(clampedW * safeW)));
  const height = Math.max(1, Math.min(safeH - y, Math.round(clampedH * safeH)));
  return { x, y, width, height, label: region.label };
}

function normalizeRequestedCrops(
  highResCrop: RecallFromBufferOptions["highResCrop"],
  ocrIntent: OcrDetailIntent,
  highDetailCropRect?: NormalizedCropRect,
  focusLuma?: LumaPlane,
): { highResMode: boolean; cropRegions: NormalizedCropRect[]; explicit: boolean } {
  if (highResCrop === false) return { highResMode: false, cropRegions: [], explicit: false };
  if (Array.isArray(highResCrop)) {
    return {
      highResMode: highResCrop.length > 0,
      cropRegions: [...highResCrop],
      explicit: true,
    };
  }
  if (highResCrop && typeof highResCrop === "object") {
    return {
      highResMode: true,
      cropRegions: [highResCrop as NormalizedCropRect],
      explicit: true,
    };
  }
  const highResMode = highResCrop === true || ocrIntent.isOcrOrFineDetail;
  if (!highResMode) return { highResMode: false, cropRegions: [], explicit: false };

  const regions: NormalizedCropRect[] = [...ocrIntent.suggestedCrops];
  const resolvedHighDetail =
    highDetailCropRect ?? (focusLuma ? detectHighDetailCropRect(focusLuma) : undefined);
  if (resolvedHighDetail && !regions.some((r) => r.label === resolvedHighDetail.label)) {
    regions.unshift(resolvedHighDetail);
  }
  if (regions.length === 0) {
    regions.push({ x: 0.15, y: 0.15, width: 0.7, height: 0.7, label: "center" });
  }
  return { highResMode: true, cropRegions: regions, explicit: false };
}

/**
 * Purely on-demand historical frame recall from the in-memory `FrameBuffer`:
 * 1. Resolves the planned moment into a time window (`resolveTemporalAnchor`).
 * 2. Explicitly returns `historyStatus: "expired"` with ZERO frames if the target window predates
 *    the oldest retained frame (never silently substituting unrelated recent frames).
 * 3. Ranks candidates by local sharpness + visual distinctiveness (`selectDistinctSharpFrames`).
 * 4. When the plan asks for fine detail, prioritizes full-resolution sharpest frames and optionally
 *    materializes focused region crops via `cropFrame`.
 */
export async function recallFramesFromBuffer(
  buffer: FrameBuffer,
  options: RecallFromBufferOptions,
): Promise<BufferRecallResult> {
  const oldest = buffer.oldest();
  const oldestRetainedAtMs = oldest?.atMs;
  const retentionMs = buffer.retentionMs();
  const ocrIntent = detailIntentFromPlan(options.plan);
  const temporalAnchor = resolveTemporalAnchor(
    options.plan.moment,
    options.transcriptAnchors,
    options.nowMs,
    {
      oldestRetainedAtMs,
      retentionMs,
    },
  );

  const initialCrops = normalizeRequestedCrops(
    options.highResCrop,
    ocrIntent,
    undefined,
    options.focusLuma,
  );
  const highResMode = initialCrops.highResMode;
  let cropRegions = initialCrops.cropRegions;

  if (!oldest) {
    return {
      temporalAnchor,
      ocrIntent,
      historyStatus: "empty",
      diagnostic: "No frames are currently retained in the in-memory frame buffer.",
      frames: [],
      selected: [],
      cropRegions,
      materializedCropCount: 0,
      highResMode,
    };
  }

  if (temporalAnchor.historyStatus === "expired") {
    return {
      temporalAnchor,
      ocrIntent,
      historyStatus: "expired",
      oldestRetainedAtMs,
      diagnostic: temporalAnchor.diagnostic,
      frames: [],
      selected: [],
      cropRegions,
      materializedCropCount: 0,
      highResMode,
    };
  }

  const maxFrames =
    typeof options.maxFrames === "number" &&
    Number.isFinite(options.maxFrames) &&
    options.maxFrames > 0
      ? Math.max(1, Math.floor(options.maxFrames))
      : DEFAULT_MAX_RECALL_FRAMES;
  const targetedWindow =
    temporalAnchor.kind === "relative_time" ||
    temporalAnchor.kind === "transcript_before" ||
    temporalAnchor.kind === "transcript_during" ||
    temporalAnchor.kind === "transcript_after" ||
    temporalAnchor.kind === "just_now";

  const clampedStart = Math.max(0, temporalAnchor.windowStartMs);
  const clampedEnd = Math.max(clampedStart, temporalAnchor.windowEndMs);
  let rawFrames = buffer.between(clampedStart, clampedEnd);

  // If the anchor explicitly predates oldest retained and no frames exist in the partial window,
  // treat as expired rather than falling back to unrelated recent frames.
  if (rawFrames.length === 0 && targetedWindow) {
    if (
      temporalAnchor.historyStatus === "partial" ||
      (temporalAnchor.anchorAtMs !== undefined && temporalAnchor.anchorAtMs < oldestRetainedAtMs!)
    ) {
      return {
        temporalAnchor: { ...temporalAnchor, historyStatus: "expired" },
        ocrIntent,
        historyStatus: "expired",
        oldestRetainedAtMs,
        diagnostic:
          temporalAnchor.diagnostic ??
          `Requested window predates the ${formatRetentionMinutes(retentionMs)} in-memory frame buffer (oldest retained frame is at ${formatClockSeconds(oldestRetainedAtMs!)}).`,
        frames: [],
        selected: [],
        cropRegions,
        materializedCropCount: 0,
        highResMode,
      };
    }

    // No frames captured inside the narrow targeted window (e.g. gap between keyframes); expand
    // gently WITHOUT crossing directional anchors:
    // - `just_now`: never pull in 60s-old frames when the user asked about right now.
    // - `transcript_before`: expand only earlier (<= anchor/clampedEnd), never past the event.
    // - `transcript_after`: expand only later (>= anchor/clampedStart), never before the event.
    // - `relative_time` / `transcript_during`: expand symmetrically around the anchor.
    if (temporalAnchor.kind !== "just_now") {
      const safeNow =
        Number.isFinite(options.nowMs) && options.nowMs >= 0
          ? options.nowMs
          : (buffer.latest()?.atMs ?? clampedEnd);
      const anchor = temporalAnchor.anchorAtMs ?? clampedEnd;
      let expandStart: number;
      let expandEnd: number;
      if (temporalAnchor.kind === "transcript_before") {
        expandStart = Math.max(oldestRetainedAtMs!, clampedStart - 60_000);
        expandEnd = Math.min(safeNow, clampedEnd);
      } else if (temporalAnchor.kind === "transcript_after") {
        expandStart = Math.max(oldestRetainedAtMs!, clampedStart);
        expandEnd = Math.min(safeNow, clampedEnd + 60_000);
      } else {
        expandStart = Math.max(oldestRetainedAtMs!, anchor - 60_000);
        expandEnd = Math.min(safeNow, anchor + 60_000);
      }
      if (expandEnd >= expandStart) {
        rawFrames = buffer.between(expandStart, expandEnd);
      }
    }
  }

  if (rawFrames.length === 0) {
    return {
      temporalAnchor,
      ocrIntent,
      historyStatus: "empty",
      oldestRetainedAtMs,
      diagnostic: "No retained frames matched the requested time window.",
      frames: [],
      selected: [],
      cropRegions,
      materializedCropCount: 0,
      highResMode,
    };
  }

  const rankable: RankableFrame[] = [];
  let anyFrameHasHighDetail = false;
  for (const frame of rawFrames) {
    const meta = buffer.metadata(frame.id);
    const entry: RankableFrame = { frame };
    if (meta?.sharpness !== undefined) entry.sharpness = meta.sharpness;
    if (meta?.visualSignature) entry.visualSignature = meta.visualSignature;
    if (meta?.highDetailCropRect) anyFrameHasHighDetail = true;
    rankable.push(entry);
  }

  const plannedCropCount = initialCrops.explicit
    ? cropRegions.length
    : highResMode
      ? Math.max(
          cropRegions.length,
          ocrIntent.suggestedCrops.length + (anyFrameHasHighDetail || options.focusLuma ? 1 : 0),
          1,
        )
      : 0;

  const reserveCropSlots =
    highResMode && options.cropFrame && plannedCropCount > 0
      ? Math.min(2, plannedCropCount, Math.max(0, maxFrames - 1))
      : 0;

  const baseSelection = selectDistinctSharpFrames(rankable, {
    maxFrames: Math.max(1, maxFrames - reserveCropSlots),
    minVisualDistance: options.minVisualDistance,
    includeLatest: targetedWindow
      ? temporalAnchor.kind === "just_now"
      : (options.generalLookbackIncludeLatest ?? true),
    ...(temporalAnchor.anchorAtMs !== undefined ? { targetAtMs: temporalAnchor.anchorAtMs } : {}),
  });

  const selected: SelectedRecallFrame[] = [...baseSelection];
  const sharpestPick =
    baseSelection.length > 0
      ? baseSelection.reduce((best, item) => (item.sharpness > best.sharpness ? item : best))
      : undefined;

  if (highResMode && !initialCrops.explicit && sharpestPick) {
    const frameHighDetail = buffer.metadata(sharpestPick.frame.id)?.highDetailCropRect;
    cropRegions = normalizeRequestedCrops(
      options.highResCrop,
      ocrIntent,
      frameHighDetail,
      frameHighDetail ? undefined : options.focusLuma,
    ).cropRegions;
  }

  // Materialize high-resolution focused region crop(s) around the sharpest selected frame when
  // the plan asks for fine detail and a cropper is configured.
  let materializedCropCount = 0;
  if (reserveCropSlots > 0 && options.cropFrame && sharpestPick) {
    for (const region of cropRegions.slice(0, reserveCropSlots)) {
      let cropped: CameraFrame | Uint8Array | undefined;
      try {
        cropped = await options.cropFrame(sharpestPick.frame, region);
      } catch {
        continue;
      }
      if (!cropped) continue;
      const pixelRect = toPixelCropRect(sharpestPick.frame, region);
      const cropFrame: CameraFrame =
        cropped instanceof Uint8Array
          ? {
              id: `${sharpestPick.frame.id}-crop-${region.label}`,
              atMs: sharpestPick.frame.atMs,
              mime: "image/jpeg",
              bytes: cropped,
              width: pixelRect.width,
              height: pixelRect.height,
            }
          : cropped;
      selected.push({
        frame: cropFrame,
        sharpness: sharpestPick.sharpness,
        visualDistance: 1,
        isCrop: true,
        cropRegion: region,
      });
      materializedCropCount += 1;
    }
  }

  selected.sort((a, b) => a.frame.atMs - b.frame.atMs || (a.isCrop ? 1 : 0) - (b.isCrop ? 1 : 0));

  return {
    temporalAnchor,
    ocrIntent,
    historyStatus: temporalAnchor.historyStatus,
    oldestRetainedAtMs,
    ...(temporalAnchor.diagnostic ? { diagnostic: temporalAnchor.diagnostic } : {}),
    frames: selected.map((entry) => entry.frame),
    selected,
    cropRegions,
    materializedCropCount,
    highResMode,
  };
}
