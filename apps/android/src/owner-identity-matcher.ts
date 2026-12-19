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
const DEFAULT_PROFILE_FRESHNESS_MS = 30_000;
const MAX_WIRE_FACE_COUNT = 32;

/** Shared by the native profile sync and the matcher's optional local cache. */
export function createOwnerProfileFreshness(
  freshnessMs = DEFAULT_PROFILE_FRESHNESS_MS,
  now = () => performance.now(),
) {
  let loadedAt: { monotonic: number; wall: number } | undefined;
  return {
    get loaded() {
      return loadedAt !== undefined;
    },
    markLoaded() {
      loadedAt = { monotonic: now(), wall: Date.now() };
    },
    clear() {
      loadedAt = undefined;
    },
    isFresh() {
      if (!loadedAt || freshnessMs <= 0) return false;
      // WebView's monotonic clock can pause in sleep. Wall time can expire a grant
      // sooner, never extend it; a backwards jump on either clock forces a refresh.
      const elapsed = now() - loadedAt.monotonic;
      const wallElapsed = Date.now() - loadedAt.wall;
      return elapsed >= 0 && elapsed < freshnessMs && wallElapsed >= 0 && wallElapsed < freshnessMs;
    },
  };
}

type ClosableFaceEmbedder = FaceEmbedder & { ready?(): Promise<void> };

/**
 * Resolves the Capacitor-local ONNX Runtime WASM binary (`./ort-wasm/ort-wasm-simd-threaded.wasm`)
 * against the WebView's `'self'` origin. Returning `{ wasm }` (without an external `.mjs` path)
 * ensures `ort.wasm.bundle.min.mjs` uses its Vite-bundled JS loader so iOS WKWebView never
 * dynamically imports `.mjs` (which `@capacitor/ios` lacks a MIME mapping for).
 */
export function defaultMobileOnnxWasmPaths(
  locationHref: string | undefined = globalThis.location?.href,
): { wasm: string } {
  const base =
    typeof locationHref === "string" && locationHref.length > 0
      ? locationHref
      : "https://localhost/";
  try {
    return { wasm: new URL("./ort-wasm/ort-wasm-simd-threaded.wasm", base).href };
  } catch {
    return { wasm: "./ort-wasm/ort-wasm-simd-threaded.wasm" };
  }
}

export interface MobileOwnerIdentityModelAssets {
  embedderBytes?: Uint8Array;
  embedderModelUrl?: string;
  embedderModelName?: string;
  wasmPaths?: string | Record<string, string>;
}

export interface MobileOwnerIdentityMatcherPorts {
  loadOwnerProfile(): Promise<OwnerEmbedding | null> | OwnerEmbedding | null;
  currentRevision?: () => string | null;
  loadEmbedderModel?: () =>
    | Promise<MobileOwnerIdentityModelAssets | null>
    | MobileOwnerIdentityModelAssets
    | null;
  createEmbedder?: (
    assets: MobileOwnerIdentityModelAssets,
  ) => Promise<ClosableFaceEmbedder> | ClosableFaceEmbedder;
  onnxModuleLoader?: () => Promise<unknown>;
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
  profileFreshnessMs?: number;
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
  /** Releases the loaded ONNX embedder session from RAM while keeping the matcher reusable. */
  releaseEmbedder(): Promise<void>;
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

const sameOwnerProfile = (a: OwnerEmbedding | null, b: OwnerEmbedding | null): boolean => {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.version !== b.version ||
    a.model !== b.model ||
    a.dims !== b.dims ||
    a.enrolledAt !== b.enrolledAt ||
    a.vector.length !== b.vector.length
  ) {
    return false;
  }
  for (let i = 0; i < a.vector.length; i += 1) {
    if (a.vector[i] !== b.vector[i]) return false;
  }
  return true;
};

export function createMobileOwnerIdentityMatcher(
  ports: MobileOwnerIdentityMatcherPorts,
): MobileOwnerIdentityMatcher {
  const now = ports.now ?? (() => performance.now());
  const threshold = ports.threshold ?? DEFAULT_OWNER_MATCH_THRESHOLD;
  const margin = ports.margin ?? DEFAULT_OWNER_MATCH_MARGIN;
  const reverifyIntervalMs = Math.max(
    0,
    ports.reverifyIntervalMs ?? DEFAULT_OWNER_REVERIFY_INTERVAL_MS,
  );
  const trackingIouThreshold = ports.trackingIouThreshold ?? DEFAULT_OWNER_TRACKING_IOU_THRESHOLD;
  const hintCooldownMs = Math.max(0, ports.hintCooldownMs ?? DEFAULT_HINT_COOLDOWN_MS);
  const minHintIntervalMs = Math.max(0, ports.minHintIntervalMs ?? DEFAULT_MIN_HINT_INTERVAL_MS);
  const freshness = createOwnerProfileFreshness(ports.profileFreshnessMs, now);

  let matchState = createAlignedOwnerMatchState();
  let generation = 0;
  let disposed = false;
  let inFlight = false;
  let activeCameraId: string | undefined;
  let lastSentKey: string | undefined;
  let lastSentAtMs = Number.NEGATIVE_INFINITY;

  let sawIdleFaces = false;
  let cachedProfile: OwnerEmbedding | null = null;
  let embedder: ClosableFaceEmbedder | undefined;
  let embedderPromise: Promise<ClosableFaceEmbedder | undefined> | undefined;
  let embedderInitFailed = false;

  const closeEmbedder = async (target: ClosableFaceEmbedder | undefined): Promise<void> => {
    if (!target?.close) return;
    try {
      await target.close();
    } catch {
      // Best-effort cleanup.
    }
  };

  const releaseCurrentEmbedder = async (): Promise<void> => {
    const oldEmbedder = embedder;
    embedder = undefined;
    embedderInitFailed = false;
    await closeEmbedder(oldEmbedder);
  };

  const resetTrackingAndCooldown = () => {
    resetAlignedOwnerMatchState(matchState);
    matchState = createAlignedOwnerMatchState();
    lastSentKey = undefined;
    lastSentAtMs = Number.NEGATIVE_INFINITY;
  };

  const ensureOwnerProfile = async (token: number): Promise<OwnerEmbedding | null> => {
    if (disposed || token !== generation) return null;
    if (!sawIdleFaces && freshness.isFresh()) return cachedProfile;
    try {
      const loaded = await ports.loadOwnerProfile();
      if (disposed || token !== generation) return null;
      const validated = validateOwnerEmbedding(loaded);
      const changed = !sameOwnerProfile(cachedProfile, validated);
      cachedProfile = validated;
      freshness.markLoaded();
      sawIdleFaces = false;
      if (changed) {
        resetAlignedOwnerMatchState(matchState);
        lastSentKey = undefined;
        lastSentAtMs = Number.NEGATIVE_INFINITY;
      }
      if (!validated && embedder) {
        await releaseCurrentEmbedder();
      }
      return cachedProfile;
    } catch {
      return null;
    }
  };

  const ensureEmbedder = async (
    ownerProfile: OwnerEmbedding,
    token: number,
  ): Promise<ClosableFaceEmbedder | undefined> => {
    while (true) {
      if (disposed || token !== generation) return undefined;
      if (embedder) return embedder;
      if (embedderInitFailed) return undefined;
      if (embedderPromise) {
        await embedderPromise;
        continue;
      }

      let pending: Promise<ClosableFaceEmbedder | undefined> | undefined;
      pending = (async (): Promise<ClosableFaceEmbedder | undefined> => {
        try {
          const assets = (await ports.loadEmbedderModel?.()) ?? null;
          if (disposed || token !== generation) return undefined;
          if (!assets && !ports.createEmbedder) {
            if (!disposed && token === generation) embedderInitFailed = true;
            return undefined;
          }
          const resolvedAssets: MobileOwnerIdentityModelAssets = assets ?? {};
          let created: ClosableFaceEmbedder;
          if (ports.createEmbedder) {
            created = await ports.createEmbedder(resolvedAssets);
            if (disposed || token !== generation) {
              await closeEmbedder(created);
              return undefined;
            }
          } else {
            if (
              (!resolvedAssets.embedderBytes || resolvedAssets.embedderBytes.byteLength === 0) &&
              !resolvedAssets.embedderModelUrl
            ) {
              if (!disposed && token === generation) embedderInitFailed = true;
              return undefined;
            }
            created = loadOnnxFaceEmbedder({
              ...(resolvedAssets.embedderBytes ? { modelBytes: resolvedAssets.embedderBytes } : {}),
              ...(resolvedAssets.embedderModelUrl
                ? { modelUrl: resolvedAssets.embedderModelUrl }
                : {}),
              modelName:
                resolvedAssets.embedderModelName ?? ownerProfile.model ?? DEFAULT_SFACE_MODEL_NAME,
              wasmPaths: resolvedAssets.wasmPaths ?? defaultMobileOnnxWasmPaths(),
              moduleLoader: ports.onnxModuleLoader ?? (() => import("onnxruntime-web/wasm")),
            });
          }
          // ONNX session creation is lazy. Finish it before checking permission to infer.
          try {
            await created.ready?.();
          } catch (error) {
            await closeEmbedder(created);
            throw error;
          }
          if (disposed || token !== generation) {
            await closeEmbedder(created);
            return undefined;
          }
          if (embedder) {
            await closeEmbedder(created);
            return embedder;
          }
          embedder = created;
          return created;
        } catch {
          if (!disposed && token === generation) {
            embedderInitFailed = true;
          }
          return undefined;
        } finally {
          if (embedderPromise === pending) {
            embedderPromise = undefined;
          }
        }
      })();
      embedderPromise = pending;

      const created = await pending;
      if (disposed || token !== generation) return undefined;
      return created;
    }
  };

  return {
    async handleEvent(
      event: NativeIdentityHintEvent,
      fallbackCameraId?: string,
    ): Promise<NativeIdentityHintPost | null> {
      // Strict 0–1 face idle invariant: zero profile load, zero ONNX init, zero decode, zero network.
      if (disposed || !Number.isFinite(event.faceCount) || event.faceCount < 2) {
        if (freshness.loaded) {
          sawIdleFaces = true;
        }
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
      const state = matchState;
      inFlight = true;

      try {
        let ownerFaceIndex: number | undefined;
        let ownerBox: OwnerFaceBox | undefined;

        const rawBoxes = event.boxes ?? [];
        const rawCrops = Array.isArray(event.cropsRgb112) ? event.cropsRgb112 : undefined;
        const alignedBoxes: OwnerFaceBox[] = [];
        const alignedEncodedCrops: Array<string | undefined> = [];
        const alignedOriginalIndices: number[] = [];

        if (rawBoxes.length > 0) {
          // Filter (box, crop) pairs together so a malformed box never shifts crop indices.
          for (let i = 0; i < rawBoxes.length; i += 1) {
            const clean = sanitizeBox(rawBoxes[i]);
            if (!clean) continue;
            alignedBoxes.push(clean);
            alignedOriginalIndices.push(i);
            if (rawCrops) alignedEncodedCrops.push(rawCrops[i]);
          }
        } else if (rawCrops) {
          for (let i = 0; i < rawCrops.length; i += 1) {
            alignedEncodedCrops.push(rawCrops[i]);
            alignedOriginalIndices.push(i);
          }
        }

        const hasEncodedCrops = alignedEncodedCrops.some(
          (encoded) => typeof encoded === "string" && encoded.length > 0,
        );
        if (hasEncodedCrops) {
          const profile = await ensureOwnerProfile(token);
          if (disposed || token !== generation) return null;

          if (profile) {
            const revision = ports.currentRevision?.();
            const grantStillValid = async () => {
              const current = await ensureOwnerProfile(token);
              return (
                sameOwnerProfile(profile, current) &&
                revision !== null &&
                revision === ports.currentRevision?.()
              );
            };
            const activeEmbedder = await ensureEmbedder(profile, token);
            // Loading the model can outlast the sync's grant, even without an opt-out event.
            const canInfer = activeEmbedder && (await grantStillValid());
            if (disposed || token !== generation) return null;

            if (canInfer) {
              const needsDecode =
                state.lastVerifyAtMs === undefined ||
                atMs < state.lastVerifyAtMs ||
                atMs - state.lastVerifyAtMs >= reverifyIntervalMs;
              const decodedCrops = needsDecode
                ? alignedEncodedCrops.map((encoded) => decodeBase64CropRgb112(encoded))
                : undefined;

              let expired = false;
              const match = await matchAlignedFaceCropsToOwner({
                atMs,
                faceCount,
                boxes: alignedBoxes,
                ...(decodedCrops ? { cropsRgb112: decodedCrops } : {}),
                embedding: profile,
                embedder: {
                  ...activeEmbedder,
                  async embed(tensor) {
                    // The previous crop may have spent the remaining grant in inference.
                    if (expired || !(await grantStillValid()) || disposed || token !== generation) {
                      expired = true;
                      throw new Error("Owner profile expired");
                    }
                    return activeEmbedder.embed(tensor);
                  },
                },
                threshold,
                margin,
                reverifyIntervalMs,
                trackingIouThreshold,
                state,
              });
              const canPublish =
                !expired && match.status === "matched" && (await grantStillValid());
              if (!canPublish && (expired || match.status === "matched"))
                resetAlignedOwnerMatchState(state);
              if (disposed || token !== generation) return null;

              if (canPublish && match.ownerFaceIndex !== undefined) {
                const mappedIndex =
                  alignedOriginalIndices[match.ownerFaceIndex] ?? match.ownerFaceIndex;
                if (mappedIndex >= 0 && mappedIndex < faceCount) {
                  ownerFaceIndex = mappedIndex;
                  ownerBox = sanitizeBox(match.ownerBox ?? alignedBoxes[match.ownerFaceIndex]);
                }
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
          ownerBox = sanitizeBox(event.ownerBox ?? rawBoxes[event.ownerFaceIndex]);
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
        if (disposed || token !== generation) return null;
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
      freshness.clear();
      sawIdleFaces = false;
      cachedProfile = null;
      embedderInitFailed = false;
      resetTrackingAndCooldown();
    },

    async releaseEmbedder() {
      generation += 1;
      inFlight = false;
      freshness.clear();
      sawIdleFaces = false;
      cachedProfile = null;
      resetTrackingAndCooldown();
      await releaseCurrentEmbedder();
    },

    async dispose() {
      disposed = true;
      generation += 1;
      inFlight = false;
      activeCameraId = undefined;
      freshness.clear();
      sawIdleFaces = false;
      cachedProfile = null;
      resetTrackingAndCooldown();
      await releaseCurrentEmbedder();
    },

    isEmbedderLoaded() {
      return embedder !== undefined;
    },
  };
}
