/**
 * Layer 3 temporal evidence integration and decaying affective hypothesis engine.
 *
 * Deterministic, local-only, pure math (no network, no LLM). Operates on Layer 1 visual samples,
 * Layer 2 acoustic disambiguation summary, and dialogue turn metadata. Keeps bounded O(1) memory
 * and emits trigger snapshots only when sustained evidence, a new contradiction, fatigue, an acute
 * distress candidate, or a clean recovery crosses its gate.
 */
import {
  AFFECT_DEFAULTS,
  PERCEIVED_STATES,
  type AcousticDisambiguationSummary,
  type AcousticSample,
  type AffectHypothesis,
  type AffectTriggerSnapshot,
  type BaselineDeltas,
  type BlendshapeName,
  type BlendshapeScores,
  type ContradictionFlag,
  type DialogueTurn,
  type FatigueMetrics,
  type HandFaceCue,
  type MicroExpressionBurst,
  type MicroExpressionKind,
  type OwnerGateStatus,
  type PerceivedState,
  type SceneMs,
  type TriggerReason,
  type VisualSample,
} from "./contract.ts";

export interface TemporalEngineOptions {
  baselineWindowMs?: number;
  baselineMinWarmupMs?: number;
  perclosWindowMs?: number;
  perclosClosedThreshold?: number;
  acuteDistressMinMs?: number;
  nonAcuteCooldownMs?: number;
  acuteCooldownMs?: number;
  speechTailMs?: number;
  maxDialogueTurns?: number;
  maxMicroExpressions?: number;
  maxHypotheses?: number;
  minConfidence?: number;
  recoveryCalmMs?: number;
  sustainedDeltaMinMs?: number;
  fatiguePerclosThreshold?: number;
  fatiguePerclosMinMs?: number;
  microExpressionTtlMs?: number;
  contradictionDialogueWindowMs?: number;
}

export interface TemporalBaselineState {
  smile: number;
  frown: number;
  browFurrow: number;
  browInnerUp: number;
  squint: number;
  jawOpen: number;
  eyeOpenness: number;
  headPitchDeg: number;
  headYawDeg: number;
  headRollDeg: number;
  stretch: number;
  noseSneer: number;
  browOuterUp: number;
  tension: number;
}

export interface TemporalDebugState {
  nowMs: SceneMs;
  baselineReady: boolean;
  baselineSampleCount: number;
  baseline: TemporalBaselineState;
  deltas: BaselineDeltas;
  fatigue: FatigueMetrics;
  acousticSummary: AcousticDisambiguationSummary;
  microExpressions: readonly MicroExpressionBurst[];
  contradictions: readonly ContradictionFlag[];
  hypotheses: readonly AffectHypothesis[];
  uncertainty: number;
  acuteDistressStage1: boolean;
  speechMasked: boolean;
  lastOwnerGateStatus?: OwnerGateStatus;
  perclosHighSustainedMs: number;
  distressSustainedMs: number;
  sustainedDurations: Readonly<Record<"frustrated" | "sad" | "amused" | "tired" | "slump", number>>;
  lastAcceptedAtMs: number;
}

export interface TemporalAffectEngine {
  pushVisual(sample: VisualSample): AffectTriggerSnapshot | undefined;
  pushAcoustic(sample: AcousticSample): void;
  pushDialogue(turn: DialogueTurn): AffectTriggerSnapshot | undefined;
  state(): TemporalDebugState;
  reset(): void;
}

interface FeatureValues {
  smile: number;
  frown: number;
  browFurrow: number;
  browInnerUp: number;
  squint: number;
  jawOpen: number;
  eyeOpenness: number;
  headPitch: number;
  headYaw: number;
  headRoll: number;
  stretch: number;
  noseSneer: number;
  browOuterUp: number;
  tension: number;
}

interface AuxEval {
  wince: number;
  tensionDelta: number;
  stretchDelta: number;
  noseSneerDelta: number;
  browOuterUpDelta: number;
  eyebrowRaise: number;
}

interface HysteresisTimer {
  active: boolean;
  startedAtMs: number | null;
  durationMs: number;
  lastStayAtMs: number | null;
}

interface MicroCandidate {
  startedAtMs: SceneMs;
  peakDelta: number;
}

interface GazeEntry {
  atMs: SceneMs;
  away: boolean;
}

interface MaskEntry {
  atMs: SceneMs;
  masked: boolean;
}

interface EyeEntry {
  atMs: SceneMs;
  eyeOpenness: number;
  ignore: boolean;
}

interface BlinkEvent {
  atMs: SceneMs;
  durationMs: number;
}

interface UserUtterance {
  text: string;
  atMs: SceneMs;
}

interface PauseEntry {
  atMs: SceneMs;
  pauseDurationMs: number;
}

type SignalName = "frustrated" | "sad" | "amused" | "tired" | "slump";

type ContradictionFlags = Record<ContradictionFlag, boolean>;

const ZERO_DELTAS: BaselineDeltas = {
  smileDelta: 0,
  frownDelta: 0,
  browFurrowDelta: 0,
  browInnerUpDelta: 0,
  squintDelta: 0,
  jawOpenDelta: 0,
  eyeClosureDelta: 0,
  headPitchDroopDeg: 0,
  gazeAwayRatio: 0,
};

const NEUTRAL_PRIOR: FeatureValues = {
  smile: 0,
  frown: 0,
  browFurrow: 0,
  browInnerUp: 0,
  squint: 0,
  jawOpen: 0,
  eyeOpenness: 0.9,
  headPitch: 0,
  headYaw: 0,
  headRoll: 0,
  stretch: 0,
  noseSneer: 0,
  browOuterUp: 0,
  tension: 0,
};

const GAZE_WINDOW_MS = 10_000;
const ACOUSTIC_PAUSE_WINDOW_MS = 30_000;
const PITCH_FLATNESS_TAU_MS = 1_500;
const SNIFFLE_SOB_THRESHOLD = 0.5;
const GAZE_RING_LIMIT = 600;
const ACOUSTIC_HISTORY_LIMIT = 1200;
const DIALOGUE_CONTEXT_WINDOW_MS = 15_000;
const MAX_USER_UTTERANCES = 32;

const VENTING_PATTERN =
  /\b(fuck(?:ing|ed)?|shit(?:ty)?|ugh|broken|hate|annoying|ridiculous|stressed|exhausted|can'?t stand|so done|pissed|damn|frustrat\w*|a mess|awful|terrible|nightmare|disaster|burned out|burnt out|overwhelmed|fed up|falling apart|drained|sick of|tired of|nothing\b.{0,30}\b(?:works?|sticks?|goes right))\b/iu;

const FINE_PATTERN =
  /\b(i'?m fine|im fine|it'?s fine|its fine|all good|no worries|i'?m okay|im okay|i'?m ok|im ok|nothing'?s wrong|nothing is wrong)\b/iu;

const HALF_LIFE_MS: Readonly<Record<PerceivedState, number>> = {
  focused: 90_000,
  relaxed: 90_000,
  amused: 90_000,
  tired: 90_000,
  frustrated: 75_000,
  sad: 60_000,
  distressed: 45_000,
  unclear: 90_000,
};

const NON_NEUTRAL_STATES: readonly PerceivedState[] = [
  "frustrated",
  "sad",
  "distressed",
  "tired",
  "amused",
];

const LOWER_FACE_CHANNELS: readonly (keyof FeatureValues)[] = [
  "smile",
  "frown",
  "jawOpen",
  "stretch",
  "tension",
];

// Exported for clarity: these blendshape families are masked while speech is active or in the tail.
export const SPEECH_MASKED_BLENDSHAPES: readonly BlendshapeName[] = [
  "jawOpen",
  "mouthFrownLeft",
  "mouthFrownRight",
  "mouthSmileLeft",
  "mouthSmileRight",
  "mouthStretchLeft",
  "mouthStretchRight",
  "mouthPressLeft",
  "mouthPressRight",
  "mouthFunnel",
  "mouthPucker",
  "mouthLowerDownLeft",
  "mouthLowerDownRight",
  "mouthUpperUpLeft",
  "mouthUpperUpRight",
  "mouthShrugLower",
  "mouthShrugUpper",
];

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function avg(a: number | undefined, b: number | undefined): number {
  return ((a ?? 0) + (b ?? 0)) / 2;
}

function avg4(
  a: number | undefined,
  b: number | undefined,
  c: number | undefined,
  d: number | undefined,
): number {
  return ((a ?? 0) + (b ?? 0) + (c ?? 0) + (d ?? 0)) / 4;
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function max0(value: number): number {
  return value > 0 ? value : 0;
}

function copyDeltas(deltas: BaselineDeltas): BaselineDeltas {
  return { ...deltas };
}

function copyBaseline(features: FeatureValues): TemporalBaselineState {
  return {
    smile: features.smile,
    frown: features.frown,
    browFurrow: features.browFurrow,
    browInnerUp: features.browInnerUp,
    squint: features.squint,
    jawOpen: features.jawOpen,
    eyeOpenness: features.eyeOpenness,
    headPitchDeg: features.headPitch,
    headYawDeg: features.headYaw,
    headRollDeg: features.headRoll,
    stretch: features.stretch,
    noseSneer: features.noseSneer,
    browOuterUp: features.browOuterUp,
    tension: features.tension,
  };
}

function makeFreshDeltas(): BaselineDeltas {
  return { ...ZERO_DELTAS };
}

function makeMicroCandidateMap(): Record<MicroExpressionKind, MicroCandidate | null> {
  return {
    smile_flash: null,
    brow_furrow_flash: null,
    wince_flash: null,
    eyebrow_raise_flash: null,
  };
}

function makeTimer(): HysteresisTimer {
  return { active: false, startedAtMs: null, durationMs: 0, lastStayAtMs: null };
}

function updateHysteresisTimer(
  timer: HysteresisTimer,
  enter: boolean,
  stay: boolean,
  nowMs: SceneMs,
  graceMs = 1_200,
): void {
  if (!timer.active) {
    if (enter) {
      timer.active = true;
      timer.startedAtMs = nowMs;
      timer.lastStayAtMs = nowMs;
      timer.durationMs = 0;
    }
    return;
  }
  if (stay) {
    timer.lastStayAtMs = nowMs;
    timer.durationMs = timer.startedAtMs === null ? 0 : Math.max(0, nowMs - timer.startedAtMs);
  } else if (timer.lastStayAtMs !== null && nowMs - timer.lastStayAtMs <= graceMs) {
    // Brief speech-masking or blink pause holds accumulated persistence without advancing it.
  } else {
    timer.active = false;
    timer.startedAtMs = null;
    timer.lastStayAtMs = null;
    timer.durationMs = 0;
  }
}

function hasShiftedSignals(
  deltas: BaselineDeltas,
  fatigue: FatigueMetrics,
  speechMasked: boolean,
): boolean {
  return (
    Math.abs(deltas.smileDelta) >= 0.12 ||
    Math.abs(deltas.frownDelta) >= 0.1 ||
    Math.abs(deltas.browFurrowDelta) >= 0.1 ||
    Math.abs(deltas.browInnerUpDelta) >= 0.1 ||
    deltas.eyeClosureDelta >= 0.12 ||
    deltas.headPitchDroopDeg >= 6 ||
    fatigue.perclos30s >= 0.2 ||
    fatigue.headDroopSustainedMs >= 1_000 ||
    (!speechMasked && deltas.jawOpenDelta > 0.25)
  );
}

/**
 * Create a deterministic Layer 3 temporal affect engine.
 */
export function createTemporalAffectEngine(
  options: TemporalEngineOptions = {},
): TemporalAffectEngine {
  const baselineWindowMs = Math.max(
    1_000,
    options.baselineWindowMs ?? AFFECT_DEFAULTS.baselineWindowMs,
  );
  const baselineMinWarmupMs = Math.max(
    0,
    options.baselineMinWarmupMs ?? AFFECT_DEFAULTS.baselineMinWarmupMs,
  );
  const perclosWindowMs = Math.max(1, options.perclosWindowMs ?? AFFECT_DEFAULTS.perclosWindowMs);
  const perclosClosedThreshold = clamp01(
    options.perclosClosedThreshold ?? AFFECT_DEFAULTS.perclosClosedThreshold,
  );
  const acuteDistressMinMs = Math.max(
    0,
    options.acuteDistressMinMs ?? AFFECT_DEFAULTS.acuteDistressMinMs,
  );
  const nonAcuteCooldownMs = Math.max(0, options.nonAcuteCooldownMs ?? 12_000);
  const acuteCooldownMs = Math.max(0, options.acuteCooldownMs ?? 4_000);
  const speechTailMs = Math.max(0, options.speechTailMs ?? 250);
  const maxDialogueTurns = Math.max(
    1,
    options.maxDialogueTurns ?? AFFECT_DEFAULTS.maxDialogueTurns,
  );
  const maxMicroExpressions = Math.max(1, options.maxMicroExpressions ?? 8);
  const maxHypotheses = Math.max(1, options.maxHypotheses ?? AFFECT_DEFAULTS.maxHypotheses);
  const minConfidence = clamp01(options.minConfidence ?? 0.4);
  const recoveryCalmMs = Math.max(0, options.recoveryCalmMs ?? 15_000);
  const sustainedDeltaMinMs = Math.max(0, options.sustainedDeltaMinMs ?? 5_000);
  const fatiguePerclosThreshold = clamp01(options.fatiguePerclosThreshold ?? 0.22);
  const fatiguePerclosMinMs = Math.max(0, options.fatiguePerclosMinMs ?? 6_000);
  const microExpressionTtlMs = Math.max(0, options.microExpressionTtlMs ?? 30_000);
  const contradictionDialogueWindowMs = Math.max(
    1_000,
    options.contradictionDialogueWindowMs ?? DIALOGUE_CONTEXT_WINDOW_MS,
  );
  const warmupTauMs = Math.max(400, baselineMinWarmupMs / 3);

  let clockMs: SceneMs = 0;
  let lastAcceptedAtMs: SceneMs = 0;
  let lastDecayAtMs: SceneMs | null = null;
  let lastScoreTickAtMs: SceneMs | null = null;

  let baseline: FeatureValues = { ...NEUTRAL_PRIOR };
  let baselineInitialized = false;
  let baselineSampleCount = 0;
  let baselineStartAtMs: SceneMs | null = null;
  let lastBaselineUpdateAtMs: SceneMs | null = null;
  let baselineReady = false;
  let lastOwnerPresentAtMs: SceneMs | null = null;
  let occludedHeadInHandsActive = false;

  let latestDeltas: BaselineDeltas = makeFreshDeltas();
  let smoothDeltas: BaselineDeltas = makeFreshDeltas();
  let lastSmoothAtMs: SceneMs | null = null;
  let smoothRms = 0.005;
  let smoothJawRawDelta = 0;
  let latestOwnerGateStatus: OwnerGateStatus | undefined;
  let latestSpeechMasked = false;

  let latestAcoustic: AcousticSample | null = null;
  let lastAcousticAtMs: SceneMs | null = null;
  let lastSpeechActiveAtMs: SceneMs | null = null;
  let pitchFlatnessEma = 0;
  let lastSniffleAbove = false;
  const pauseHistory: PauseEntry[] = [];
  const sobBurstTimes: SceneMs[] = [];
  const maskTicks: MaskEntry[] = [];
  const acousticMaskTicks: MaskEntry[] = [];

  const eyeEntries: EyeEntry[] = [];
  const blinkEvents: BlinkEvent[] = [];
  const yawnEvents: SceneMs[] = [];
  let eyeSessionStartAtMs: SceneMs | null = null;
  let closureStartAtMs: SceneMs | null = null;
  let closureDurationMs = 0;
  let perclos30s = 0;
  let perclosHighActive = false;
  let perclosHighStartAtMs: SceneMs | null = null;
  let perclosHighSustainedMs = 0;
  let yawnRunStartAtMs: SceneMs | null = null;
  let droopStartAtMs: SceneMs | null = null;
  let droopSustainedMs = 0;

  const gazeEntries: GazeEntry[] = [];

  const timers: Record<SignalName, HysteresisTimer> = {
    frustrated: makeTimer(),
    sad: makeTimer(),
    amused: makeTimer(),
    tired: makeTimer(),
    slump: makeTimer(),
  };

  let distressStartAtMs: SceneMs | null = null;
  let distressLastSeenAtMs: SceneMs | null = null;
  let distressSustainedMs = 0;
  let acuteDistressStage1 = false;
  let laughingTenseStartAtMs: SceneMs | null = null;
  let heldSmileDelta = 0;
  let heldSmileAtMs: SceneMs | null = null;
  let rmsBaseline = 0.008;
  let rmsBaselineInitialized = false;

  const microCandidates = makeMicroCandidateMap();
  let microBursts: MicroExpressionBurst[] = [];

  let recentDialogue: DialogueTurn[] = [];
  let userUtterances: UserUtterance[] = [];
  let lastAssistantTurnAtMs: SceneMs | null = null;

  let activeContradictions: ContradictionFlag[] = [];
  const contradictionStartedAtMs = new Map<ContradictionFlag, SceneMs>();
  let pendingContradiction = false;

  const stateScores: Record<PerceivedState, number> = {
    focused: 0.3,
    relaxed: 0.2,
    amused: 0,
    tired: 0,
    frustrated: 0,
    sad: 0,
    distressed: 0,
    unclear: 0.05,
  };
  const stateEvidence: Record<PerceivedState, string[]> = {
    focused: ["face is settled near her usual resting look"],
    relaxed: ["face looks at ease"],
    amused: ["smiling warmly"],
    tired: ["eyes look heavy"],
    frustrated: ["brow looks furrowed"],
    sad: ["mouth turned down", "looks weighed down"],
    distressed: ["face looks strained and upset"],
    unclear: ["expression is hard to read"],
  };

  let lastNonAcuteTriggerAtMs: SceneMs | null = null;
  let lastAcuteTriggerAtMs: SceneMs | null = null;
  let wasElevated = false;
  let calmStartAtMs: SceneMs | null = null;

  function resetState(): void {
    clockMs = 0;
    lastAcceptedAtMs = 0;
    lastDecayAtMs = null;
    lastScoreTickAtMs = null;

    baseline = { ...NEUTRAL_PRIOR };
    baselineInitialized = false;
    baselineSampleCount = 0;
    baselineStartAtMs = null;
    lastBaselineUpdateAtMs = null;
    baselineReady = false;
    lastOwnerPresentAtMs = null;
    occludedHeadInHandsActive = false;

    latestDeltas = makeFreshDeltas();
    smoothDeltas = makeFreshDeltas();
    lastSmoothAtMs = null;
    smoothRms = 0.005;
    smoothJawRawDelta = 0;
    latestOwnerGateStatus = undefined;
    latestSpeechMasked = false;

    latestAcoustic = null;
    lastAcousticAtMs = null;
    lastSpeechActiveAtMs = null;
    pitchFlatnessEma = 0;
    lastSniffleAbove = false;
    pauseHistory.length = 0;
    sobBurstTimes.length = 0;
    maskTicks.length = 0;
    acousticMaskTicks.length = 0;

    eyeEntries.length = 0;
    blinkEvents.length = 0;
    yawnEvents.length = 0;
    eyeSessionStartAtMs = null;
    closureStartAtMs = null;
    closureDurationMs = 0;
    perclos30s = 0;
    perclosHighActive = false;
    perclosHighStartAtMs = null;
    perclosHighSustainedMs = 0;
    yawnRunStartAtMs = null;
    droopStartAtMs = null;
    droopSustainedMs = 0;

    gazeEntries.length = 0;

    timers.frustrated = makeTimer();
    timers.sad = makeTimer();
    timers.amused = makeTimer();
    timers.tired = makeTimer();
    timers.slump = makeTimer();

    distressStartAtMs = null;
    distressLastSeenAtMs = null;
    distressSustainedMs = 0;
    acuteDistressStage1 = false;
    laughingTenseStartAtMs = null;
    heldSmileDelta = 0;
    heldSmileAtMs = null;
    rmsBaseline = 0.008;
    rmsBaselineInitialized = false;

    const freshCandidates = makeMicroCandidateMap();
    for (const kind of Object.keys(microCandidates) as MicroExpressionKind[]) {
      microCandidates[kind] = freshCandidates[kind];
    }
    microBursts = [];

    recentDialogue = [];
    userUtterances = [];
    lastAssistantTurnAtMs = null;

    activeContradictions = [];
    contradictionStartedAtMs.clear();
    pendingContradiction = false;

    const initialScores: Record<PerceivedState, number> = {
      focused: 0.3,
      relaxed: 0.2,
      amused: 0,
      tired: 0,
      frustrated: 0,
      sad: 0,
      distressed: 0,
      unclear: 0.05,
    };
    for (const perceived of PERCEIVED_STATES) {
      stateScores[perceived] = initialScores[perceived];
    }

    lastNonAcuteTriggerAtMs = null;
    lastAcuteTriggerAtMs = null;
    wasElevated = false;
    calmStartAtMs = null;
  }

  function isSpeechMaskedAt(nowMs: SceneMs): boolean {
    if (lastSpeechActiveAtMs === null) return false;
    const elapsed = nowMs - lastSpeechActiveAtMs;
    return elapsed >= 0 && elapsed <= speechTailMs;
  }

  function isSobActive(nowMs: SceneMs): boolean {
    if (latestAcoustic === null) return false;
    if (lastAcousticAtMs === null || nowMs - lastAcousticAtMs > 2_000) return false;
    if (latestAcoustic.sniffleSobScore >= SNIFFLE_SOB_THRESHOLD) return true;
    let latestBurst: SceneMs | null = null;
    for (const t of sobBurstTimes) {
      if (latestBurst === null || t > latestBurst) latestBurst = t;
    }
    return latestBurst !== null && nowMs - latestBurst <= 1_500;
  }

  function advanceDecay(nowMs: SceneMs): void {
    if (lastDecayAtMs === null) {
      lastDecayAtMs = nowMs;
      return;
    }
    const dt = nowMs - lastDecayAtMs;
    if (dt <= 0) {
      if (nowMs > lastDecayAtMs) lastDecayAtMs = nowMs;
      return;
    }
    for (const perceived of PERCEIVED_STATES) {
      const factor = Math.pow(0.5, dt / HALF_LIFE_MS[perceived]);
      stateScores[perceived] = clampScore(stateScores[perceived] * factor);
    }
    lastDecayAtMs = nowMs;
  }

  function pruneMicro(nowMs: SceneMs): void {
    if (microBursts.length === 0) return;
    const cutoff = nowMs - microExpressionTtlMs;
    microBursts = microBursts.filter((burst) => burst.startedAtMs >= cutoff);
    if (microBursts.length > maxMicroExpressions) {
      microBursts = microBursts.slice(microBursts.length - maxMicroExpressions);
    }
  }

  function pruneAcoustic(nowMs: SceneMs): void {
    const cutoff = nowMs - ACOUSTIC_PAUSE_WINDOW_MS;
    while (pauseHistory.length > 0 && pauseHistory[0]!.atMs < cutoff) {
      pauseHistory.shift();
    }
    while (sobBurstTimes.length > 0 && sobBurstTimes[0]! < cutoff) {
      sobBurstTimes.shift();
    }
  }

  function getAcousticSummary(nowMs: SceneMs): AcousticDisambiguationSummary {
    pruneAcoustic(nowMs);

    let pauseMax = 0;
    for (const entry of pauseHistory) {
      if (entry.pauseDurationMs > pauseMax) pauseMax = entry.pauseDurationMs;
    }
    if (
      latestAcoustic !== null &&
      lastAcousticAtMs !== null &&
      !latestAcoustic.speechActive &&
      nowMs - lastAcousticAtMs <= ACOUSTIC_PAUSE_WINDOW_MS
    ) {
      const ongoing =
        Math.max(0, latestAcoustic.pauseDurationMs) + Math.max(0, nowMs - lastAcousticAtMs);
      if (ongoing > pauseMax) pauseMax = ongoing;
    }

    const pitchFlatness =
      lastAcousticAtMs !== null && nowMs - lastAcousticAtMs <= ACOUSTIC_PAUSE_WINDOW_MS
        ? clamp01(pitchFlatnessEma)
        : 0;

    let speechMaskedRatio = 0;
    const maskCutoff = nowMs - 30_000;
    while (maskTicks.length > 0 && maskTicks[0]!.atMs < maskCutoff) {
      maskTicks.shift();
    }
    while (acousticMaskTicks.length > 0 && acousticMaskTicks[0]!.atMs < maskCutoff) {
      acousticMaskTicks.shift();
    }
    if (maskTicks.length > 0) {
      let maskedCount = 0;
      for (const entry of maskTicks) {
        if (entry.masked) maskedCount += 1;
      }
      speechMaskedRatio = clamp01(maskedCount / maskTicks.length);
    } else if (acousticMaskTicks.length > 0) {
      let maskedCount = 0;
      for (const entry of acousticMaskTicks) {
        if (entry.masked) maskedCount += 1;
      }
      speechMaskedRatio = clamp01(maskedCount / acousticMaskTicks.length);
    } else if (
      latestAcoustic !== null &&
      lastAcousticAtMs !== null &&
      nowMs - lastAcousticAtMs <= 30_000
    ) {
      speechMaskedRatio = latestAcoustic.speechActive ? 1 : 0;
    }

    return {
      speechMaskedRatio,
      longPauseMs: Math.max(0, pauseMax),
      pitchFlatness,
      sniffleSobBurstCount: sobBurstTimes.length,
    };
  }

  function updatePerclos(nowMs: SceneMs): void {
    while (eyeEntries.length > 0 && eyeEntries[0]!.atMs < nowMs - perclosWindowMs) {
      eyeEntries.shift();
    }
    if (eyeSessionStartAtMs === null || eyeEntries.length === 0) {
      perclos30s = 0;
      return;
    }
    const windowStart = Math.max(eyeSessionStartAtMs, nowMs - perclosWindowMs);
    const denominator = nowMs - windowStart;
    if (denominator <= 0) {
      perclos30s = 0;
      return;
    }
    const ongoingShortClosure = closureStartAtMs !== null && nowMs - closureStartAtMs < 250;
    let closedDuration = 0;
    for (let i = 0; i < eyeEntries.length; i += 1) {
      const entry = eyeEntries[i]!;
      const nextAt = i + 1 < eyeEntries.length ? eyeEntries[i + 1]!.atMs : nowMs;
      const intervalStart = Math.max(entry.atMs, windowStart);
      const intervalEnd = Math.min(nextAt, nowMs);
      if (intervalEnd <= intervalStart) continue;
      if (entry.eyeOpenness >= perclosClosedThreshold) continue;
      if (entry.ignore) continue;
      if (ongoingShortClosure && closureStartAtMs !== null && entry.atMs >= closureStartAtMs) {
        continue;
      }
      closedDuration += intervalEnd - intervalStart;
    }
    perclos30s = clamp01(closedDuration / denominator);
  }

  function getFatigueMetrics(nowMs: SceneMs): FatigueMetrics {
    let slowBlinkCount30s = 0;
    let durationSum = 0;
    let blinkCount = 0;
    for (const event of blinkEvents) {
      if (event.atMs < nowMs - 30_000) continue;
      if (event.durationMs >= 400 && event.durationMs <= 2_500) slowBlinkCount30s += 1;
      if (event.durationMs > 0) {
        durationSum += event.durationMs;
        blinkCount += 1;
      }
    }
    let yawnCount60s = 0;
    for (const t of yawnEvents) {
      if (t >= nowMs - 60_000) yawnCount60s += 1;
    }
    const droopDuration =
      droopStartAtMs !== null
        ? Math.max(droopSustainedMs, nowMs - droopStartAtMs)
        : droopSustainedMs;
    return {
      perclos30s: clamp01(perclos30s),
      slowBlinkCount30s,
      meanBlinkDurationMs: blinkCount > 0 ? durationSum / blinkCount : 0,
      yawnCount60s,
      headDroopSustainedMs: Math.max(0, droopDuration),
    };
  }

  function updateEyeClosureAndPerclos(nowMs: SceneMs, eyeOpenness: number): void {
    if (eyeSessionStartAtMs === null) eyeSessionStartAtMs = nowMs;
    const closedForBlink = eyeOpenness < 0.25;
    if (closedForBlink) {
      if (closureStartAtMs === null) closureStartAtMs = nowMs;
      closureDurationMs = Math.max(0, nowMs - closureStartAtMs);
    } else if (closureStartAtMs !== null) {
      const duration = Math.max(0, nowMs - closureStartAtMs);
      closureDurationMs = duration;
      if (duration < 250 && duration > 0) {
        for (const entry of eyeEntries) {
          if (entry.atMs >= closureStartAtMs && entry.atMs < nowMs) entry.ignore = true;
        }
      }
      if (duration >= 100) blinkEvents.push({ atMs: nowMs, durationMs: duration });
      closureStartAtMs = null;
      closureDurationMs = 0;
    } else {
      closureDurationMs = 0;
    }

    eyeEntries.push({
      atMs: nowMs,
      eyeOpenness: clamp01(eyeOpenness),
      ignore: false,
    });
    if (eyeEntries.length > ACOUSTIC_HISTORY_LIMIT) eyeEntries.shift();
    while (blinkEvents.length > 0 && blinkEvents[0]!.atMs < nowMs - 30_000) blinkEvents.shift();
    while (yawnEvents.length > 0 && yawnEvents[0]! < nowMs - 60_000) yawnEvents.shift();

    updatePerclos(nowMs);

    if (!perclosHighActive) {
      if (perclos30s >= fatiguePerclosThreshold) {
        perclosHighActive = true;
        perclosHighStartAtMs = nowMs;
        perclosHighSustainedMs = 0;
      }
    } else if (perclos30s >= Math.max(0.15, fatiguePerclosThreshold - 0.06)) {
      perclosHighSustainedMs =
        perclosHighStartAtMs === null ? 0 : Math.max(0, nowMs - perclosHighStartAtMs);
    } else {
      perclosHighActive = false;
      perclosHighStartAtMs = null;
      perclosHighSustainedMs = 0;
    }
  }

  function updateYawn(
    nowMs: SceneMs,
    deltas: BaselineDeltas,
    speechMasked: boolean,
    handFace?: HandFaceCue,
  ): void {
    const handAtMouth =
      handFace?.handCoveringMouth === true ||
      (handFace?.handNearFace === true && handFace?.headInHands !== true);
    const yawnCondition = !speechMasked && !handAtMouth && deltas.jawOpenDelta > 0.35;
    if (yawnCondition) {
      if (yawnRunStartAtMs === null) yawnRunStartAtMs = nowMs;
      return;
    }
    if (yawnRunStartAtMs !== null) {
      const duration = nowMs - yawnRunStartAtMs;
      if (duration >= 1_500 && duration <= 6_000) yawnEvents.push(nowMs);
      yawnRunStartAtMs = null;
    }
  }

  function updateDroopTimer(nowMs: SceneMs, pitchDroopDeg: number): void {
    if (pitchDroopDeg >= 10) {
      if (droopStartAtMs === null) droopStartAtMs = nowMs;
      droopSustainedMs = Math.max(0, nowMs - droopStartAtMs);
    } else {
      droopStartAtMs = null;
      droopSustainedMs = 0;
    }
  }

  function extractFeatures(sample: VisualSample): FeatureValues {
    const bs: BlendshapeScores = sample.blendshapes ?? {};
    const blinkAvg = avg(bs.eyeBlinkLeft, bs.eyeBlinkRight);
    const eyeOpenness =
      typeof sample.eyeOpenness === "number" ? clamp01(sample.eyeOpenness) : clamp01(1 - blinkAvg);
    const headPitch = sample.headPose?.pitchDeg ?? baseline.headPitch;
    const headYaw = sample.headPose?.yawDeg ?? baseline.headYaw;
    const headRoll = sample.headPose?.rollDeg ?? baseline.headRoll;
    return {
      smile: clamp01(avg(bs.mouthSmileLeft, bs.mouthSmileRight)),
      frown: clamp01(avg(bs.mouthFrownLeft, bs.mouthFrownRight)),
      browFurrow: clamp01(avg(bs.browDownLeft, bs.browDownRight)),
      browInnerUp: clamp01(bs.browInnerUp ?? 0),
      squint: clamp01(avg(bs.eyeSquintLeft, bs.eyeSquintRight)),
      jawOpen: clamp01(bs.jawOpen ?? 0),
      eyeOpenness,
      headPitch,
      headYaw,
      headRoll,
      stretch: clamp01(avg(bs.mouthStretchLeft, bs.mouthStretchRight)),
      noseSneer: clamp01(avg(bs.noseSneerLeft, bs.noseSneerRight)),
      browOuterUp: clamp01(avg(bs.browOuterUpLeft, bs.browOuterUpRight)),
      tension: clamp01(
        avg4(bs.mouthPressLeft, bs.mouthPressRight, bs.mouthShrugLower, bs.mouthShrugUpper),
      ),
    };
  }

  function effectiveFeatures(raw: FeatureValues, speechMasked: boolean): FeatureValues {
    if (!speechMasked) return raw;
    return {
      ...raw,
      smile: baseline.smile,
      frown: baseline.frown,
      jawOpen: baseline.jawOpen,
      stretch: baseline.stretch,
      tension: baseline.tension,
    };
  }

  function computeDeltas(eff: FeatureValues, raw: FeatureValues, nowMs: SceneMs): BaselineDeltas {
    const gazeCutoff = nowMs - GAZE_WINDOW_MS;
    while (gazeEntries.length > 0 && gazeEntries[0]!.atMs < gazeCutoff) gazeEntries.shift();
    let awayCount = 0;
    for (const entry of gazeEntries) {
      if (entry.away) awayCount += 1;
    }
    const gazeAwayRatio = gazeEntries.length > 0 ? clamp01(awayCount / gazeEntries.length) : 0;

    return {
      smileDelta: eff.smile - baseline.smile,
      frownDelta: eff.frown - baseline.frown,
      browFurrowDelta: eff.browFurrow - baseline.browFurrow,
      browInnerUpDelta: eff.browInnerUp - baseline.browInnerUp,
      squintDelta: eff.squint - baseline.squint,
      jawOpenDelta: eff.jawOpen - baseline.jawOpen,
      eyeClosureDelta: baseline.eyeOpenness - raw.eyeOpenness,
      headPitchDroopDeg: eff.headPitch - baseline.headPitch,
      gazeAwayRatio,
    };
  }

  function computeAux(eff: FeatureValues, deltas: BaselineDeltas): AuxEval {
    const stretchDelta = eff.stretch - baseline.stretch;
    const noseSneerDelta = eff.noseSneer - baseline.noseSneer;
    const browOuterUpDelta = eff.browOuterUp - baseline.browOuterUp;
    const tensionDelta = eff.tension - baseline.tension;
    const mouthDrop = max0(deltas.frownDelta) + max0(-deltas.smileDelta) * 0.85;
    const wince =
      0.4 * max0(deltas.squintDelta) +
      0.3 * max0(stretchDelta) +
      0.2 * max0(noseSneerDelta) +
      0.25 * mouthDrop;
    const eyebrowRaise = Math.max(browOuterUpDelta, max0(deltas.browInnerUpDelta) * 0.8);
    return {
      wince,
      tensionDelta,
      stretchDelta,
      noseSneerDelta,
      browOuterUpDelta,
      eyebrowRaise,
    };
  }

  function effectiveSmile(deltas: BaselineDeltas, nowMs: SceneMs, speechMasked: boolean): number {
    const direct = max0(deltas.smileDelta);
    if (!speechMasked) {
      heldSmileDelta = direct;
      heldSmileAtMs = nowMs;
      return direct;
    }
    if (heldSmileAtMs !== null && nowMs - heldSmileAtMs <= 1_800) {
      return heldSmileDelta;
    }
    return 0;
  }

  function initializeBaseline(
    raw: FeatureValues,
    speechMasked: boolean,
    handFace: HandFaceCue | undefined,
    nowMs: SceneMs,
  ): void {
    const distressLike =
      raw.browInnerUp >= 0.18 ||
      raw.eyeOpenness < 0.3 ||
      handFace?.headInHands === true ||
      isSobActive(nowMs);
    if (distressLike) {
      baseline = { ...NEUTRAL_PRIOR };
    } else {
      baseline = { ...raw };
      if (raw.eyeOpenness < 0.55) baseline.eyeOpenness = NEUTRAL_PRIOR.eyeOpenness;
      if (speechMasked) {
        baseline.smile = NEUTRAL_PRIOR.smile;
        baseline.frown = NEUTRAL_PRIOR.frown;
        baseline.jawOpen = NEUTRAL_PRIOR.jawOpen;
        baseline.stretch = NEUTRAL_PRIOR.stretch;
        baseline.tension = NEUTRAL_PRIOR.tension;
      }
    }
    baselineInitialized = true;
    baselineStartAtMs = nowMs;
    lastBaselineUpdateAtMs = nowMs;
  }

  function updateBaseline(
    raw: FeatureValues,
    deltas: BaselineDeltas,
    aux: AuxEval,
    nowMs: SceneMs,
    speechMasked: boolean,
    distressActive: boolean,
  ): void {
    if (!baselineInitialized) return;
    if (lastBaselineUpdateAtMs === null) lastBaselineUpdateAtMs = nowMs;
    const dt = clamp(nowMs - lastBaselineUpdateAtMs, 0, 2_000);
    lastBaselineUpdateAtMs = nowMs;

    const strongDeflection =
      distressActive ||
      deltas.smileDelta > 0.28 ||
      deltas.smileDelta < -0.11 ||
      deltas.browFurrowDelta > 0.2 ||
      deltas.browInnerUpDelta > 0.12 ||
      deltas.frownDelta > 0.16 ||
      deltas.jawOpenDelta > 0.3 ||
      deltas.squintDelta > 0.35 ||
      deltas.headPitchDroopDeg >= 3 ||
      aux.stretchDelta > 0.25 ||
      aux.tensionDelta > 0.22;

    baselineReady =
      baselineInitialized &&
      baselineStartAtMs !== null &&
      nowMs - baselineStartAtMs >= baselineMinWarmupMs;
    if (dt <= 0) return;
    if (baselineReady ? strongDeflection : distressActive) return;

    const warmup = !baselineReady;
    const tau = warmup ? warmupTauMs : baselineWindowMs;
    const alpha = 1 - Math.exp(-dt / tau);
    const updateChannel = (key: keyof FeatureValues, value: number): void => {
      baseline[key] += alpha * (value - baseline[key]);
    };

    for (const channel of LOWER_FACE_CHANNELS) {
      if (speechMasked) continue;
      updateChannel(channel, raw[channel]);
    }
    updateChannel("browFurrow", raw.browFurrow);
    updateChannel("browInnerUp", raw.browInnerUp);
    updateChannel("browOuterUp", raw.browOuterUp);
    updateChannel("squint", raw.squint);
    updateChannel("noseSneer", raw.noseSneer);

    const eyeOk =
      raw.eyeOpenness >= 0.55 && perclos30s < 0.15 && closureStartAtMs === null && !distressActive;
    if (eyeOk) updateChannel("eyeOpenness", raw.eyeOpenness);
    if (deltas.headPitchDroopDeg < 8) updateChannel("headPitch", raw.headPitch);
    updateChannel("headYaw", raw.headYaw);
    updateChannel("headRoll", raw.headRoll);
  }

  function updateSmoothDeltas(
    nowMs: SceneMs,
    raw: FeatureValues,
    deltas: BaselineDeltas,
    speechMasked: boolean,
  ): void {
    const dt = lastSmoothAtMs === null ? 0 : clamp(nowMs - lastSmoothAtMs, 0, 2_000);
    lastSmoothAtMs = nowMs;
    const alpha = dt <= 0 ? 1 : 1 - Math.exp(-dt / 1_200);
    const rawSmileDelta = raw.smile - baseline.smile;
    const rawFrownDelta = raw.frown - baseline.frown;
    const rawJawDelta = max0(raw.jawOpen - baseline.jawOpen);
    // Freeze lower-face deltas while speech is active so talking motion never drives smile/frown.
    const smileInput = speechMasked ? smoothDeltas.smileDelta : rawSmileDelta;
    const frownInput = speechMasked ? smoothDeltas.frownDelta : rawFrownDelta;
    smoothDeltas = {
      smileDelta: smoothDeltas.smileDelta + alpha * (smileInput - smoothDeltas.smileDelta),
      frownDelta: smoothDeltas.frownDelta + alpha * (frownInput - smoothDeltas.frownDelta),
      browFurrowDelta:
        smoothDeltas.browFurrowDelta +
        alpha * (deltas.browFurrowDelta - smoothDeltas.browFurrowDelta),
      browInnerUpDelta:
        smoothDeltas.browInnerUpDelta +
        alpha * (deltas.browInnerUpDelta - smoothDeltas.browInnerUpDelta),
      squintDelta:
        smoothDeltas.squintDelta + alpha * (deltas.squintDelta - smoothDeltas.squintDelta),
      jawOpenDelta:
        smoothDeltas.jawOpenDelta + alpha * (deltas.jawOpenDelta - smoothDeltas.jawOpenDelta),
      eyeClosureDelta:
        smoothDeltas.eyeClosureDelta +
        alpha * (deltas.eyeClosureDelta - smoothDeltas.eyeClosureDelta),
      headPitchDroopDeg:
        smoothDeltas.headPitchDroopDeg +
        alpha * (deltas.headPitchDroopDeg - smoothDeltas.headPitchDroopDeg),
      gazeAwayRatio: deltas.gazeAwayRatio,
    };
    smoothJawRawDelta += alpha * (rawJawDelta - smoothJawRawDelta);
  }

  function detectDistressEvidence(
    deltas: BaselineDeltas,
    raw: FeatureValues,
    aux: AuxEval,
    headInHands: boolean,
    sobActive: boolean,
    nowMs: SceneMs,
    _speechMasked: boolean,
  ): boolean {
    if (headInHands) return true;

    const browUp = max0(deltas.browInnerUpDelta);
    const sBrowUp = max0(smoothDeltas.browInnerUpDelta);
    const sBrowFurrow = max0(smoothDeltas.browFurrowDelta);
    const frown = max0(deltas.frownDelta);
    const sMouthDrop = max0(smoothDeltas.frownDelta) + max0(-smoothDeltas.smileDelta) * 0.85;
    const squint = max0(deltas.squintDelta);
    const elevatedVoice =
      latestAcoustic !== null &&
      lastAcousticAtMs !== null &&
      nowMs - lastAcousticAtMs <= 2_500 &&
      smoothRms >= Math.max(0.018, rmsBaseline * 3.0);
    const strongBrowUp = browUp >= 0.38;
    const strongFrown = frown >= 0.26;
    const strongWince = aux.wince >= 0.28;
    const eyesHeavy = deltas.eyeClosureDelta >= 0.4;

    if (strongBrowUp && (strongFrown || strongWince || sobActive || eyesHeavy)) return true;
    if (browUp >= 0.18 && sobActive && (frown >= 0.15 || sMouthDrop >= 0.12 || strongWince))
      return true;
    if (sobActive && strongFrown && browUp >= 0.12) return true;
    if (eyesHeavy && (browUp >= 0.18 || strongFrown)) return true;
    if (
      closureDurationMs >= 3_000 &&
      (browUp >= 0.12 || frown >= 0.12 || squint >= 0.15 || sobActive)
    ) {
      return true;
    }
    if (strongWince && (browUp >= 0.18 || eyesHeavy)) return true;
    if (raw.eyeOpenness < 0.25 && closureDurationMs >= 2_000 && (browUp >= 0.1 || frown >= 0.12)) {
      return true;
    }
    // Sustained smoothed MediaPipe acute distress signature: mouth drop + head droop/brow strain + sustained elevated vocal/jaw distress.
    if (
      sMouthDrop >= 0.11 &&
      (sBrowUp >= 0.05 || sBrowFurrow >= 0.05 || smoothDeltas.headPitchDroopDeg >= 2.0) &&
      (elevatedVoice || sobActive) &&
      smoothJawRawDelta >= 0.05
    ) {
      return true;
    }
    return false;
  }

  function updateDistressTimer(nowMs: SceneMs, distressNow: boolean): void {
    if (distressNow) {
      if (distressStartAtMs === null) distressStartAtMs = nowMs;
      distressLastSeenAtMs = nowMs;
      distressSustainedMs = Math.max(0, nowMs - distressStartAtMs);
      if (distressSustainedMs >= acuteDistressMinMs) acuteDistressStage1 = true;
    } else if (distressLastSeenAtMs !== null && nowMs - distressLastSeenAtMs <= 1_800) {
      // Tolerate brief syllable/blink gaps during sustained acute distress without advancing timer.
    } else {
      distressStartAtMs = null;
      distressLastSeenAtMs = null;
      distressSustainedMs = 0;
      acuteDistressStage1 = false;
    }
  }

  function updateMicroExpressions(nowMs: SceneMs, deltas: BaselineDeltas, aux: AuxEval): void {
    const signals: Record<MicroExpressionKind, { value: number; threshold: number }> = {
      smile_flash: { value: deltas.smileDelta, threshold: 0.2 },
      brow_furrow_flash: { value: deltas.browFurrowDelta, threshold: 0.18 },
      wince_flash: { value: aux.wince, threshold: 0.22 },
      eyebrow_raise_flash: { value: aux.eyebrowRaise, threshold: 0.16 },
    };

    for (const kind of Object.keys(signals) as MicroExpressionKind[]) {
      const { value, threshold } = signals[kind];
      const candidate = microCandidates[kind];
      if (value > threshold) {
        if (candidate === null) {
          microCandidates[kind] = { startedAtMs: nowMs, peakDelta: Math.max(0, value) };
        } else {
          candidate.peakDelta = Math.max(candidate.peakDelta, value);
        }
      } else if (candidate !== null) {
        const duration = nowMs - candidate.startedAtMs;
        if (duration >= 150 && duration <= 500) {
          let afterAssistantTurnAtMs: SceneMs | undefined;
          if (
            lastAssistantTurnAtMs !== null &&
            lastAssistantTurnAtMs <= candidate.startedAtMs &&
            candidate.startedAtMs - lastAssistantTurnAtMs <= 4_000
          ) {
            afterAssistantTurnAtMs = lastAssistantTurnAtMs;
          }
          microBursts.push({
            kind,
            startedAtMs: candidate.startedAtMs,
            durationMs: duration,
            peakDelta: candidate.peakDelta,
            ...(afterAssistantTurnAtMs !== undefined ? { afterAssistantTurnAtMs } : {}),
          });
          if (microBursts.length > maxMicroExpressions) {
            microBursts = microBursts.slice(microBursts.length - maxMicroExpressions);
          }
        }
        microCandidates[kind] = null;
      }
    }
    pruneMicro(nowMs);
  }

  function updateSustainedTimers(
    nowMs: SceneMs,
    deltas: BaselineDeltas,
    aux: AuxEval,
    _speechMasked: boolean,
  ): void {
    const browFurrow = smoothDeltas.browFurrowDelta;
    const frown = smoothDeltas.frownDelta;
    const mouthDrop = max0(smoothDeltas.frownDelta) + max0(-smoothDeltas.smileDelta) * 0.85;
    const smile = max0(smoothDeltas.smileDelta);
    const browUp = smoothDeltas.browInnerUpDelta;
    const squint = smoothDeltas.squintDelta;
    const droopDeg = smoothDeltas.headPitchDroopDeg;
    const tension = aux.tensionDelta;
    const fatigue = getFatigueMetrics(nowMs);

    const frustratedEnter =
      browFurrow >= 0.18 ||
      frown >= 0.16 ||
      tension >= 0.18 ||
      (browFurrow >= 0.13 && (frown >= 0.08 || squint >= 0.07));
    const frustratedStay =
      browFurrow >= 0.12 ||
      frown >= 0.1 ||
      tension >= 0.12 ||
      (browFurrow >= 0.08 && squint >= 0.05);

    const sadEnter =
      browUp >= 0.16 ||
      (browUp >= 0.11 && mouthDrop >= 0.09) ||
      (mouthDrop >= 0.12 &&
        (droopDeg >= 1.2 || browFurrow >= 0.04 || smoothDeltas.eyeClosureDelta >= 0.04)) ||
      mouthDrop >= 0.15;
    const sadStay =
      browUp >= 0.09 || frown >= 0.1 || mouthDrop >= 0.09 || (droopDeg >= 2.5 && mouthDrop >= 0.06);

    const amusedEnter =
      (smile >= 0.28 || (smile >= 0.22 && squint >= 0.08)) && browFurrow < 0.18 && tension < 0.18;
    const amusedStay = (smile >= 0.22 || (smile >= 0.16 && squint >= 0.06)) && browFurrow < 0.22;

    const tiredEnter =
      fatigue.perclos30s >= 0.22 ||
      fatigue.headDroopSustainedMs >= 3_000 ||
      fatigue.slowBlinkCount30s >= 3 ||
      fatigue.yawnCount60s >= 2;
    const tiredStay =
      fatigue.perclos30s >= 0.16 ||
      fatigue.headDroopSustainedMs >= 1_500 ||
      fatigue.slowBlinkCount30s >= 2 ||
      fatigue.yawnCount60s >= 2;

    const slumpEnter =
      droopDeg >= 4 || mouthDrop >= 0.1 || browUp >= 0.14 || deltas.eyeClosureDelta >= 0.14;
    const slumpStay =
      droopDeg >= 1.5 || mouthDrop >= 0.07 || browUp >= 0.08 || deltas.eyeClosureDelta >= 0.08;

    updateHysteresisTimer(timers.frustrated, frustratedEnter, frustratedStay, nowMs, 1_500);
    updateHysteresisTimer(timers.sad, sadEnter, sadStay, nowMs, 1_800);
    updateHysteresisTimer(timers.amused, amusedEnter, amusedStay, nowMs, 1_500);
    updateHysteresisTimer(timers.tired, tiredEnter, tiredStay, nowMs, 1_500);
    updateHysteresisTimer(timers.slump, slumpEnter, slumpStay, nowMs, 1_800);
  }

  function updateScores(
    nowMs: SceneMs,
    deltas: BaselineDeltas,
    aux: AuxEval,
    speechMasked: boolean,
    distressNow: boolean,
    sobActive: boolean,
  ): void {
    const previousTick = lastScoreTickAtMs;
    lastScoreTickAtMs = nowMs;
    const dtSec = previousTick === null ? 0 : clamp(nowMs - previousTick, 0, 500) / 1000;

    if (dtSec > 0) {
      const smile = max0(smoothDeltas.smileDelta);
      const frown = max0(smoothDeltas.frownDelta);
      const mouthDrop = max0(smoothDeltas.frownDelta) + max0(-smoothDeltas.smileDelta) * 0.85;
      const browFurrow = max0(smoothDeltas.browFurrowDelta);
      const browUp = max0(smoothDeltas.browInnerUpDelta);
      const squint = max0(smoothDeltas.squintDelta);
      const tension = max0(aux.tensionDelta);
      const droop = max0(smoothDeltas.headPitchDroopDeg);
      const fatigue = getFatigueMetrics(nowMs);

      const moveToward = (perceived: PerceivedState, target: number, tauSec: number): void => {
        const clampedTarget = clampScore(target);
        const alpha = 1 - Math.exp(-dtSec / tauSec);
        stateScores[perceived] = clampScore(
          stateScores[perceived] + alpha * (clampedTarget - stateScores[perceived]),
        );
      };

      const raiseToward = (perceived: PerceivedState, target: number, tauSec: number): void => {
        const clampedTarget = clampScore(target);
        if (clampedTarget > stateScores[perceived]) moveToward(perceived, clampedTarget, tauSec);
      };

      let activeNonNeutral = false;

      if (distressNow) {
        activeNonNeutral = true;
        const target = clampScore(
          0.72 +
            browUp * 0.6 +
            mouthDrop * 0.8 +
            (sobActive ? 0.2 : 0) +
            (distressSustainedMs >= acuteDistressMinMs ? 0.15 : 0),
        );
        raiseToward("distressed", target, 2.0);
        stateEvidence.distressed = ["face looks strained and upset", "looks visibly shaken"];
      }

      if (browUp > 0.1 || mouthDrop > 0.11) {
        activeNonNeutral = true;
        const target = clampScore(
          browUp * 1.6 +
            mouthDrop * 3.2 +
            Math.min(droop / 12, 1) * 0.25 +
            max0(smoothDeltas.eyeClosureDelta) * 0.25,
        );
        if (target > 0.22) {
          raiseToward("sad", target, 3.0);
          const evidence: string[] = [];
          if (browUp > 0.1) evidence.push("brow pulled up toward the middle");
          if (mouthDrop > 0.11) evidence.push("expression flattened and mouth corners dropped");
          if (droop >= 2.0) evidence.push("head held low");
          stateEvidence.sad = evidence.length > 0 ? evidence : ["looks weighed down"];
        }
      }

      if (browFurrow > 0.16 || frown > 0.13 || tension > 0.15) {
        activeNonNeutral = true;
        const target = clampScore(browFurrow * 2.5 + frown * 1.5 + tension * 1.4 + squint * 0.6);
        if (target > 0.25) {
          raiseToward("frustrated", target, 3.0);
          const evidence: string[] = [];
          if (browFurrow > 0.16) evidence.push("brow looks furrowed");
          if (tension > 0.15) evidence.push("mouth and jaw look tight");
          if (frown > 0.13) evidence.push("mouth looks tense");
          stateEvidence.frustrated = evidence.length > 0 ? evidence : ["looks tense"];
        }
      }

      if ((smile > 0.3 || (smile > 0.2 && squint > 0.06)) && browFurrow < 0.18) {
        activeNonNeutral = true;
        const target = clampScore((smile - 0.12) * 1.8 + squint * 1.0);
        if (target > 0.25) {
          raiseToward("amused", target, 2.5);
          stateEvidence.amused = ["smiling warmly"];
        }
      }

      if (
        fatigue.perclos30s > 0.14 ||
        fatigue.headDroopSustainedMs >= 2_500 ||
        fatigue.slowBlinkCount30s >= 2 ||
        fatigue.yawnCount60s >= 2
      ) {
        activeNonNeutral = true;
        const target = clampScore(
          Math.max(0, fatigue.perclos30s - 0.05) * 2.0 +
            Math.min(fatigue.headDroopSustainedMs / 8_000, 1) * 0.45 +
            (fatigue.slowBlinkCount30s >= 2 ? 0.15 * Math.min(fatigue.slowBlinkCount30s, 5) : 0) +
            (fatigue.yawnCount60s >= 2 ? 0.2 * Math.min(fatigue.yawnCount60s, 4) : 0),
        );
        if (target > 0.22) {
          raiseToward("tired", target, 3.5);
          const evidence: string[] = [];
          if (fatigue.perclos30s > 0.14 || fatigue.slowBlinkCount30s >= 2) {
            evidence.push("eyes look heavy and blinking slowly");
          }
          if (droop > 5 || fatigue.headDroopSustainedMs >= 1_500) {
            evidence.push("head keeps drooping");
          }
          if (fatigue.yawnCount60s >= 2) evidence.push("yawning repeatedly");
          stateEvidence.tired = evidence.length > 0 ? evidence : ["looks worn out"];
        }
      }

      if (activeNonNeutral) {
        // Let neutral states step back while a genuine shift is active so calibrated probabilities stay crisp.
        moveToward("focused", 0.08, 3.0);
        moveToward("relaxed", 0.06, 3.0);
        // When a contrasting emotion is active, let stale opposite emotions fade faster so transitions stay clean.
        if (smile > 0.25) {
          moveToward("sad", 0.05, 4.0);
          moveToward("distressed", 0.05, 4.0);
        }
        if (browFurrow > 0.16) {
          moveToward("amused", 0.05, 4.0);
        }
        if (mouthDrop > 0.12 && !distressNow) {
          moveToward("amused", 0.05, 4.0);
        }
      } else {
        const calm =
          !hasShiftedSignals(deltas, fatigue, speechMasked) &&
          activeContradictions.length === 0 &&
          !distressNow &&
          mouthDrop < 0.09 &&
          browFurrow < 0.14;
        if (calm) {
          raiseToward("focused", 0.55, 6.0);
          raiseToward("relaxed", 0.42, 8.0);
          stateEvidence.focused = ["face is settled near her usual resting look"];
          stateEvidence.relaxed = ["face looks at ease"];
        }
      }

      if (activeContradictions.length > 0) {
        raiseToward("unclear", 0.35, 4.0);
      }
    }

    for (const perceived of PERCEIVED_STATES) {
      stateScores[perceived] = clampScore(stateScores[perceived]);
    }
  }

  function isCalmState(nowMs: SceneMs): boolean {
    const fatigue = getFatigueMetrics(nowMs);
    if (!baselineReady) return false;
    if (distressStartAtMs !== null || acuteDistressStage1) return false;
    if (activeContradictions.length > 0) return false;
    if (
      timers.frustrated.active ||
      timers.sad.active ||
      timers.amused.active ||
      timers.tired.active ||
      timers.slump.active
    ) {
      return false;
    }
    if (fatigue.perclos30s >= 0.2) return false;
    if (fatigue.headDroopSustainedMs >= 1_000) return false;
    return !hasShiftedSignals(latestDeltas, fatigue, latestSpeechMasked);
  }

  function refreshContradictions(nowMs: SceneMs, aux: AuxEval): void {
    const cutoff = nowMs - contradictionDialogueWindowMs;
    let hasVenting = false;
    let hasFine = false;
    for (const utterance of userUtterances) {
      if (utterance.atMs < cutoff) continue;
      if (VENTING_PATTERN.test(utterance.text)) hasVenting = true;
      if (FINE_PATTERN.test(utterance.text)) hasFine = true;
    }

    const acoustic = getAcousticSummary(nowMs);
    const fatigue = getFatigueMetrics(nowMs);
    const deltas = latestDeltas;
    const smileHeld = Math.max(
      effectiveSmile(deltas, nowMs, latestSpeechMasked),
      max0(smoothDeltas.smileDelta),
    );
    const laughingTenseNow =
      !latestSpeechMasked && deltas.smileDelta >= 0.28 && deltas.browFurrowDelta >= 0.2;
    if (laughingTenseNow) {
      if (laughingTenseStartAtMs === null) laughingTenseStartAtMs = nowMs;
    } else {
      laughingTenseStartAtMs = null;
    }
    const laughingTenseSustained =
      laughingTenseStartAtMs !== null && nowMs - laughingTenseStartAtMs >= 1_500;
    void aux;

    const flags: ContradictionFlags = {
      smiling_while_venting: smileHeld >= 0.2 && hasVenting,
      verbal_fine_visual_slump:
        hasFine &&
        (timers.slump.durationMs >= 600 ||
          fatigue.perclos30s >= 0.2 ||
          fatigue.headDroopSustainedMs >= 2_000),
      flat_voice_heavy_droop:
        acoustic.pitchFlatness >= 0.65 &&
        acoustic.longPauseMs >= 4_000 &&
        (fatigue.perclos30s >= 0.2 || deltas.eyeClosureDelta >= 0.18),
      laughing_while_tense: laughingTenseSustained,
    };

    const nextActive: ContradictionFlag[] = [];
    for (const flag of Object.keys(flags) as ContradictionFlag[]) {
      if (!flags[flag]) continue;
      nextActive.push(flag);
      if (!activeContradictions.includes(flag)) {
        contradictionStartedAtMs.set(flag, nowMs);
        pendingContradiction = true;
      }
    }
    for (const flag of activeContradictions) {
      if (!nextActive.includes(flag)) contradictionStartedAtMs.delete(flag);
    }
    activeContradictions = nextActive;
    if (activeContradictions.length === 0) pendingContradiction = false;
  }

  function buildHypotheses(): AffectHypothesis[] {
    const entries: AffectHypothesis[] = [];
    for (const perceived of PERCEIVED_STATES) {
      const score = clampScore(stateScores[perceived]);
      if (score <= 0.004) continue;
      entries.push({
        state: perceived,
        score,
        evidence: [...stateEvidence[perceived]].slice(0, 3),
      });
    }
    entries.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return PERCEIVED_STATES.indexOf(a.state) - PERCEIVED_STATES.indexOf(b.state);
    });
    const top = entries.slice(0, maxHypotheses);
    if (top.length === 0) {
      return [{ state: "unclear", score: 0.05, evidence: ["expression is hard to read"] }];
    }
    return top;
  }

  function buildUncertainty(hypotheses: AffectHypothesis[]): number {
    let sum = 0;
    for (const hypothesis of hypotheses) sum += hypothesis.score;
    const probs = sum > 0 ? hypotheses.map((hypothesis) => hypothesis.score / sum) : [1];
    let entropy = 0;
    for (const p of probs) {
      if (p > 0) entropy -= p * Math.log(p);
    }
    const normEntropy = probs.length > 1 ? clamp(entropy / Math.log(probs.length), 0, 1) : 0;
    const margin = clamp((probs[0] ?? 1) - (probs[1] ?? 0), 0, 1);
    const value =
      0.45 * normEntropy +
      0.3 * (1 - margin) +
      (baselineReady ? 0.03 : 0.25) +
      (occludedHeadInHandsActive ? 0.15 : 0) +
      (activeContradictions.length > 0 ? 0.08 : 0);
    return clamp01(value);
  }

  function buildObservableCues(reason: TriggerReason, nowMs: SceneMs): string[] {
    const cues: string[] = [];
    const deltas = latestDeltas;
    const fatigue = getFatigueMetrics(nowMs);
    const acoustic = getAcousticSummary(nowMs);
    const browFurrow = deltas.browFurrowDelta;
    const frown = deltas.frownDelta;
    const browUp = deltas.browInnerUpDelta;
    const smile = deltas.smileDelta;

    if (reason === "recovery_to_baseline") {
      cues.push("face has eased back toward its usual resting look");
    }

    if (
      distressStartAtMs !== null ||
      reason === "acute_distress_candidate" ||
      acuteDistressStage1
    ) {
      if (occludedHeadInHandsActive) cues.push("head bowed with hands near eyes");
      if (browUp >= 0.15) cues.push("brow pulled up and inner corners raised");
      if (frown >= 0.15) cues.push("mouth turned down");
      if (deltas.eyeClosureDelta >= 0.25) cues.push("eyes squeezed shut or lowered");
      if (acoustic.sniffleSobBurstCount > 0) cues.push("breathing looks uneven");
      cues.push("face has looked strained and upset for several seconds");
    }

    if (timers.frustrated.active || browFurrow >= 0.16) {
      cues.push("brow has stayed furrowed for several seconds");
    }
    if (timers.sad.active || (browUp >= 0.15 && frown >= 0.1)) {
      cues.push("mouth turned down and eyes look heavy");
    }
    if (timers.amused.active || smile >= 0.2) {
      cues.push("smile has stayed warm and easy");
    }
    if (fatigue.perclos30s >= 0.18 || fatigue.slowBlinkCount30s >= 2) {
      cues.push("eyes look heavy and blinking slowly");
    }
    if (fatigue.headDroopSustainedMs >= 2_000 || deltas.headPitchDroopDeg >= 10) {
      cues.push("head has been drooping");
    }
    if (fatigue.yawnCount60s >= 2) cues.push("yawning repeatedly");
    // Acoustic prosody stays in `acousticSummary` / `contradictions` only — never narrate voice back to GPT-Live.

    for (const flag of activeContradictions) {
      if (flag === "smiling_while_venting")
        cues.push("smiling while talking about something frustrating");
      else if (flag === "verbal_fine_visual_slump") {
        cues.push("said things are fine while still looking weighed down");
      } else if (flag === "flat_voice_heavy_droop") {
        cues.push("eyes look heavy and quieter than a couple of minutes ago");
      } else if (flag === "laughing_while_tense") {
        cues.push("smiling with a tense brow");
      }
    }

    const recentMicro = microBursts.filter((burst) => burst.startedAtMs >= nowMs - 10_000);
    if (recentMicro.length > 0) {
      const latest = recentMicro[recentMicro.length - 1]!;
      if (latest.kind === "smile_flash") cues.push("a brief smile flickered across her face");
      else if (latest.kind === "brow_furrow_flash") cues.push("brow briefly pinched");
      else if (latest.kind === "wince_flash") cues.push("a brief wince crossed her face");
      else cues.push("eyebrows briefly lifted");
    }

    const deduped: string[] = [];
    for (const cue of cues) {
      if (!deduped.includes(cue)) deduped.push(cue);
    }
    if (deduped.length === 0) {
      deduped.push("expression shifted slightly from her usual resting look");
    }
    return deduped.slice(0, 5);
  }

  function buildSnapshot(
    nowMs: SceneMs,
    reason: TriggerReason,
    persistenceMs: number,
  ): AffectTriggerSnapshot {
    const fatigue = getFatigueMetrics(nowMs);
    const hypotheses = buildHypotheses();
    pruneMicro(nowMs);
    return {
      atMs: nowMs,
      reason,
      persistenceMs: Math.max(0, Math.round(persistenceMs)),
      baselineReady,
      baselineSampleCount,
      deltas: copyDeltas(smoothDeltas),
      fatigue,
      microExpressions: microBursts
        .slice(Math.max(0, microBursts.length - maxMicroExpressions))
        .map((burst) => Object.assign({}, burst)),
      contradictions: [...activeContradictions],
      hypotheses,
      uncertainty: buildUncertainty(hypotheses),
      acousticSummary: getAcousticSummary(nowMs),
      recentDialogue: recentDialogue
        .slice(Math.max(0, recentDialogue.length - maxDialogueTurns))
        .map((turn) => Object.assign({}, turn)),
      acuteDistressStage1,
      observableCues: buildObservableCues(reason, nowMs),
    };
  }

  function nonAcuteCooldownClear(nowMs: SceneMs): boolean {
    return (
      lastNonAcuteTriggerAtMs === null || nowMs - lastNonAcuteTriggerAtMs >= nonAcuteCooldownMs
    );
  }

  function acuteCooldownClear(nowMs: SceneMs): boolean {
    return lastAcuteTriggerAtMs === null || nowMs - lastAcuteTriggerAtMs >= acuteCooldownMs;
  }

  function evaluateFatigueTrigger(nowMs: SceneMs): { active: boolean; persistenceMs: number } {
    const fatigue = getFatigueMetrics(nowMs);
    const perclosBranch = perclosHighSustainedMs >= fatiguePerclosMinMs;
    const repeatedBranch =
      (fatigue.slowBlinkCount30s >= 3 && fatigue.headDroopSustainedMs >= 2_000) ||
      (fatigue.yawnCount60s >= 2 &&
        (fatigue.slowBlinkCount30s >= 2 ||
          fatigue.headDroopSustainedMs >= 2_000 ||
          fatigue.perclos30s >= 0.18)) ||
      (fatigue.slowBlinkCount30s >= 4 && fatigue.perclos30s >= 0.18);
    if (!perclosBranch && !repeatedBranch) return { active: false, persistenceMs: 0 };
    return {
      active: true,
      persistenceMs: Math.max(perclosHighSustainedMs, fatigue.headDroopSustainedMs),
    };
  }

  function evaluateTrigger(
    nowMs: SceneMs,
    source: "visual" | "dialogue",
  ): AffectTriggerSnapshot | undefined {
    if (source === "visual" && acuteDistressStage1 && acuteCooldownClear(nowMs)) {
      lastAcuteTriggerAtMs = nowMs;
      wasElevated = true;
      calmStartAtMs = null;
      return buildSnapshot(nowMs, "acute_distress_candidate", distressSustainedMs);
    }

    if (!baselineReady) return undefined;

    if (pendingContradiction && activeContradictions.length > 0 && nonAcuteCooldownClear(nowMs)) {
      let persistence = 0;
      for (const flag of activeContradictions) {
        const startedAt = contradictionStartedAtMs.get(flag);
        if (startedAt !== undefined) persistence = Math.max(persistence, nowMs - startedAt);
      }
      pendingContradiction = false;
      lastNonAcuteTriggerAtMs = nowMs;
      wasElevated = true;
      calmStartAtMs = null;
      return buildSnapshot(nowMs, "contradiction", persistence);
    }

    if (source !== "visual") return undefined;

    const fatigueTrigger = evaluateFatigueTrigger(nowMs);
    if (fatigueTrigger.active && nonAcuteCooldownClear(nowMs)) {
      lastNonAcuteTriggerAtMs = nowMs;
      wasElevated = true;
      calmStartAtMs = null;
      return buildSnapshot(nowMs, "fatigue_sustained", fatigueTrigger.persistenceMs);
    }

    const fatigueMetrics = getFatigueMetrics(nowMs);
    const fatigueEvidencePresent =
      perclosHighStartAtMs !== null ||
      timers.tired.active ||
      fatigueMetrics.slowBlinkCount30s >= 2 ||
      fatigueMetrics.yawnCount60s >= 2 ||
      fatigueMetrics.headDroopSustainedMs >= 2_000;

    const candidates: { name: SignalName; durationMs: number }[] = [];
    for (const name of ["frustrated", "sad", "amused", "tired"] as const) {
      if (name === "tired" && fatigueEvidencePresent) continue;
      const timer = timers[name];
      if (timer.active && timer.durationMs >= sustainedDeltaMinMs) {
        candidates.push({ name, durationMs: timer.durationMs });
      }
    }
    if (candidates.length > 0 && nonAcuteCooldownClear(nowMs)) {
      candidates.sort((a, b) => b.durationMs - a.durationMs);
      const top = candidates[0]!;
      lastNonAcuteTriggerAtMs = nowMs;
      wasElevated = true;
      calmStartAtMs = null;
      return buildSnapshot(nowMs, "sustained_delta", top.durationMs);
    }

    if (wasElevated && calmStartAtMs !== null) {
      const calmDuration = nowMs - calmStartAtMs;
      if (calmDuration >= recoveryCalmMs && nonAcuteCooldownClear(nowMs)) {
        lastNonAcuteTriggerAtMs = nowMs;
        wasElevated = false;
        calmStartAtMs = null;
        for (const perceived of NON_NEUTRAL_STATES) {
          stateScores[perceived] = clampScore(stateScores[perceived] * 0.4);
        }
        return buildSnapshot(nowMs, "recovery_to_baseline", calmDuration);
      }
    }

    return undefined;
  }

  function updateRecoveryTracker(nowMs: SceneMs, distressNow: boolean, gapMs = 0): void {
    const nonNeutralMax = Math.max(
      stateScores.frustrated,
      stateScores.sad,
      stateScores.distressed,
      stateScores.tired,
      stateScores.amused,
    );
    if (nonNeutralMax >= 0.35 || distressNow) wasElevated = true;
    if (isCalmState(nowMs)) {
      if (calmStartAtMs === null) {
        calmStartAtMs =
          wasElevated && gapMs >= recoveryCalmMs && recoveryCalmMs > 0
            ? nowMs - recoveryCalmMs
            : nowMs;
      }
    } else {
      calmStartAtMs = null;
    }
  }

  function pushVisual(sample: VisualSample): AffectTriggerSnapshot | undefined {
    const status = sample.ownerGate.status;
    latestOwnerGateStatus = status;

    const ownerAllowed = status === "matched" || status === "disabled";
    const occluded = status === "occluded";

    if (!occluded && (!sample.facePresent || !ownerAllowed)) {
      if (lastOwnerPresentAtMs !== null && sample.atMs - lastOwnerPresentAtMs > 3_000) {
        timers.frustrated = makeTimer();
        timers.sad = makeTimer();
        timers.amused = makeTimer();
        timers.tired = makeTimer();
        timers.slump = makeTimer();
        distressStartAtMs = null;
        distressLastSeenAtMs = null;
        distressSustainedMs = 0;
        acuteDistressStage1 = false;
      }
      return undefined;
    }
    if (ownerAllowed && !sample.facePresent) return undefined;
    if (sample.confidence < minConfidence && !occluded) return undefined;

    if (occluded) {
      const headInHands = sample.handFace?.headInHands === true;
      const nowMs = sample.atMs;
      const recentOwner =
        lastOwnerPresentAtMs !== null &&
        nowMs >= lastOwnerPresentAtMs &&
        nowMs - lastOwnerPresentAtMs <= 3_000;
      if (!headInHands) {
        occludedHeadInHandsActive = false;
        return undefined;
      }
      if (!occludedHeadInHandsActive && !recentOwner) return undefined;
      occludedHeadInHandsActive = true;
      clockMs = Math.max(clockMs, nowMs);
      lastAcceptedAtMs = nowMs;
      latestSpeechMasked = isSpeechMaskedAt(nowMs);
      advanceDecay(nowMs);
      updateDistressTimer(nowMs, true);
      const dtSec =
        lastScoreTickAtMs === null ? 0 : clamp(nowMs - lastScoreTickAtMs, 0, 500) / 1000;
      lastScoreTickAtMs = nowMs;
      if (dtSec > 0) {
        stateScores.distressed = clampScore(stateScores.distressed + 0.6 * dtSec);
        stateEvidence.distressed = ["head bowed with hands near eyes", "looks visibly shaken"];
      }
      pruneMicro(nowMs);
      refreshContradictions(nowMs, {
        wince: 0,
        tensionDelta: 0,
        stretchDelta: 0,
        noseSneerDelta: 0,
        browOuterUpDelta: 0,
        eyebrowRaise: 0,
      });
      updateRecoveryTracker(nowMs, true);
      baselineReady =
        baselineInitialized &&
        baselineStartAtMs !== null &&
        nowMs - baselineStartAtMs >= baselineMinWarmupMs;
      return evaluateTrigger(nowMs, "visual");
    }

    const nowMs = sample.atMs;
    const previousAcceptedAtMs = lastAcceptedAtMs;
    const gapMs = previousAcceptedAtMs > 0 ? Math.max(0, nowMs - previousAcceptedAtMs) : 0;
    occludedHeadInHandsActive = false;
    lastOwnerPresentAtMs = nowMs;
    clockMs = Math.max(clockMs, nowMs);
    lastAcceptedAtMs = nowMs;
    advanceDecay(nowMs);

    const speechMasked = isSpeechMaskedAt(nowMs);
    latestSpeechMasked = speechMasked;

    const raw = extractFeatures(sample);
    if (!baselineInitialized) initializeBaseline(raw, speechMasked, sample.handFace, nowMs);
    const eff = effectiveFeatures(raw, speechMasked);
    const deltas = computeDeltas(eff, raw, nowMs);
    const aux = computeAux(eff, deltas);
    latestDeltas = deltas;
    updateSmoothDeltas(nowMs, raw, deltas, speechMasked);

    const gazeAway = sample.gaze ? !sample.gaze.onScreen : false;
    gazeEntries.push({ atMs: nowMs, away: gazeAway });
    if (gazeEntries.length > GAZE_RING_LIMIT) gazeEntries.shift();

    updateEyeClosureAndPerclos(nowMs, raw.eyeOpenness);
    updateDroopTimer(nowMs, deltas.headPitchDroopDeg);
    updateYawn(nowMs, deltas, speechMasked, sample.handFace);
    updateMicroExpressions(nowMs, deltas, aux);
    updateSustainedTimers(nowMs, deltas, aux, speechMasked);

    const sobActive = isSobActive(nowMs);
    const headInHands = sample.handFace?.headInHands === true;
    const distressNow = detectDistressEvidence(
      deltas,
      raw,
      aux,
      headInHands,
      sobActive,
      nowMs,
      speechMasked,
    );
    updateDistressTimer(nowMs, distressNow);

    updateScores(nowMs, deltas, aux, speechMasked, distressNow, sobActive);

    maskTicks.push({ atMs: nowMs, masked: speechMasked });
    if (maskTicks.length > ACOUSTIC_HISTORY_LIMIT) maskTicks.shift();

    baselineSampleCount += 1;
    updateBaseline(raw, deltas, aux, nowMs, speechMasked, distressNow || headInHands);

    pruneAcoustic(nowMs);
    pruneMicro(nowMs);
    refreshContradictions(nowMs, aux);
    updateRecoveryTracker(nowMs, distressNow, gapMs);

    return evaluateTrigger(nowMs, "visual");
  }

  function pushDialogue(turn: DialogueTurn): AffectTriggerSnapshot | undefined {
    const nowMs = turn.atMs;
    clockMs = Math.max(clockMs, nowMs);
    advanceDecay(nowMs);

    recentDialogue.push({ role: turn.role, text: turn.text, atMs: turn.atMs });
    if (recentDialogue.length > maxDialogueTurns) {
      recentDialogue = recentDialogue.slice(recentDialogue.length - maxDialogueTurns);
    }

    if (turn.role === "assistant") {
      if (lastAssistantTurnAtMs === null || turn.atMs >= lastAssistantTurnAtMs) {
        lastAssistantTurnAtMs = turn.atMs;
      }
    } else {
      for (const perceived of PERCEIVED_STATES) {
        stateScores[perceived] = clampScore(stateScores[perceived] * 0.75);
      }
      userUtterances.push({ text: turn.text, atMs: turn.atMs });
      const cutoff = turn.atMs - 20_000;
      userUtterances = userUtterances.filter((utterance) => utterance.atMs >= cutoff);
      if (userUtterances.length > MAX_USER_UTTERANCES) {
        userUtterances = userUtterances.slice(userUtterances.length - MAX_USER_UTTERANCES);
      }
    }

    pruneMicro(nowMs);
    refreshContradictions(nowMs, {
      wince: 0,
      tensionDelta: 0,
      stretchDelta: 0,
      noseSneerDelta: 0,
      browOuterUpDelta: 0,
      eyebrowRaise: 0,
    });
    return evaluateTrigger(nowMs, "dialogue");
  }

  function state(): TemporalDebugState {
    const nowMs = clockMs;
    const fatigue = getFatigueMetrics(nowMs);
    const hypotheses = buildHypotheses();
    pruneMicro(nowMs);
    return {
      nowMs,
      baselineReady,
      baselineSampleCount,
      baseline: copyBaseline(baseline),
      deltas: copyDeltas(smoothDeltas),
      fatigue,
      acousticSummary: getAcousticSummary(nowMs),
      microExpressions: microBursts.map((burst) => Object.assign({}, burst)),
      contradictions: [...activeContradictions],
      hypotheses,
      uncertainty: buildUncertainty(hypotheses),
      acuteDistressStage1,
      speechMasked: latestSpeechMasked,
      ...(latestOwnerGateStatus !== undefined
        ? { lastOwnerGateStatus: latestOwnerGateStatus }
        : {}),
      perclosHighSustainedMs,
      distressSustainedMs,
      sustainedDurations: {
        frustrated: timers.frustrated.durationMs,
        sad: timers.sad.durationMs,
        amused: timers.amused.durationMs,
        tired: timers.tired.durationMs,
        slump: timers.slump.durationMs,
      },
      lastAcceptedAtMs,
    };
  }

  function pushAcoustic(sample: AcousticSample): void {
    const nowMs = sample.atMs;
    clockMs = Math.max(clockMs, nowMs);
    advanceDecay(nowMs);
    latestAcoustic = sample;
    const rmsDt = lastAcousticAtMs === null ? 0 : clamp(nowMs - lastAcousticAtMs, 0, 2_000);
    const rmsAlpha = rmsDt <= 0 ? 1 : 1 - Math.exp(-rmsDt / 2_500);
    smoothRms += rmsAlpha * (Math.max(0, sample.rms) - smoothRms);
    if (!rmsBaselineInitialized) {
      rmsBaseline = Math.max(0.003, sample.rms);
      rmsBaselineInitialized = true;
    } else if (!distressStartAtMs && smoothRms < rmsBaseline * 2.2) {
      rmsBaseline += 0.005 * (Math.max(0.003, sample.rms) - rmsBaseline);
    }
    if (sample.speechActive) {
      if (lastSpeechActiveAtMs === null || nowMs >= lastSpeechActiveAtMs) {
        lastSpeechActiveAtMs = nowMs;
      }
    }

    const flat = clamp01(sample.pitchFlatness);
    if (lastAcousticAtMs === null) {
      pitchFlatnessEma = flat;
    } else {
      const dt = clamp(nowMs - lastAcousticAtMs, 0, 2_000);
      if (dt > 0) {
        const alpha = 1 - Math.exp(-dt / PITCH_FLATNESS_TAU_MS);
        pitchFlatnessEma += alpha * (flat - pitchFlatnessEma);
      } else {
        pitchFlatnessEma = flat;
      }
    }
    lastAcousticAtMs = nowMs;

    pauseHistory.push({ atMs: nowMs, pauseDurationMs: Math.max(0, sample.pauseDurationMs) });
    if (pauseHistory.length > ACOUSTIC_HISTORY_LIMIT) pauseHistory.shift();

    acousticMaskTicks.push({ atMs: nowMs, masked: sample.speechActive });
    if (acousticMaskTicks.length > ACOUSTIC_HISTORY_LIMIT) acousticMaskTicks.shift();

    const above = sample.sniffleSobScore >= SNIFFLE_SOB_THRESHOLD;
    if (above && !lastSniffleAbove) {
      sobBurstTimes.push(nowMs);
      if (sobBurstTimes.length > 256) sobBurstTimes.shift();
    }
    lastSniffleAbove = above;
    pruneAcoustic(nowMs);
  }

  resetState();

  return {
    pushVisual,
    pushAcoustic,
    pushDialogue,
    state,
    reset: resetState,
  };
}
