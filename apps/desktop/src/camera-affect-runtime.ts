/**
 * Renderer coordinator connecting the local 15 fps Layer 1+2 affect pipeline and Layer 3 temporal
 * engine to the daemon's opt-in `/camera/affect` route.
 *
 * Strictly in-memory: never logs frames, blendshapes, embeddings, or affect cues.
 * Off unless the daemon reports `affectAvailable === true` (`OVERSEER_CAMERA_AFFECT=1`).
 */
import {
  createTemporalAffectEngine,
  type AcousticSample,
  type AffectTriggerSnapshot,
  type OwnerEmbedding,
  type VisualSample,
} from "@overseer/camera-affect";
import { createOwnerFaceGate, loadOnnxFaceEmbedder } from "./camera-affect-owner-gate.ts";
import { createLocalAffectPipeline, type LocalAffectPipeline } from "./camera-affect-pipeline.ts";
import {
  createVisualAffectExtractor,
  loadMediaPipeFaceLandmarker,
  type FaceLandmarkerBackend,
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

export interface CameraAffectRuntimePorts {
  checkAvailable(): Promise<boolean>;
  loadOwnerProfile(): Promise<OwnerEmbedding | null>;
  sendTrigger(cameraId: string, snapshot: AffectTriggerSnapshot): Promise<{ accepted: boolean }>;
  createBackend?: () => Promise<FaceLandmarkerBackend | null>;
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

async function defaultCreateBackend(): Promise<FaceLandmarkerBackend | null> {
  try {
    return await loadMediaPipeFaceLandmarker({ numFaces: 3 });
  } catch {
    return null;
  }
}

export function createCameraAffectRuntime(ports: CameraAffectRuntimePorts): CameraAffectRuntime {
  let runToken = 0;
  let running = false;
  let pipeline: LocalAffectPipeline | undefined;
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
  };

  return {
    start({ cameraId, video, audioStream, synthetic }) {
      stop();
      const token = ++runToken;
      running = true;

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

        const engine = createTemporalAffectEngine();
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

        if (synthetic) {
          const source = ports.syntheticSource?.();
          if (source) {
            stopSynthetic = source.start({
              onVisual: (sample) => forward(engine.pushVisual(sample)),
              onAcoustic: (sample) => engine.pushAcoustic(sample),
            });
            return;
          }
        }

        const backend = await (ports.createBackend ?? defaultCreateBackend)();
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

        const ownerGate = ownerEmbedding
          ? createOwnerFaceGate({
              enabled: true,
              embedding: ownerEmbedding,
              embedder: loadOnnxFaceEmbedder(),
            })
          : createOwnerFaceGate({ enabled: false });

        const extractor = createVisualAffectExtractor({ backend });
        const localPipeline = createLocalAffectPipeline({
          extractor,
          ownerGate,
          video,
          audioStream: audioStream ?? null,
          onVisualSample: (sample) => forward(engine.pushVisual(sample)),
          onAcousticSample: (sample) => engine.pushAcoustic(sample),
        });
        pipeline = localPipeline;
        try {
          localPipeline.start();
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
    sendTrigger: (cameraId, snapshot) => window.overseer.camera.affect({ cameraId, snapshot }),
    syntheticSource: () => {
      const supply = (window as SyntheticAffectWindow).overseerSyntheticAffect;
      return typeof supply === "function" ? supply() : undefined;
    },
  });
}
