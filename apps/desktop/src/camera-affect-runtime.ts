/**
 * Renderer coordinator connecting the local 15 fps Layer 1+2 affect pipeline and Layer 3 temporal
 * engine to the daemon's opt-in `/camera/affect` route.
 *
 * Strictly in-memory: never logs frames, blendshapes, embeddings, or affect cues.
 * Active whenever the daemon reports `affectAvailable === true` (default on; toggleable in settings).
 */
import {
  createTemporalAffectEngine,
  type AcousticSample,
  type AffectTriggerSnapshot,
  type OwnerEmbedding,
  type OwnerGateStatus,
  type VisualSample,
} from "@overseer/camera-affect";
import {
  createOwnerFaceGate,
  loadOnnxFaceEmbedder,
  type FaceEmbedder,
  type OnnxFaceEmbedder,
} from "./camera-affect-owner-gate.ts";
import { createLocalAffectPipeline, type LocalAffectPipeline } from "./camera-affect-pipeline.ts";
import {
  createVisualAffectExtractor,
  loadMediaPipeFaceLandmarker,
  type FaceLandmarkerBackend,
  type VisualAffectExtractor,
} from "./camera-affect-visual.ts";

/**
 * Scripted-run affect sample source (honored ONLY when `synthetic === true`, i.e., under
 * `--synthetic-mic`, matching `window.overseerSyntheticCamera`).
 */
export interface SyntheticAffectSource {
  start(handlers: {
    onVisual: (sample: VisualSample) => void;
    onAcoustic: (sample: AcousticSample) => void;
  }): () => void;
}

type SyntheticAffectWindow = Window & {
  overseerSyntheticAffect?: () => SyntheticAffectSource;
};

export interface AffectModelAssets {
  landmarkerBytes?: Uint8Array;
  landmarkerUrl?: string;
  embedderBytes?: Uint8Array;
  embedderModelName?: string;
  embedderUrl?: string;
}

export interface AffectStatusReport {
  active: boolean;
  baselineReady: boolean;
  baselineSampleCount?: number;
  ownerGateStatus?: OwnerGateStatus;
}

export interface CameraAffectRuntimePorts {
  checkAvailable(): Promise<boolean>;
  loadOwnerProfile(): Promise<OwnerEmbedding | null>;
  loadModels?(): Promise<AffectModelAssets>;
  sendTrigger(cameraId: string, snapshot: AffectTriggerSnapshot): Promise<{ accepted: boolean }>;
  sendStatus?(cameraId: string, status: AffectStatusReport): Promise<{ accepted: boolean }>;
  nowMs?: () => number;
  createBackend?: (models: AffectModelAssets) => Promise<FaceLandmarkerBackend | null>;
  createEmbedder?: (
    models: AffectModelAssets,
  ) => (FaceEmbedder & { close?(): Promise<void> | void }) | null;
  syntheticSource?: () => SyntheticAffectSource | undefined;
}

export interface CameraAffectRuntime {
  start(input: {
    cameraId: string;
    video: HTMLVideoElement;
    audioStream?: MediaStream | null;
    synthetic?: boolean;
  }): void;
  stop(): void;
  active(): boolean;
}

async function defaultCreateBackend(
  models: AffectModelAssets,
): Promise<FaceLandmarkerBackend | null> {
  if (!models.landmarkerBytes && !models.landmarkerUrl) return null;
  try {
    return await loadMediaPipeFaceLandmarker({
      ...(models.landmarkerBytes
        ? { modelAssetBuffer: models.landmarkerBytes }
        : { modelAssetPath: models.landmarkerUrl }),
      numFaces: 3,
    });
  } catch (error) {
    // Non-content failure code only; never log frame/face data.
    const code = error instanceof Error ? error.name : "unknown";
    console.warn(`[camera-affect] FaceLandmarker unavailable (${code})`);
    return null;
  }
}

export function defaultCreateEmbedder(models: AffectModelAssets): OnnxFaceEmbedder | null {
  if (models.embedderBytes) {
    return loadOnnxFaceEmbedder({
      modelBytes: models.embedderBytes,
      modelName: models.embedderModelName ?? "face_recognition_sface_2021dec.onnx",
    });
  }
  if (models.embedderUrl) {
    return loadOnnxFaceEmbedder({
      modelUrl: models.embedderUrl,
      ...(models.embedderModelName ? { modelName: models.embedderModelName } : {}),
    });
  }
  return null;
}

export function createCameraAffectRuntime(ports: CameraAffectRuntimePorts): CameraAffectRuntime {
  let runToken = 0;
  let running = false;
  let pipeline: LocalAffectPipeline | undefined;
  let activeExtractor: VisualAffectExtractor | undefined;
  let activeEmbedder: (FaceEmbedder & { close?(): Promise<void> | void }) | undefined;
  let stopSynthetic: (() => void) | undefined;
  let sending = false;

  const stop = () => {
    runToken += 1;
    running = false;
    sending = false;
    stopSynthetic?.();
    stopSynthetic = undefined;
    pipeline?.stop();
    pipeline = undefined;
    activeExtractor?.close();
    activeExtractor = undefined;
    void Promise.resolve(activeEmbedder?.close?.()).catch(() => {});
    activeEmbedder = undefined;
  };

  return {
    start({ cameraId, video, audioStream, synthetic }) {
      stop();
      const token = ++runToken;

      void (async () => {
        let available = false;
        try {
          available = await ports.checkAvailable();
        } catch {
          available = false;
        }
        if (!available || token !== runToken) {
          if (token === runToken) running = false;
          return;
        }
        running = true;

        const engine = createTemporalAffectEngine();
        const wallNow = ports.nowMs ?? (() => Date.now());
        const STATUS_RETRY_BACKOFF_MS = 1_500;
        let confirmedStatusKey = "";
        let inFlightStatusKey = "";
        let lastAttemptedStatusKey = "";
        let lastStatusAttemptWallMs = -Infinity;
        const reportStatus = (status: AffectStatusReport) => {
          if (token !== runToken || !ports.sendStatus) return;
          const key = `${status.active ? 1 : 0}:${status.baselineReady ? 1 : 0}:${status.ownerGateStatus ?? ""}`;
          if (key === confirmedStatusKey || key === inFlightStatusKey) return;
          const nowWall = wallNow();
          if (
            key === lastAttemptedStatusKey &&
            nowWall - lastStatusAttemptWallMs < STATUS_RETRY_BACKOFF_MS
          )
            return;
          inFlightStatusKey = key;
          lastAttemptedStatusKey = key;
          lastStatusAttemptWallMs = nowWall;
          void ports
            .sendStatus(cameraId, status)
            .then((res) => {
              if (token === runToken && res?.accepted === true && lastAttemptedStatusKey === key) {
                confirmedStatusKey = key;
              }
            })
            .catch(() => {})
            .finally(() => {
              if (token === runToken && inFlightStatusKey === key) inFlightStatusKey = "";
            });
        };
        const forward = (snapshot: AffectTriggerSnapshot | undefined) => {
          if (!snapshot || token !== runToken || sending) return;
          sending = true;
          void ports
            .sendTrigger(cameraId, snapshot)
            .catch(() => {})
            .finally(() => {
              if (token === runToken) sending = false;
            });
        };
        const handleVisual = (sample: VisualSample) => {
          const trigger = engine.pushVisual(sample);
          const debug = engine.state();
          reportStatus({
            active: true,
            baselineReady: debug.baselineReady,
            baselineSampleCount: debug.baselineSampleCount,
            ownerGateStatus: sample.ownerGate.status,
          });
          forward(trigger);
        };

        if (synthetic) {
          const source = ports.syntheticSource?.();
          if (source) {
            reportStatus({ active: true, baselineReady: false, ownerGateStatus: "disabled" });
            stopSynthetic = source.start({
              onVisual: handleVisual,
              onAcoustic: (sample) => engine.pushAcoustic(sample),
            });
            return;
          }
        }

        let models: AffectModelAssets = {};
        try {
          models = (await ports.loadModels?.()) ?? {};
        } catch {
          models = {};
        }
        if (token !== runToken) return;

        const backend = await (ports.createBackend ?? defaultCreateBackend)(models);
        if (!backend || token !== runToken) {
          backend?.close?.();
          if (token === runToken) running = false;
          return;
        }

        let ownerEmbedding: OwnerEmbedding | null = null;
        try {
          ownerEmbedding = await ports.loadOwnerProfile();
        } catch {
          ownerEmbedding = null;
        }
        if (token !== runToken) {
          backend.close?.();
          return;
        }

        let embedder: (FaceEmbedder & { close?(): Promise<void> | void }) | null = null;
        if (ownerEmbedding) {
          embedder = (ports.createEmbedder ?? defaultCreateEmbedder)(models);
          // Fail closed when an owner profile is enrolled but no local embedder model is available.
          if (!embedder) {
            backend.close?.();
            if (token === runToken) running = false;
            return;
          }
        }

        const ownerGate =
          ownerEmbedding && embedder
            ? createOwnerFaceGate({
                enabled: true,
                embedding: ownerEmbedding,
                embedder,
              })
            : createOwnerFaceGate({ enabled: false });

        const extractor = createVisualAffectExtractor({ backend });
        activeExtractor = extractor;
        activeEmbedder = embedder ?? undefined;

        const localPipeline = createLocalAffectPipeline({
          extractor,
          ownerGate,
          video,
          audioStream: audioStream ?? null,
          onVisualSample: handleVisual,
          onAcousticSample: (sample) => engine.pushAcoustic(sample),
        });
        pipeline = localPipeline;
        try {
          localPipeline.start();
          reportStatus({
            active: true,
            baselineReady: false,
            ownerGateStatus: ownerEmbedding ? "no_face" : "disabled",
          });
        } catch {
          stop();
        }
      })();
    },

    stop,
    active: () => running,
  };
}

export function createBrowserCameraAffectRuntime(): CameraAffectRuntime {
  return createCameraAffectRuntime({
    checkAvailable: () => window.overseer.camera.affectAvailable(),
    loadOwnerProfile: () => window.overseer.camera.ownerProfile(),
    loadModels: () => window.overseer.camera.affectModels(),
    sendTrigger: (cameraId, snapshot) => window.overseer.camera.affect({ cameraId, snapshot }),
    sendStatus: (cameraId, status) => window.overseer.camera.affectStatus({ cameraId, status }),
    syntheticSource: () => {
      const supply = (window as SyntheticAffectWindow).overseerSyntheticAffect;
      return typeof supply === "function" ? supply() : undefined;
    },
  });
}
