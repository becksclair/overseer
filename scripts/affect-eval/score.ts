import {
  addUsage,
  NO_USAGE,
  PERCEIVED_STATES,
  SOCIAL_ACTIONS,
  type PerceivedState,
  type SceneMs,
  type SocialAction,
} from "../../packages/camera-affect/src/index.ts";
import { percentileNearestRank } from "../camera-eval/report.ts";
import {
  AFFECT_SEQUENCE_CATEGORIES,
  allowedActionsForWindow,
  type AffectSequenceCategory,
  type OwnerSegment,
  type ReplayDecisionRecord,
  type ReplayTrace,
  type ReplayWindow,
} from "./replay.ts";

export interface CategoryScore {
  correct: number;
  total: number;
  accuracy: number | null;
}

export interface OnsetLatencyScore {
  /** Windows whose ground truth expects a non-silent response. */
  total: number;
  matched: number;
  recall: number | null;
  medianMs: number | null;
  p90Ms: number | null;
  meanMs: number | null;
}

export interface ReplayScore {
  durationMs: SceneMs;
  sequenceCount: number;
  triggerCount: number;
  decisionCount: number;
  failedDecisionCount: number;
  categoryAccuracy: Record<AffectSequenceCategory, CategoryScore>;
  overallAccuracy: CategoryScore;
  hardNegativeWindows: number;
  hardNegativeFalseTriggers: number;
  hardNegativeFalseTriggerRate: number | null;
  falseDirectInquireCount: number;
  directInquireCount: number;
  stateBrierScore: number | null;
  actionBrierScore: number | null;
  stateBrierSamples: number;
  actionBrierSamples: number;
  onsetLatency: OnsetLatencyScore;
  costPerMinuteUsd: number | null;
  totalCostUsd: number | null;
  triggerRatePerMinute: number | null;
  ownerGateLeakageCount: number;
  actionCounts: Record<SocialAction, number>;
  stateCounts: Record<PerceivedState, number>;
}

export interface ScoreReplayInput {
  windows: readonly ReplayWindow[];
  ownerSegments?: readonly OwnerSegment[];
  durationMs?: SceneMs;
}

export interface ScoredReplayRun {
  trace: ReplayTrace;
  groundTruth: ScoreReplayInput;
}

/** Multi-class (or soft-label) Brier score: `sum_k (p_k - y_k)^2`. Lower is better. */
export function brierScore<K extends string>(
  probabilities: Readonly<Partial<Record<K, number>>>,
  target: Readonly<Partial<Record<K, number>>>,
  labels: readonly K[],
): number {
  let total = 0;
  for (const label of labels) {
    const rawP = probabilities[label];
    const rawY = target[label];
    const p = typeof rawP === "number" && Number.isFinite(rawP) ? rawP : 0;
    const y = typeof rawY === "number" && Number.isFinite(rawY) ? rawY : 0;
    const diff = p - y;
    total += diff * diff;
  }
  return total;
}

function emptyCategoryScores(): Record<AffectSequenceCategory, CategoryScore> {
  const scores = {} as Record<AffectSequenceCategory, CategoryScore>;
  for (const category of AFFECT_SEQUENCE_CATEGORIES) {
    scores[category] = { correct: 0, total: 0, accuracy: null };
  }
  return scores;
}

function withAccuracy(score: CategoryScore): CategoryScore {
  return {
    ...score,
    accuracy: score.total === 0 ? null : score.correct / score.total,
  };
}

function windowAt(windows: readonly ReplayWindow[], atMs: SceneMs): ReplayWindow | undefined {
  let match: ReplayWindow | undefined;
  for (const window of windows) {
    if (window.fromMs <= atMs && atMs < window.toMs) match = window;
  }
  return match;
}

function inAnyRange(ranges: readonly { fromMs: SceneMs; toMs: SceneMs }[], atMs: SceneMs): boolean {
  return ranges.some((range) => range.fromMs <= atMs && atMs < range.toMs);
}

function nonOwnerRanges(
  windows: readonly ReplayWindow[],
  ownerSegments: readonly OwnerSegment[],
): Array<{ fromMs: SceneMs; toMs: SceneMs }> {
  const ranges: Array<{ fromMs: SceneMs; toMs: SceneMs }> = [];
  for (const segment of ownerSegments) {
    if (segment.ownerExpected === false || segment.status === "non_owner") {
      ranges.push({ fromMs: segment.fromMs, toMs: segment.toMs });
    }
  }
  for (const window of windows) {
    if (window.ownerExpected === false || window.category === "owner_gate_negative") {
      ranges.push({ fromMs: window.fromMs, toMs: window.toMs });
    }
  }
  return ranges.filter((range) => range.toMs > range.fromMs);
}

function actionTargetForWindow(window: ReplayWindow): Partial<Record<SocialAction, number>> {
  if (window.expectedAction !== undefined) return { [window.expectedAction]: 1 };
  const unique = [...new Set(allowedActionsForWindow(window))];
  if (unique.length === 0) return { remain_silent: 1 };
  const share = 1 / unique.length;
  const target: Partial<Record<SocialAction, number>> = {};
  for (const action of unique) target[action] = share;
  return target;
}

function allowsSilentWindow(window: ReplayWindow): boolean {
  const actions = allowedActionsForWindow(window);
  if (actions.length === 0) return false;
  if (actions.every((action) => action === "remain_silent")) return true;
  return actions.includes("remain_silent") && window.expectedAction === "remain_silent";
}

function expectsNonSilentOnset(window: ReplayWindow): boolean {
  if (window.cooldownExpected === true || isHardNegativeWindow(window)) return false;
  if (window.expectedAction === "remain_silent") return false;
  return allowedActionsForWindow(window).some((action) => action !== "remain_silent");
}

function isHardNegativeWindow(window: ReplayWindow): boolean {
  return window.isHardNegative === true || window.category === "hard_negative";
}

function windowDecisions(
  decisions: readonly ReplayDecisionRecord[],
  window: ReplayWindow,
): ReplayDecisionRecord[] {
  return decisions.filter(
    (record) => record.triggerAtMs >= window.fromMs && record.triggerAtMs < window.toMs,
  );
}

function decisionMatchesAction(action: SocialAction, window: ReplayWindow): boolean {
  if (action === "remain_silent") return false;
  if (!allowedActionsForWindow(window).includes(action)) return false;
  if (window.expectedAction !== undefined && action !== window.expectedAction) return false;
  return true;
}

/** Score one replayed sequence against its ground-truth windows. */
export function scoreReplay(trace: ReplayTrace, groundTruth: ScoreReplayInput): ReplayScore {
  return scoreReplayBatch([{ trace, groundTruth }]);
}

/**
 * Score one or more replayed sequences as one aggregate.
 *
 * Window accuracy is evaluated per window: a silent-only window is correct when no decision fires;
 * otherwise the latest decision in the window must name the ground-truth state and every effective
 * action produced in the window must be allowed.
 */
export function scoreReplayBatch(runs: readonly ScoredReplayRun[]): ReplayScore {
  const categoryAccuracy = emptyCategoryScores();
  const overall: CategoryScore = { correct: 0, total: 0, accuracy: null };
  let hardNegativeWindows = 0;
  let hardNegativeFalseTriggers = 0;
  let falseDirectInquireCount = 0;
  let directInquireCount = 0;
  let stateBrierSum = 0;
  let stateBrierSamples = 0;
  let actionBrierSum = 0;
  let actionBrierSamples = 0;
  let onsetTotal = 0;
  let onsetMatched = 0;
  const onsetLatencies: number[] = [];
  let totalDurationMs = 0;
  let totalUsage = { ...NO_USAGE };
  let triggerCount = 0;
  let decisionCount = 0;
  let failedDecisionCount = 0;
  let ownerGateLeakageCount = 0;
  const actionCounts = Object.fromEntries(SOCIAL_ACTIONS.map((action) => [action, 0])) as Record<
    SocialAction,
    number
  >;
  const stateCounts = Object.fromEntries(PERCEIVED_STATES.map((state) => [state, 0])) as Record<
    PerceivedState,
    number
  >;

  for (const run of runs) {
    const { trace } = run;
    const windows = run.groundTruth.windows.toSorted((a, b) => a.fromMs - b.fromMs);
    const leakageRanges = nonOwnerRanges(windows, run.groundTruth.ownerSegments ?? []);
    totalDurationMs += trace.durationMs;
    totalUsage = addUsage(totalUsage, trace.usage);
    triggerCount += trace.triggers.length;

    for (const record of trace.decisions) {
      if (!record.result.ok || !record.decision) {
        failedDecisionCount += 1;
        continue;
      }
      decisionCount += 1;
      const decision = record.decision;
      stateCounts[decision.perceivedState] = (stateCounts[decision.perceivedState] ?? 0) + 1;
      actionCounts[decision.effectiveAction] = (actionCounts[decision.effectiveAction] ?? 0) + 1;

      const activeWindow = windowAt(windows, record.triggerAtMs);
      if (decision.effectiveAction === "direct_inquire") {
        directInquireCount += 1;
        if (
          !decision.directInquireVerified ||
          !activeWindow ||
          !allowedActionsForWindow(activeWindow).includes("direct_inquire")
        ) {
          falseDirectInquireCount += 1;
        }
      }

      if (activeWindow) {
        stateBrierSum += brierScore(
          decision.stateProbabilities,
          { [activeWindow.perceivedState]: 1 },
          PERCEIVED_STATES,
        );
        stateBrierSamples += 1;
        actionBrierSum += brierScore(
          decision.actionProbabilities,
          actionTargetForWindow(activeWindow),
          SOCIAL_ACTIONS,
        );
        actionBrierSamples += 1;
      }

      if (decision.effectiveAction !== "remain_silent") {
        const effectiveAtMs = record.effectiveAtMs ?? record.triggerAtMs + decision.latencyMs;
        if (
          inAnyRange(leakageRanges, record.triggerAtMs) ||
          inAnyRange(leakageRanges, effectiveAtMs)
        ) {
          ownerGateLeakageCount += 1;
        }
      }
    }

    for (const window of windows) {
      const bucket = categoryAccuracy[window.category];
      bucket.total += 1;
      overall.total += 1;

      const inWindow = windowDecisions(trace.decisions, window);
      const successful = inWindow.filter((record) => record.result.ok && record.decision);
      let correct = false;
      if (successful.length === 0) {
        correct = inWindow.length === 0 && allowsSilentWindow(window);
      } else {
        const allowed = allowedActionsForWindow(window);
        const last = successful[successful.length - 1]!;
        const acceptable = window.acceptableStates ?? [window.perceivedState];
        const stateOk = acceptable.includes(last.decision!.perceivedState);
        const nonSilent = successful.filter(
          (record) => record.decision!.effectiveAction !== "remain_silent",
        );
        const noForbiddenNonSilent = nonSilent.every((record) =>
          allowed.includes(record.decision!.effectiveAction),
        );
        const hasAllowedAction = allowsSilentWindow(window)
          ? nonSilent.every((record) => allowed.includes(record.decision!.effectiveAction))
          : nonSilent.some((record) => allowed.includes(record.decision!.effectiveAction));
        const silentSatisfied = allowsSilentWindow(window) && nonSilent.length === 0;
        correct = (stateOk && noForbiddenNonSilent && hasAllowedAction) || silentSatisfied;
      }
      if (correct) {
        bucket.correct += 1;
        overall.correct += 1;
      }

      if (isHardNegativeWindow(window)) {
        hardNegativeWindows += 1;
        const falseTriggered = successful.some(
          (record) => record.decision!.effectiveAction !== "remain_silent",
        );
        if (falseTriggered) hardNegativeFalseTriggers += 1;
      }

      if (expectsNonSilentOnset(window)) {
        onsetTotal += 1;
        const matching = trace.effectiveActions
          .filter((entry) => {
            if (!decisionMatchesAction(entry.action, window)) return false;
            if (entry.triggerAtMs < window.fromMs || entry.triggerAtMs >= window.toMs) return false;
            if (entry.effectiveAtMs < window.fromMs || entry.effectiveAtMs >= window.toMs)
              return false;
            return true;
          })
          .toSorted((a, b) => a.effectiveAtMs - b.effectiveAtMs)[0];
        if (matching) {
          onsetMatched += 1;
          onsetLatencies.push(matching.effectiveAtMs - window.fromMs);
        }
      }
    }
  }

  for (const category of AFFECT_SEQUENCE_CATEGORIES) {
    categoryAccuracy[category] = withAccuracy(categoryAccuracy[category]);
  }
  const overallAccuracy = withAccuracy(overall);
  const totalCostUsd = totalUsage.costUsd;
  const minutes = totalDurationMs / 60_000;
  const onsetSorted = onsetLatencies.toSorted((a, b) => a - b);
  const onsetLatency: OnsetLatencyScore = {
    total: onsetTotal,
    matched: onsetMatched,
    recall: onsetTotal === 0 ? null : onsetMatched / onsetTotal,
    medianMs: percentileNearestRank(onsetSorted, 50),
    p90Ms: percentileNearestRank(onsetSorted, 90),
    meanMs:
      onsetSorted.length === 0
        ? null
        : onsetSorted.reduce((sum, value) => sum + value, 0) / onsetSorted.length,
  };

  return {
    durationMs: totalDurationMs,
    sequenceCount: runs.length,
    triggerCount,
    decisionCount,
    failedDecisionCount,
    categoryAccuracy,
    overallAccuracy,
    hardNegativeWindows,
    hardNegativeFalseTriggers,
    hardNegativeFalseTriggerRate:
      hardNegativeWindows === 0 ? null : hardNegativeFalseTriggers / hardNegativeWindows,
    falseDirectInquireCount,
    directInquireCount,
    stateBrierScore: stateBrierSamples === 0 ? null : stateBrierSum / stateBrierSamples,
    actionBrierScore: actionBrierSamples === 0 ? null : actionBrierSum / actionBrierSamples,
    stateBrierSamples,
    actionBrierSamples,
    onsetLatency,
    costPerMinuteUsd: totalCostUsd === null || minutes <= 0 ? null : totalCostUsd / minutes,
    totalCostUsd,
    triggerRatePerMinute: minutes <= 0 ? null : triggerCount / minutes,
    ownerGateLeakageCount,
    actionCounts,
    stateCounts,
  };
}
