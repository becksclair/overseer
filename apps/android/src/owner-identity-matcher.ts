/**
 * Match native-aligned RGB crops locally. Only coarse matches and unidentified groups leave
 * the device. Profiles, crops and ONNX sessions are scoped to a single live camera.
 */
import {
  DEFAULT_OWNER_MATCH_MARGIN,
  DEFAULT_OWNER_MATCH_THRESHOLD,
  DEFAULT_OWNER_REVERIFY_INTERVAL_MS,
  DEFAULT_OWNER_TRACKING_IOU_THRESHOLD,
  DEFAULT_SFACE_MODEL_NAME,
  FACE_CROP_RGB_BYTES,
  IDENTITY_HINT_COOLDOWN_MS,
  IDENTITY_HINT_MIN_INTERVAL_MS,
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

const MAX_WIRE_FACE_COUNT = 32;
const DEFAULT_PROFILE_FRESHNESS_MS = 15_000;

function createOwnerProfileFreshness(
  freshnessMs = DEFAULT_PROFILE_FRESHNESS_MS,
  now = () => performance.now(),
) {
  let loadedAt: { monotonic: number; wall: number } | undefined;
  return {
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

// Use ORT's bundled JS glue. WKWebView may serve standalone .mjs assets as octet-stream.
export function defaultMobileOnnxWasmPaths(): { wasm: string } {
  return {
    wasm: new URL("onnxruntime-web/ort-wasm-simd-threaded.wasm", import.meta.url).href,
  };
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
  }): Promise<{ accepted: boolean; denied?: boolean }>;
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
  handleEvent(event: NativeIdentityHintEvent): Promise<NativeIdentityHintPost | null>;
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
  const hintCooldownMs = Math.max(0, ports.hintCooldownMs ?? IDENTITY_HINT_COOLDOWN_MS);
  const minHintIntervalMs = Math.max(0, ports.minHintIntervalMs ?? IDENTITY_HINT_MIN_INTERVAL_MS);

  const freshness = createOwnerProfileFreshness(ports.profileFreshnessMs, now);
  let matchState = createAlignedOwnerMatchState();
  let generation = 0;
  let disposed = false;
  let inFlight = false;
  let activeCameraId: string | undefined;
  let lastSentKey: string | undefined;
  let lastSentAtMs = Number.NEGATIVE_INFINITY;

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

  const ensureOwnerProfile = async (token: number): Promise<OwnerEmbedding | null | undefined> => {
    if (disposed || token !== generation) return null;
    if (freshness.isFresh()) return cachedProfile;
    try {
      const loaded = await ports.loadOwnerProfile();
      if (disposed || token !== generation) return null;
      const validated =
        loaded?.model === DEFAULT_SFACE_MODEL_NAME ? validateOwnerEmbedding(loaded) : null;
      const changed = !sameOwnerProfile(cachedProfile, validated);
      cachedProfile = validated;
      freshness.markLoaded();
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
      if (!disposed && token === generation) {
        freshness.clear();
        cachedProfile = null;
        resetAlignedOwnerMatchState(matchState);
        await releaseCurrentEmbedder();
      }
      return undefined;
    }
  };

  const ensureEmbedder = async (token: number): Promise<ClosableFaceEmbedder | undefined> => {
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
          const assets = ports.loadEmbedderModel
            ? await ports.loadEmbedderModel()
            : { embedderModelUrl: `./models/${DEFAULT_SFACE_MODEL_NAME}` };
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
              modelName: resolvedAssets.embedderModelName ?? DEFAULT_SFACE_MODEL_NAME,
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
    async handleEvent(event: NativeIdentityHintEvent): Promise<NativeIdentityHintPost | null> {
      const { cameraId, faceCount, atMs } = event;
      if (disposed || !cameraId || inFlight) return null;
      if (activeCameraId && activeCameraId !== cameraId) return null;
      if (
        !Number.isSafeInteger(faceCount) ||
        faceCount < 1 ||
        faceCount > MAX_WIRE_FACE_COUNT ||
        !Number.isSafeInteger(atMs) ||
        atMs < 0
      ) {
        freshness.clear();
        resetAlignedOwnerMatchState(matchState);
        return null;
      }

      activeCameraId = cameraId;
      const token = generation;
      const state = matchState;
      inFlight = true;

      try {
        let ownerFaceIndex: number | undefined;
        let ownerBox: OwnerFaceBox | undefined;

        const rawBoxes = event.boxes;
        const rawCrops = event.cropsRgb112;
        const alignedBoxes: OwnerFaceBox[] = [];
        const alignedEncodedCrops: Array<string | undefined> = [];
        const alignedOriginalIndices: number[] = [];

        // Both detectors preserve missing crops with empty placeholders. A shorter array has
        // ambiguous indices, so never attribute an owner to a box from it.
        if (
          Array.isArray(rawCrops) &&
          rawCrops.length === faceCount &&
          (!rawBoxes || (Array.isArray(rawBoxes) && rawBoxes.length === faceCount))
        ) {
          for (let i = 0; i < faceCount; i += 1) {
            if (rawBoxes) {
              const clean = sanitizeBox(rawBoxes[i]);
              if (!clean) continue;
              alignedBoxes.push(clean);
            }
            alignedOriginalIndices.push(i);
            alignedEncodedCrops.push(rawCrops[i]);
          }
        }

        const hasEncodedCrops = alignedEncodedCrops.some(
          (encoded) => typeof encoded === "string" && encoded.length > 0,
        );
        if (hasEncodedCrops) {
          const profile = await ensureOwnerProfile(token);
          if (disposed || token !== generation || profile === undefined) return null;

          if (profile) {
            const revision = ports.currentRevision?.();
            const grantStillValid = async () => {
              const current = await ensureOwnerProfile(token);
              return (
                current !== undefined &&
                sameOwnerProfile(profile, current) &&
                revision !== null &&
                revision === ports.currentRevision?.()
              );
            };
            const activeEmbedder = await ensureEmbedder(token);
            // Loading the model can outlast the sharing grant, even without an opt-out event.
            const canInfer = activeEmbedder && (await grantStillValid());
            if (disposed || token !== generation) return null;

            if (canInfer) {
              const needsDecode =
                faceCount === 1 ||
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
        } else {
          resetAlignedOwnerMatchState(state);
        }

        if (faceCount === 1 && ownerFaceIndex !== 0) return null;
        const hint: NativeIdentityHintPost = {
          faceCount,
          ...(ownerFaceIndex !== undefined ? { ownerFaceIndex } : {}),
          ...(ownerFaceIndex !== undefined && ownerBox !== undefined ? { ownerBox } : {}),
          atMs,
        };

        const label = faceCount > 1 && ownerBox ? ownerFaceLabelFromBox(ownerBox) : undefined;
        const key = `${hint.faceCount}:${label ?? (ownerFaceIndex !== undefined ? "matched" : "unknown")}`;
        const currentNow = now();
        if (currentNow - lastSentAtMs < minHintIntervalMs) {
          return null;
        }
        if (lastSentKey === key && currentNow - lastSentAtMs < hintCooldownMs) {
          return null;
        }

        const result = await ports.sendIdentityHint({ cameraId, hint }).catch(() => null);
        if (disposed || token !== generation || !result) return null;
        if (result.denied) {
          freshness.clear();
          cachedProfile = null;
          resetTrackingAndCooldown();
          await releaseCurrentEmbedder();
          return null;
        }
        if (!result.accepted) return null;
        lastSentKey = key;
        lastSentAtMs = currentNow;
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
      cachedProfile = null;
      embedderInitFailed = false;
      resetTrackingAndCooldown();
    },

    async dispose() {
      disposed = true;
      generation += 1;
      inFlight = false;
      activeCameraId = undefined;
      freshness.clear();
      cachedProfile = null;
      resetTrackingAndCooldown();
      await releaseCurrentEmbedder();
    },

    isEmbedderLoaded() {
      return embedder !== undefined;
    },
  };
}
