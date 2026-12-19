import type { TurnAnswer, TurnIntentRequest } from "./intent.ts";
import type { FunctionCall, VisualQuestion } from "./index.ts";

export type CausalDecision = {
  kind: "intent" | "register" | "background" | "voice_trigger" | "route";
  choice: string;
  outcome: string;
  confidence?: number;
  threshold?: number | null;
  thresholdLabel?: string | null;
  durationMs?: number;
  alternatives?: { choice: string; probability: number }[];
  configSnapshot?: Record<string, unknown>;
};

export type CausalEvent =
  | { type: "decision"; decision: CausalDecision }
  | { type: "request"; request: FunctionCall | VisualQuestion }
  | { type: "delivery"; spokenResponse: string }
  | { type: "status"; status: "completed" | "interrupted" | "superseded" | "failed" | "swapped" };

export type CausalSink = (event: CausalEvent) => void;
export type CausalObserver = (start: {
  sessionId: string;
  startedAtMs: number;
  heardTranscript: string;
  replyId?: number;
}) => CausalSink | undefined;

/** A passive observer must never veto, delay or retry a voice operation. */
export function observeTurn(
  observer: CausalObserver,
  start: Parameters<CausalObserver>[0],
): CausalSink | undefined {
  try {
    const sink = observer(start);
    if (sink)
      return (event) => {
        try {
          sink(event);
        } catch {
          /* diagnostics only */
        }
      };
  } catch {
    /* diagnostics only */
  }
  return undefined;
}

export function alternatives(answer?: TurnAnswer) {
  return Object.entries(answer?.probabilities ?? {})
    .map(([choice, probability]) => ({ choice, probability }))
    .toSorted((a, b) => b.probability - a.probability);
}

// Only known owner personas can be replayed. Never retain a free-form display name.
export const replayAssistantNames = ["Kate", "Marta", "Overseer"] as const;

// Keep classifier settings, never a second copy of the conversation or task instructions.
export function intentSnapshot(input: TurnIntentRequest) {
  return {
    allowVisual: !!input.allowVisual,
    allowHangup: !!input.allowHangup,
    cameraOn: !!input.cameraOn,
    screenOffered: !!input.screenOffered,
    desktopMode: input.desktopMode ?? null,
    ...(input.desktopMode && replayAssistantNames.some((name) => name === input.assistantName)
      ? { assistantName: input.assistantName }
      : {}),
    desktopActive: !!input.desktopActive,
    desktopHeld: !!input.desktopHeld,
    desktopReference: !!input.desktopReference,
    desktopFileVerified: !!input.desktopFileVerified,
    hasActiveTask: input.activeTask !== undefined,
    waitingTaskState: input.waitingTask?.state ?? null,
    ownerBriefingCovers: input.ownerBriefingCovers ?? [],
  };
}
