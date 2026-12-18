/**
 * Deterministic fakes for testing all layers of `@overseer/camera-affect` independently
 * (replay harness, temporal baseline engine, renderer pipeline, and Decisions judge).
 */
import {
  NO_USAGE,
  normalizeActionProbabilities,
  normalizeStateProbabilities,
  type AcousticSample,
  type AffectDecision,
  type AffectDecisionInput,
  type AffectDecisionMode,
  type AffectDecisionResult,
  type AffectJudge,
  type BlendshapeScores,
  type GazeDirection,
  type HandFaceCue,
  type HeadPose,
  type OwnerGateResult,
  type PerceivedState,
  type SceneMs,
  type SocialAction,
  type VisualSample,
} from "./contract.ts";
import { formatAffectCue } from "./cues.ts";

export interface FakeVisualSampleOptions {
  atMs: SceneMs;
  ownerGate?: Partial<OwnerGateResult>;
  facePresent?: boolean;
  confidence?: number;
  blendshapes?: BlendshapeScores;
  headPose?: Partial<HeadPose>;
  gaze?: Partial<GazeDirection>;
  handFace?: Partial<HandFaceCue>;
  eyeOpenness?: number;
}

export function makeVisualSample(options: FakeVisualSampleOptions): VisualSample {
  const ownerStatus = options.ownerGate?.status ?? "matched";
  const facePresent =
    options.facePresent ?? (ownerStatus === "matched" || ownerStatus === "disabled");
  const blinkL = options.blendshapes?.eyeBlinkLeft ?? 0.05;
  const blinkR = options.blendshapes?.eyeBlinkRight ?? 0.05;
  const defaultOpenness = Math.max(0, Math.min(1, 1 - (blinkL + blinkR) / 2));

  return {
    atMs: options.atMs,
    ownerGate: {
      status: ownerStatus,
      similarity: options.ownerGate?.similarity ?? (ownerStatus === "matched" ? 0.78 : undefined),
      faceCount: options.ownerGate?.faceCount ?? (facePresent ? 1 : 0),
      ownerFaceIndex:
        options.ownerGate?.ownerFaceIndex ?? (ownerStatus === "matched" ? 0 : undefined),
    },
    facePresent,
    confidence: options.confidence ?? (facePresent ? 0.95 : 0),
    ...(facePresent
      ? {
          blendshapes: options.blendshapes ?? {},
          headPose: {
            pitchDeg: options.headPose?.pitchDeg ?? 0,
            yawDeg: options.headPose?.yawDeg ?? 0,
            rollDeg: options.headPose?.rollDeg ?? 0,
          },
          gaze: {
            x: options.gaze?.x ?? 0,
            y: options.gaze?.y ?? 0,
            onScreen: options.gaze?.onScreen ?? true,
          },
          handFace: {
            handNearFace: options.handFace?.handNearFace ?? false,
            handCoveringEyes: options.handFace?.handCoveringEyes ?? false,
            handCoveringMouth: options.handFace?.handCoveringMouth ?? false,
            headInHands: options.handFace?.headInHands ?? false,
            confidence: options.handFace?.confidence ?? 0,
          },
          eyeOpenness: options.eyeOpenness ?? defaultOpenness,
        }
      : {}),
  };
}

export interface FakeAcousticSampleOptions {
  atMs: SceneMs;
  speechActive?: boolean;
  pauseDurationMs?: number;
  rms?: number;
  pitchHz?: number;
  pitchFlatness?: number;
  sniffleSobScore?: number;
}

export function makeAcousticSample(options: FakeAcousticSampleOptions): AcousticSample {
  const speechActive = options.speechActive ?? false;
  return {
    atMs: options.atMs,
    speechActive,
    pauseDurationMs: options.pauseDurationMs ?? (speechActive ? 0 : 1_000),
    rms: options.rms ?? (speechActive ? 0.25 : 0.01),
    ...(options.pitchHz !== undefined ? { pitchHz: options.pitchHz } : {}),
    pitchFlatness: options.pitchFlatness ?? 0.2,
    sniffleSobScore: options.sniffleSobScore ?? 0,
  };
}

export interface FakeAffectJudgeConfig {
  mode?: AffectDecisionMode;
  latencyMs?: number;
  costUsd?: number;
  decide?: (
    input: AffectDecisionInput,
  ) => Partial<
    Pick<
      AffectDecision,
      | "perceivedState"
      | "stateConfidence"
      | "stateProbabilities"
      | "socialAction"
      | "actionConfidence"
      | "actionProbabilities"
      | "directInquireVerified"
      | "effectiveAction"
      | "suppressedReason"
    >
  >;
}

/** Deterministic fake `AffectJudge` for unit tests and dry-run replay verification. */
export function createFakeAffectJudge(config: FakeAffectJudgeConfig = {}): AffectJudge & {
  readonly calls: readonly AffectDecisionInput[];
} {
  const mode = config.mode ?? "decisions-image";
  const latencyMs = config.latencyMs ?? 180;
  const costUsd = config.costUsd ?? 0.00004;
  const calls: AffectDecisionInput[] = [];

  return {
    mode,
    calls,
    async judge(input: AffectDecisionInput): Promise<AffectDecisionResult> {
      calls.push(input);
      if (input.signal?.aborted) {
        return { ok: false, reason: "aborted", message: "Aborted", latencyMs: 0 };
      }

      const custom = config.decide?.(input);
      const topHypothesis = input.snapshot.hypotheses[0]?.state ?? "unclear";
      const perceivedState: PerceivedState = custom?.perceivedState ?? topHypothesis;
      const stateProbabilities = normalizeStateProbabilities(
        custom?.stateProbabilities ?? { [perceivedState]: 0.75, unclear: 0.25 },
        perceivedState,
      );
      const stateConfidence = custom?.stateConfidence ?? stateProbabilities[perceivedState];

      const defaultAction: SocialAction =
        input.snapshot.acuteDistressStage1 && perceivedState === "distressed"
          ? "direct_inquire"
          : perceivedState === "sad" || input.snapshot.contradictions.length > 0
            ? "soft_inquire"
            : perceivedState === "tired" ||
                perceivedState === "frustrated" ||
                perceivedState === "amused"
              ? "attune"
              : "remain_silent";

      const socialAction: SocialAction = custom?.socialAction ?? defaultAction;
      const actionProbabilities = normalizeActionProbabilities(
        custom?.actionProbabilities ?? { [socialAction]: 0.75, remain_silent: 0.25 },
        socialAction,
      );
      const actionConfidence = custom?.actionConfidence ?? actionProbabilities[socialAction];

      const hasFrame = (input.frames?.length ?? 0) > 0;
      const directInquireVerified =
        custom?.directInquireVerified ??
        (socialAction === "direct_inquire" &&
          input.snapshot.acuteDistressStage1 &&
          hasFrame &&
          !input.standby);

      let effectiveAction: SocialAction = custom?.effectiveAction ?? socialAction;
      let suppressedReason = custom?.suppressedReason;

      if (input.standby && effectiveAction !== "remain_silent") {
        effectiveAction = "remain_silent";
        suppressedReason = "standby";
      } else if (effectiveAction === "direct_inquire" && !directInquireVerified) {
        effectiveAction = "soft_inquire";
        suppressedReason = input.snapshot.acuteDistressStage1
          ? "stage2_unverified"
          : "stage1_unmet";
      }

      const decision: AffectDecision = {
        atMs: input.snapshot.atMs,
        mode,
        perceivedState,
        stateConfidence,
        stateProbabilities,
        socialAction,
        actionConfidence,
        actionProbabilities,
        directInquireVerified,
        effectiveAction,
        ...(suppressedReason ? { suppressedReason } : {}),
        cueText: formatAffectCue(
          { effectiveAction, perceivedState, directInquireVerified },
          input.snapshot,
          input.locale,
        ),
        latencyMs,
        usage: { ...NO_USAGE, inputTokens: 320, costUsd },
      };

      return { ok: true, decision };
    },
  };
}
