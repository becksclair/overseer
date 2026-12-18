/**
 * Shared contract for Kate's local camera affect-awareness and social-attention pipeline.
 *
 * Every timestamp is milliseconds on the **scene clock** (starting at 0 for each camera session
 * or replayed sequence), matching `@overseer/camera-vision`. Raw frames, face embeddings, and
 * affect cues stay in memory only and must never be written to logs, transcripts, memory stores,
 * or diagnostics.
 */
import type { CameraFrame, SceneMs, VisionUsage } from "@overseer/camera-vision";
import type { VoiceLocale } from "@overseer/protocol";

export type { CameraFrame, SceneClock, SceneMs, VisionUsage } from "@overseer/camera-vision";
export { addUsage, NO_USAGE } from "@overseer/camera-vision";

/**
 * The 52 canonical ARKit blendshape categories emitted by MediaPipe Face Landmarker.
 * Values are in [0, 1]. `_neutral` is excluded because it is a summary pseudo-channel.
 */
export const BLENDSHAPE_NAMES = [
  "browDownLeft",
  "browDownRight",
  "browInnerUp",
  "browOuterUpLeft",
  "browOuterUpRight",
  "cheekPuff",
  "cheekSquintLeft",
  "cheekSquintRight",
  "eyeBlinkLeft",
  "eyeBlinkRight",
  "eyeLookDownLeft",
  "eyeLookDownRight",
  "eyeLookInLeft",
  "eyeLookInRight",
  "eyeLookOutLeft",
  "eyeLookOutRight",
  "eyeLookUpLeft",
  "eyeLookUpRight",
  "eyeSquintLeft",
  "eyeSquintRight",
  "eyeWideLeft",
  "eyeWideRight",
  "jawForward",
  "jawLeft",
  "jawOpen",
  "jawRight",
  "mouthClose",
  "mouthDimpleLeft",
  "mouthDimpleRight",
  "mouthFrownLeft",
  "mouthFrownRight",
  "mouthFunnel",
  "mouthLeft",
  "mouthLowerDownLeft",
  "mouthLowerDownRight",
  "mouthPressLeft",
  "mouthPressRight",
  "mouthPucker",
  "mouthRight",
  "mouthRollLower",
  "mouthRollUpper",
  "mouthShrugLower",
  "mouthShrugUpper",
  "mouthSmileLeft",
  "mouthSmileRight",
  "mouthStretchLeft",
  "mouthStretchRight",
  "mouthUpperUpLeft",
  "mouthUpperUpRight",
  "noseSneerLeft",
  "noseSneerRight",
  "tongueOut",
] as const;

export type BlendshapeName = (typeof BLENDSHAPE_NAMES)[number];

/** Blendshape activations in [0, 1]. Unreported channels default to 0. */
export type BlendshapeScores = Partial<Record<BlendshapeName, number>>;

/**
 * 3D head orientation in degrees derived from the MediaPipe facial transformation matrix.
 * Convention:
 * - `pitchDeg > 0`: head tilted downward (chin down / drooping); `< 0`: tilted upward.
 * - `yawDeg > 0`: head turned to the subject's right; `< 0`: turned left.
 * - `rollDeg > 0`: head tilted clockwise toward the subject's right shoulder.
 */
export interface HeadPose {
  pitchDeg: number;
  yawDeg: number;
  rollDeg: number;
}

/** Normalized gaze vector relative to the screen/camera center (`0, 0` = looking straight ahead). */
export interface GazeDirection {
  /** Horizontal gaze in [-1, 1] (-1 = left, +1 = right). */
  x: number;
  /** Vertical gaze in [-1, 1] (-1 = up, +1 = down). */
  y: number;
  onScreen: boolean;
}

/**
 * Hand-to-face proximity and occlusion cues (for eye-rub, chin rest, or head-in-hands distress).
 * Kept strictly local in memory.
 */
export interface HandFaceCue {
  handNearFace: boolean;
  handCoveringEyes: boolean;
  handCoveringMouth: boolean;
  /** Head bowed down with hands/arms occluding upper face. */
  headInHands: boolean;
  confidence: number;
}

/** Result of the local opt-in owner-only face gate. */
export type OwnerGateStatus =
  | "disabled"
  | "unenrolled"
  | "matched"
  | "non_owner"
  | "no_face"
  | "occluded";

export interface OwnerGateResult {
  status: OwnerGateStatus;
  /** Cosine similarity against the locally enrolled owner vector, in [-1, 1], when evaluated. */
  similarity?: number;
  faceCount: number;
  /** Index of the matched owner face among detected faces, if matched. */
  ownerFaceIndex?: number;
}

/**
 * Locally enrolled owner face reference vector.
 * Stored only on local disk with 0600 permissions when opted in; never logged or sent to any cloud service.
 */
export interface OwnerEmbedding {
  version: 1;
  model: string;
  dims: number;
  /** L2-normalized embedding vector. */
  vector: readonly number[];
  enrolledAt: string;
}

/**
 * Layer 1 output (~15 fps, <5 ms, local in Electron renderer or offline feature extractor).
 * Facial features are populated only when the owner gate allows it (`matched` or `disabled`).
 */
export interface VisualSample {
  atMs: SceneMs;
  ownerGate: OwnerGateResult;
  facePresent: boolean;
  /** Detection confidence in [0, 1]. */
  confidence: number;
  blendshapes?: BlendshapeScores;
  headPose?: HeadPose;
  gaze?: GazeDirection;
  handFace?: HandFaceCue;
  /** Eye openness in [0, 1] (0 = fully closed, 1 = fully open), derived from eye blink/landmarks. */
  eyeOpenness?: number;
}

/**
 * Layer 2 output (local WebAudio / PCM DSP, <1 ms, disambiguation only).
 * Never narrated back to GPT-Live (which already hears raw audio natively).
 */
export interface AcousticSample {
  atMs: SceneMs;
  /** True while the user is actively speaking; masks lower-face mouth/jaw motion. */
  speechActive: boolean;
  /** Milliseconds since the end of the previous speech segment (0 while speaking). */
  pauseDurationMs: number;
  /** Normalized short-term RMS energy in [0, 1]. */
  rms: number;
  /** Voiced fundamental frequency in Hz, if reliably detected. */
  pitchHz?: number;
  /** Low prosodic variance / monotone pitch score in [0, 1] over recent voiced frames. */
  pitchFlatness: number;
  /** Impulsive sniffle or sob burst score in [0, 1] during non-speech or broken speech. */
  sniffleSobScore: number;
}

export const PERCEIVED_STATES = [
  "focused",
  "relaxed",
  "amused",
  "tired",
  "frustrated",
  "sad",
  "distressed",
  "unclear",
] as const;

export type PerceivedState = (typeof PERCEIVED_STATES)[number];

export const SOCIAL_ACTIONS = [
  "remain_silent",
  "attune",
  "soft_inquire",
  "direct_inquire",
] as const;

export type SocialAction = (typeof SOCIAL_ACTIONS)[number];

export type ContradictionFlag =
  | "smiling_while_venting"
  | "verbal_fine_visual_slump"
  | "flat_voice_heavy_droop"
  | "laughing_while_tense";

export type MicroExpressionKind =
  | "smile_flash"
  | "brow_furrow_flash"
  | "wince_flash"
  | "eyebrow_raise_flash";

export interface MicroExpressionBurst {
  kind: MicroExpressionKind;
  startedAtMs: SceneMs;
  durationMs: number;
  peakDelta: number;
  /** Timestamp of the assistant turn immediately preceding this burst, if within 4 s. */
  afterAssistantTurnAtMs?: SceneMs;
}

/** Deltas relative to the user's rolling 60 s EMA personal baseline (never raw resting-face scores). */
export interface BaselineDeltas {
  smileDelta: number;
  frownDelta: number;
  browFurrowDelta: number;
  browInnerUpDelta: number;
  squintDelta: number;
  jawOpenDelta: number;
  eyeClosureDelta: number;
  /** Positive means head pitched further down than personal neutral baseline. */
  headPitchDroopDeg: number;
  /** Fraction of recent window looking away from screen, in [0, 1]. */
  gazeAwayRatio: number;
}

export interface FatigueMetrics {
  /** Fraction of the last 30 s with eyelids >80% closed (PERCLOS), in [0, 1]. */
  perclos30s: number;
  /** Count of slow blinks (>= 400 ms) in the last 30 s. */
  slowBlinkCount30s: number;
  /** Mean blink duration over recent blinks in milliseconds. */
  meanBlinkDurationMs: number;
  /** Count of sustained non-speech yawn bursts in the last 60 s. */
  yawnCount60s: number;
  /** Duration of continuous head-pitch droop in milliseconds. */
  headDroopSustainedMs: number;
}

export interface AffectHypothesis {
  state: PerceivedState;
  /** Decayed evidence weight in [0, 1]. */
  score: number;
  /** Short observable supporting signals (non-clinical). */
  evidence: readonly string[];
}

export interface DialogueTurn {
  role: "user" | "assistant";
  text: string;
  atMs: SceneMs;
}

export type TriggerReason =
  | "sustained_delta"
  | "fatigue_sustained"
  | "contradiction"
  | "acute_distress_candidate"
  | "recovery_to_baseline";

export interface AcousticDisambiguationSummary {
  /** Fraction of the recent window where speech was active (lower face masked). */
  speechMaskedRatio: number;
  /** Current or recent longest pause duration in milliseconds. */
  longPauseMs: number;
  /** Mean pitch flatness in [0, 1]. */
  pitchFlatness: number;
  /** Count of sniffle/sob bursts in the recent window. */
  sniffleSobBurstCount: number;
}

/**
 * Layer 3 output produced ONLY when a sustained delta, contradiction, fatigue trend,
 * recovery, or acute-distress candidate fires (never on calm steady ticks).
 */
export interface AffectTriggerSnapshot {
  atMs: SceneMs;
  reason: TriggerReason;
  persistenceMs: number;
  baselineReady: boolean;
  baselineSampleCount: number;
  deltas: BaselineDeltas;
  fatigue: FatigueMetrics;
  microExpressions: readonly MicroExpressionBurst[];
  contradictions: readonly ContradictionFlag[];
  /** Top 2-3 competing decayed hypotheses. */
  hypotheses: readonly AffectHypothesis[];
  /** Aggregate uncertainty in [0, 1]; higher means ambiguous or conflicting evidence. */
  uncertainty: number;
  acousticSummary: AcousticDisambiguationSummary;
  /** Bounded recent dialogue (at most 6 turns). */
  recentDialogue: readonly DialogueTurn[];
  /** Stage 1 of the two-stage acute distress safety lock (sustained >= 4-5 s locally). */
  acuteDistressStage1: boolean;
  /** Observable, tentative, non-clinical cue phrases derived from visual/temporal signals. */
  observableCues: readonly string[];
}

export type AffectDecisionMode = "local-only" | "decisions-text" | "decisions-image";

export interface AffectDecisionInput {
  snapshot: AffectTriggerSnapshot;
  /** 0, 1, or 2 current 640 px JPEG frames (used in decisions-image mode and stage-2 distress checks). */
  frames?: readonly CameraFrame[];
  /** True when the voice call is in standby; suppresses proactive actions. */
  standby?: boolean;
  /** Voice locale for spoken cue text and instructions (defaults to English). */
  locale?: VoiceLocale;
  signal?: AbortSignal;
}

export type SuppressionReason =
  | "cooldown"
  | "standby"
  | "stage1_unmet"
  | "stage2_unverified"
  | "low_confidence"
  | "owner_gate"
  | "hysteresis";

export interface AffectDecision {
  atMs: SceneMs;
  mode: AffectDecisionMode;
  perceivedState: PerceivedState;
  stateConfidence: number;
  stateProbabilities: Readonly<Record<PerceivedState, number>>;
  socialAction: SocialAction;
  actionConfidence: number;
  actionProbabilities: Readonly<Record<SocialAction, number>>;
  /** True only when both Stage 1 (local sustained >= 4-5 s) and Stage 2 (image-backed confirmation) pass. */
  directInquireVerified: boolean;
  /** Effective action after applying the two-stage safety lock, cooldown, standby, and hysteresis. */
  effectiveAction: SocialAction;
  suppressedReason?: SuppressionReason;
  /** Observable, tentative, non-clinical cue text for attune / soft_inquire / direct_inquire. */
  cueText?: string;
  latencyMs: number;
  usage: VisionUsage;
}

export type AffectDecisionResult =
  | { ok: true; decision: AffectDecision }
  | {
      ok: false;
      reason: "timeout" | "aborted" | "http" | "network" | "malformed" | "refused";
      /** Safe to log: no image bytes, blendshapes, facial cues, or credentials. */
      message: string;
      latencyMs: number;
    };

export interface AffectJudge {
  readonly mode: AffectDecisionMode;
  judge(input: AffectDecisionInput): Promise<AffectDecisionResult>;
}

/**
 * Strictly non-content metadata safe to emit into `apps/control/src/diagnostics.ts`.
 * Never includes blendshapes, facial cues, embeddings, perceived state labels, or images.
 */
export interface AffectDiagnosticEvent {
  kind: "affect.trigger" | "affect.decision" | "affect.suppressed" | "affect.gate";
  atMs: SceneMs;
  reason?: TriggerReason;
  mode?: AffectDecisionMode;
  tier?: SocialAction;
  effectiveTier?: SocialAction;
  suppressedReason?: SuppressionReason;
  ownerGateStatus?: OwnerGateStatus;
  latencyMs?: number;
  costUsd?: number | null;
}

/** Default safety and timing constants shared across temporal engine, decisions judge, and control integration. */
export const AFFECT_DEFAULTS = Object.freeze({
  /** Rolling personal baseline EMA window in milliseconds. */
  baselineWindowMs: 60_000,
  /** Minimum baseline warm-up before firing non-acute triggers. */
  baselineMinWarmupMs: 8_000,
  /** PERCLOS rolling window in milliseconds. */
  perclosWindowMs: 30_000,
  /** Eye openness threshold below which an eye counts as >80% closed. */
  perclosClosedThreshold: 0.2,
  /** Minimum sustained local distress duration for Stage 1 of the two-stage safety lock. */
  acuteDistressMinMs: 4_500,
  /** Minimum cooldown between proactive `direct_inquire` interventions (10 min). */
  directInquireCooldownMs: 10 * 60_000,
  /** Minimum cooldown between `soft_inquire` injections. */
  softInquireCooldownMs: 90_000,
  /** Minimum cooldown between `attune` tone guidance updates. */
  attuneCooldownMs: 25_000,
  /** Maximum recent dialogue turns kept in the bounded snapshot. */
  maxDialogueTurns: 6,
  /** Maximum competing hypotheses retained in memory. */
  maxHypotheses: 3,
  /** Owner face-embedding cosine similarity match threshold. */
  ownerMatchThreshold: 0.42,
});

/** Build a normalized probability record over all `PERCEIVED_STATES`. */
export function normalizeStateProbabilities(
  partial: Partial<Record<PerceivedState, number>>,
  fallback: PerceivedState = "unclear",
): Readonly<Record<PerceivedState, number>> {
  const raw = {} as Record<PerceivedState, number>;
  let sum = 0;
  for (const state of PERCEIVED_STATES) {
    const value = partial[state];
    const clean = typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
    raw[state] = clean;
    sum += clean;
  }
  if (sum <= 0) {
    raw[fallback] = 1;
    return raw;
  }
  for (const state of PERCEIVED_STATES) raw[state] = raw[state] / sum;
  return raw;
}

/** Build a normalized probability record over all `SOCIAL_ACTIONS`. */
export function normalizeActionProbabilities(
  partial: Partial<Record<SocialAction, number>>,
  fallback: SocialAction = "remain_silent",
): Readonly<Record<SocialAction, number>> {
  const raw = {} as Record<SocialAction, number>;
  let sum = 0;
  for (const action of SOCIAL_ACTIONS) {
    const value = partial[action];
    const clean = typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
    raw[action] = clean;
    sum += clean;
  }
  if (sum <= 0) {
    raw[fallback] = 1;
    return raw;
  }
  for (const action of SOCIAL_ACTIONS) raw[action] = raw[action] / sum;
  return raw;
}
