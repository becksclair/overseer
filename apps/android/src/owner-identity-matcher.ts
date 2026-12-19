/**
 * Unified mobile (Android & iOS) enrolled-owner face matcher for multi-face live camera events.
 *
 * Shares the exact same `OwnerEmbedding` v1 + `face_recognition_sface_2021dec.onnx` (112x112
 * 5-keypoint ArcFace/SFace, cosine threshold `0.42`, tie margin `0.05`) contract as Desktop via
 * `@overseer/camera-vision`.
 *
 * Invariants:
 * - Strict 0–1 face idle: returns immediately with zero profile/model loads, zero base64 decodes,
 *   zero ONNX calls, and zero network posts whenever `faceCount < 2`.
 * - Lazy embedder initialization: SFace ONNX loads ONLY on the first `faceCount >= 2` event when an
 *   enrolled `OwnerEmbedding` and `cropsRgb112` are present.
 * - Privacy: `cropsRgb112` and embeddings stay strictly in transient on-device memory; ONLY coarse
 *   `{ faceCount, ownerFaceIndex?, ownerBox?, atMs }` is ever emitted.
 * - Never guesses: when all faces score below `0.42` or tie within margin, omits `ownerFaceIndex`
 *   and `ownerBox`.
 */
import {
  DEFAULT_OWNER_MATCH_MARGIN,
  DEFAULT_OWNER_MATCH_THRESHOLD,
  DEFAULT_OWNER_REVERIFY_INTERVAL_MS,
  DEFAULT_OWNER_TRACKING_IOU_THRESHOLD,
  DEFAULT_SFACE_MODEL_NAME,
  FACE_CROP_RGB_BYTES,
  createAlignedOwnerMatchState,
  loadOnnxFaceEmbedder,
  matchAlignedFaceCropsToOwner,
  ownerFaceLabelFromBox,
  resetAlignedOwnerMatchState,
  validateOwnerEmbedding,
  type FaceEmbedder,
  type OwnerEmbedding,
  type OwnerFaceBox,
} from "@overseer/camera-vision";
import type { NativeIdentityHintEvent, NativeIdentityHintPost } from "./live-camera.ts";

const DEFAULT_HINT_COOLDOWN_MS = 5_000;
const DEFAULT_MIN_HINT_INTERVAL_MS = 2_000;
const MAX_WIRE_FACE_COUNT = 32;

export interface MobileOwnerIdentityModelAssets {
  embedderBytes?: Uint8Array;
  embedderModelUrl?: string;
  embedderModelName?: string;
  wasmPaths?: string | Record<string, string>;
}

export interface MobileOwnerIdentityMatcherPorts {
  loadOwnerProfile(): Promise<OwnerEmbedding | null> | OwnerEmbedding | null;
  loadEmbedderModel?: () =>
    | Promise<MobileOwnerIdentityModelAssets | null>
    | MobileOwnerIdentityModelAssets
    | null;
  createEmbedder?: (
    assets: MobileOwnerIdentityModelAssets,
  ) =>
    | Promise<FaceEmbedder & { close?(): Promise<void> | void }>
    | (FaceEmbedder & { close?(): Promise<void> | void });
  sendIdentityHint(input: {
    cameraId: string;
    hint: NativeIdentityHintPost;
  }): Promise<{ accepted: boolean }>;
  threshold?: number;
  margin?: number;
  reverifyIntervalMs?: number;
  trackingIouThreshold?: number;
  hintCooldownMs?: number;
  minHintIntervalMs?: number;
  now?: () => number;
}

export interface MobileOwnerIdentityMatcher {
  /** Evaluates a native `identityHint` event and sends a coarse hint when allowed by cooldowns. */
  handleEvent(
    event: NativeIdentityHintEvent,
    fallbackCameraId?: string,
  ): Promise<NativeIdentityHintPost | null>;
  /** Clears tracking, cooldowns, and cached owner profile (e.g. on camera stop or re-enrollment). */
  reset(): void;
  /** Releases the ONNX embedder session and clears all transient state. */
  dispose(): Promise<void>;
  /** True once the SFace ONNX embedder has been lazily initialized. */
  isEmbedderLoaded(): boolean;
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function sanitizeBox(box: OwnerFaceBox | undefined): OwnerFaceBox | undefined {
  if (!box) return undefined;
  if (
    !Number.isFinite(box.xMin) ||
    !Number.isFinite(box.yMin) ||
    !Number.isFinite(box.xMax) ||
    !Number.isFinite(box.yMax)
  ) {
    return undefined;
  }
  const xMin = clamp01(Math.min(box.xMin, box.xMax));
  const yMin = clamp01(Math.min(box.yMin, box.yMax));
  const xMax = clamp01(Math.max(box.xMin, box.xMax));
  const yMax = clamp01(Math.max(box.yMin, box.yMax));
  if (!(xMax > xMin) || !(yMax > yMin)) return undefined;
  return { xMin, yMin, xMax, yMax };
}

/** Decodes a base64 112x112x3 RGB crop strictly in transient memory; returns `null` if invalid. */
export function decodeBase64CropRgb112(encoded: string | undefined): Uint8Array | null {
  if (typeof encoded !== "string" || encoded.length === 0) return null;
  try {
    let bytes: Uint8Array;
    if (typeof atob === "function") {
      const binary = atob(encoded);
      if (binary.length !== FACE_CROP_RGB_BYTES) return null;
      bytes = new Uint8Array(FACE_CROP_RGB_BYTES);
      for (let i = 0; i < FACE_CROP_RGB_BYTES; i += 1) {
        bytes[i] = binary.charCodeAt(i) & 0xff;
      }
    } else if (typeof Buffer !== "undefined") {
      const buf = Buffer.from(encoded, "base64");
      if (buf.byteLength !== FACE_CROP_RGB_BYTES) return null;
      bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } else {
      return null;
    }
    return bytes.length === FACE_CROP_RGB_BYTES ? bytes : null;
  } catch {
    return null;
  }
}

export function createMobileOwnerIdentityMatcher(
  ports: MobileOwnerIdentityMatcherPorts,
): MobileOwnerIdentityMatcher {
  const now = ports.now ?? (() => Date.now());
  const threshold = ports.threshold ?? DEFAULT_OWNER_MATCH_THRESHOLD;
  const margin = ports.margin ?? DEFAULT_OWNER_MATCH_MARGIN;
  const reverifyIntervalMs = Math.max(
    0,
    ports.reverifyIntervalMs ?? DEFAULT_OWNER_REVERIFY_INTERVAL_MS,
  );
  const trackingIouThreshold = ports.trackingIouThreshold ?? DEFAULT_OWNER_TRACKING_IOU_THRESHOLD;
  const hintCooldownMs = Math.max(0, ports.hintCooldownMs ?? DEFAULT_HINT_COOLDOWN_MS);
  const minHintIntervalMs = Math.max(0, ports.minHintIntervalMs ?? DEFAULT_MIN_HINT_INTERVAL_MS);

  const matchState = createAlignedOwnerMatchState();
  let generation = 0;
  let disposed = false;
  let inFlight = false;
  let activeCameraId: string | undefined;
  let lastSentKey: string | undefined;
  let lastSentAtMs = Number.NEGATIVE_INFINITY;

  let profileLoaded = false;
  let cachedProfile: OwnerEmbedding | null = null;
  let embedder: (FaceEmbedder & { close?(): Promise<void> | void }) | undefined;
  let embedderInitFailed = false;

  const resetTrackingAndCooldown = () => {
    resetAlignedOwnerMatchState(matchState);
    lastSentKey = undefined;
    lastSentAtMs = Number.NEGATIVE_INFINITY;
  };

  const ensureOwnerProfile = async (): Promise<OwnerEmbedding | null> => {
    if (profileLoaded) return cachedProfile;
    try {
      const loaded = await ports.loadOwnerProfile();
      cachedProfile = validateOwnerEmbedding(loaded);
      profileLoaded = true;
      return cachedProfile;
    } catch {
      return null;
    }
  };

  const ensureEmbedder = async (
    ownerProfile: OwnerEmbedding,
  ): Promise<(FaceEmbedder & { close?(): Promise<void> | void }) | undefined> => {
    if (embedder) return embedder;
    if (embedderInitFailed) return undefined;
    try {
      const assets = (await ports.loadEmbedderModel?.()) ?? null;
      if (!assets && !ports.createEmbedder) {
        embedderInitFailed = true;
        return undefined;
      }
      const resolvedAssets: MobileOwnerIdentityModelAssets = assets ?? {};
      if (ports.createEmbedder) {
        const created = await ports.createEmbedder(resolvedAssets);
        embedder = created;
        return created;
      }
      if (
        (!resolvedAssets.embedderBytes || resolvedAssets.embedderBytes.byteLength === 0) &&
        !resolvedAssets.embedderModelUrl
      ) {
        embedderInitFailed = true;
        return undefined;
      }
      const created = loadOnnxFaceEmbedder({
        ...(resolvedAssets.embedderBytes ? { modelBytes: resolvedAssets.embedderBytes } : {}),
        ...(resolvedAssets.embedderModelUrl ? { modelUrl: resolvedAssets.embedderModelUrl } : {}),
        modelName:
          resolvedAssets.embedderModelName ?? ownerProfile.model ?? DEFAULT_SFACE_MODEL_NAME,
        ...(resolvedAssets.wasmPaths ? { wasmPaths: resolvedAssets.wasmPaths } : {}),
        moduleLoader: () => import("onnxruntime-web/wasm"),
      });
      embedder = created;
      return created;
    } catch {
      embedderInitFailed = true;
      return undefined;
    }
  };

  return {
    async handleEvent(
      event: NativeIdentityHintEvent,
      fallbackCameraId?: string,
    ): Promise<NativeIdentityHintPost | null> {
      // Strict 0–1 face idle invariant: zero profile load, zero ONNX init, zero decode, zero network.
      if (disposed || !Number.isFinite(event.faceCount) || event.faceCount < 2) {
        if (matchState.matchedTrack || matchState.verification) {
          resetAlignedOwnerMatchState(matchState);
        }
        return null;
      }

      const cameraId = event.cameraId ?? fallbackCameraId;
      if (!cameraId || inFlight) return null;

      if (activeCameraId !== cameraId) {
        activeCameraId = cameraId;
        resetTrackingAndCooldown();
      }

      const faceCount = Math.min(MAX_WIRE_FACE_COUNT, Math.trunc(event.faceCount));
      const atMs = Number.isFinite(event.atMs) ? Math.max(0, Math.trunc(event.atMs)) : 0;
      const token = generation;
      inFlight = true;

      try {
        let ownerFaceIndex: number | undefined;
        let ownerBox: OwnerFaceBox | undefined;

        const rawBoxes = event.boxes ?? [];
        const canonicalBoxes: OwnerFaceBox[] = [];
        for (let i = 0; i < rawBoxes.length; i += 1) {
          const clean = sanitizeBox(rawBoxes[i]);
          if (clean) canonicalBoxes.push(clean);
        }

        const hasEncodedCrops = Array.isArray(event.cropsRgb112) && event.cropsRgb112.length > 0;
        if (hasEncodedCrops) {
          const profile = await ensureOwnerProfile();
          if (disposed || token !== generation) return null;

          if (profile) {
            const activeEmbedder = await ensureEmbedder(profile);
            if (disposed || token !== generation) return null;

            if (activeEmbedder) {
              const needsDecode =
                matchState.lastVerifyAtMs === undefined ||
                atMs < matchState.lastVerifyAtMs ||
                atMs - matchState.lastVerifyAtMs >= reverifyIntervalMs;
              const decodedCrops = needsDecode
                ? event.cropsRgb112!.map((encoded) => decodeBase64CropRgb112(encoded))
                : undefined;

              const match = await matchAlignedFaceCropsToOwner({
                atMs,
                faceCount,
                boxes: canonicalBoxes,
                ...(decodedCrops ? { cropsRgb112: decodedCrops } : {}),
                embedding: profile,
                embedder: activeEmbedder,
                threshold,
                margin,
                reverifyIntervalMs,
                trackingIouThreshold,
                state: matchState,
              });
              if (disposed || token !== generation) return null;

              if (match.status === "matched" && match.ownerFaceIndex !== undefined) {
                ownerFaceIndex = match.ownerFaceIndex;
                ownerBox = sanitizeBox(match.ownerBox ?? canonicalBoxes[match.ownerFaceIndex]);
              }
            }
          }
        } else if (
          event.ownerFaceIndex !== undefined &&
          Number.isInteger(event.ownerFaceIndex) &&
          event.ownerFaceIndex >= 0 &&
          event.ownerFaceIndex < faceCount
        ) {
          ownerFaceIndex = event.ownerFaceIndex;
          ownerBox = sanitizeBox(event.ownerBox ?? canonicalBoxes[event.ownerFaceIndex]);
        }

        const hint: NativeIdentityHintPost = {
          faceCount,
          ...(ownerFaceIndex !== undefined ? { ownerFaceIndex } : {}),
          ...(ownerFaceIndex !== undefined && ownerBox !== undefined ? { ownerBox } : {}),
          atMs,
        };

        const label = ownerBox ? ownerFaceLabelFromBox(ownerBox) : undefined;
        const key = `${hint.faceCount}:${label ?? (ownerFaceIndex !== undefined ? "matched" : "unknown")}`;
        const currentNow = now();
        if (currentNow - lastSentAtMs < minHintIntervalMs) {
          return null;
        }
        if (lastSentKey === key && currentNow - lastSentAtMs < hintCooldownMs) {
          return null;
        }

        lastSentKey = key;
        lastSentAtMs = currentNow;
        await ports.sendIdentityHint({ cameraId, hint }).catch(() => ({ accepted: false }));
        return hint;
      } finally {
        if (token === generation) {
          inFlight = false;
        }
      }
    },

    reset() {
      generation += 1;
      inFlight = false;
      activeCameraId = undefined;
      profileLoaded = false;
      cachedProfile = null;
      embedderInitFailed = false;
      resetTrackingAndCooldown();
    },

    async dispose() {
      disposed = true;
      generation += 1;
      inFlight = false;
      activeCameraId = undefined;
      profileLoaded = false;
      cachedProfile = null;
      resetTrackingAndCooldown();
      const oldEmbedder = embedder;
      embedder = undefined;
      if (oldEmbedder?.close) {
        try {
          await oldEmbedder.close();
        } catch {
          // Best-effort cleanup.
        }
      }
    },

    isEmbedderLoaded() {
      return embedder !== undefined;
    },
  };
}
