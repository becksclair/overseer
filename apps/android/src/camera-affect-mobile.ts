/**
 * Mobile (iPadOS) Layer 3 camera-affect runtime running inside the Capacitor WebView.
 *
 * Consumes compact in-memory Layer 1 visual samples emitted by native Apple Vision
 * (`LiveCameraPlugin` `"affectSample"` events), applies CoreMotion device-pose compensation
 * and rear-camera/shake gating, combines lightweight speech-activity and dialogue context
 * from the active voice call, runs the shared `@overseer/camera-affect` temporal engine,
 * and posts Layer 3 triggers and zero-cost status updates back through native `LiveCamera`.
 *
 * Privacy: strictly in-memory; never logs or persists frames, landmarks, blendshapes,
 * transcripts, or affect cues.
 */
import {
  compensateHeadPoseForDevice,
  createTemporalAffectEngine,
  evaluateAffectPoseGate,
  type AffectTriggerSnapshot,
  type OwnerGateStatus,
  type TemporalAffectEngine,
  type VisualSample,
} from "@overseer/camera-affect";
import type { FramePose } from "@overseer/camera-vision";

export type MobileCameraFacing = "user" | "environment";

export interface MobileAffectStatusPayload {
  active: boolean;
  baselineReady: boolean;
  baselineSampleCount?: number;
  ownerGateStatus?: OwnerGateStatus;
}

export interface NativeAffectSampleEvent {
  cameraId: string;
  sample: VisualSample;
  pose?: FramePose;
}

export interface MobileCameraAffectPorts {
  postAffect(cameraId: string, snapshot: AffectTriggerSnapshot): Promise<{ accepted: boolean }>;
  postAffectStatus?(
    cameraId: string,
    status: MobileAffectStatusPayload,
  ): Promise<{ accepted: boolean }>;
  nowMs?: () => number;
}

export interface MobileCameraAffectRuntime {
  syncCameraState(state: {
    active: boolean;
    cameraId?: string;
    facing: MobileCameraFacing;
    affectAvailable: boolean;
  }): void;
  pushNativeSample(event: NativeAffectSampleEvent): void;
  noteAudioLevel(inputLevel: number, assistantSpeaking: boolean, muted: boolean): void;
  noteRealtimeEvent(event: Record<string, unknown>): void;
  stop(): void;
  active(): boolean;
  baselineReady(): boolean;
}

const TRANSCRIPT_FLUSH_MS = 800;
const TRANSCRIPT_SPEECH_HOLD_MS = 1_000;
const AUDIO_LEVEL_HOLD_MS = 350;
const AUDIO_LEVEL_FLOOR_INIT = 0.015;
const AUDIO_LEVEL_SPEECH_MIN = 0.04;
const AUDIO_LEVEL_SPEECH_RATIO = 2.6;
const STATUS_RETRY_BACKOFF_MS = 1_500;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function createMobileCameraAffectRuntime(
  ports: MobileCameraAffectPorts,
): MobileCameraAffectRuntime {
  const wallNow = ports.nowMs ?? (() => Date.now());

  let activeCameraId: string | undefined;
  let currentFacing: MobileCameraFacing = "environment";
  let runToken = 0;
  let sendingTrigger = false;
  let confirmedStatusKey = "";
  let inFlightStatusKey = "";
  let lastAttemptedStatusKey = "";
  let lastStatusAttemptWallMs = -Infinity;
  let engine: TemporalAffectEngine | undefined;

  // Monotonic scene clock for acoustic/dialogue/visual alignment (never steps backward).
  let sceneHighWaterMs = 0;
  let lastVisualSceneMs = 0;
  let lastVisualWallMs: number | undefined;
  let hasVisualSample = false;

  // Lightweight speech-masking state derived from WebRTC inputLevel + OpenAI transcript deltas.
  let noiseFloor = AUDIO_LEVEL_FLOOR_INIT;
  let speechHoldUntilWallMs: number | undefined;
  let speechEndedWallMs: number | undefined;
  let speechCurrentlyActive = false;

  // Debounced user/assistant dialogue buffers for contradiction & post-turn micro-expression checks.
  let pendingUserText = "";
  let pendingAssistantText = "";
  let userFlushTimer: ReturnType<typeof setTimeout> | undefined;
  let assistantFlushTimer: ReturnType<typeof setTimeout> | undefined;

  function currentSceneMs(): number {
    const estimated =
      !hasVisualSample || lastVisualWallMs === undefined
        ? lastVisualSceneMs
        : lastVisualSceneMs + Math.max(0, wallNow() - lastVisualWallMs);
    sceneHighWaterMs = Math.max(sceneHighWaterMs, estimated);
    return sceneHighWaterMs;
  }

  function clearStatusTracking(): void {
    confirmedStatusKey = "";
    inFlightStatusKey = "";
    lastAttemptedStatusKey = "";
    lastStatusAttemptWallMs = -Infinity;
  }

  function clearDialogueTimers(): void {
    if (userFlushTimer !== undefined) {
      clearTimeout(userFlushTimer);
      userFlushTimer = undefined;
    }
    if (assistantFlushTimer !== undefined) {
      clearTimeout(assistantFlushTimer);
      assistantFlushTimer = undefined;
    }
    pendingUserText = "";
    pendingAssistantText = "";
  }

  function resetEngineState(): void {
    engine = createTemporalAffectEngine();
    sceneHighWaterMs = 0;
    lastVisualSceneMs = 0;
    lastVisualWallMs = undefined;
    hasVisualSample = false;
    noiseFloor = AUDIO_LEVEL_FLOOR_INIT;
    speechHoldUntilWallMs = undefined;
    speechEndedWallMs = undefined;
    speechCurrentlyActive = false;
    clearDialogueTimers();
  }

  function sendStatus(cameraId: string, token: number, status: MobileAffectStatusPayload): void {
    if (!ports.postAffectStatus || token !== runToken || activeCameraId !== cameraId) return;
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
      .postAffectStatus(cameraId, status)
      .then((res) => {
        if (
          token === runToken &&
          activeCameraId === cameraId &&
          res?.accepted === true &&
          lastAttemptedStatusKey === key
        ) {
          confirmedStatusKey = key;
        }
      })
      .catch(() => {})
      .finally(() => {
        if (token === runToken && inFlightStatusKey === key) inFlightStatusKey = "";
      });
  }

  function forwardTrigger(
    cameraId: string,
    token: number,
    snapshot: AffectTriggerSnapshot | undefined,
  ): void {
    if (!snapshot || token !== runToken || activeCameraId !== cameraId || sendingTrigger) return;
    sendingTrigger = true;
    void ports
      .postAffect(cameraId, snapshot)
      .catch(() => {})
      .finally(() => {
        if (token === runToken) sendingTrigger = false;
      });
  }

  function pushAcousticTick(rms: number, speechNow: boolean, nowWall: number): void {
    if (!engine || !activeCameraId || currentFacing !== "user") return;
    if (speechNow) {
      speechEndedWallMs = undefined;
      speechCurrentlyActive = true;
    } else if (speechCurrentlyActive) {
      speechCurrentlyActive = false;
      speechEndedWallMs = nowWall;
    }
    const pauseDurationMs =
      speechNow || speechEndedWallMs === undefined ? 0 : Math.max(0, nowWall - speechEndedWallMs);
    engine.pushAcoustic({
      atMs: currentSceneMs(),
      speechActive: speechNow,
      pauseDurationMs,
      rms: Number.isFinite(rms) ? Math.max(0, Math.min(1, rms)) : 0,
      pitchFlatness: 0,
      sniffleSobScore: 0,
    });
  }

  function flushDialogue(role: "user" | "assistant", token: number): void {
    const text = (role === "user" ? pendingUserText : pendingAssistantText).trim();
    if (role === "user") {
      pendingUserText = "";
      userFlushTimer = undefined;
    } else {
      pendingAssistantText = "";
      assistantFlushTimer = undefined;
    }
    if (!text || !engine || !activeCameraId || token !== runToken || currentFacing !== "user")
      return;
    const trigger = engine.pushDialogue({
      role,
      text: text.slice(0, 500),
      atMs: currentSceneMs(),
    });
    forwardTrigger(activeCameraId, token, trigger);
  }

  function stop(): void {
    runToken += 1;
    activeCameraId = undefined;
    currentFacing = "environment";
    sendingTrigger = false;
    clearStatusTracking();
    engine = undefined;
    clearDialogueTimers();
    sceneHighWaterMs = 0;
    lastVisualSceneMs = 0;
    lastVisualWallMs = undefined;
    hasVisualSample = false;
    speechHoldUntilWallMs = undefined;
    speechEndedWallMs = undefined;
    speechCurrentlyActive = false;
  }

  return {
    syncCameraState(state) {
      if (!state.active || !state.cameraId || !state.affectAvailable) {
        stop();
        return;
      }

      const cameraChanged = activeCameraId !== state.cameraId;
      const facingChanged = currentFacing !== state.facing;

      if (cameraChanged || facingChanged) {
        runToken += 1;
        activeCameraId = state.cameraId;
        currentFacing = state.facing;
        sendingTrigger = false;
        clearStatusTracking();
        resetEngineState();
        sendStatus(state.cameraId, runToken, {
          active: state.facing === "user",
          baselineReady: false,
          ownerGateStatus: "disabled",
        });
      }
    },

    pushNativeSample(event) {
      if (!engine || !activeCameraId || currentFacing !== "user") return;
      if (!event || event.cameraId !== activeCameraId || !event.sample) return;

      const pose = event.pose;
      const gate = evaluateAffectPoseGate(pose);
      if (!gate.allowInference) return;

      const raw = event.sample;
      if (typeof raw.atMs !== "number" || !Number.isFinite(raw.atMs) || raw.atMs < 0) return;

      const atMs = Math.max(sceneHighWaterMs, raw.atMs);
      sceneHighWaterMs = atMs;
      lastVisualSceneMs = atMs;
      lastVisualWallMs = wallNow();
      hasVisualSample = true;

      // Drop visual updates during heavy walking shake so IMU blur never poisons the baseline.
      if (gate.shakeHold) return;

      let compensated: VisualSample = { ...raw, atMs };
      if (raw.facePresent && raw.headPose) {
        const compensatedHead = compensateHeadPoseForDevice(raw.headPose, pose);
        const compensatedGaze = raw.gaze
          ? (() => {
              const x = clamp(
                raw.gaze.x - (compensatedHead.yawDeg - raw.headPose.yawDeg) / 90,
                -1,
                1,
              );
              const y = clamp(
                raw.gaze.y + (compensatedHead.pitchDeg - raw.headPose.pitchDeg) / 70,
                -1,
                1,
              );
              return {
                x,
                y,
                onScreen:
                  Math.abs(x) < 0.65 &&
                  Math.abs(y) < 0.65 &&
                  Math.abs(compensatedHead.yawDeg) < 28 &&
                  Math.abs(compensatedHead.pitchDeg) < 28,
              };
            })()
          : undefined;
        const compensatedHandFace =
          raw.handFace && raw.handFace.headInHands && compensatedHead.pitchDeg < 22
            ? {
                ...raw.handFace,
                handNearFace: false,
                headInHands: false,
                confidence: 0,
              }
            : raw.handFace;
        compensated = {
          ...compensated,
          headPose: compensatedHead,
          ...(compensatedGaze ? { gaze: compensatedGaze } : {}),
          ...(compensatedHandFace ? { handFace: compensatedHandFace } : {}),
        };
      }

      const trigger = engine.pushVisual(compensated);
      const debug = engine.state();
      sendStatus(activeCameraId, runToken, {
        active: true,
        baselineReady: debug.baselineReady,
        baselineSampleCount: debug.baselineSampleCount,
        ownerGateStatus: compensated.ownerGate?.status ?? "disabled",
      });
      forwardTrigger(activeCameraId, runToken, trigger);
    },

    noteAudioLevel(inputLevel, assistantSpeaking, muted) {
      if (!engine || !activeCameraId || currentFacing !== "user") return;
      const nowWall = wallNow();
      const level = Number.isFinite(inputLevel) ? Math.max(0, Math.min(1, inputLevel)) : 0;
      const effectiveLevel = muted || assistantSpeaking ? 0 : level;
      const threshold = Math.max(AUDIO_LEVEL_SPEECH_MIN, noiseFloor * AUDIO_LEVEL_SPEECH_RATIO);
      const levelActive = effectiveLevel >= threshold;
      if (levelActive) {
        speechHoldUntilWallMs = Math.max(speechHoldUntilWallMs ?? 0, nowWall + AUDIO_LEVEL_HOLD_MS);
      }
      const heldActive = speechHoldUntilWallMs !== undefined && nowWall <= speechHoldUntilWallMs;
      const speechNow = !muted && (levelActive || heldActive);

      if (!muted && !assistantSpeaking && !levelActive) {
        noiseFloor = Math.max(0.005, Math.min(0.1, noiseFloor * 0.94 + effectiveLevel * 0.06));
      }
      pushAcousticTick(effectiveLevel, speechNow, nowWall);
    },

    noteRealtimeEvent(event) {
      if (!engine || !activeCameraId || currentFacing !== "user") return;
      const type = event.type;
      const delta = typeof event.delta === "string" ? event.delta : "";
      if (!delta) return;

      const token = runToken;
      if (type === "session.input_transcript.delta") {
        const nowWall = wallNow();
        speechHoldUntilWallMs = Math.max(
          speechHoldUntilWallMs ?? 0,
          nowWall + TRANSCRIPT_SPEECH_HOLD_MS,
        );
        pushAcousticTick(Math.max(AUDIO_LEVEL_SPEECH_MIN, noiseFloor * 3), true, nowWall);
        pendingUserText = `${pendingUserText}${delta}`.slice(-500);
        if (userFlushTimer !== undefined) clearTimeout(userFlushTimer);
        userFlushTimer = setTimeout(() => flushDialogue("user", token), TRANSCRIPT_FLUSH_MS);
      } else if (type === "session.output_transcript.delta") {
        pendingAssistantText = `${pendingAssistantText}${delta}`.slice(-500);
        if (assistantFlushTimer !== undefined) clearTimeout(assistantFlushTimer);
        assistantFlushTimer = setTimeout(
          () => flushDialogue("assistant", token),
          TRANSCRIPT_FLUSH_MS,
        );
      }
    },

    stop,
    active: () => activeCameraId !== undefined && currentFacing === "user",
    baselineReady: () =>
      activeCameraId !== undefined &&
      currentFacing === "user" &&
      (engine?.state().baselineReady ?? false),
  };
}
