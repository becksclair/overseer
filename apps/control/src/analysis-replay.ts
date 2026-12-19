import { replayAssistantNames, type TurnClassifier } from "@overseer/provider-openai";
import { z } from "zod";
import type { AnalysisTurnLedger } from "./analysis-turn-ledger.ts";

// Companion session IDs can be 512 characters before the ledger adds turn and evidence sequences.
const id = z.string().min(1).max(576);
const unit = z.number().min(0).max(1);
const policy = z.strictObject({
  kind: z.literal("simulate_policy"),
  decisionId: id,
  threshold: unit,
});
const wording = z.strictObject({
  kind: z.literal("replay_decision"),
  decisionId: id,
  wording: z.string().trim().min(1).max(2000),
});
const actionSchema = z.discriminatedUnion("kind", [policy, wording]);
export type AnalysisReplayAction = z.infer<typeof actionSchema>;

export const simulationTools = [
  {
    name: "replay_decision",
    description:
      "Fresh intent estimate. Quote the alternative wording directly from the current question. Use inspect_turn's intent evidenceId as decisionId and its turnId (omit only for the selected turn). Never executes the request.",
    inputSchema: wording.omit({ kind: true }).extend({ turnId: id.optional() }),
    validateRawArguments: true,
  },
  {
    name: "simulate_policy",
    description:
      "Test a hypothetical minimum threshold (0–1) against the original observed intent choice's score, never a replay. Use its evidenceId as decisionId and turnId (omit only for the selected turn). No policy changes.",
    inputSchema: policy.omit({ kind: true }).extend({ turnId: id.optional() }),
    validateRawArguments: true,
  },
] as const;

export type AnalysisSimulation = {
  simId: string;
  kind: AnalysisReplayAction["kind"];
  turnId: string;
  decisionId: string;
  originalChoice: string;
  simulatedChoice: string;
  provenance: "simulated";
  method: "recorded_score" | "alternative_wording";
  threshold?: number;
  gatePassed?: boolean;
  simulatedConfidence?: number;
  label: string;
  summary: string;
};
export type AnalysisReplayHooks = {
  /** Required for speech, omitted only for direct authenticated UI input. */
  callerQuestion?: string;
  selectedTurnId?: () => string | null | undefined;
  isCurrent?: () => boolean;
  publish?: (simulation: AnalysisSimulation) => void;
};
export type AnalysisReplay = (
  turnId: string | null | undefined,
  action: AnalysisReplayAction,
  signal?: AbortSignal,
) => Promise<{ ok: true; simulation: AnalysisSimulation } | { ok: false; reason: string }>;

// Allowlist the settings that influence the available choices. Never substitute live
// context, synthesize a task instruction, or send stored dialogue back to the judge.
export const replaySettings = z
  .object({
    hasActiveTask: z.literal(false),
    waitingTaskState: z.null(),
    allowVisual: z.boolean(),
    allowHangup: z.boolean(),
    cameraOn: z.boolean(),
    screenOffered: z.boolean(),
    desktopMode: z.enum(["on", "read"]).nullable(),
    assistantName: z.enum(replayAssistantNames).optional(),
    desktopActive: z.boolean(),
    desktopHeld: z.boolean(),
    desktopReference: z.boolean(),
    desktopFileVerified: z.boolean(),
    ownerBriefingCovers: z.array(
      z.enum(["episodes", "calendar", "reminders", "now_md", "t3_threads", "memory"]),
    ),
  })
  .refine((settings) => !settings.desktopMode || !!settings.assistantName);
const choice = z.string().regex(/^[a-z_]{1,48}$/u);
const unavailable = (reason: string) => ({ ok: false as const, reason });
const stale = unavailable("Analysis session, selection or decision is no longer current.");

const quoteTokens = (text: string) => [...text.matchAll(/[\p{L}\p{M}\p{N}\p{S}]+/gu)];

// Match whole, consecutive words despite ASR punctuation and casing. Send the caller's
// actual span, not model-provided text that could hide extra data in ignored characters.
function callerQuote(question: string, proposed: string) {
  const heard = question.normalize("NFC");
  const words = quoteTokens(heard);
  const wanted = quoteTokens(proposed.normalize("NFC")).map(([word]) => word.toLowerCase());
  if (!wanted.length) return;
  const first = words.findIndex((_, i) =>
    wanted.every((word, j) => words[i + j]?.[0].toLowerCase() === word),
  );
  if (first < 0) return;
  const last = words[first + wanted.length - 1]!;
  let start = words[first]!.index;
  let end = last.index + last[0].length;
  if (heard[start - 1] === "¿" || heard[start - 1] === "¡") start--;
  if (heard[end] === "?" || heard[end] === "!") end++;
  return wording.shape.wording.safeParse(heard.slice(start, end)).data;
}

/** Neither path has a dispatcher, tool binding, logger, or writable settings. */
export function createAnalysisReplay(
  deps: AnalysisReplayHooks & {
    sessionId: string;
    ledger: Pick<AnalysisTurnLedger, "replaySource" | "acceptsReplayWording">;
    classify?: TurnClassifier;
    isCurrent: () => boolean;
  },
): AnalysisReplay {
  return async (explicitTurnId, raw, signal) => {
    const parsed = actionSchema.safeParse(raw);
    if (!parsed.success) return unavailable("Invalid simulation arguments.");
    const action = parsed.data;
    const turnId = explicitTurnId ?? deps.selectedTurnId?.();
    if (!turnId || !id.safeParse(turnId).success)
      return unavailable("Select a recorded turn first.");
    const current = () =>
      !signal?.aborted &&
      deps.isCurrent() &&
      (explicitTurnId != null || deps.selectedTurnId?.() === turnId);
    if (!current()) return stale;
    const { decisionId } = action;
    const read = () => deps.ledger.replaySource(deps.sessionId, turnId, decisionId);
    const source = read();
    if (!source || !choice.safeParse(source.choice).success)
      return unavailable("No observed intent decision for that turn.");
    const { choice: originalChoice, threshold, outcome } = source;
    const confidence = unit.safeParse(source.confidence).data;
    const score = confidence === undefined ? "" : ` (${confidence})`;
    const verdict = choice.safeParse(outcome).success ? `; classifier outcome: ${outcome}` : "";
    const observed = `Observed choice: ${originalChoice}${score}${verdict}.`;
    const base = {
      simId: crypto.randomUUID(),
      kind: action.kind,
      turnId,
      decisionId,
      originalChoice,
      provenance: "simulated" as const,
    };
    let simulation: AnalysisSimulation;
    if (action.kind === "simulate_policy") {
      if (confidence === undefined)
        return unavailable("No valid observed confidence; cannot test a hypothetical gate.");
      const gatePassed = confidence >= action.threshold;
      const originalGate = unit.safeParse(threshold).success
        ? `Recorded threshold: ${threshold}.`
        : "No numeric threshold recorded.";
      simulation = {
        ...base,
        method: "recorded_score",
        threshold: action.threshold,
        gatePassed,
        simulatedChoice: gatePassed ? originalChoice : "withheld",
        label: "Hypothetical gate on recorded score",
        summary: `${observed} ${originalGate} Hypothetical minimum ${action.threshold}: ${gatePassed ? "passes" : "fails"}. No final route inferred or policy changed.`,
      };
    } else {
      if (!source.settings || !deps.classify)
        return unavailable("Classifier or safe idle-turn settings unavailable; no estimate made.");
      // A quote can omit the prefix that identifies a credential.
      if (
        deps.callerQuestion !== undefined &&
        !deps.ledger.acceptsReplayWording(deps.callerQuestion)
      )
        return unavailable("Use alternative wording without protected data.");
      const text =
        deps.callerQuestion === undefined
          ? action.wording
          : callerQuote(deps.callerQuestion, action.wording);
      if (!text) return unavailable("Quote the alternative wording from the current question.");
      if (!deps.ledger.acceptsReplayWording(text))
        return unavailable("Use alternative wording without protected data.");
      const {
        hasActiveTask: _active,
        waitingTaskState: _waiting,
        desktopMode,
        ...flags
      } = source.settings;
      let estimate: { choice: string; confidence: number } | undefined;
      try {
        await deps.classify({
          ...flags,
          ...(desktopMode && { desktopMode }),
          dialogue: [{ role: "user", text }],
          signal,
          onAnswer(answer) {
            if (answer) estimate = { choice: answer.choice, confidence: answer.confidence };
          },
        });
      } catch {
        // Provider failures may contain the entire request. Never return or log them.
        estimate = undefined;
      }
      if (!current()) return stale;
      const retained = read();
      if (
        retained?.token !== source.token ||
        retained.choice !== originalChoice ||
        retained.outcome !== outcome
      )
        return stale;
      if (
        !estimate ||
        !choice.safeParse(estimate.choice).success ||
        !unit.safeParse(estimate.confidence).success
      )
        return unavailable("No scored classifier estimate returned.");
      simulation = {
        ...base,
        method: "alternative_wording",
        simulatedChoice: estimate.choice,
        simulatedConfidence: estimate.confidence,
        label: "Fresh alternative wording estimate",
        summary: `${observed} Fresh estimate: ${estimate.choice} (${estimate.confidence}) using recorded settings and new words only, without prior conversation or private context. No action taken.`,
      };
    }
    deps.publish?.(simulation);
    return { ok: true, simulation };
  };
}
