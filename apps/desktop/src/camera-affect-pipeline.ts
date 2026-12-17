/**
 * Local camera affect pipeline: composes the 15 fps visual extractor, the opt-in owner face gate,
 * and the acoustic DSP at ~15 fps independently of the 4 fps upload stream to `overseerd`.
 *
 * Visual samples are stripped of facial features unless the owner gate allows them (`matched` or
 * `disabled`). Diagnostics carry only non-content metadata on gate status changes.
 */
import type {
  AcousticSample,
  AffectDiagnosticEvent,
  OwnerGateResult,
  SceneMs,
  VisualSample,
} from "@overseer/camera-affect";
import {
  attachWebAudioAcousticDsp,
  type WebAudioAcousticHandle,
  type WebAudioAcousticOptions,
} from "./camera-affect-acoustic.ts";
import type { OwnerFaceGate } from "./camera-affect-owner-gate.ts";
import {
  visualSampleForGate,
  type VisualAffectExtractor,
  type VisualFrameInput,
} from "./camera-affect-visual.ts";

export interface LocalAffectPipelineOptions {
  extractor: VisualAffectExtractor;
  ownerGate?: OwnerFaceGate;
  /** Live video element captured through a reusable canvas when `frameProvider` is absent. */
  video?: HTMLVideoElement;
  /** Inject a frame source for tests or non-DOM hosts. */
  frameProvider?: (atMs: SceneMs) => VisualFrameInput | null;
  /** Optional microphone/audio stream for Layer 2 acoustic cues. */
  audioStream?: MediaStream | null;
  acousticOptions?: WebAudioAcousticOptions;
  framesPerSecond?: number;
  captureWidth?: number;
  now?: () => number;
  every?: (periodMs: number, tick: () => void) => () => void;
  onVisualSample?: (sample: VisualSample) => void;
  onAcousticSample?: (sample: AcousticSample) => void;
  onDiagnostic?: (event: AffectDiagnosticEvent) => void;
  onError?: (error: unknown) => void;
}

export interface LocalAffectPipelineStats {
  visualSamples: number;
  acousticSamples: number;
  gateEvents: number;
  errors: number;
}

export interface LocalAffectPipeline {
  start(): void;
  stop(): void;
  readonly running: boolean;
  stats(): LocalAffectPipelineStats;
}

interface BrowserCapture {
  capture(atMs: SceneMs): VisualFrameInput | null;
  release(): void;
}

function createBrowserCapture(
  video: HTMLVideoElement,
  maxWidth: number,
  needsPixels: (atMs: SceneMs) => boolean,
): BrowserCapture {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Canvas drawing is unavailable");
  return {
    capture(atMs: SceneMs): VisualFrameInput | null {
      if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) return null;
      const width = Math.max(1, Math.min(maxWidth, video.videoWidth));
      const height = Math.max(1, Math.round((video.videoHeight * width) / video.videoWidth));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      context.drawImage(video, 0, 0, width, height);
      const rgba = needsPixels(atMs) ? context.getImageData(0, 0, width, height).data : undefined;
      return { source: video, width, height, ...(rgba ? { rgba } : {}), atMs };
    },
    release() {
      canvas.width = canvas.height = 0;
    },
  };
}

export function createLocalAffectPipeline(
  options: LocalAffectPipelineOptions,
): LocalAffectPipeline {
  const {
    extractor,
    ownerGate,
    framesPerSecond = 15,
    captureWidth = 480,
    now = () => performance.now(),
    every = (periodMs, tick) => {
      const timer = setInterval(tick, periodMs);
      return () => clearInterval(timer);
    },
  } = options;

  const stats: LocalAffectPipelineStats = {
    visualSamples: 0,
    acousticSamples: 0,
    gateEvents: 0,
    errors: 0,
  };
  const reportError = (error: unknown) => {
    stats.errors += 1;
    options.onError?.(error);
  };

  let running = false;
  let startedAtMs: number | undefined;
  let lastGateStatus: OwnerGateResult["status"] | undefined;
  let cancelVisual: (() => void) | undefined;
  let capture: BrowserCapture | undefined;
  let audioHandle: WebAudioAcousticHandle | undefined;

  const tickVisual = () => {
    if (!running) return;
    try {
      const timestamp = now();
      startedAtMs ??= timestamp;
      const atMs = timestamp - startedAtMs;
      const captured = options.frameProvider
        ? options.frameProvider(atMs)
        : (capture?.capture(atMs) ?? null);
      if (!captured) return;

      const input: VisualFrameInput = { ...captured, atMs };
      const analysis = extractor.extract(input);
      const gateResult: OwnerGateResult = ownerGate
        ? ownerGate.evaluate({
            atMs,
            faces: analysis.faces,
            width: input.width,
            height: input.height,
            ...(input.rgba ? { rgba: input.rgba } : {}),
          })
        : { status: "disabled", faceCount: analysis.faces.length };

      const allowed = gateResult.status === "matched" || gateResult.status === "disabled";
      const sample: VisualSample = allowed
        ? visualSampleForGate(analysis, gateResult)
        : {
            atMs,
            ownerGate: gateResult,
            facePresent: false,
            confidence: 0,
            ...(gateResult.status === "occluded" ? { handFace: analysis.handFace } : {}),
          };

      if (gateResult.status !== lastGateStatus) {
        lastGateStatus = gateResult.status;
        stats.gateEvents += 1;
        options.onDiagnostic?.({
          kind: "affect.gate",
          atMs,
          ownerGateStatus: gateResult.status,
        });
      }

      stats.visualSamples += 1;
      options.onVisualSample?.(sample);
    } catch (error) {
      reportError(error);
    }
  };

  return {
    get running() {
      return running;
    },

    start(): void {
      if (running) return;
      running = true;
      startedAtMs = undefined;
      lastGateStatus = undefined;

      if (!options.frameProvider) {
        if (!options.video) {
          running = false;
          throw new Error("Local affect pipeline requires a video or frameProvider");
        }
        try {
          capture = createBrowserCapture(options.video, captureWidth, (atMs) =>
            ownerGate ? ownerGate.needsPixels(atMs) : false,
          );
        } catch (error) {
          running = false;
          throw error;
        }
      }

      cancelVisual = every(1_000 / framesPerSecond, tickVisual);

      if (options.audioStream) {
        try {
          audioHandle = attachWebAudioAcousticDspSafe(
            options.audioStream,
            (sample) => {
              if (!running) return;
              stats.acousticSamples += 1;
              options.onAcousticSample?.(sample);
            },
            options.acousticOptions,
            reportError,
          );
        } catch (error) {
          reportError(error);
        }
      }
    },

    stop(): void {
      if (!running && !audioHandle && !cancelVisual) return;
      running = false;
      cancelVisual?.();
      cancelVisual = undefined;
      audioHandle?.stop();
      audioHandle = undefined;
      capture?.release();
      capture = undefined;
      lastGateStatus = undefined;
    },

    stats(): LocalAffectPipelineStats {
      return { ...stats };
    },
  };
}

function attachWebAudioAcousticDspSafe(
  stream: MediaStream,
  onSample: (sample: AcousticSample) => void,
  acousticOptions: WebAudioAcousticOptions | undefined,
  reportError: (error: unknown) => void,
): WebAudioAcousticHandle {
  return attachWebAudioAcousticDsp(stream, onSample, {
    ...acousticOptions,
    onError(error) {
      reportError(error);
      acousticOptions?.onError?.(error);
    },
  });
}
