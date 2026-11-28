import { randomUUID } from "node:crypto";

export const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
export const MAX_SNAPSHOT_AX_CHARS = 8_000;
export const DEFAULT_SNAPSHOT_TTL_MS = 15 * 60_000;
export const DEFAULT_SNAPSHOT_ARM_WINDOW_MS = 20_000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface SnapshotPointer {
  x: number;
  y: number;
  insideWindow: boolean;
}

export interface SnapshotWindowMeta {
  id: number;
  title: string;
  bundleId?: string;
  ownerName: string;
  pid: number;
}

export interface EphemeralSnapshot {
  snapshotId: string;
  sessionId: string;
  ownerId: string;
  connectionEpoch: number;
  mime: "image/png";
  png: Buffer;
  imageWidth: number;
  imageHeight: number;
  window: SnapshotWindowMeta;
  axText?: string;
  axTruncated?: boolean;
  pointer?: SnapshotPointer;
  capturedAt: string;
  createdAt: number;
  expiresAt: number;
  armedUntil: number;
  clientGeneration?: number;
}

export type SnapshotMetadata = Omit<EphemeralSnapshot, "png" | "axText"> & {
  sizeBytes: number;
  hasAxText: boolean;
};

export interface SnapshotPutInput {
  sessionId: string;
  ownerId: string;
  connectionEpoch: number;
  png: Buffer;
  imageWidth: number;
  imageHeight: number;
  window: SnapshotWindowMeta;
  axText?: string;
  axTruncated?: boolean;
  pointer?: SnapshotPointer;
  capturedAt?: string;
  armWindowMs?: number;
  clientGeneration?: number;
}

export function isValidPng(bytes: Buffer): boolean {
  return (
    bytes.length >= PNG_SIGNATURE.length &&
    bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  );
}

function cleanShort(value: string, max: number): string {
  return value
    .replace(/[\r\n\0]+/gu, " ")
    .trim()
    .slice(0, max);
}

/**
 * Ephemeral in-memory snapshot buffer fenced by session, owner, and connection epoch.
 * Never persists raw screenshot bytes or accessibility text to SQLite or disk.
 */
export class SnapshotStore {
  private readonly bySession = new Map<string, EphemeralSnapshot[]>();
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly maxPerSession: number;
  private readonly ttlMs: number;
  private readonly armWindowMs: number;
  private readonly now: () => number;

  constructor(
    options: {
      maxPerSession?: number;
      ttlMs?: number;
      armWindowMs?: number;
      now?: () => number;
    } = {},
  ) {
    this.maxPerSession = Math.max(1, options.maxPerSession ?? 1);
    this.ttlMs = options.ttlMs ?? DEFAULT_SNAPSHOT_TTL_MS;
    this.armWindowMs = options.armWindowMs ?? DEFAULT_SNAPSHOT_ARM_WINDOW_MS;
    this.now = options.now ?? Date.now;
  }

  put(input: SnapshotPutInput, beforeStore?: () => void): SnapshotMetadata {
    this.sweep();
    if (!isValidPng(input.png)) throw new Error("Snapshot payload must be a valid PNG image");
    if (input.png.length > MAX_SNAPSHOT_BYTES)
      throw new Error(`Snapshot exceeds ${MAX_SNAPSHOT_BYTES} bytes`);
    if (
      !Number.isInteger(input.imageWidth) ||
      input.imageWidth < 1 ||
      !Number.isInteger(input.imageHeight) ||
      input.imageHeight < 1
    )
      throw new Error("Snapshot image dimensions must be positive integers");
    if (!Number.isInteger(input.window.id) || !Number.isInteger(input.window.pid))
      throw new Error("Snapshot window identity is invalid");

    const ownerName = cleanShort(input.window.ownerName, 160);
    if (!ownerName) throw new Error("Snapshot window ownerName is required");
    const title = cleanShort(input.window.title ?? "", 240);
    const bundleId = input.window.bundleId ? cleanShort(input.window.bundleId, 160) : undefined;
    const rawAx = typeof input.axText === "string" ? input.axText.trim() : "";
    const axText = rawAx ? rawAx.slice(0, MAX_SNAPSHOT_AX_CHARS) : undefined;
    const axTruncated = Boolean(input.axTruncated || rawAx.length > MAX_SNAPSHOT_AX_CHARS);
    const createdAt = this.now();
    const record: EphemeralSnapshot = {
      snapshotId: randomUUID(),
      sessionId: input.sessionId,
      ownerId: input.ownerId,
      connectionEpoch: input.connectionEpoch,
      mime: "image/png",
      png: Buffer.from(input.png),
      imageWidth: input.imageWidth,
      imageHeight: input.imageHeight,
      window: {
        id: input.window.id,
        title,
        ...(bundleId ? { bundleId } : {}),
        ownerName,
        pid: input.window.pid,
      },
      ...(axText ? { axText, axTruncated } : {}),
      ...(input.pointer ? { pointer: input.pointer } : {}),
      capturedAt: input.capturedAt ?? new Date(createdAt).toISOString(),
      createdAt,
      expiresAt: createdAt + this.ttlMs,
      armedUntil: createdAt + (input.armWindowMs ?? this.armWindowMs),
      ...(input.clientGeneration !== undefined ? { clientGeneration: input.clientGeneration } : {}),
    };
    beforeStore?.();
    const existing = this.bySession.get(input.sessionId) ?? [];
    existing.push(record);
    while (existing.length > this.maxPerSession) existing.shift();
    this.replace(input.sessionId, existing);
    return this.toMetadata(record);
  }

  latest(sessionId: string): EphemeralSnapshot | undefined {
    this.sweep(sessionId);
    const list = this.bySession.get(sessionId);
    return list && list.length > 0 ? list[list.length - 1] : undefined;
  }

  list(sessionId: string): readonly EphemeralSnapshot[] {
    this.sweep(sessionId);
    return [...(this.bySession.get(sessionId) ?? [])];
  }

  get(sessionId: string, snapshotId: string): EphemeralSnapshot | undefined {
    this.sweep(sessionId);
    return this.bySession.get(sessionId)?.find((entry) => entry.snapshotId === snapshotId);
  }

  hasActive(sessionId: string): boolean {
    return this.latest(sessionId) !== undefined;
  }

  clear(sessionId: string): boolean {
    if (!this.bySession.has(sessionId)) return false;
    this.replace(sessionId, []);
    return true;
  }

  /** Remove only snapshots older than `minClientGeneration`, preserving newer captures. */
  clearBeforeGeneration(sessionId: string, minClientGeneration: number): boolean {
    const list = this.bySession.get(sessionId);
    if (!list) return false;
    const kept = list.filter((entry) => (entry.clientGeneration ?? -1) >= minClientGeneration);
    if (kept.length === list.length) return false;
    this.replace(sessionId, kept);
    return true;
  }

  remove(sessionId: string, snapshotId: string): boolean {
    const list = this.bySession.get(sessionId);
    if (!list) return false;
    const kept = list.filter((entry) => entry.snapshotId !== snapshotId);
    if (kept.length === list.length) return false;
    this.replace(sessionId, kept);
    return true;
  }

  clearByConnection(sessionId: string, connectionEpoch: number): boolean {
    const list = this.bySession.get(sessionId);
    if (!list) return false;
    const kept = list.filter((entry) => entry.connectionEpoch !== connectionEpoch);
    if (kept.length === list.length) return false;
    this.replace(sessionId, kept);
    return true;
  }

  clearAll(): void {
    for (const timer of this.expiryTimers.values()) clearTimeout(timer);
    this.expiryTimers.clear();
    this.bySession.clear();
  }

  sweep(sessionId?: string): void {
    const current = this.now();
    const sessions = sessionId ? [sessionId] : [...this.bySession.keys()];
    for (const id of sessions) {
      const list = this.bySession.get(id);
      if (!list) continue;
      const alive = list.filter((entry) => entry.expiresAt > current);
      if (alive.length !== list.length) this.replace(id, alive);
    }
  }

  private replace(sessionId: string, list: EphemeralSnapshot[]): void {
    clearTimeout(this.expiryTimers.get(sessionId));
    if (list.length === 0) {
      this.expiryTimers.delete(sessionId);
      this.bySession.delete(sessionId);
      return;
    }
    this.bySession.set(sessionId, list);
    const expiresAt = Math.min(...list.map((snapshot) => snapshot.expiresAt));
    const timer = setTimeout(
      () => {
        const current = this.now();
        const retained = this.bySession.get(sessionId) ?? [];
        this.replace(
          sessionId,
          retained.filter((snapshot) => snapshot.expiresAt > current),
        );
      },
      Math.max(1, expiresAt - this.now()),
    );
    this.expiryTimers.set(sessionId, timer.unref());
  }

  private toMetadata(record: EphemeralSnapshot): SnapshotMetadata {
    const { png, axText, ...rest } = record;
    return {
      ...rest,
      sizeBytes: png.length,
      hasAxText: Boolean(axText),
    };
  }
}
