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
  createOwnerTracker,
  type OwnerTrackObservation,
  loadOnnxFaceEmbedder,
  matchAlignedFaceCropsToOwner,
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
    isFresh(leadMs = 0) {
      if (!loadedAt || freshnessMs <= 0) return false;
      // WebView's monotonic clock can pause in sleep. Wall time can expire a grant
      // sooner, never extend it; a backwards jump on either clock forces a refresh.
      const elapsed = now() - loadedAt.monotonic;
      const wallElapsed = Date.now() - loadedAt.wall;
      return (
        elapsed >= 0 &&
        elapsed < freshnessMs - leadMs &&
        wallElapsed >= 0 &&
        wallElapsed < freshnessMs - leadMs
      );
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
  showTrack?(observation: OwnerTrackObservation): void;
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
  let tracker: ReturnType<typeof createOwnerTracker> | undefined;
  let sequence = 0;
  let pending: NativeIdentityHintEvent | undefined;
  let newest: { generation: number; sequence: number } | undefined;
  let generation = 0;
  let disposed = false;
  let inFlight = false;
  let activeCameraId: string | undefined;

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
    pending = undefined;
    newest = undefined;
    tracker?.stop();
    tracker = undefined;
  };

  let renewal: Promise<OwnerEmbedding | null | undefined> | undefined;
  const renewalLeadMs = Math.min(
    1000,
    (ports.profileFreshnessMs ?? DEFAULT_PROFILE_FRESHNESS_MS) / 4,
  );

  const loadProfile = async (token: number): Promise<OwnerEmbedding | null | undefined> => {
    try {
      const oldRevision = ports.currentRevision?.();
      const loaded = await ports.loadOwnerProfile();
      if (disposed || token !== generation) return null;
      const validated =
        loaded?.model === DEFAULT_SFACE_MODEL_NAME ? validateOwnerEmbedding(loaded) : null;
      const changed =
        cachedProfile &&
        (!sameOwnerProfile(cachedProfile, validated) || oldRevision !== ports.currentRevision?.());
      cachedProfile = validated;
      freshness.markLoaded();
      if (changed) {
        tracker?.invalidate();
      }
      if (!validated && embedder) {
        await releaseCurrentEmbedder();
      }
      return cachedProfile;
    } catch {
      if (!disposed && token === generation) {
        freshness.clear();
        cachedProfile = null;
        tracker?.invalidate();
        await releaseCurrentEmbedder();
      }
      return undefined;
    }
  };

  function ensureOwnerProfile(token: number, renew = false) {
    if (disposed || token !== generation) return null;
    const valid = freshness.isFresh();
    if (valid && (!renew || freshness.isFresh(renewalLeadMs))) return cachedProfile;
    if (!renewal) {
      const request = loadProfile(token);
      renewal = request;
      const settled = () => {
        if (renewal === request) renewal = undefined;
      };
      void request.then(settled, settled);
    }
    return valid ? cachedProfile : renewal;
  }

  function reset() {
    generation++;
    inFlight = false;
    activeCameraId = undefined;
    renewal = undefined;
    freshness.clear();
    cachedProfile = null;
    embedderInitFailed = false;
    resetTrackingAndCooldown();
  }

  const ensureEmbedder = async (token: number): Promise<ClosableFaceEmbedder | undefined> => {
    while (true) {
      if (disposed || token !== generation) return undefined;
      if (embedder) return embedder;
      if (embedderInitFailed) return undefined;
      if (embedderPromise) {
        await embedderPromise;
        continue;
      }

      let loading: Promise<ClosableFaceEmbedder | undefined> | undefined;
      loading = (async (): Promise<ClosableFaceEmbedder | undefined> => {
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
          if (embedderPromise === loading) {
            embedderPromise = undefined;
          }
        }
      })();
      embedderPromise = loading;

      const created = await loading;
      if (disposed || token !== generation) return undefined;
      return created;
    }
  };

  async function handleEvent(
    event: NativeIdentityHintEvent,
  ): Promise<NativeIdentityHintPost | null> {
    const { cameraId, faceCount, atMs } = event;
    if (disposed || !cameraId || (activeCameraId && activeCameraId !== cameraId)) return null;
    activeCameraId = cameraId;
    const token = generation;
    if (
      !Number.isSafeInteger(faceCount) ||
      faceCount < 0 ||
      faceCount > MAX_WIRE_FACE_COUNT ||
      !Number.isSafeInteger(atMs) ||
      atMs < 0
    ) {
      tracker?.invalidate();
      return null;
    }
    if (event.sequence !== undefined) {
      if (
        event.generation === undefined ||
        !Number.isSafeInteger(event.generation) ||
        !Number.isSafeInteger(event.sequence) ||
        !Number.isSafeInteger(event.capturedAtMs)
      )
        return null;
      if (
        newest &&
        (event.generation < newest.generation ||
          (event.generation === newest.generation && event.sequence <= newest.sequence))
      )
        return null;
      newest = { generation: event.generation, sequence: event.sequence };
    }
    const local = (tracker ??= createOwnerTracker({
      now: event.capturedAtMs === undefined ? now : (ports.now ?? Date.now),
      hintCooldownMs,
      minHintIntervalMs,
      reverifyIntervalMs,
      trackingIouThreshold,
      show: (o) => ports.showTrack?.(o),
      async send(hint) {
        const result = await ports.sendIdentityHint({ cameraId, hint });
        if (disposed || generation !== token) return false;
        if (result.denied) {
          reset();
          await releaseCurrentEmbedder();
          return false;
        }
        return result.accepted;
      },
    }));
    const boxes = event.boxes?.map(sanitizeBox);
    const located = boxes?.length === faceCount && boxes.every((b): b is OwnerFaceBox => !!b);
    const frame = {
      generation: event.generation ?? token,
      sequence: event.sequence ?? ++sequence,
      capturedAtMs: event.capturedAtMs ?? now(),
      atMs,
      boxes: located ? boxes : [],
    };
    if (!faceCount || (!located && event.sequence !== undefined)) {
      pending = undefined;
      local.locate(frame);
      return null;
    }
    if (inFlight && event.cropsRgb112) {
      pending = event;
      local.invalidate();
      return null;
    }
    if (located && !local.locate(frame)) return null;
    // Native cadence controls when to verify. Every new crop can contradict the track.
    if (!event.cropsRgb112) {
      if (!freshness.isFresh() || ports.currentRevision?.() === null) {
        local.invalidate();
        return null;
      }
      return local.track(frame);
    }
    const priming = located && event.sequence !== undefined && !local.readyForTracking(frame);
    if (located && !priming) local.beginVerification(frame);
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
        const profile = await ensureOwnerProfile(token, true);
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

          if (priming) return null;
          if (canInfer) {
            let expired = false;
            const match = await matchAlignedFaceCropsToOwner({
              atMs,
              faceCount,
              boxes: alignedBoxes,
              cropsRgb112: alignedEncodedCrops.map(decodeBase64CropRgb112),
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
            });
            const canPublish = !expired && match.status === "matched" && (await grantStillValid());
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
      }
      if (located) return local.verified(frame, ownerFaceIndex);
      if (faceCount === 1 && ownerFaceIndex !== 0) return null;
      return local.unlocated({
        faceCount,
        atMs,
        ...(ownerFaceIndex !== undefined ? { ownerFaceIndex } : {}),
        ...(ownerBox ? { ownerBox } : {}),
      });
    } finally {
      if (token === generation) {
        inFlight = false;
        const next = pending;
        pending = undefined;
        if (next && (next.sequence === undefined || next.sequence === newest?.sequence)) {
          newest = undefined;
          void handleEvent(next).catch(() => local.invalidate());
        }
      }
    }
  }

  return {
    handleEvent,
    reset,
    async dispose() {
      disposed = true;
      reset();
      await releaseCurrentEmbedder();
    },

    isEmbedderLoaded() {
      return embedder !== undefined;
    },
  };
}
