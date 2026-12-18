/**
 * Per-session camera affect coordinator on the control daemon.
 *
 * Enabled by default alongside live camera support (hard-disable with `OVERSEER_CAMERA_AFFECT=0`
 * or toggle live via `/v1/settings/camera`).
 * Receives compact Layer 3 `AffectTriggerSnapshot`s from the desktop renderer only when a local
 * sustained delta, fatigue trend, contradiction, or acute-distress candidate fires (~1-2x/min),
 * attaches up to 2 recent in-memory 640 px frames already held by `CameraSessions`, calls the
 * batched Decisions API (`gpt-6-luna`) through `createAffectPolicyController`, and routes the
 * resulting four-tier social action to `OpenAiLiveGateway.noteCameraAffect`.
 *
 * Privacy:
 * - Raw frames, blendshapes, embeddings, and affect cues stay in memory only.
 * - Diagnostics receive only non-content `AffectDiagnosticEvent` metadata (tier, suppressedReason,
 *   latencyMs, costUsd — never cues, state labels, blendshapes, or images).
 */
import {
  PERCEIVED_STATES,
  affectStandingInstruction,
  createAffectPolicyController,
  createDecisionsAffectJudge,
  gateAffectTriggerForDevicePose,
  type AffectDiagnosticEvent,
  type AffectJudge,
  type AffectPolicyController,
  type AffectTriggerSnapshot,
  type CameraFrame,
  type DialogueTurn,
  type OwnerGateStatus,
} from "@overseer/camera-affect";
import type { FramePose } from "@overseer/camera-vision";
import type { VoiceLocale } from "@overseer/protocol";
import type { CameraAffectVoiceNote } from "@overseer/provider-openai";
import { z } from "zod";
import type { AffectTraceRing } from "./analysis-affect-trace.ts";
import { summarizeFramePose, type SpatialTraceRing } from "./analysis-spatial-trace.ts";

const TriggerReasonSchema = z.enum([
  "sustained_delta",
  "fatigue_sustained",
  "contradiction",
  "acute_distress_candidate",
  "recovery_to_baseline",
]);

const ContradictionSchema = z.enum([
  "smiling_while_venting",
  "verbal_fine_visual_slump",
  "flat_voice_heavy_droop",
  "laughing_while_tense",
]);

const MicroExpressionKindSchema = z.enum([
  "smile_flash",
  "brow_furrow_flash",
  "wince_flash",
  "eyebrow_raise_flash",
]);

const PerceivedStateSchema = z.enum(PERCEIVED_STATES);

const finite = z.number().finite();

export const AffectTriggerSnapshotSchema = z.object({
  atMs: finite.min(0),
  reason: TriggerReasonSchema,
  persistenceMs: finite.min(0),
  baselineReady: z.boolean(),
  baselineSampleCount: z.number().int().min(0),
  deltas: z.object({
    smileDelta: finite.min(-2).max(2),
    frownDelta: finite.min(-2).max(2),
    browFurrowDelta: finite.min(-2).max(2),
    browInnerUpDelta: finite.min(-2).max(2),
    squintDelta: finite.min(-2).max(2),
    jawOpenDelta: finite.min(-2).max(2),
    eyeClosureDelta: finite.min(-2).max(2),
    headPitchDroopDeg: finite.min(-90).max(90),
    gazeAwayRatio: finite.min(0).max(1),
  }),
  fatigue: z.object({
    perclos30s: finite.min(0).max(1),
    slowBlinkCount30s: z.number().int().min(0).max(200),
    meanBlinkDurationMs: finite.min(0).max(60_000),
    yawnCount60s: z.number().int().min(0).max(60),
    headDroopSustainedMs: finite.min(0),
  }),
  microExpressions: z
    .array(
      z.object({
        kind: MicroExpressionKindSchema,
        startedAtMs: finite.min(0),
        durationMs: finite.min(0).max(5_000),
        peakDelta: finite.min(0).max(2),
        afterAssistantTurnAtMs: finite.min(0).optional(),
      }),
    )
    .max(12),
  contradictions: z.array(ContradictionSchema).max(8),
  hypotheses: z
    .array(
      z.object({
        state: PerceivedStateSchema,
        score: finite.min(0).max(1),
        evidence: z.array(z.string().max(160)).max(5),
      }),
    )
    .max(5),
  uncertainty: finite.min(0).max(1),
  acousticSummary: z.object({
    speechMaskedRatio: finite.min(0).max(1),
    longPauseMs: finite.min(0),
    pitchFlatness: finite.min(0).max(1),
    sniffleSobBurstCount: z.number().int().min(0).max(500),
  }),
  recentDialogue: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        text: z.string().max(500),
        atMs: finite.min(0),
      }),
    )
    .max(6),
  acuteDistressStage1: z.boolean(),
  observableCues: z.array(z.string().max(180)).max(6),
});

export function parseAffectTriggerSnapshot(
  input: unknown,
): { ok: true; snapshot: AffectTriggerSnapshot } | { ok: false; reason: string } {
  const parsed = AffectTriggerSnapshotSchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: "Invalid affect trigger payload" };
  return { ok: true, snapshot: parsed.data };
}

const OwnerGateStatusSchema = z.enum([
  "disabled",
  "unenrolled",
  "matched",
  "non_owner",
  "no_face",
  "occluded",
]);

export const AffectSessionStatusSchema = z.object({
  active: z.boolean(),
  baselineReady: z.boolean(),
  baselineSampleCount: z.number().int().min(0).optional(),
  ownerGateStatus: OwnerGateStatusSchema.optional(),
});

export type AffectSessionStatusInput = z.infer<typeof AffectSessionStatusSchema>;

export function parseAffectSessionStatus(
  input: unknown,
): { ok: true; status: AffectSessionStatusInput } | { ok: false; reason: string } {
  const parsed = AffectSessionStatusSchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: "Invalid affect status payload" };
  return { ok: true, status: parsed.data };
}

export interface CameraAffectSessionsOptions {
  /** Factory for the Layer 4 judge (defaults to `createDecisionsAffectJudge` in image mode). */
  createJudge: () => AffectJudge;
  /** Reads up to 2 recent in-memory 640 px frames for the active camera session. */
  recentFrames: (sessionId: string) => readonly CameraFrame[];
  /** Reads up to 6 recent finished voice dialogue turns for contradiction context. */
  recentDialogue?: (sessionId: string) => readonly DialogueTurn[];
  /** Returns true when the voice session is in standby (suppresses proactive cues). */
  isStandby?: (sessionId: string) => boolean;
  /** Returns true when Analysis Mode is active (keeps evaluating into RAM trace, suppresses Live cues). */
  isAnalysisMode?: (sessionId: string) => boolean;
  /** Returns the voice locale for this session's standing instruction and affect cues. */
  personaLanguage?: (sessionId: string) => VoiceLocale;
  /** Strictly RAM-only trace ring for Analysis Mode `inspect_affect_history`. Never persisted. */
  affectTrace?: Pick<AffectTraceRing, "record" | "clearSession" | "clearAll">;
  /** Strictly RAM-only spatial trace ring for Analysis Mode `inspect_spatial_history`. */
  spatialTrace?: Pick<SpatialTraceRing, "record">;
  /** Reads the active camera session's latest mobile device pose for rear-camera/shake gating. */
  latestPose?: (sessionId: string) => FramePose | undefined;
  /** Optional owner gate status label for live inspection. */
  ownerGateStatus?: (sessionId: string) => string | undefined;
  /** Delivers the chosen tier (`enabled`, `attune`, `soft_inquire`, `direct_inquire`) to the voice gateway. */
  noteAffect: (sessionId: string, note: CameraAffectVoiceNote) => boolean;
  /** Clears buffered gateway affect cues when affect stops for one session or globally. */
  onCleared?: (sessionId?: string) => void;
  /** Strictly non-content diagnostic sink (tier, suppressedReason, latencyMs, costUsd only). */
  onDiagnostic?: (sessionId: string, event: AffectDiagnosticEvent) => void;
}

interface SessionPolicy {
  cameraId: string;
  policy: AffectPolicyController;
  inFlight: boolean;
  active: boolean;
  baselineReady: boolean;
  ownerGateStatus?: OwnerGateStatus;
}

export interface CameraAffectHandleOutcome {
  accepted: boolean;
  effectiveAction?: "remain_silent" | "attune" | "soft_inquire" | "direct_inquire";
  suppressedReason?: string;
}

/**
 * Coordinates opt-in affect evaluation across active camera sessions.
 * Keeps at most one evaluation in flight per session and clears all state when the camera stops.
 */
export class CameraAffectSessions {
  readonly #options: CameraAffectSessionsOptions;
  readonly #sessions = new Map<string, SessionPolicy>();

  constructor(options: CameraAffectSessionsOptions) {
    this.#options = options;
  }

  #getOrCreateEntry(sessionId: string, cameraId: string): SessionPolicy {
    let entry = this.#sessions.get(sessionId);
    if (entry && entry.cameraId !== cameraId) {
      entry.policy.reset();
      entry = undefined;
    }
    if (!entry) {
      const judge = this.#options.createJudge();
      const policy = createAffectPolicyController({
        judge,
        onDiagnostic: (event) => this.#options.onDiagnostic?.(sessionId, event),
      });
      entry = { cameraId, policy, inFlight: false, active: false, baselineReady: false };
      this.#sessions.set(sessionId, entry);
    }
    return entry;
  }

  noteStatus(
    sessionId: string,
    cameraId: string,
    status: AffectSessionStatusInput,
  ): { accepted: boolean } {
    const entry = this.#getOrCreateEntry(sessionId, cameraId);
    entry.active = status.active;
    entry.baselineReady = status.active && status.baselineReady;
    if (status.ownerGateStatus !== undefined) entry.ownerGateStatus = status.ownerGateStatus;
    return { accepted: true };
  }

  async handleTrigger(
    sessionId: string,
    cameraId: string,
    snapshot: AffectTriggerSnapshot,
  ): Promise<CameraAffectHandleOutcome> {
    const entry = this.#getOrCreateEntry(sessionId, cameraId);

    if (entry.inFlight) return { accepted: false };
    entry.inFlight = true;
    try {
      const analysisMode = this.#options.isAnalysisMode?.(sessionId) ?? false;
      const devicePose = this.#options.latestPose?.(sessionId);
      const gated = gateAffectTriggerForDevicePose(snapshot, devicePose);
      if (gated.gate.allowInference) {
        entry.active = true;
        entry.baselineReady = snapshot.baselineReady;
      } else if (gated.suppressedReason === "rear_camera") {
        entry.active = false;
        entry.baselineReady = false;
      }
      if (devicePose) {
        const poseSummary = summarizeFramePose(devicePose, !gated.gate.shakeHold);
        this.#options.spatialTrace?.record(sessionId, {
          kind: "affect_pose_gate",
          ...(poseSummary ? { pose: poseSummary } : {}),
          affectGate: {
            allowInference: gated.gate.allowInference,
            ...(gated.gate.pauseReason ? { pauseReason: gated.gate.pauseReason } : {}),
            shakeHold: gated.gate.shakeHold,
            deltaWeight: gated.gate.deltaWeight,
            ...(gated.suppressedReason ? { suppressedReason: gated.suppressedReason } : {}),
          },
        });
      }

      if (!gated.allow) {
        const ownerGateStatus =
          gated.suppressedReason === "rear_camera"
            ? "disabled"
            : (this.#options.ownerGateStatus?.(sessionId) ?? entry.ownerGateStatus ?? "owner");
        this.#options.affectTrace?.record(sessionId, {
          triggerReason: snapshot.reason,
          baselineReady: snapshot.baselineReady,
          baselineSamples: snapshot.baselineSampleCount,
          smoothedDeltas: { ...snapshot.deltas },
          fatigue: {
            perclos30s: snapshot.fatigue.perclos30s,
            blinkCount: snapshot.fatigue.slowBlinkCount30s,
            yawnCount: snapshot.fatigue.yawnCount60s,
            meanBlinkDurationMs: snapshot.fatigue.meanBlinkDurationMs,
            headDroopSustainedMs: snapshot.fatigue.headDroopSustainedMs,
          },
          contradictions: [...snapshot.contradictions],
          effectiveAction: "remain_silent",
          suppressedReason: gated.suppressedReason ?? null,
          cueText: null,
          ownerGateStatus,
          analysisSuppressed: analysisMode,
        });
        this.#options.onDiagnostic?.(sessionId, {
          kind: "affect.suppressed",
          atMs: snapshot.atMs,
          reason: snapshot.reason,
          effectiveTier: "remain_silent",
          ownerGateStatus: gated.suppressedReason === "rear_camera" ? "disabled" : undefined,
        });
        return {
          accepted: true,
          effectiveAction: "remain_silent",
          ...(gated.suppressedReason ? { suppressedReason: gated.suppressedReason } : {}),
        };
      }

      const locale = this.#options.personaLanguage?.(sessionId);
      if (!analysisMode) {
        this.#options.noteAffect(sessionId, {
          kind: "enabled",
          instruction: affectStandingInstruction(locale),
        });
      }

      const activeSnapshot = gated.snapshot;
      const dialogue =
        activeSnapshot.recentDialogue.length > 0
          ? activeSnapshot.recentDialogue
          : (this.#options.recentDialogue?.(sessionId) ?? []).slice(-6);
      const enriched: AffectTriggerSnapshot =
        dialogue === activeSnapshot.recentDialogue
          ? activeSnapshot
          : { ...activeSnapshot, recentDialogue: dialogue };

      const frames = this.#options
        .recentFrames(sessionId)
        .filter((frame) => frame.pose?.facing !== "environment");
      const standby = this.#options.isStandby?.(sessionId) ?? false;

      const result = await entry.policy.evaluate({
        snapshot: enriched,
        ...(frames.length > 0 ? { frames } : {}),
        standby,
        ...(locale ? { locale } : {}),
      });

      // Camera or session may have closed while the Decisions API request was in flight.
      if (this.#sessions.get(sessionId) !== entry) return { accepted: false };
      const analysisNow = analysisMode || (this.#options.isAnalysisMode?.(sessionId) ?? false);
      const ownerGateStatus =
        this.#options.ownerGateStatus?.(sessionId) ?? entry.ownerGateStatus ?? "owner";
      const baseTrace = {
        triggerReason: enriched.reason,
        baselineReady: enriched.baselineReady,
        baselineSamples: enriched.baselineSampleCount,
        smoothedDeltas: { ...enriched.deltas },
        fatigue: {
          perclos30s: enriched.fatigue.perclos30s,
          blinkCount: enriched.fatigue.slowBlinkCount30s,
          yawnCount: enriched.fatigue.yawnCount60s,
          meanBlinkDurationMs: enriched.fatigue.meanBlinkDurationMs,
          headDroopSustainedMs: enriched.fatigue.headDroopSustainedMs,
        },
        contradictions: [...enriched.contradictions],
        ownerGateStatus,
      };
      if (!result.ok) {
        this.#options.affectTrace?.record(sessionId, {
          ...baseTrace,
          effectiveAction: "remain_silent",
          suppressedReason: result.reason,
          cueText: null,
          analysisSuppressed: analysisNow,
        });
        return { accepted: true };
      }

      const { decision } = result;
      const effectiveAction = analysisNow ? "remain_silent" : decision.effectiveAction;
      const suppressedReason =
        analysisNow && decision.effectiveAction !== "remain_silent"
          ? "analysis_mode"
          : (decision.suppressedReason ?? null);
      this.#options.affectTrace?.record(sessionId, {
        ...baseTrace,
        perceivedState: { ...decision.stateProbabilities },
        topState: decision.perceivedState,
        socialAction: decision.socialAction,
        effectiveAction,
        suppressedReason,
        cueText: decision.cueText ?? null,
        analysisSuppressed: analysisNow,
      });

      if (!analysisNow && decision.effectiveAction !== "remain_silent" && decision.cueText) {
        if (decision.effectiveAction === "attune") {
          this.#options.noteAffect(sessionId, { kind: "attune", text: decision.cueText });
        } else if (decision.effectiveAction === "soft_inquire") {
          this.#options.noteAffect(sessionId, { kind: "soft_inquire", text: decision.cueText });
        } else if (
          decision.effectiveAction === "direct_inquire" &&
          decision.directInquireVerified
        ) {
          this.#options.noteAffect(sessionId, { kind: "direct_inquire", text: decision.cueText });
        }
      }

      return {
        accepted: true,
        effectiveAction,
        ...(suppressedReason ? { suppressedReason } : {}),
      };
    } finally {
      entry.inFlight = false;
    }
  }

  sessionStatus(sessionId: string): {
    active: boolean;
    baselineReady: boolean;
    ownerGateStatus?: OwnerGateStatus;
  } {
    const entry = this.#sessions.get(sessionId);
    return {
      active: entry?.active ?? false,
      baselineReady: entry?.baselineReady ?? false,
      ...(entry?.ownerGateStatus ? { ownerGateStatus: entry.ownerGateStatus } : {}),
    };
  }

  closeSession(sessionId: string): void {
    this.#options.affectTrace?.clearSession(sessionId);
    this.#options.onCleared?.(sessionId);
    const entry = this.#sessions.get(sessionId);
    if (!entry) return;
    entry.policy.reset();
    this.#sessions.delete(sessionId);
  }

  closeAll(): void {
    this.#options.affectTrace?.clearAll();
    this.#options.onCleared?.();
    for (const entry of this.#sessions.values()) entry.policy.reset();
    this.#sessions.clear();
  }
}

/** Production factory backed by the Decisions API (`gpt-6-luna`, image mode with 1-2 640 px frames). */
export function createOpenAiAffectJudgeFactory(apiKey: string): () => AffectJudge {
  return () =>
    createDecisionsAffectJudge({
      mode: "decisions-image",
      apiKey,
      detail: "low",
      timeoutMs: 6_000,
    });
}
