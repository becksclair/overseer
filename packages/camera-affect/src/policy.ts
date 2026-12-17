/**
 * Layer 4 runtime controller wrapping an `AffectJudge`:
 * - Per-tier cooldowns (`direct_inquire` 10 min, `soft_inquire` 90 s, `attune` 25 s)
 * - Hysteresis for `attune` tone guidance (immediate at high confidence, two agreeing
 *   moderate-confidence verdicts otherwise, deduplicating identical states)
 * - Standby suppression of all non-silent actions
 * - Strictly non-content diagnostics (no cues, blendshapes, frames, or perceived-state labels)
 */
import {
  AFFECT_DEFAULTS,
  type AffectDecision,
  type AffectDecisionInput,
  type AffectDecisionResult,
  type AffectDiagnosticEvent,
  type AffectJudge,
  type PerceivedState,
  type SuppressionReason,
} from "./contract.ts";

export interface AffectPolicyControllerOptions {
  judge: AffectJudge;
  directInquireCooldownMs?: number;
  softInquireCooldownMs?: number;
  attuneCooldownMs?: number;
  /** Confidence at or above which `attune` switches tone immediately. */
  highConfidence?: number;
  /** Confidence required for a verdict to count toward two consecutive agreeing `attune` verdicts. */
  moderateConfidence?: number;
  onDiagnostic?: (event: AffectDiagnosticEvent) => void;
}

export interface AffectPolicyController {
  evaluate(input: AffectDecisionInput): Promise<AffectDecisionResult>;
  reset(): void;
}

function suppress(decision: AffectDecision, reason: SuppressionReason): AffectDecision {
  return {
    ...decision,
    effectiveAction: "remain_silent",
    directInquireVerified: false,
    suppressedReason: reason,
    cueText: undefined,
  };
}

function inCooldown(lastAtMs: number | undefined, cooldownMs: number, atMs: number): boolean {
  return lastAtMs !== undefined && atMs - lastAtMs < cooldownMs;
}

/**
 * Wraps an `AffectJudge` with stateful cooldown, hysteresis, standby suppression, and
 * non-content diagnostics. Scene-clock timestamps drive all timing so replays are deterministic.
 */
export function createAffectPolicyController(
  options: AffectPolicyControllerOptions,
): AffectPolicyController {
  const { judge } = options;
  const directInquireCooldownMs =
    options.directInquireCooldownMs ?? AFFECT_DEFAULTS.directInquireCooldownMs;
  const softInquireCooldownMs =
    options.softInquireCooldownMs ?? AFFECT_DEFAULTS.softInquireCooldownMs;
  const attuneCooldownMs = options.attuneCooldownMs ?? AFFECT_DEFAULTS.attuneCooldownMs;
  const highConfidence = options.highConfidence ?? 0.68;
  const moderateConfidence = options.moderateConfidence ?? 0.55;

  let lastDirectAtMs: number | undefined;
  let lastSoftAtMs: number | undefined;
  let lastAttuneAtMs: number | undefined;
  let currentAttuneState: PerceivedState | undefined;
  let lastModerateAttuneState: PerceivedState | undefined;

  const emit = (event: AffectDiagnosticEvent) => {
    options.onDiagnostic?.(event);
  };

  return {
    async evaluate(input: AffectDecisionInput): Promise<AffectDecisionResult> {
      const { snapshot } = input;
      const result = await judge.judge(input);
      if (!result.ok) {
        emit({
          kind: "affect.decision",
          atMs: snapshot.atMs,
          reason: snapshot.reason,
          mode: judge.mode,
          latencyMs: result.latencyMs,
        });
        return result;
      }

      const original = result.decision;
      const atMs = original.atMs;
      let decision: AffectDecision = original;

      const proposed = original.effectiveAction;

      if (input.standby && proposed !== "remain_silent") {
        decision = suppress(original, "standby");
      } else if (proposed === "remain_silent") {
        lastModerateAttuneState = undefined;
        if (snapshot.reason === "recovery_to_baseline") currentAttuneState = undefined;
        decision = { ...original, directInquireVerified: false };
      } else if (proposed === "direct_inquire") {
        lastModerateAttuneState = undefined;
        if (inCooldown(lastDirectAtMs, directInquireCooldownMs, atMs)) {
          decision = suppress(original, "cooldown");
        } else {
          lastDirectAtMs = atMs;
          decision = {
            ...original,
            effectiveAction: "direct_inquire",
            suppressedReason: undefined,
          };
        }
      } else if (proposed === "soft_inquire") {
        lastModerateAttuneState = undefined;
        if (inCooldown(lastSoftAtMs, softInquireCooldownMs, atMs)) {
          decision = suppress(original, "cooldown");
        } else {
          lastSoftAtMs = atMs;
          decision = {
            ...original,
            effectiveAction: "soft_inquire",
            directInquireVerified: false,
            ...(original.suppressedReason ? { suppressedReason: original.suppressedReason } : {}),
          };
        }
      } else {
        // proposed === "attune"
        const confidence = original.stateConfidence;
        const moderate = confidence >= moderateConfidence;
        const agrees = moderate && lastModerateAttuneState === original.perceivedState;
        lastModerateAttuneState = moderate ? original.perceivedState : undefined;
        const high = confidence >= highConfidence;
        const duplicate = currentAttuneState === original.perceivedState;

        if (duplicate) {
          decision = suppress(original, "hysteresis");
        } else if (!(high || agrees)) {
          decision = suppress(original, "hysteresis");
        } else if (inCooldown(lastAttuneAtMs, attuneCooldownMs, atMs)) {
          decision = suppress(original, "cooldown");
        } else {
          lastAttuneAtMs = atMs;
          currentAttuneState = original.perceivedState;
          decision = {
            ...original,
            effectiveAction: "attune",
            directInquireVerified: false,
            suppressedReason: undefined,
          };
        }
      }

      emit({
        kind:
          decision.suppressedReason && decision.effectiveAction === "remain_silent"
            ? "affect.suppressed"
            : "affect.decision",
        atMs,
        reason: snapshot.reason,
        mode: decision.mode,
        tier: original.socialAction,
        effectiveTier: decision.effectiveAction,
        ...(decision.suppressedReason ? { suppressedReason: decision.suppressedReason } : {}),
        latencyMs: decision.latencyMs,
        costUsd: decision.usage.costUsd,
      });

      return { ok: true, decision };
    },

    reset() {
      lastDirectAtMs = undefined;
      lastSoftAtMs = undefined;
      lastAttuneAtMs = undefined;
      currentAttuneState = undefined;
      lastModerateAttuneState = undefined;
    },
  };
}
