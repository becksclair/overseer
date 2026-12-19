import type { CameraFrame, Observation, SceneMs } from "./contract.ts";

export interface FrameBufferOptions {
  denseMs?: number;
  keyMs?: number;
  maxBytes?: number;
}

export interface FrameBufferStats {
  denseFrames: number;
  keyFrames: number;
  bytes: number;
  observations: number;
  thinned: number;
}

/** Normalized `[0..1]` crop region relative to full frame dimensions. */
export interface NormalizedCropRect {
  /** Normalized left coordinate in [0, 1). */
  x: number;
  /** Normalized top coordinate in [0, 1). */
  y: number;
  /** Normalized width in (0, 1]. */
  width: number;
  /** Normalized height in (0, 1]. */
  height: number;
  /** Short descriptive label for the region (e.g. "center", "top-left", "high-detail"). */
  label: string;
}

/** Optional lightweight metadata stored alongside a retained frame in RAM (never serialized). */
export interface FrameMetadata {
  /** Precomputed local sharpness score (e.g. Laplacian variance over luma plane). */
  sharpness?: number;
  /** Compact mean-centered grayscale signature for fast visual distinctiveness ranking. */
  visualSignature?: Uint8Array;
  /** Precomputed highest-detail crop region for this frame (derived from its own luma plane). */
  highDetailCropRect?: NormalizedCropRect;
  /** Optional wall/session clock timestamp when the frame was received. */
  capturedAtWallMs?: number;
  /** Optional capture source label. */
  source?: "camera" | "screen";
}

const DEFAULT_DENSE_MS = 10_000;
const DEFAULT_KEY_MS = 600_000;
const DEFAULT_MAX_BYTES = 96 * 1024 * 1024;
const DENSE_THIN_AGE_MS = 2_000;

interface Entry {
  frame: CameraFrame;
  key: boolean;
  metadata?: FrameMetadata;
}

export class FrameBuffer {
  readonly #denseMs: number;
  readonly #keyMs: number;
  readonly #maxBytes: number;

  #entries: Entry[] = [];
  #byId = new Map<string, Entry>();
  #newestAtMs: SceneMs | undefined;
  #observations: Observation[] = [];
  #bytes = 0;
  #thinned = 0;
  #forgot = false;
  #hasExpiredKeyWindow = false;

  constructor(options: FrameBufferOptions = {}) {
    this.#denseMs = options.denseMs ?? DEFAULT_DENSE_MS;
    this.#keyMs = options.keyMs ?? DEFAULT_KEY_MS;
    this.#maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  }

  add(frame: CameraFrame, metadata?: FrameMetadata): void {
    const size = frame.bytes.byteLength;
    if (size > this.#maxBytes)
      throw new Error(`Frame ${frame.id} is ${size} bytes, larger than maxBytes ${this.#maxBytes}`);
    if (this.#newestAtMs !== undefined && frame.atMs < this.#newestAtMs)
      throw new Error(
        `Frame ${frame.id} went backwards in time: ${frame.atMs} ms after ${this.#newestAtMs} ms`,
      );
    if (this.#byId.has(frame.id)) throw new Error(`Frame ${frame.id} is already in the buffer`);

    const entry: Entry = metadata ? { frame, key: false, metadata } : { frame, key: false };
    this.#entries.push(entry);
    this.#byId.set(frame.id, entry);
    this.#bytes += size;
    this.#newestAtMs = frame.atMs;

    this.#expire();
    this.#thin();
  }

  keep(frameId: string): void {
    const entry = this.#byId.get(frameId);
    if (!entry) throw new Error(`Cannot keep unknown or expired frame ${frameId}`);
    entry.key = true;
  }

  note(observation: Observation): void {
    this.#observations.push(observation);
  }

  latest(): CameraFrame | undefined {
    return this.#entries[this.#entries.length - 1]?.frame;
  }

  oldest(): CameraFrame | undefined {
    return this.#entries[0]?.frame;
  }

  frame(id: string): CameraFrame | undefined {
    return this.#byId.get(id)?.frame;
  }

  metadata(id: string): FrameMetadata | undefined {
    return this.#byId.get(id)?.metadata;
  }

  /** All retained frames oldest-first. */
  all(): readonly CameraFrame[] {
    return this.#entries.map((entry) => entry.frame);
  }

  /** Keyframe retention horizon in ms (defaults to 600,000 ms = 10 minutes). */
  retentionMs(): number {
    return this.#keyMs;
  }

  between(fromMs: SceneMs, toMs: SceneMs): readonly CameraFrame[] {
    return this.#entries
      .filter((entry) => entry.frame.atMs >= fromMs && entry.frame.atMs <= toMs)
      .map((entry) => entry.frame);
  }

  /** Whether entries have been dropped for being as old as the oldest frames kept. */
  get forgot(): boolean {
    return this.#forgot;
  }

  /** Whether any frame has expired beyond the full keyframe retention window (`keyMs`). */
  get hasExpiredKeyWindow(): boolean {
    return this.#hasExpiredKeyWindow;
  }

  observations(
    options: { knownAtMs?: SceneMs; fromMs?: SceneMs; toMs?: SceneMs } = {},
  ): readonly Observation[] {
    return this.#observations
      .filter((observation) => {
        if (options.knownAtMs !== undefined && observation.availableAtMs > options.knownAtMs)
          return false;
        if (options.fromMs !== undefined && observation.toMs < options.fromMs) return false;
        if (options.toMs !== undefined && observation.fromMs > options.toMs) return false;
        return true;
      })
      .toSorted(
        (a, b) =>
          a.fromMs - b.fromMs || a.availableAtMs - b.availableAtMs || a.id.localeCompare(b.id),
      );
  }

  clear(): void {
    this.#entries = [];
    this.#byId.clear();
    this.#newestAtMs = undefined;
    this.#observations = [];
    this.#bytes = 0;
    this.#thinned = 0;
    this.#forgot = false;
    this.#hasExpiredKeyWindow = false;
  }

  stats(): FrameBufferStats {
    let denseFrames = 0;
    let keyFrames = 0;
    for (const entry of this.#entries) {
      if (entry.key) keyFrames++;
      else denseFrames++;
    }
    return {
      denseFrames,
      keyFrames,
      bytes: this.#bytes,
      observations: this.#observations.length,
      thinned: this.#thinned,
    };
  }

  toJSON(): FrameBufferStats {
    return this.stats();
  }

  #remove(entry: Entry): void {
    const index = this.#entries.indexOf(entry);
    if (index >= 0) this.#entries.splice(index, 1);
    this.#byId.delete(entry.frame.id);
    this.#bytes -= entry.frame.bytes.byteLength;
  }

  #expire(): void {
    if (this.#newestAtMs === undefined) return;
    const newest = this.#newestAtMs;
    const expired = this.#entries.filter((entry) => {
      const age = newest - entry.frame.atMs;
      return entry.key ? age > this.#keyMs : age > this.#denseMs;
    });
    for (const entry of expired) {
      if (newest - entry.frame.atMs > this.#keyMs) this.#hasExpiredKeyWindow = true;
      this.#remove(entry);
    }

    // Without its frames an entry can no longer be checked, and every look reads the whole log.
    const kept = this.#observations.filter(({ toMs }) => newest - toMs <= this.#keyMs);
    if (kept.length < this.#observations.length) this.#forgot = true;
    this.#observations = kept;
  }

  #thin(): void {
    if (this.#newestAtMs === undefined) return;
    const newest = this.#newestAtMs;

    while (this.#bytes > this.#maxBytes) {
      const oldDense = this.#entries.find(
        (entry) => !entry.key && newest - entry.frame.atMs > DENSE_THIN_AGE_MS,
      );
      if (oldDense) {
        this.#remove(oldDense);
        continue;
      }

      const keys = this.#entries.filter((entry) => entry.key);
      const firstKey = keys[0];
      const newestEntry = this.#entries[this.#entries.length - 1];
      let victim: Entry | undefined;
      let victimGap = Number.POSITIVE_INFINITY;
      for (let i = 1; i < keys.length; i++) {
        const key = keys[i]!;
        if (key === newestEntry) continue;
        const previous = keys[i - 1]!;
        const next = keys[i + 1]?.frame.atMs ?? newest;
        const gap = next - previous.frame.atMs;
        if (gap < victimGap) {
          victimGap = gap;
          victim = key;
        }
      }
      if (!victim || victim === firstKey) break;

      this.#remove(victim);
      this.#thinned++;
    }
  }
}
