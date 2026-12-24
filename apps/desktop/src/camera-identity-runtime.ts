import {
  createOwnerTracker,
  matchAlignedFaceCropsToOwner,
  extract5KeypointsFromFaceLandmarks,
  computeSimilarityTransform112,
  warpFaceCrop112,
  OWNER_FRAME_TTL_MS,
  type FaceEmbedder,
  type OwnerEvidence,
  type OwnerTrackObservation,
  type OwnerEmbedding,
} from "@overseer/camera-vision";
import { createOwnerEmbedder } from "./owner-embedder.ts";
import { consumeOwnerFrames, readVideoTrack } from "./owner-track-source.ts";
import type { FaceBox, LandmarkerFrameSource } from "./face-detection.ts";
import { brighten } from "./face-finder.ts";
import { fromWallTime } from "./wall-clock.ts";
import { createOwnerDetector, type OwnerDetector, DETECTOR_LIMIT } from "./owner-detector.ts";

const DEFAULT_POLL_INTERVAL_MS = 1000 / 15;
/** A moving camera needs the 30 fps of the feed to keep up with its owner. */
const QUICK_INTERVAL_MS = 1000 / 30;
const DEFAULT_HINT_COOLDOWN_MS = 15_000;
const DEFAULT_MIN_HINT_INTERVAL_MS = 2_000;
const RGBA_CAPTURE_WIDTH = 640;

export interface IdentityModelAssets {
  embedderBytes?: Uint8Array;
  embedderModelName?: string;
}

export type CameraIdentityHintPayload = OwnerEvidence;

export interface IdentityFrameCapture {
  source: LandmarkerFrameSource;
  width: number;
  height: number;
  /** Lazy RGBA pixel readback: only used during verification. */
  readRgba(): Uint8ClampedArray | Uint8Array | undefined;
}

export interface CameraIdentityStartInput {
  cameraId: string;
  video: HTMLVideoElement;
  track?: MediaStreamTrack;
  shared?: boolean;
}

export interface CameraIdentityRuntimePorts {
  showTrack?(observation: OwnerTrackObservation): void;
  /** One picture was checked. `faces` are all in it, whoever they are, and `faint` may be some. */
  looked?(look: {
    sequence: number;
    capturedAtMs: number;
    faces: FaceBox[];
    faint: readonly FaceBox[];
  }): void;
  loadModels(): Promise<IdentityModelAssets>;
  loadOwnerProfile(): Promise<OwnerEmbedding | null>;
  sendIdentityHint(input: {
    cameraId: string;
    hint: CameraIdentityHintPayload;
  }): Promise<{ accepted: boolean }>;
  createDetector?(): Promise<OwnerDetector>;
  createEmbedder?(
    assets: IdentityModelAssets,
  ): Promise<FaceEmbedder & { close?(): Promise<void> | void }>;
  captureFrame?(video: HTMLVideoElement): IdentityFrameCapture | null;
  pollIntervalMs?: number;
  hintCooldownMs?: number;
  minHintIntervalMs?: number;
  now?: () => number;
}

export interface CameraIdentityRuntime {
  start(input: CameraIdentityStartInput): void;
  stop(): void;
  active(): boolean;
  decoded(canvas: HTMLCanvasElement, sequence: number, capturedAtMs: number): void;
  /** Checks every frame of a shared camera for this long. */
  lookQuickly(ms: number): void;
  /** Someone waits for a fresh match, so a followed face is compared at the full pace this long. */
  compareSoon(ms: number): void;
  step(atMs?: number): Promise<CameraIdentityHintPayload | null>;
}

function createVideoFrameReader() {
  let canvas: HTMLCanvasElement | undefined;
  let context: CanvasRenderingContext2D | null = null;

  return (video: VideoFrame | HTMLCanvasElement): IdentityFrameCapture | null => {
    const rawW = "displayWidth" in video ? video.displayWidth : video.width;
    const rawH = "displayHeight" in video ? video.displayHeight : video.height;
    if (!(rawW > 0) || !(rawH > 0)) return null;
    const scale = rawW > RGBA_CAPTURE_WIDTH ? RGBA_CAPTURE_WIDTH / rawW : 1;
    const width = Math.max(1, Math.round(rawW * scale));
    const height = Math.max(1, Math.round(rawH * scale));
    canvas ??= document.createElement("canvas");
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    context ??= canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(video, 0, 0, width, height);
    return {
      source: canvas,
      width,
      height,
      readRgba: () => context?.getImageData(0, 0, width, height).data,
    };
  };
}

export function createCameraIdentityRuntime(
  ports: CameraIdentityRuntimePorts,
): CameraIdentityRuntime {
  const now = ports.now ?? (() => performance.now());
  const pollIntervalMs = Math.max(16, ports.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const hintCooldownMs = Math.max(0, ports.hintCooldownMs ?? DEFAULT_HINT_COOLDOWN_MS);
  const minHintIntervalMs = Math.max(0, ports.minHintIntervalMs ?? DEFAULT_MIN_HINT_INTERVAL_MS);
  const defaultReader = createVideoFrameReader();

  let runToken = 0;
  let running = false;

  let activeVideo: HTMLVideoElement | undefined;

  let stopReader: (() => void) | undefined;
  let inFlight = false;
  let detector: OwnerDetector | undefined;
  let detecting = false;
  let sourceRevision = 0;
  let embedder: (FaceEmbedder & { close?(): Promise<void> | void }) | undefined;
  let profile: OwnerEmbedding | null = null;
  let tracker: ReturnType<typeof createOwnerTracker> | undefined;
  let sequence = 0;
  let lastDecoded = -Infinity;
  let quickUntil = -Infinity;
  let soonUntil = -Infinity;
  let sessionStarted = 0;
  let sessionId: string | undefined;

  const cleanup = () => {
    running = false;
    stopReader?.();
    stopReader = undefined;
    activeVideo = undefined;
    detecting = false;
    sourceRevision++;
    inFlight = false;
    tracker?.stop();
    tracker = undefined;
    lastDecoded = -Infinity;
    profile = null;
    try {
      detector?.close();
    } catch {
      // Best-effort cleanup.
    }
    detector = undefined;

    const oldEmbedder = embedder;
    embedder = undefined;
    if (oldEmbedder?.close) {
      try {
        void Promise.resolve(oldEmbedder.close()).catch(() => {});
      } catch {
        // Best-effort cleanup.
      }
    }
  };

  const evaluateOnce = async (
    overrideAtMs?: number,
    decoded?: { source: VideoFrame | HTMLCanvasElement; sequence: number; capturedAtMs: number },
  ): Promise<CameraIdentityHintPayload | null> => {
    if (!running || !detector || !activeVideo || !tracker || detecting) return null;
    const revision = sourceRevision;
    const token = runToken;
    const local = tracker;
    const sampled = now();
    let verifying = false;
    const capturedAtMs = decoded?.capturedAtMs ?? sampled;
    const capture = decoded ? defaultReader(decoded.source) : ports.captureFrame?.(activeVideo);
    if (!capture) return null;
    const atMs = overrideAtMs ?? Math.max(0, sampled - sessionStarted);
    try {
      const { source, width, height } = capture;
      const picture = { source, width, height, atMs };
      const detection = detector.detect(picture);
      detecting = true;
      const found = detection instanceof Promise ? await detection : detection;
      const { faces, faint = [], head, covered, mark } = found;
      if (token !== runToken) return null;
      detecting = false;
      if (revision !== sourceRevision) return null;
      const picked = decoded?.sequence ?? ++sequence;
      if (profile && embedder)
        ports.looked?.({
          sequence: picked,
          capturedAtMs,
          faces: faces.map(({ faceBox }) => faceBox),
          faint,
        });
      const frame = {
        generation: token,
        sequence: picked,
        capturedAtMs,
        atMs,
        boxes: faces.length >= DETECTOR_LIMIT ? [] : faces.map((f) => f.faceBox),
        ...(head === undefined ? {} : { head, covered, mark }),
      };
      const located = local.locate(frame);
      const next = local.headToFollow(frame);
      if (next !== undefined) detector.follow(picture, next);
      if (!located) return null;
      if (!profile || !embedder) return local.verified(frame, undefined);
      if (!local.readyForTracking(frame)) return null;
      if (inFlight || !local.needsVerification(frame, now() < soonUntil)) return local.track(frame);
      const rgba = capture.readRgba();
      if (!rgba) return local.verified(frame, undefined);
      brighten(rgba);
      local.beginVerification(frame);
      void local.track(frame);
      verifying = true;
      inFlight = true;
      const normalize = embedder.normalize ?? "raw";
      const result = await matchAlignedFaceCropsToOwner({
        atMs,
        boxes: frame.boxes,
        embedding: profile,
        embedder,
        tensorForFace(index) {
          if (token !== runToken || now() - capturedAtMs >= OWNER_FRAME_TTL_MS) {
            throw new Error("Expired face sample");
          }
          const face = faces[index]!;
          const transform =
            "transform" in face
              ? face.transform
              : computeSimilarityTransform112(
                  extract5KeypointsFromFaceLandmarks(face.landmarks, width, height),
                );
          return warpFaceCrop112(rgba, width, height, transform, {
            layout: "NCHW",
            normalize,
          });
        },
      });
      if (token !== runToken) return null;
      const [solo, ...others] = faces;
      const sideOn = !others.length && !!solo && "sideOn" in solo && solo.sideOn;
      return local.verified(frame, result.ownerFaceIndex, sideOn, result.similarity);
    } catch {
      if (token === runToken && !verifying) detecting = false;
      local.invalidate();
      return null;
    } finally {
      if (verifying && token === runToken) inFlight = false;
    }
  };

  return {
    start(input) {
      cleanup();
      const token = ++runToken;
      running = true;

      activeVideo = input.video;
      if (sessionId !== input.cameraId) {
        sessionId = input.cameraId;
        sessionStarted = now();
      }
      tracker = createOwnerTracker({
        now,
        hintCooldownMs,
        minHintIntervalMs,
        show: (o) => ports.showTrack?.(o),
        send: async (hint) =>
          (await ports.sendIdentityHint({ cameraId: input.cameraId, hint })).accepted,
      });

      void (async () => {
        try {
          const [models, ownerProfile] = await Promise.all([
            ports.loadModels(),
            ports.loadOwnerProfile(),
          ]);
          if (token !== runToken || !running) return;
          const createdDetector = ports.createDetector
            ? await ports.createDetector()
            : createOwnerDetector();
          if (token !== runToken || !running) {
            createdDetector.close();
            return;
          }
          detector = createdDetector;

          if (ownerProfile && models.embedderBytes && models.embedderBytes.byteLength > 0) {
            const createdEmbedder = ports.createEmbedder
              ? await ports.createEmbedder(models)
              : createOwnerEmbedder(
                  models.embedderBytes,
                  models.embedderModelName ?? ownerProfile.model,
                );
            if (token !== runToken || !running) {
              void Promise.resolve(createdEmbedder.close?.()).catch(() => {});
              return;
            }
            embedder = createdEmbedder;
            profile = ownerProfile;
          }

          if (token !== runToken || !running) return;
          const track = input.track;
          if (!track || input.shared) return;
          const local = tracker!;
          const reader = readVideoTrack(track);
          const invalidate = () => {
            if (token !== runToken) return;
            sourceRevision++;
            local.invalidate();
          };
          track.addEventListener("mute", invalidate);
          stopReader = () => {
            track.removeEventListener("mute", invalidate);
            void reader.cancel().catch(() => {});
          };
          void consumeOwnerFrames(
            reader,
            now,
            (source, capturedAtMs) => {
              if (token !== runToken || !running || track.muted || track.readyState === "ended")
                return;
              if (detecting || capturedAtMs - lastDecoded < (profile ? pollIntervalMs - 3 : 500))
                return;
              lastDecoded = capturedAtMs;
              void evaluateOnce(undefined, { source, sequence: ++sequence, capturedAtMs }).catch(
                invalidate,
              );
            },
            invalidate,
          ).catch(invalidate);
        } catch {}
      })();
    },

    stop() {
      runToken += 1;
      cleanup();
    },

    active() {
      return running;
    },

    decoded(canvas, frameNumber, capturedAtMs) {
      const interval = now() < quickUntil ? QUICK_INTERVAL_MS : pollIntervalMs;
      if (detecting || now() - lastDecoded < (profile ? interval : 500) - 4) return;
      lastDecoded = now();
      void evaluateOnce(undefined, {
        source: canvas,
        sequence: frameNumber,
        capturedAtMs: fromWallTime(capturedAtMs),
      });
    },
    lookQuickly(ms) {
      quickUntil = now() + ms;
    },
    compareSoon(ms) {
      soonUntil = now() + ms;
    },
    step(atMs) {
      return evaluateOnce(atMs);
    },
  };
}

export function createBrowserCameraIdentityRuntime(
  showTrack: (o: OwnerTrackObservation) => void,
  looked: CameraIdentityRuntimePorts["looked"],
): CameraIdentityRuntime {
  return createCameraIdentityRuntime({
    showTrack,
    looked,
    loadModels: () => window.overseer.camera.identityModels(),
    loadOwnerProfile: () => window.overseer.camera.ownerProfile(),
    sendIdentityHint: (input) =>
      window.overseer.camera.identityHint({
        ...input,
        hint: {
          ...input.hint,
          ...(input.hint.ownerFaceIndex !== undefined ? { kind: "match" } : {}),
        },
      }),
  });
}
