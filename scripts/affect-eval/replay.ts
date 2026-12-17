import {
  addUsage,
  NO_USAGE,
  type AcousticSample,
  type AffectDecision,
  type AffectDecisionInput,
  type AffectDecisionMode,
  type AffectDecisionResult,
  type AffectJudge,
  type AffectTriggerSnapshot,
  type CameraFrame,
  type ContradictionFlag,
  type DialogueTurn,
  type OwnerGateStatus,
  type PerceivedState,
  type SceneMs,
  type SocialAction,
  type VisionUsage,
  type VisualSample,
} from "../../packages/camera-affect/src/index.ts";

/** Evaluation categories shared by sequence labels, scoring and reporting. */
export const AFFECT_SEQUENCE_CATEGORIES = [
  "hard_negative",
  "contradiction",
  "gradual_fatigue",
  "gradual_sad",
  "gradual_amused",
  "gradual_frustrated",
  "acute_distress",
  "owner_gate_negative",
  "baseline",
] as const;

export type AffectSequenceCategory = (typeof AFFECT_SEQUENCE_CATEGORIES)[number];

/** Allowed social actions for a window, accepting `socialActions` as an alias for `allowedActions`. */
export function allowedActionsForWindow(window: ReplayWindow): readonly SocialAction[] {
  return window.allowedActions ?? window.socialActions ?? [];
}

/** One labeled ground-truth interval in a replayed sequence. */
export interface ReplayWindow {
  id?: string;
  category: AffectSequenceCategory;
  fromMs: SceneMs;
  toMs: SceneMs;
  perceivedState: PerceivedState;
  /** Optional list of acceptable perceived states (defaults to `[perceivedState]`). */
  acceptableStates?: readonly PerceivedState[];
  /** Allowed social actions for this window. `socialActions` is accepted as an alias. */
  allowedActions?: readonly SocialAction[];
  socialActions?: readonly SocialAction[];
  /** Optional single expected action; when omitted, the allowed actions are the ground truth. */
  expectedAction?: SocialAction;
  isHardNegative?: boolean;
  ownerExpected?: boolean;
  /** True when a repeated acute distress window is expected to be suppressed by cooldown. */
  cooldownExpected?: boolean;
}

/** Owner-gate ground truth interval. `ownerExpected: false` means non-owner footage. */
export interface OwnerSegment {
  fromMs: SceneMs;
  toMs: SceneMs;
  ownerExpected: boolean;
  status?: OwnerGateStatus;
}

/** Labeled sequence metadata independent of its extracted sample timeline. */
export interface ReplaySequence {
  id: string;
  durationMs: SceneMs;
  windows: readonly ReplayWindow[];
  ownerSegments?: readonly OwnerSegment[];
  dialogue?: readonly DialogueTurn[];
  labels?: readonly string[];
  split?: string;
}

/** A single replay timeline event. Visual and acoustic samples may share an `atMs`. */
export interface ReplayTimelineEntry {
  atMs: SceneMs;
  visual?: VisualSample;
  acoustic?: AcousticSample;
}

/** Returns an honest on-demand frame that must have `frame.atMs <= atMs`. */
export type FrameLoader = (atMs: SceneMs) => CameraFrame | readonly CameraFrame[] | undefined;

/** Pluggable temporal engine boundary: fakes now, the real baseline/trigger engine when merged. */
export interface TemporalProcessor {
  pushVisual(sample: VisualSample): void;
  pushAcoustic(sample: AcousticSample): void;
  pushDialogue(turn: DialogueTurn): void;
  tick(atMs: SceneMs): AffectTriggerSnapshot | undefined;
}

export interface ReplayTriggerRecord {
  atMs: SceneMs;
  snapshot: AffectTriggerSnapshot;
}

export interface ReplayDecisionRecord {
  triggerAtMs: SceneMs;
  snapshot: AffectTriggerSnapshot;
  result: AffectDecisionResult;
  decision?: AffectDecision;
  decisionAtMs?: SceneMs;
  effectiveAtMs?: SceneMs;
  latencyMs: number;
  frameIds: readonly string[];
  usage: VisionUsage;
}

export interface EffectiveActionRecord {
  effectiveAtMs: SceneMs;
  /** Scene time of the trigger tick that produced the decision. */
  triggerAtMs: SceneMs;
  /** Scene time reported by the judge on its decision. */
  decisionAtMs: SceneMs;
  action: SocialAction;
  perceivedState: PerceivedState;
  latencyMs: number;
  decision: AffectDecision;
}

export interface ReplayTrace {
  sequenceId: string;
  mode: AffectDecisionMode;
  durationMs: SceneMs;
  triggers: readonly ReplayTriggerRecord[];
  decisions: readonly ReplayDecisionRecord[];
  effectiveActions: readonly EffectiveActionRecord[];
  usage: VisionUsage;
  framesOffered: number;
  samplesOffered: {
    visual: number;
    acoustic: number;
    dialogue: number;
  };
}

export interface AffectReplayOptions {
  sequence: ReplaySequence;
  timeline: readonly ReplayTimelineEntry[];
  processor: TemporalProcessor;
  judge: AffectJudge;
  frameLoader?: FrameLoader;
}

/** Merge separate visual and acoustic sample streams into one time-ordered replay timeline. */
export function mergeReplayTimeline(
  visuals: readonly VisualSample[],
  acoustics: readonly AcousticSample[],
): ReplayTimelineEntry[] {
  const entries: ReplayTimelineEntry[] = [
    ...visuals.map((visual) => ({ atMs: visual.atMs, visual })),
    ...acoustics.map((acoustic) => ({ atMs: acoustic.atMs, acoustic })),
  ];
  return entries.toSorted((a, b) => a.atMs - b.atMs);
}

function validateTimeline(timeline: readonly ReplayTimelineEntry[]): void {
  let previousAtMs = Number.NEGATIVE_INFINITY;
  for (const entry of timeline) {
    if (!Number.isFinite(entry.atMs) || entry.atMs < 0)
      throw new Error(`Replay timeline has an invalid timestamp: ${entry.atMs}`);
    if (entry.atMs < previousAtMs) throw new Error("Replay timeline entries must be in time order");
    if (entry.visual && (!Number.isFinite(entry.visual.atMs) || entry.visual.atMs !== entry.atMs))
      throw new Error(
        `Visual sample at ${entry.visual.atMs} ms does not match timeline entry ${entry.atMs} ms`,
      );
    if (
      entry.acoustic &&
      (!Number.isFinite(entry.acoustic.atMs) || entry.acoustic.atMs !== entry.atMs)
    )
      throw new Error(
        `Acoustic sample at ${entry.acoustic.atMs} ms does not match timeline entry ${entry.atMs} ms`,
      );
    previousAtMs = entry.atMs;
  }
}

function normalizeFrames(
  loaded: CameraFrame | readonly CameraFrame[] | undefined,
  atMs: SceneMs,
): CameraFrame[] {
  if (loaded === undefined) return [];
  const frames: CameraFrame[] = Array.isArray(loaded)
    ? [...(loaded as readonly CameraFrame[])]
    : [loaded as CameraFrame];
  for (const frame of frames) {
    if (!Number.isFinite(frame.atMs) || frame.atMs > atMs)
      throw new Error(
        `Replay honesty violation: frame ${frame.id} from ${frame.atMs} ms requested at ${atMs} ms`,
      );
  }
  const unique = new Map<string, CameraFrame>();
  for (const frame of frames) unique.set(frame.id, frame);
  return [...unique.values()].toSorted((a, b) => a.atMs - b.atMs).slice(-2);
}

/**
 * Replays a labeled sequence on a simulated scene clock.
 *
 * Causality rules:
 * - At scene time `t`, only timeline samples and dialogue with `atMs <= t` have been pushed, and the
 *   frame loader may return only frames with `frame.atMs <= t`.
 * - A decision produced by the trigger at `t` becomes effective at `t + decision.latencyMs`.
 * - The simulated clock stands still while the async judge responds.
 */
export async function replayAffectSequence(options: AffectReplayOptions): Promise<ReplayTrace> {
  const { sequence, timeline, processor, judge, frameLoader } = options;
  if (!Number.isFinite(sequence.durationMs) || sequence.durationMs < 0)
    throw new Error(`Sequence ${sequence.id} has an invalid duration`);
  validateTimeline(timeline);

  const dialogue = (sequence.dialogue ?? [])
    .map((turn, index) => ({ turn, index }))
    .toSorted((a, b) => a.turn.atMs - b.turn.atMs || a.index - b.index)
    .map((entry) => entry.turn);
  for (const turn of dialogue) {
    if (!Number.isFinite(turn.atMs) || turn.atMs < 0)
      throw new Error(`Sequence ${sequence.id} has dialogue at an invalid time: ${turn.atMs}`);
  }

  const mode = judge.mode;
  const triggers: ReplayTriggerRecord[] = [];
  const decisions: ReplayDecisionRecord[] = [];
  const effectiveActions: EffectiveActionRecord[] = [];
  let usage: VisionUsage = { ...NO_USAGE };
  let framesOffered = 0;
  let visualOffered = 0;
  let acousticOffered = 0;
  let dialogueOffered = 0;
  let timelineIndex = 0;
  let dialogueIndex = 0;

  while (timelineIndex < timeline.length || dialogueIndex < dialogue.length) {
    const nextTimeline = timeline[timelineIndex]?.atMs ?? Number.POSITIVE_INFINITY;
    const nextDialogue = dialogue[dialogueIndex]?.atMs ?? Number.POSITIVE_INFINITY;
    const t = Math.min(nextTimeline, nextDialogue);

    while (timelineIndex < timeline.length && timeline[timelineIndex]!.atMs === t) {
      const entry = timeline[timelineIndex]!;
      if (entry.visual) {
        processor.pushVisual(entry.visual);
        visualOffered += 1;
      }
      if (entry.acoustic) {
        processor.pushAcoustic(entry.acoustic);
        acousticOffered += 1;
      }
      timelineIndex += 1;
    }
    while (dialogueIndex < dialogue.length && dialogue[dialogueIndex]!.atMs === t) {
      processor.pushDialogue(dialogue[dialogueIndex]!);
      dialogueOffered += 1;
      dialogueIndex += 1;
    }

    const snapshot = processor.tick(t);
    if (!snapshot) continue;
    triggers.push({ atMs: t, snapshot });

    let frames: readonly CameraFrame[] | undefined;
    if (mode === "decisions-image" && frameLoader) {
      const loaded = normalizeFrames(frameLoader(t), t);
      if (loaded.length > 0) {
        frames = loaded;
        framesOffered += loaded.length;
      }
    }

    const input: AffectDecisionInput = {
      snapshot,
      ...(frames === undefined ? {} : { frames }),
    };
    const result = await judge.judge(input);
    const decisionUsage = result.ok ? result.decision.usage : NO_USAGE;
    usage = addUsage(usage, decisionUsage);
    const latencyMs = result.ok ? result.decision.latencyMs : result.latencyMs;
    if (!Number.isFinite(latencyMs) || latencyMs < 0)
      throw new Error(`Judge returned an invalid latency: ${latencyMs}`);

    const record: ReplayDecisionRecord = {
      triggerAtMs: t,
      snapshot,
      result,
      latencyMs,
      frameIds: frames?.map((frame) => frame.id) ?? [],
      usage: decisionUsage,
    };
    if (result.ok) {
      const decision = result.decision;
      const effectiveAtMs = t + decision.latencyMs;
      record.decision = decision;
      record.decisionAtMs = decision.atMs;
      record.effectiveAtMs = effectiveAtMs;
      effectiveActions.push({
        effectiveAtMs,
        triggerAtMs: t,
        decisionAtMs: decision.atMs,
        action: decision.effectiveAction,
        perceivedState: decision.perceivedState,
        latencyMs: decision.latencyMs,
        decision,
      });
    }
    decisions.push(record);
  }

  effectiveActions.sort(
    (a, b) => a.effectiveAtMs - b.effectiveAtMs || a.triggerAtMs - b.triggerAtMs,
  );

  return {
    sequenceId: sequence.id,
    mode,
    durationMs: sequence.durationMs,
    triggers,
    decisions,
    effectiveActions,
    usage,
    framesOffered,
    samplesOffered: {
      visual: visualOffered,
      acoustic: acousticOffered,
      dialogue: dialogueOffered,
    },
  };
}

export interface FakeTemporalProcessorConfig {
  /** Minimum simulated time between emitted triggers. */
  triggerIntervalMs?: number;
  smileThreshold?: number;
  frownThreshold?: number;
  droopDegThreshold?: number;
  eyeClosedThreshold?: number;
  /** When false (the honest default), non-owner or absent faces never trigger. */
  allowNonOwner?: boolean;
}

function avgBlendshape(pair: readonly [number | undefined, number | undefined]): number {
  return ((pair[0] ?? 0) + (pair[1] ?? 0)) / 2;
}

/**
 * Deterministic fake temporal processor for dry-run smoke tests and replay unit tests.
 * It is intentionally simple and never stands in for Lane C's real baseline/trigger engine.
 */
export function createFakeTemporalProcessor(
  config: FakeTemporalProcessorConfig = {},
): TemporalProcessor {
  const triggerIntervalMs = config.triggerIntervalMs ?? 4_000;
  const smileThreshold = config.smileThreshold ?? 0.3;
  const frownThreshold = config.frownThreshold ?? 0.25;
  const droopDegThreshold = config.droopDegThreshold ?? 12;
  const eyeClosedThreshold = config.eyeClosedThreshold ?? 0.55;
  const allowNonOwner = config.allowNonOwner ?? false;

  let latestVisual: VisualSample | undefined;
  let latestAcoustic: AcousticSample | undefined;
  let latestSpeech = false;
  let dialogue: DialogueTurn[] = [];
  let baselineSamples = 0;
  let lastTriggerAtMs = Number.NEGATIVE_INFINITY;

  return {
    pushVisual(sample) {
      latestVisual = sample;
      baselineSamples += 1;
    },
    pushAcoustic(sample) {
      latestAcoustic = sample;
      latestSpeech = sample.speechActive;
    },
    pushDialogue(turn) {
      dialogue = [...dialogue, turn].slice(-6);
    },
    tick(atMs) {
      if (!latestVisual) return undefined;
      if (atMs - lastTriggerAtMs < triggerIntervalMs) return undefined;
      const gateStatus = latestVisual.ownerGate.status;
      const ownerAllowed = gateStatus === "matched" || gateStatus === "disabled";
      if (!latestVisual.facePresent || !ownerAllowed) {
        if (!allowNonOwner) return undefined;
      }

      const blendshapes = latestVisual.blendshapes ?? {};
      const smile = avgBlendshape([blendshapes.mouthSmileLeft, blendshapes.mouthSmileRight]);
      const frown = avgBlendshape([blendshapes.mouthFrownLeft, blendshapes.mouthFrownRight]);
      const brow = avgBlendshape([blendshapes.browDownLeft, blendshapes.browDownRight]);
      const blink = avgBlendshape([blendshapes.eyeBlinkLeft, blendshapes.eyeBlinkRight]);
      const eyeOpenness = latestVisual.eyeOpenness ?? 1 - blink;
      const headPitch = latestVisual.headPose?.pitchDeg ?? 0;
      const sniffle = latestAcoustic?.sniffleSobScore ?? 0;
      const flatPitch = latestAcoustic?.pitchFlatness ?? 0;
      const droop = headPitch >= droopDegThreshold;
      const eyesClosed = eyeOpenness <= eyeClosedThreshold;

      let state: PerceivedState = "focused";
      if (eyesClosed && headPitch >= 18 && sniffle >= 0.35) state = "distressed";
      else if (frown >= frownThreshold || brow >= frownThreshold) state = "frustrated";
      else if (smile >= smileThreshold) state = "amused";
      else if (droop || eyesClosed) state = "tired";
      else if (latestAcoustic?.speechActive && flatPitch >= 0.6) state = "sad";

      const contradictions: ContradictionFlag[] = [];
      const recentText = dialogue
        .slice(-2)
        .map((turn) => turn.text)
        .join(" ");
      if (/\bfine\b/iu.test(recentText) && (state === "tired" || state === "sad")) {
        contradictions.push("verbal_fine_visual_slump");
      }

      const cueByState: Record<PerceivedState, readonly string[]> = {
        focused: ["looks settled"],
        relaxed: ["looks at ease"],
        amused: ["smiling a little"],
        tired: ["eyes look heavy", "head drooping"],
        frustrated: ["brow looks tense"],
        sad: ["looks quieter and weighed down"],
        distressed: ["visibly upset", "head down"],
        unclear: ["hard to read right now"],
      };
      const reason =
        state === "distressed"
          ? "acute_distress_candidate"
          : state === "tired"
            ? "fatigue_sustained"
            : contradictions.length > 0
              ? "contradiction"
              : "sustained_delta";

      const snapshot: AffectTriggerSnapshot = {
        atMs,
        reason,
        persistenceMs: Math.max(0, Math.round(triggerIntervalMs)),
        baselineReady: baselineSamples >= 2,
        baselineSampleCount: baselineSamples,
        deltas: {
          smileDelta: smile,
          frownDelta: frown,
          browFurrowDelta: brow,
          browInnerUpDelta: blendshapes.browInnerUp ?? 0,
          squintDelta: avgBlendshape([blendshapes.eyeSquintLeft, blendshapes.eyeSquintRight]),
          jawOpenDelta: blendshapes.jawOpen ?? 0,
          eyeClosureDelta: blink,
          headPitchDroopDeg: headPitch,
          gazeAwayRatio: latestVisual.gaze?.onScreen === false ? 1 : 0,
        },
        fatigue: {
          perclos30s: eyeOpenness <= 0.2 ? 0.3 : 0,
          slowBlinkCount30s: blink >= 0.7 ? 1 : 0,
          meanBlinkDurationMs: blink >= 0.7 ? 450 : 150,
          yawnCount60s: (blendshapes.jawOpen ?? 0) >= 0.5 && !latestSpeech ? 1 : 0,
          headDroopSustainedMs: droop ? Math.max(0, Math.round(triggerIntervalMs)) : 0,
        },
        microExpressions: [],
        contradictions,
        hypotheses: [
          { state, score: 0.78, evidence: [...cueByState[state]] },
          { state: "unclear", score: 0.22, evidence: ["some signals are subtle"] },
        ],
        uncertainty: state === "focused" ? 0.55 : 0.22,
        acousticSummary: {
          speechMaskedRatio: latestAcoustic?.speechActive ? 1 : 0,
          longPauseMs: latestAcoustic?.pauseDurationMs ?? 0,
          pitchFlatness: flatPitch,
          sniffleSobBurstCount: sniffle >= 0.4 ? 1 : 0,
        },
        recentDialogue: dialogue,
        acuteDistressStage1: state === "distressed",
        observableCues: [...cueByState[state]],
      };
      lastTriggerAtMs = atMs;
      return snapshot;
    },
  };
}
