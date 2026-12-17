import type { FrameCandidate, LumaPlane } from "./contract.ts";

export interface KeptFrame {
  candidate: FrameCandidate;
  change: number;
  sharpness: number;
}

export interface ChangeFilter {
  offer(candidate: FrameCandidate): KeptFrame | undefined;
  flush(): KeptFrame | undefined;
  readonly lastKept: KeptFrame | undefined;
  readonly unchangedUntilMs: number | undefined;
  reset(): void;
}

export interface ChangeFilterOptions {
  windowMs?: number;
  threshold?: number;
  maxShift?: number;
}

const BLOCK_SIZE = 10;

// Chosen from 180 s of 4 fps kitchen footage: static noise stays far below this, while small
// objects and modest motion clear it. Kept deliberately low so a real change is not missed.
const DEFAULT_THRESHOLD = 0.04;

function assertLuma(luma: LumaPlane, label: string): void {
  const { width, height, data } = luma;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0)
    throw new Error(`${label} must have positive integer width and height`);
  if (data.length !== width * height)
    throw new Error(
      `${label} data length ${data.length} does not match ${width}x${height} (${width * height})`,
    );
}

function boxBlur(luma: LumaPlane): Float32Array {
  const { width, height, data } = luma;
  const horizontal = new Float32Array(width * height);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const left = data[row + (x > 0 ? x - 1 : 0)]!;
      const middle = data[row + x]!;
      const right = data[row + (x + 1 < width ? x + 1 : width - 1)]!;
      horizontal[row + x] = (left + middle + right) / 3;
    }
  }

  const blurred = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const above = (y > 0 ? y - 1 : 0) * width;
    const row = y * width;
    const below = (y + 1 < height ? y + 1 : height - 1) * width;
    for (let x = 0; x < width; x++) {
      blurred[row + x] =
        (horizontal[above + x]! + horizontal[row + x]! + horizontal[below + x]!) / 3;
    }
  }
  return blurred;
}

function center(plane: Float32Array): Float32Array {
  let total = 0;
  for (const value of plane) total += value;
  const mean = total / plane.length;
  for (let i = 0; i < plane.length; i++) plane[i] = plane[i]! - mean;
  return plane;
}

function shiftsByDistance(maxShift: number): [number, number][] {
  const shifts: [number, number][] = [];
  for (let dy = -maxShift; dy <= maxShift; dy++)
    for (let dx = -maxShift; dx <= maxShift; dx++) shifts.push([dx, dy]);
  shifts.sort((a, b) => a[0] * a[0] + a[1] * a[1] - (b[0] * b[0] + b[1] * b[1]));
  return shifts;
}

/**
 * Mean absolute difference after 3x3 blur, brightness removal and global shift alignment.
 * The score is the worst 10-pixel block, so a small changed object still registers strongly.
 */
export function changeBetween(a: LumaPlane, b: LumaPlane, maxShift = 2): number {
  assertLuma(a, "first luma plane");
  assertLuma(b, "second luma plane");
  if (a.width !== b.width || a.height !== b.height) return 1;
  if (!Number.isInteger(maxShift) || maxShift < 0)
    throw new Error(`maxShift must be a non-negative integer, got ${maxShift}`);

  const width = a.width;
  const height = a.height;
  const centeredA = center(boxBlur(a));
  const centeredB = center(boxBlur(b));

  let bestShift: [number, number] = [0, 0];
  let bestMean = Number.POSITIVE_INFINITY;
  for (const shift of shiftsByDistance(maxShift)) {
    const [dx, dy] = shift;
    const x0 = Math.max(0, -dx);
    const x1 = Math.min(width, width - dx);
    const y0 = Math.max(0, -dy);
    const y1 = Math.min(height, height - dy);
    if (x0 >= x1 || y0 >= y1) continue;

    let sum = 0;
    for (let y = y0; y < y1; y++) {
      const rowA = y * width;
      const rowB = (y + dy) * width + dx;
      for (let x = x0; x < x1; x++) sum += Math.abs(centeredA[rowA + x]! - centeredB[rowB + x]!);
    }
    const mean = sum / ((x1 - x0) * (y1 - y0));
    if (mean < bestMean) {
      bestMean = mean;
      bestShift = shift;
    }
  }

  const [dx, dy] = bestShift;
  const x0 = Math.max(0, -dx);
  const x1 = Math.min(width, width - dx);
  const y0 = Math.max(0, -dy);
  const y1 = Math.min(height, height - dy);
  const blocksX = Math.ceil(width / BLOCK_SIZE);
  const blocksY = Math.ceil(height / BLOCK_SIZE);
  const sums = new Float64Array(blocksX * blocksY);
  const counts = new Int32Array(blocksX * blocksY);

  for (let y = y0; y < y1; y++) {
    const rowA = y * width;
    const rowB = (y + dy) * width + dx;
    const blockRow = Math.floor(y / BLOCK_SIZE) * blocksX;
    for (let x = x0; x < x1; x++) {
      const block = blockRow + Math.floor(x / BLOCK_SIZE);
      sums[block] = sums[block]! + Math.abs(centeredA[rowA + x]! - centeredB[rowB + x]!);
      counts[block] = counts[block]! + 1;
    }
  }

  let score = 0;
  for (let i = 0; i < sums.length; i++) {
    if (counts[i] === 0) continue;
    const blockScore = sums[i]! / counts[i]! / 255;
    if (blockScore > score) score = blockScore;
  }
  return Math.min(1, score);
}

/** Variance of the 4-neighbour Laplacian over the interior pixels. */
export function sharpness(luma: LumaPlane): number {
  assertLuma(luma, "luma plane");
  const { width, height, data } = luma;
  if (width < 3 || height < 3) return 0;

  let sum = 0;
  let sumSquares = 0;
  let count = 0;
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      const laplacian =
        data[i - width]! + data[i + width]! + data[i - 1]! + data[i + 1]! - 4 * data[i]!;
      sum += laplacian;
      sumSquares += laplacian * laplacian;
      count++;
    }
  }
  const mean = sum / count;
  return Math.max(0, sumSquares / count - mean * mean);
}

export function createChangeFilter(options: ChangeFilterOptions = {}): ChangeFilter {
  const windowMs = options.windowMs ?? 500;
  const threshold = options.threshold ?? DEFAULT_THRESHOLD;
  const maxShift = options.maxShift ?? 2;

  let lastKept: KeptFrame | undefined;
  let unchangedUntilMs: number | undefined;
  let windowStartMs: number | undefined;
  let pending: KeptFrame[] = [];
  let lastOfferedAtMs: number | undefined;

  function closeWindow(): KeptFrame | undefined {
    const candidates = pending;
    pending = [];
    if (candidates.length === 0) return undefined;

    let best: KeptFrame | undefined;
    for (const entry of candidates) {
      if (entry.change < threshold) continue;
      if (!best || entry.sharpness > best.sharpness) best = entry;
    }
    const last = candidates[candidates.length - 1]!;
    if (best) {
      lastKept = best;
      unchangedUntilMs = undefined;
      return best;
    }
    unchangedUntilMs = last.candidate.frame.atMs;
    return undefined;
  }

  return {
    get lastKept() {
      return lastKept;
    },
    get unchangedUntilMs() {
      return unchangedUntilMs;
    },

    offer(candidate) {
      assertLuma(candidate.luma, "candidate luma plane");
      const atMs = candidate.frame.atMs;
      if (!Number.isFinite(atMs)) throw new Error(`Candidate time must be finite, got ${atMs}`);
      if (lastOfferedAtMs !== undefined && atMs < lastOfferedAtMs)
        throw new Error(`Candidate went backwards in time: ${atMs} ms after ${lastOfferedAtMs} ms`);
      lastOfferedAtMs = atMs;

      if (!lastKept) {
        const first: KeptFrame = {
          candidate,
          change: 1,
          sharpness: sharpness(candidate.luma),
        };
        lastKept = first;
        unchangedUntilMs = undefined;
        return first;
      }

      let closed: KeptFrame | undefined;
      if (windowStartMs !== undefined && atMs >= windowStartMs + windowMs) {
        closed = closeWindow();
        windowStartMs = atMs;
      }
      if (windowStartMs === undefined) windowStartMs = atMs;

      pending.push({
        candidate,
        change: changeBetween(candidate.luma, lastKept.candidate.luma, maxShift),
        sharpness: sharpness(candidate.luma),
      });
      return closed;
    },

    flush() {
      const result = closeWindow();
      windowStartMs = undefined;
      return result;
    },

    reset() {
      lastKept = undefined;
      unchangedUntilMs = undefined;
      windowStartMs = undefined;
      pending = [];
      lastOfferedAtMs = undefined;
    },
  };
}
