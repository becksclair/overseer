/**
 * Local owner-only face enrollment controller and Desktop Settings UI binding.
 *
 * Captures spaced single-face frames from the local webcam, aligns and embeds them strictly in
 * memory with MediaPipe Face Landmarker + ONNX SFace, and persists only the averaged unit vector
 * via the main-process `0600` owner profile IPC. Never logs or stores frames, crops, or vectors.
 */
import type { OwnerEmbedding } from "@overseer/camera-vision";
import {
  computeSimilarityTransform112,
  createOwnerEnroller,
  extract5KeypointsFromFaceLandmarks,
  FACE_CROP_PIXELS,
  loadOnnxFaceEmbedder,
  warpFaceCrop112,
  type FaceCropNormalization,
  type FaceEmbedder,
} from "./camera-affect-owner-gate.ts";
import {
  createFaceDetector,
  loadMediaPipeFaceLandmarker,
  type FaceDetector,
  type LandmarkerFrameSource,
} from "./face-detection.ts";

export const OWNER_ENROLLMENT_MODEL_NAME = "face_recognition_sface_2021dec.onnx";
export const OWNER_ENROLLMENT_MIN_SAMPLES = 5;
export const OWNER_ENROLLMENT_SAMPLE_INTERVAL_MS = 400;
export const OWNER_ENROLLMENT_POLL_INTERVAL_MS = 160;
const OWNER_ENROLLMENT_MAX_INCONSISTENT_STREAK = 4;
const OWNER_ENROLLMENT_CAPTURE_WIDTH = 640;

const VIDEO_CONSTRAINTS: MediaStreamConstraints = {
  video: { width: { ideal: 1280 }, height: { ideal: 720 } },
  audio: false,
};

type SyntheticCameraWindow = Window & {
  overseerSyntheticCamera?: () => MediaStream | Promise<MediaStream>;
};

export interface EnrollmentFrame {
  source: LandmarkerFrameSource;
  width: number;
  height: number;
  rgba: Uint8ClampedArray | Uint8Array;
  atMs: number;
}

export interface EnrollmentCameraSource {
  captureFrame(atMs: number): EnrollmentFrame | null;
  stop(): void;
  onEnded?(listener: () => void): () => void;
}

export interface EnrollmentModels {
  landmarkerBytes?: Uint8Array;
  embedderBytes?: Uint8Array;
}

export type EnrollmentEmbedder = FaceEmbedder & {
  normalize?: FaceCropNormalization;
  ready?(): Promise<void>;
  close?(): Promise<void> | void;
};

export type ProfileWriteResult = {
  ok: boolean;
  /** The service could not be asked to delete the copy for the owner's phones. */
  copyRemains?: boolean;
};

export interface OwnerFacePorts {
  loadOwnerProfile(): Promise<OwnerEmbedding | null>;
  saveOwnerProfile(embedding: OwnerEmbedding): Promise<ProfileWriteResult>;
  clearOwnerProfile(): Promise<ProfileWriteResult>;
  /**
   * Whether the service keeps a copy for the owner's phones, from this computer or another one.
   * Nothing if it cannot be reached.
   */
  ownerProfileShared(): Promise<boolean | undefined>;
  shareOwnerProfile(enrolledAt: string): Promise<ProfileWriteResult>;
  unshareOwnerProfile(): Promise<ProfileWriteResult>;
  requestCameraAccess(): Promise<
    { granted: true; synthetic?: boolean } | { granted: false; reason: string }
  >;
  loadModels(): Promise<EnrollmentModels>;
  openCamera(access: {
    synthetic?: boolean;
    signal?: AbortSignal;
  }): Promise<EnrollmentCameraSource>;
  createExtractor(landmarkerBytes: Uint8Array): Promise<FaceDetector>;
  createEmbedder(embedderBytes: Uint8Array): Promise<EnrollmentEmbedder>;
  onProfileChanged?(profile: OwnerEmbedding | null): void;
  now?: () => number;
  dateNow?: () => Date;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface OwnerFaceStatusView {
  status: "loading" | "not-enrolled" | "enrolled";
  badge: string;
  summary: string;
  note: string;
  noteIsError: boolean;
  canEnroll: boolean;
  canRemove: boolean;
  shared: boolean;
  enrollLabel: string;
  busy: boolean;
}

export type OwnerEnrollmentPhase = "idle" | "preparing" | "capturing" | "saving" | "error";
export type OwnerEnrollmentFaceState = "none" | "single" | "multiple" | "inconsistent";

export interface OwnerEnrollmentDialogView {
  open: boolean;
  phase: OwnerEnrollmentPhase;
  statusText: string;
  guidanceText: string;
  sampleCount: number;
  requiredSamples: number;
  faceState: OwnerEnrollmentFaceState;
  canRetry: boolean;
  canCancel: boolean;
}

export interface OwnerFaceControllerOptions {
  minSamples?: number;
  sampleIntervalMs?: number;
  pollIntervalMs?: number;
  maxConsistencySpread?: number;
  maxInconsistentStreak?: number;
  modelName?: string;
}

export interface OwnerFaceController {
  load(): Promise<OwnerEmbedding | null>;
  startEnrollment(): Promise<boolean>;
  cancelEnrollment(): void;
  removeProfile(): Promise<boolean>;
  setSharing(enabled: boolean): Promise<boolean>;
  statusView(): OwnerFaceStatusView;
  dialogView(): OwnerEnrollmentDialogView;
}

export function formatOwnerEnrolledAt(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Enrolled";
  const sameYear = date.getFullYear() === now.getFullYear();
  const formatted = date.toLocaleString(undefined, {
    ...(sameYear ? {} : { year: "numeric" }),
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  return `Enrolled ${formatted}`;
}

function cameraPermissionMessage(reason: string | undefined): string {
  const trimmed = reason?.trim() ?? "";
  if (trimmed.includes("System Settings")) return trimmed;
  const prefix =
    trimmed.length > 0 ? trimmed : "Camera permission is required to enroll your face.";
  return `${prefix} Turn on Camera for Overseer in System Settings › Privacy & Security › Camera, then try again.`;
}

function missingModelsMessage(models: EnrollmentModels): string | undefined {
  const hasLandmarker = Boolean(models.landmarkerBytes && models.landmarkerBytes.byteLength > 0);
  const hasEmbedder = Boolean(models.embedderBytes && models.embedderBytes.byteLength > 0);
  if (hasLandmarker && hasEmbedder) return undefined;
  if (!hasLandmarker && !hasEmbedder) {
    return "Local face models are missing. Place face_landmarker.task and face_recognition_sface_2021dec.onnx in ~/.overseer/models/ and try again.";
  }
  if (!hasLandmarker) {
    return "Face landmarker model is missing. Place face_landmarker.task in ~/.overseer/models/ and try again.";
  }
  return "Face recognition model is missing. Place face_recognition_sface_2021dec.onnx in ~/.overseer/models/ and try again.";
}

function friendlyCameraError(error: unknown): Error {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return new Error(
      "Overseer can't use the camera. Turn it on in System Settings › Privacy & Security › Camera, then try again.",
    );
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return new Error("No camera was found.");
  }
  if (name === "NotReadableError") {
    return new Error("The camera is in use by another app.");
  }
  if (error instanceof Error && error.message) return error;
  return new Error("The camera could not be started.");
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function buildStatusView(input: {
  loaded: boolean;
  profile: OwnerEmbedding | null;
  shared: boolean;
  busy: boolean;
  note: string;
  noteIsError: boolean;
  now: Date;
}): OwnerFaceStatusView {
  if (!input.loaded) {
    return {
      status: "loading",
      badge: "Checking…",
      summary: "Checking local owner face profile…",
      note: input.note,
      noteIsError: input.noteIsError,
      canEnroll: false,
      canRemove: false,
      shared: false,
      enrollLabel: "Enroll my face",
      busy: true,
    };
  }
  if (!input.profile) {
    return {
      status: "not-enrolled",
      badge: "Not enrolled",
      summary: input.shared
        ? "Not enrolled on this computer. Your phones and iPads can still get a profile that you shared."
        : "Enroll on this computer. Sharing with paired devices is optional.",
      note: input.note,
      noteIsError: input.noteIsError,
      canEnroll: !input.busy,
      canRemove: false,
      shared: input.shared,
      enrollLabel: "Enroll my face",
      busy: input.busy,
    };
  }
  return {
    status: "enrolled",
    badge: "Enrolled",
    shared: input.shared,
    summary: `${formatOwnerEnrolledAt(input.profile.enrolledAt, input.now)} · This computer matches your face locally, alone or in a group. Only your preview shows ADMIN.`,
    note: input.note,
    noteIsError: input.noteIsError,
    canEnroll: !input.busy,
    canRemove: !input.busy,
    enrollLabel: "Re-enroll",
    busy: input.busy,
  };
}

export function createOwnerFaceController(
  ports: OwnerFacePorts,
  callbacks: {
    renderStatus(view: OwnerFaceStatusView): void;
    renderDialog(view: OwnerEnrollmentDialogView): void;
  },
  options: OwnerFaceControllerOptions = {},
): OwnerFaceController {
  const minSamples = Math.max(1, Math.floor(options.minSamples ?? OWNER_ENROLLMENT_MIN_SAMPLES));
  const sampleIntervalMs = Math.max(
    0,
    options.sampleIntervalMs ?? OWNER_ENROLLMENT_SAMPLE_INTERVAL_MS,
  );
  const pollIntervalMs = Math.max(1, options.pollIntervalMs ?? OWNER_ENROLLMENT_POLL_INTERVAL_MS);
  const maxInconsistentStreak = Math.max(
    1,
    Math.floor(options.maxInconsistentStreak ?? OWNER_ENROLLMENT_MAX_INCONSISTENT_STREAK),
  );
  const modelName = options.modelName ?? OWNER_ENROLLMENT_MODEL_NAME;
  const now = ports.now ?? (() => performance.now());
  const dateNow = ports.dateNow ?? (() => new Date());
  const sleep = ports.sleep ?? abortableSleep;

  let loaded = false;
  let profile: OwnerEmbedding | null = null;
  /** Unknown until the service has answered once. */
  let shared: boolean | undefined;
  let busy = false;
  let statusNote = "";
  let statusNoteIsError = false;
  let profileEpoch = 0;

  let activeRun:
    | {
        token: number;
        abort: AbortController;
        stopCameraSync: () => void;
      }
    | undefined;
  let runSeq = 0;

  let currentDialog: OwnerEnrollmentDialogView = {
    open: false,
    phase: "idle",
    statusText: "",
    guidanceText: "",
    sampleCount: 0,
    requiredSamples: minSamples,
    faceState: "none",
    canRetry: false,
    canCancel: false,
  };

  const reportProfileChange = (message: string, result: ProfileWriteResult) => {
    // The copy of an earlier enrollment stays shown until it is really gone, whatever the service
    // said before: another computer can have shared one since.
    shared = result.copyRemains === true;
    statusNoteIsError = shared;
    statusNote = statusNoteIsError
      ? `${message} Could not reach Overseer to delete a copy that was shared. Once it is connected, reopen settings and turn sharing off.`
      : `${message} Sharing is off.`;
  };

  const emitStatus = () => {
    callbacks.renderStatus(
      buildStatusView({
        loaded,
        profile,
        shared: shared === true,
        busy,
        note: statusNote,
        noteIsError: statusNoteIsError,
        now: dateNow(),
      }),
    );
  };

  const emitDialog = (next: OwnerEnrollmentDialogView) => {
    currentDialog = next;
    callbacks.renderDialog(next);
  };

  const closeDialog = () => {
    emitDialog({
      open: false,
      phase: "idle",
      statusText: "",
      guidanceText: "",
      sampleCount: 0,
      requiredSamples: minSamples,
      faceState: "none",
      canRetry: false,
      canCancel: false,
    });
  };

  const showErrorDialog = (guidanceText: string) => {
    emitDialog({
      open: true,
      phase: "error",
      statusText: "Could not enroll face",
      guidanceText,
      sampleCount: 0,
      requiredSamples: minSamples,
      faceState: "none",
      canRetry: true,
      canCancel: true,
    });
  };

  emitStatus();

  return {
    async load(): Promise<OwnerEmbedding | null> {
      const epoch = ++profileEpoch;
      try {
        const next = await ports.loadOwnerProfile();
        if (epoch !== profileEpoch) return profile;
        loaded = true;
        profile = next;
        if (statusNoteIsError) {
          statusNote = "";
          statusNoteIsError = false;
        }
        emitStatus();
        // The service can take long to answer, or be out of reach.
        const isShared = await ports.ownerProfileShared().catch(() => undefined);
        if (epoch !== profileEpoch) return profile;
        if (isShared === undefined) {
          statusNote = "Could not reach Overseer to see whether a face profile is shared.";
          statusNoteIsError = true;
        }
        // One that was shared stays shown. That there was none may no longer be true.
        shared = isShared ?? (shared || undefined);
        emitStatus();
        return profile;
      } catch {
        if (epoch !== profileEpoch) return profile;
        loaded = true;
        statusNote = "Could not read local owner face profile.";
        statusNoteIsError = true;
        emitStatus();
        return profile;
      }
    },

    cancelEnrollment(): void {
      const run = activeRun;
      if (run) {
        activeRun = undefined;
        run.abort.abort();
        run.stopCameraSync();
        busy = false;
        statusNote = "Face enrollment canceled.";
        statusNoteIsError = false;
        emitStatus();
      }
      if (currentDialog.open) closeDialog();
    },

    async setSharing(enabled) {
      if (busy || activeRun || (enabled && !profile)) return false;
      busy = true;
      profileEpoch += 1;
      emitStatus();
      try {
        const result = enabled
          ? await ports.shareOwnerProfile(profile!.enrolledAt)
          : await ports.unshareOwnerProfile();
        if (!result.ok || result.copyRemains) throw new Error("Sharing unavailable");
        shared = enabled;
        statusNote = enabled ? "Sharing enabled for this enrollment." : "Sharing turned off.";
        statusNoteIsError = false;
        return true;
      } catch {
        statusNote = enabled
          ? "Could not share this profile. Check that Overseer is connected and try again."
          : "Could not turn sharing off. Check that Overseer is connected and try again.";
        // It can have done it all the same and only failed to say so.
        const isShared = await ports.ownerProfileShared().catch(() => undefined);
        if (enabled && isShared === undefined)
          statusNote =
            "Overseer did not answer, so this profile may be shared now. Once it is connected, reopen settings to see.";
        shared = isShared ?? true;
        statusNoteIsError = true;
        return false;
      } finally {
        busy = false;
        // What was read while this went on is out of date.
        profileEpoch += 1;
        emitStatus();
      }
    },

    async removeProfile(): Promise<boolean> {
      if (busy || activeRun) return false;
      busy = true;
      profileEpoch += 1;
      statusNote = "Removing face profile…";
      statusNoteIsError = false;
      emitStatus();
      try {
        const result = await ports.clearOwnerProfile();
        if (!result.ok) {
          statusNote = "Could not remove face profile.";
          statusNoteIsError = true;
          return false;
        }
        loaded = true;
        profile = null;
        reportProfileChange("Face profile removed.", result);
        ports.onProfileChanged?.(null);
        return true;
      } catch {
        statusNote = "Could not remove face profile.";
        statusNoteIsError = true;
        return false;
      } finally {
        busy = false;
        // What was read while this went on is out of date.
        profileEpoch += 1;
        emitStatus();
      }
    },

    async startEnrollment(): Promise<boolean> {
      if (activeRun || busy) return false;

      const token = ++runSeq;
      const abort = new AbortController();
      let camera: EnrollmentCameraSource | undefined;
      let stopTrackListener: (() => void) | undefined;
      let extractor: FaceDetector | undefined;
      let embedder: EnrollmentEmbedder | undefined;
      let cameraDisconnected = false;

      const stopCameraOnce = () => {
        stopTrackListener?.();
        stopTrackListener = undefined;
        const current = camera;
        if (!current) return;
        camera = undefined;
        try {
          current.stop();
        } catch {
          // Best-effort camera release.
        }
      };

      const isCurrent = () => activeRun?.token === token && !abort.signal.aborted;

      activeRun = { token, abort, stopCameraSync: stopCameraOnce };
      busy = true;
      statusNote = "";
      statusNoteIsError = false;
      emitStatus();
      emitDialog({
        open: true,
        phase: "preparing",
        statusText: "Preparing camera…",
        guidanceText: "Checking camera permission and local face models.",
        sampleCount: 0,
        requiredSamples: minSamples,
        faceState: "none",
        canRetry: false,
        canCancel: true,
      });

      try {
        const access = await ports.requestCameraAccess();
        if (!isCurrent()) return false;
        if (!access.granted) {
          showErrorDialog(cameraPermissionMessage(access.reason));
          return false;
        }

        const models = await ports.loadModels();
        if (!isCurrent()) return false;
        const missing = missingModelsMessage(models);
        if (missing) {
          showErrorDialog(missing);
          return false;
        }

        camera = await ports.openCamera({ synthetic: access.synthetic, signal: abort.signal });
        if (!isCurrent()) return false;
        stopTrackListener = camera.onEnded?.(() => {
          cameraDisconnected = true;
          abort.abort();
        });

        emitDialog({
          open: true,
          phase: "preparing",
          statusText: "Loading face models…",
          guidanceText: "Starting local face alignment and recognition models.",
          sampleCount: 0,
          requiredSamples: minSamples,
          faceState: "none",
          canRetry: false,
          canCancel: true,
        });

        extractor = await ports.createExtractor(models.landmarkerBytes!);
        if (!isCurrent()) return false;

        embedder = await ports.createEmbedder(models.embedderBytes!);
        if (!isCurrent()) return false;
        await embedder.ready?.();
        if (!isCurrent()) return false;

        const normalize: FaceCropNormalization =
          (embedder as { normalize?: FaceCropNormalization }).normalize ?? "raw";
        const enroller = createOwnerEnroller({
          minSamples,
          model: modelName,
          ...(options.maxConsistencySpread !== undefined
            ? { maxConsistencySpread: options.maxConsistencySpread }
            : {}),
          now: dateNow,
        });
        const cropBuffer = new Float32Array(FACE_CROP_PIXELS * 3);
        let lastAcceptedAtMs = -Infinity;
        let inconsistentStreak = 0;

        const updateCapturing = (guidanceText: string, faceState: OwnerEnrollmentFaceState) => {
          const progress = enroller.progress();
          emitDialog({
            open: true,
            phase: "capturing",
            statusText: `Capturing ${progress.count} / ${progress.required} samples…`,
            guidanceText,
            sampleCount: progress.count,
            requiredSamples: progress.required,
            faceState,
            canRetry: false,
            canCancel: true,
          });
        };

        updateCapturing("Look naturally at the camera.", "none");

        while (isCurrent() && !enroller.progress().ready) {
          const atMs = now();
          const frame = camera.captureFrame(atMs);
          if (!frame) {
            await sleep(pollIntervalMs, abort.signal);
            continue;
          }

          const analysis = extractor.detect({
            source: frame.source,
            width: frame.width,
            height: frame.height,
            atMs: frame.atMs,
          });

          if (analysis.faces.length === 0) {
            updateCapturing("No face detected — center your face in the frame.", "none");
            await sleep(pollIntervalMs, abort.signal);
            continue;
          }

          if (analysis.faces.length > 1) {
            updateCapturing("Only your face should be in frame.", "multiple");
            await sleep(pollIntervalMs, abort.signal);
            continue;
          }

          const elapsed = atMs - lastAcceptedAtMs;
          if (elapsed < sampleIntervalMs) {
            updateCapturing("Look naturally at the camera.", "single");
            await sleep(
              Math.min(pollIntervalMs, Math.max(1, sampleIntervalMs - elapsed)),
              abort.signal,
            );
            continue;
          }

          const face = analysis.faces[0]!;
          if (face.landmarks.length < 292) {
            updateCapturing("Center your face in the frame and look at the camera.", "none");
            await sleep(pollIntervalMs, abort.signal);
            continue;
          }

          let tensor: Float32Array;
          try {
            const keypoints = extract5KeypointsFromFaceLandmarks(
              face.landmarks,
              frame.width,
              frame.height,
            );
            const matrix = computeSimilarityTransform112(keypoints);
            tensor = warpFaceCrop112(frame.rgba, frame.width, frame.height, matrix, {
              layout: "NCHW",
              normalize,
              out: cropBuffer,
            });
          } catch {
            updateCapturing("Center your face in the frame and look at the camera.", "none");
            await sleep(pollIntervalMs, abort.signal);
            continue;
          }

          const vector = await embedder.embed(tensor);
          if (!isCurrent()) return false;

          const sampleResult = enroller.addSample(vector);
          if (sampleResult.accepted) {
            lastAcceptedAtMs = atMs;
            inconsistentStreak = 0;
            if (!enroller.progress().ready) {
              updateCapturing("Look naturally at the camera.", "single");
              await sleep(pollIntervalMs, abort.signal);
            }
          } else if (sampleResult.reason === "inconsistent") {
            inconsistentStreak += 1;
            if (inconsistentStreak >= maxInconsistentStreak) {
              enroller.reset();
              lastAcceptedAtMs = -Infinity;
              inconsistentStreak = 0;
              updateCapturing(
                "Samples varied too much — starting fresh. Hold steady and look at the camera.",
                "inconsistent",
              );
            } else {
              updateCapturing("Hold steady and look naturally at the camera.", "inconsistent");
            }
            await sleep(pollIntervalMs, abort.signal);
          } else {
            updateCapturing(
              "Could not read face clearly — adjust lighting and look at the camera.",
              "none",
            );
            await sleep(pollIntervalMs, abort.signal);
          }
        }

        if (!isCurrent()) return false;

        const embedding = enroller.build();
        if (!embedding) {
          showErrorDialog("Could not build a consistent face profile. Please try again.");
          return false;
        }

        emitDialog({
          open: true,
          phase: "saving",
          statusText: "Saving face profile…",
          guidanceText: "Storing your face vector locally on this computer.",
          sampleCount: minSamples,
          requiredSamples: minSamples,
          faceState: "single",
          canRetry: false,
          canCancel: false,
        });

        // Stop camera capture before saving so the webcam indicator turns off immediately.
        stopCameraOnce();

        profileEpoch += 1;
        const saved = await ports.saveOwnerProfile(embedding);
        // What was read while this went on is out of date.
        profileEpoch += 1;
        if (!saved.ok) {
          if (activeRun?.token === token) {
            showErrorDialog("Could not save face profile locally. Please try again.");
          }
          return false;
        }

        loaded = true;
        profile = embedding;
        reportProfileChange("Owner face enrolled locally.", saved);
        if (activeRun?.token === token) {
          activeRun = undefined;
          busy = false;
          emitStatus();
          closeDialog();
        }
        ports.onProfileChanged?.(embedding);
        return true;
      } catch (error) {
        if (!isCurrent()) return false;
        const message =
          error instanceof Error && error.message
            ? error.message
            : "Could not complete face enrollment. Please try again.";
        showErrorDialog(message);
        return false;
      } finally {
        if (cameraDisconnected && activeRun?.token === token && currentDialog.phase !== "error") {
          showErrorDialog("The camera stopped unexpectedly. Check your camera and try again.");
        }
        stopCameraOnce();
        try {
          extractor?.close();
        } catch {
          // Best-effort extractor release.
        }
        try {
          await embedder?.close?.();
        } catch {
          // Best-effort ONNX session release.
        }
        if (activeRun?.token === token) {
          activeRun = undefined;
          busy = false;
          emitStatus();
        }
      }
    },

    statusView: () =>
      buildStatusView({
        loaded,
        profile,
        shared: shared === true,
        busy,
        note: statusNote,
        noteIsError: statusNoteIsError,
        now: dateNow(),
      }),

    dialogView: () => ({ ...currentDialog }),
  };
}

async function openEnrollmentStream(synthetic: boolean | undefined): Promise<MediaStream> {
  if (synthetic) {
    // Only a scripted run (reported by main process) may supply its own camera; never fall back.
    const supply = (window as SyntheticCameraWindow).overseerSyntheticCamera;
    if (typeof supply !== "function") throw new Error("The scripted run supplied no camera.");
    const stream = await supply();
    if (!(stream instanceof MediaStream) || stream.getVideoTracks().length === 0) {
      throw new Error("The scripted camera has no video.");
    }
    return stream;
  }
  try {
    return await navigator.mediaDevices.getUserMedia(VIDEO_CONSTRAINTS);
  } catch (error) {
    throw friendlyCameraError(error);
  }
}

function createBrowserCameraSource(
  video: HTMLVideoElement,
  stream: MediaStream,
): EnrollmentCameraSource {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) {
    for (const track of stream.getTracks()) track.stop();
    throw new Error("Canvas drawing is unavailable.");
  }
  video.srcObject = stream;
  void video.play().catch(() => {});

  return {
    captureFrame(atMs: number): EnrollmentFrame | null {
      if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) return null;
      const width = Math.max(1, Math.min(OWNER_ENROLLMENT_CAPTURE_WIDTH, video.videoWidth));
      const height = Math.max(1, Math.round((video.videoHeight * width) / video.videoWidth));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      context.drawImage(video, 0, 0, width, height);
      const rgba = context.getImageData(0, 0, width, height).data;
      return { source: canvas, width, height, rgba, atMs };
    },
    onEnded(listener: () => void) {
      const tracks = stream.getVideoTracks();
      for (const track of tracks) track.addEventListener("ended", listener, { once: true });
      return () => {
        for (const track of tracks) track.removeEventListener("ended", listener);
      };
    },
    stop() {
      for (const track of stream.getTracks()) track.stop();
      if (video.srcObject === stream) video.srcObject = null;
      canvas.width = canvas.height = 0;
    },
  };
}

export interface OwnerFaceElements {
  badge: HTMLElement;
  summary: HTMLElement;
  note: HTMLElement;
  sharing: HTMLLabelElement;
  shareCheckbox: HTMLInputElement;
  enrollButton: HTMLButtonElement;
  removeButton: HTMLButtonElement;
  dialog: HTMLDialogElement;
  video: HTMLVideoElement;
  frameOverlay: HTMLElement;
  progressBar: HTMLElement;
  statusText: HTMLElement;
  guidanceText: HTMLElement;
  retryButton: HTMLButtonElement;
  cancelButton: HTMLButtonElement;
  onProfileChanged?: (profile: OwnerEmbedding | null) => void;
}

export function bindOwnerFaceEnrollment(elements: OwnerFaceElements): OwnerFaceController {
  const {
    badge,
    summary,
    note,
    enrollButton,
    removeButton,
    dialog,
    video,
    frameOverlay,
    progressBar,
    statusText,
    guidanceText,
    retryButton,
    cancelButton,
    onProfileChanged,
  } = elements;

  const progressSteps = Array.from(
    progressBar.querySelectorAll<HTMLElement>(".owner-face-dialog__step"),
  );
  let returnFocusTo: HTMLElement | null = null;

  const controller = createOwnerFaceController(
    {
      loadOwnerProfile: () => window.overseer.camera.ownerProfile(),
      saveOwnerProfile: (embedding) => window.overseer.camera.saveOwnerProfile(embedding),
      clearOwnerProfile: () => window.overseer.camera.clearOwnerProfile(),
      ownerProfileShared: () => window.overseer.camera.ownerProfileShared(),
      shareOwnerProfile: (enrolledAt) => window.overseer.camera.shareOwnerProfile(enrolledAt),
      unshareOwnerProfile: () => window.overseer.camera.unshareOwnerProfile(),
      requestCameraAccess: () => window.overseer.camera.access(),
      loadModels: () => window.overseer.camera.identityModels(),
      async openCamera(access) {
        const stream = await openEnrollmentStream(access.synthetic);
        if (access.signal?.aborted) {
          for (const track of stream.getTracks()) track.stop();
          return { captureFrame: () => null, stop() {} };
        }
        return createBrowserCameraSource(video, stream);
      },
      async createExtractor(landmarkerBytes) {
        try {
          const backend = await loadMediaPipeFaceLandmarker({
            modelAssetBuffer: landmarkerBytes,
            numFaces: 3,
          });
          return createFaceDetector({ backend, maxFaces: 3 });
        } catch {
          throw new Error(
            "Could not load the local face landmarker model. Check ~/.overseer/models/face_landmarker.task and try again.",
          );
        }
      },
      async createEmbedder(embedderBytes) {
        const inner = loadOnnxFaceEmbedder({
          modelBytes: embedderBytes,
          modelName: OWNER_ENROLLMENT_MODEL_NAME,
        });
        return {
          model: inner.model,
          get normalize() {
            return (inner as { normalize?: FaceCropNormalization }).normalize;
          },
          embed: (tensor) => inner.embed(tensor),
          async ready() {
            try {
              await inner.ready();
            } catch {
              throw new Error(
                "Could not initialize the local face recognition model. Check ~/.overseer/models/face_recognition_sface_2021dec.onnx and try again.",
              );
            }
          },
          close: () => inner.close(),
        };
      },
      onProfileChanged,
    },
    {
      renderStatus(view) {
        badge.textContent = view.badge;
        badge.dataset.status = view.status;
        summary.textContent = view.summary;
        note.textContent = view.note;
        note.hidden = view.note.length === 0;
        note.dataset.error = view.noteIsError ? "true" : "false";
        enrollButton.textContent = view.enrollLabel;
        enrollButton.disabled = !view.canEnroll;
        removeButton.hidden = view.status !== "enrolled";
        removeButton.disabled = !view.canRemove;
        elements.sharing.hidden = view.status !== "enrolled" && !view.shared;
        elements.shareCheckbox.disabled = view.busy;
        elements.shareCheckbox.checked = view.shared;
      },
      renderDialog(view) {
        dialog.dataset.phase = view.phase;
        dialog.dataset.faceState = view.faceState;
        frameOverlay.dataset.faceState = view.faceState;
        statusText.textContent = view.statusText;
        guidanceText.textContent = view.guidanceText;
        progressBar.setAttribute("aria-valuenow", String(view.sampleCount));
        progressBar.setAttribute("aria-valuemax", String(view.requiredSamples));
        progressBar.hidden = view.phase === "error" || view.phase === "idle";
        progressSteps.forEach((step, index) => {
          step.dataset.filled = index < view.sampleCount ? "true" : "false";
        });
        retryButton.hidden = !view.canRetry;
        retryButton.disabled = !view.canRetry;
        cancelButton.textContent = view.phase === "error" ? "Close" : "Cancel";
        cancelButton.disabled = !view.canCancel;

        if (view.open && !dialog.open) {
          dialog.showModal();
        } else if (!view.open && dialog.open) {
          dialog.close();
          if (returnFocusTo?.isConnected && !returnFocusTo.hasAttribute("disabled")) {
            returnFocusTo.focus();
          }
          returnFocusTo = null;
        }
      },
    },
  );

  enrollButton.addEventListener("click", () => {
    returnFocusTo = enrollButton;
    void controller.startEnrollment();
  });

  elements.shareCheckbox.addEventListener("change", () => {
    void controller.setSharing(elements.shareCheckbox.checked);
  });

  removeButton.addEventListener("click", () => {
    void controller.removeProfile();
  });

  retryButton.addEventListener("click", () => {
    cancelButton.focus();
    void controller.startEnrollment();
  });

  cancelButton.addEventListener("click", () => {
    controller.cancelEnrollment();
  });

  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (controller.dialogView().canCancel) {
      controller.cancelEnrollment();
    }
  });

  dialog.addEventListener("close", () => {
    if (controller.dialogView().open) {
      controller.cancelEnrollment();
    }
  });

  window.addEventListener("pagehide", () => {
    controller.cancelEnrollment();
  });

  return controller;
}
