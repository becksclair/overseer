/**
 * Minimal multi-face owner-identity hint runtime for desktop live camera sessions.
 *
 * Invariant: completely idle (zero owner-gate embedding work, zero RGBA readback, zero IPC/network
 * traffic) whenever 0 or 1 faces are present. Only when `faceCount >= 2` does it invoke the local
 * owner face gate to locate Bex (left/center/right) and forward a coarse silent hint to the daemon.
 */
import {
  ownerFaceLabelFromBox,
  type OwnerEmbedding,
  type OwnerFaceBox,
} from "@overseer/camera-vision";
import {
  createOwnerFaceGate,
  loadOnnxFaceEmbedder,
  type FaceEmbedder,
  type OwnerFaceGate,
} from "./camera-affect-owner-gate.ts";
import {
  createFaceDetector,
  loadMediaPipeFaceLandmarker,
  type FaceDetector,
  type LandmarkerFrameSource,
} from "./face-detection.ts";

const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_HINT_COOLDOWN_MS = 5_000;
const DEFAULT_MIN_HINT_INTERVAL_MS = 2_000;
const RGBA_CAPTURE_WIDTH = 640;

export interface IdentityModelAssets {
  landmarkerBytes?: Uint8Array;
  embedderBytes?: Uint8Array;
  embedderModelName?: string;
}

export interface CameraIdentityHintPayload {
  faceCount: number;
  ownerFaceIndex?: number;
  ownerBox?: OwnerFaceBox;
  atMs: number;
}

export interface IdentityFrameCapture {
  source: LandmarkerFrameSource;
  width: number;
  height: number;
  /** Lazy RGBA pixel readback: invoked ONLY when `faceCount >= 2` and an owner embedding exists. */
  readRgba(): Uint8ClampedArray | Uint8Array | undefined;
}

export interface CameraIdentityStartInput {
  cameraId: string;
  video: HTMLVideoElement;
  synthetic?: boolean;
}

export interface CameraIdentityRuntimePorts {
  loadModels(): Promise<IdentityModelAssets>;
  loadOwnerProfile(): Promise<OwnerEmbedding | null>;
  sendIdentityHint(input: {
    cameraId: string;
    hint: CameraIdentityHintPayload;
  }): Promise<{ accepted: boolean }>;
  createDetector?(landmarkerBytes: Uint8Array): Promise<FaceDetector>;
  createEmbedder?(
    assets: IdentityModelAssets,
  ): Promise<FaceEmbedder & { close?(): Promise<void> | void }>;
  captureFrame?(video: HTMLVideoElement): IdentityFrameCapture | null;
  pollIntervalMs?: number;
  hintCooldownMs?: number;
  minHintIntervalMs?: number;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (timer: ReturnType<typeof setInterval>) => void;
}

export interface CameraIdentityRuntime {
  start(input: CameraIdentityStartInput): void;
  stop(): void;
  active(): boolean;
  /** Runs one detection + optional multi-face owner-gate pass (exposed for deterministic tests). */
  step(atMs?: number): Promise<CameraIdentityHintPayload | null>;
}

function createVideoFrameReader() {
  let canvas: HTMLCanvasElement | undefined;
  let context: CanvasRenderingContext2D | null = null;

  return (video: HTMLVideoElement): IdentityFrameCapture | null => {
    const rawW = video.videoWidth;
    const rawH = video.videoHeight;
    if (!(rawW > 0) || !(rawH > 0) || video.readyState < 2) return null;
    const scale = rawW > RGBA_CAPTURE_WIDTH ? RGBA_CAPTURE_WIDTH / rawW : 1;
    const width = Math.max(1, Math.round(rawW * scale));
    const height = Math.max(1, Math.round(rawH * scale));
    return {
      source: video,
      width,
      height,
      readRgba() {
        canvas ??= document.createElement("canvas");
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
          context = canvas.getContext("2d", { willReadFrequently: true });
        }
        if (!context) return undefined;
        context.drawImage(video, 0, 0, width, height);
        return context.getImageData(0, 0, width, height).data;
      },
    };
  };
}

export function createCameraIdentityRuntime(
  ports: CameraIdentityRuntimePorts,
): CameraIdentityRuntime {
  const now = ports.now ?? (() => performance.now());
  const pollIntervalMs = Math.max(100, ports.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const hintCooldownMs = Math.max(0, ports.hintCooldownMs ?? DEFAULT_HINT_COOLDOWN_MS);
  const minHintIntervalMs = Math.max(0, ports.minHintIntervalMs ?? DEFAULT_MIN_HINT_INTERVAL_MS);
  const scheduleInterval = ports.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const cancelInterval = ports.clearInterval ?? ((timer) => clearInterval(timer));
  const defaultReader = createVideoFrameReader();

  let runToken = 0;
  let running = false;
  let activeCameraId: string | undefined;
  let activeVideo: HTMLVideoElement | undefined;
  let startedAtMs = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let inFlight = false;
  let detector: FaceDetector | undefined;
  let embedder: (FaceEmbedder & { close?(): Promise<void> | void }) | undefined;
  let ownerGate: OwnerFaceGate | undefined;
  let lastSentKey: string | undefined;
  let lastSentAtMs = Number.NEGATIVE_INFINITY;

  const cleanup = () => {
    if (timer !== undefined) {
      cancelInterval(timer);
      timer = undefined;
    }
    running = false;
    activeCameraId = undefined;
    activeVideo = undefined;
    inFlight = false;
    lastSentKey = undefined;
    lastSentAtMs = Number.NEGATIVE_INFINITY;
    try {
      detector?.close();
    } catch {
      // Best-effort cleanup.
    }
    detector = undefined;
    ownerGate = undefined;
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

  const evaluateOnce = async (overrideAtMs?: number): Promise<CameraIdentityHintPayload | null> => {
    if (!running || !detector || !activeCameraId || !activeVideo || inFlight) return null;
    const token = runToken;
    const cameraId = activeCameraId;
    const capture = (ports.captureFrame ?? defaultReader)(activeVideo);
    if (!capture) return null;

    const atMs = overrideAtMs ?? Math.max(0, now() - startedAtMs);
    const detection = detector.detect({
      source: capture.source,
      width: capture.width,
      height: capture.height,
      atMs,
    });

    // Strict invariant: 0 or 1 faces -> completely idle (zero RGBA readback, zero embedder, zero IPC).
    if (detection.faces.length < 2) return null;

    inFlight = true;
    try {
      let ownerFaceIndex: number | undefined;
      let ownerBox: OwnerFaceBox | undefined;

      if (ownerGate) {
        const faces = detection.faces.map((face) => ({
          landmarks: face.landmarks,
          faceBox: face.faceBox,
        }));
        const rgba = ownerGate.needsPixels(atMs) ? capture.readRgba() : undefined;
        let verdict = ownerGate.evaluate({
          atMs,
          faces,
          width: capture.width,
          height: capture.height,
          ...(rgba ? { rgba } : {}),
        });
        if (verdict.status !== "matched") {
          await ownerGate.whenIdle();
          if (token !== runToken || !running) return null;
          verdict = ownerGate.evaluate({
            atMs,
            faces,
            width: capture.width,
            height: capture.height,
          });
        }
        if (verdict.status === "matched" && verdict.ownerFaceIndex !== undefined) {
          const matchedFace = detection.faces[verdict.ownerFaceIndex];
          if (matchedFace) {
            ownerFaceIndex = verdict.ownerFaceIndex;
            ownerBox = matchedFace.faceBox;
          }
        }
      }

      if (token !== runToken || !running) return null;

      const hint: CameraIdentityHintPayload = {
        faceCount: detection.faces.length,
        ...(ownerFaceIndex !== undefined ? { ownerFaceIndex } : {}),
        ...(ownerBox !== undefined ? { ownerBox } : {}),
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
      if (token === runToken) inFlight = false;
    }
  };

  return {
    start(input) {
      cleanup();
      const token = ++runToken;
      running = true;
      activeCameraId = input.cameraId;
      activeVideo = input.video;
      startedAtMs = now();

      void (async () => {
        try {
          const [models, ownerProfile] = await Promise.all([
            ports.loadModels(),
            ports.loadOwnerProfile(),
          ]);
          if (token !== runToken || !running) return;
          if (!models.landmarkerBytes || models.landmarkerBytes.byteLength === 0) return;

          const createdDetector = ports.createDetector
            ? await ports.createDetector(models.landmarkerBytes)
            : createFaceDetector({
                backend: await loadMediaPipeFaceLandmarker({
                  modelAssetBuffer: models.landmarkerBytes,
                  numFaces: 3,
                }),
                maxFaces: 3,
              });
          if (token !== runToken || !running) {
            createdDetector.close();
            return;
          }
          detector = createdDetector;

          if (ownerProfile && models.embedderBytes && models.embedderBytes.byteLength > 0) {
            const createdEmbedder = ports.createEmbedder
              ? await ports.createEmbedder(models)
              : loadOnnxFaceEmbedder({
                  modelBytes: models.embedderBytes,
                  modelName: models.embedderModelName ?? ownerProfile.model,
                });
            if (token !== runToken || !running) {
              void Promise.resolve(createdEmbedder.close?.()).catch(() => {});
              return;
            }
            embedder = createdEmbedder;
            ownerGate = createOwnerFaceGate({
              embedding: ownerProfile,
              embedder: createdEmbedder,
            });
          }

          if (token !== runToken || !running) return;
          timer = scheduleInterval(() => {
            void evaluateOnce();
          }, pollIntervalMs);
        } catch {
          // Non-fatal: camera video works without multi-face identity hints.
        }
      })();
    },

    stop() {
      runToken += 1;
      cleanup();
    },

    active() {
      return running;
    },

    step(atMs) {
      return evaluateOnce(atMs);
    },
  };
}

export function createBrowserCameraIdentityRuntime(): CameraIdentityRuntime {
  return createCameraIdentityRuntime({
    loadModels: () => window.overseer.camera.identityModels(),
    loadOwnerProfile: () => window.overseer.camera.ownerProfile(),
    sendIdentityHint: (input) => window.overseer.camera.identityHint(input),
  });
}
