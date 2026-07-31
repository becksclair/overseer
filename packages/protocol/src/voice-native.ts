import { z } from "zod";

/** Identity fence carried by every local voice-native draft/confirmation. */
export const voiceNativeFenceSchema = z
  .object({
    requestId: z.string().min(1),
    taskId: z.string().min(1),
    sessionId: z.string().min(1),
    connectionEpoch: z.number().int().positive(),
    providerGeneration: z.number().int().positive(),
    threadGeneration: z.number().int().positive(),
    contextEpoch: z.number().int().positive(),
    owner: z.enum(["desktop", "android"]),
  })
  .strict();
export type VoiceNativeFence = z.infer<typeof voiceNativeFenceSchema>;

export const voiceNativeKindSchema = z.enum(["question", "approval"]);
export type VoiceNativeKind = z.infer<typeof voiceNativeKindSchema>;

export const voiceNativeDraftSchema = z
  .object({
    kind: voiceNativeKindSchema,
    fence: voiceNativeFenceSchema,
    /** Provider-authored, non-authoritative content. It can never be a command. */
    draft: z.union([
      z
        .object({
          kind: z.literal("question"),
          answers: z.array(z.array(z.string().min(1)).min(1)).min(1),
        })
        .strict(),
      z
        .object({
          kind: z.literal("approval"),
          decision: z.enum(["approve", "deny"]),
          response: z.string().min(1).optional(),
        })
        .strict(),
    ]),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.draft.kind !== value.kind)
      ctx.addIssue({ code: "custom", message: "Draft kind does not match pending request" });
  });
export type VoiceNativeDraft = z.infer<typeof voiceNativeDraftSchema>;

export type VoiceNativeConfirmation =
  | { kind: "confirm_answer" }
  | { kind: "confirm_approval" }
  | { kind: "change_answer" }
  | { kind: "cancel" };

/** Literal confirmation grammar. Deliberately excludes generic yes/no. */
export function parseVoiceNativeConfirmation(input: string): VoiceNativeConfirmation | undefined {
  const normalized = input
    .trim()
    .toLocaleLowerCase()
    .replace(/[.!?]+$/u, "");
  switch (normalized) {
    case "confirm answer":
      return { kind: "confirm_answer" };
    case "confirm approval":
      return { kind: "confirm_approval" };
    case "change answer":
      return { kind: "change_answer" };
    case "cancel":
      return { kind: "cancel" };
    default:
      return undefined;
  }
}

export type VoiceNativeState = {
  pending?: VoiceNativeDraft;
  playbackEpoch?: number;
  speechEpoch?: number;
  armed: boolean;
};

export const emptyVoiceNativeState = (): VoiceNativeState => ({ armed: false });

function sameFence(a: VoiceNativeFence, b: VoiceNativeFence): boolean {
  return (Object.keys(a) as Array<keyof VoiceNativeFence>).every((key) => a[key] === b[key]);
}

/** Pure client reducer; stale, replaced, reset, reconnect, and cross-owner inputs fail closed. */
export function receiveVoiceNativePending(
  state: VoiceNativeState,
  draft: unknown,
): VoiceNativeState {
  const parsed = voiceNativeDraftSchema.parse(draft);
  return { pending: parsed, armed: false };
}

export function markVoiceNativePlaybackEnded(
  state: VoiceNativeState,
  epoch: number,
): VoiceNativeState {
  if (!Number.isInteger(epoch) || epoch < 1 || !state.pending) return { ...state, armed: false };
  return { ...state, playbackEpoch: epoch, armed: false };
}

export function markVoiceNativeSpeechEpoch(
  state: VoiceNativeState,
  epoch: number,
): VoiceNativeState {
  if (
    !Number.isInteger(epoch) ||
    epoch < 1 ||
    !state.pending ||
    state.playbackEpoch === undefined ||
    epoch <= state.playbackEpoch
  )
    return { ...state, speechEpoch: epoch, armed: false };
  return { ...state, speechEpoch: epoch, armed: true };
}

export function consumeVoiceNativeConfirmation(
  state: VoiceNativeState,
  fence: VoiceNativeFence,
  input: string,
): { state: VoiceNativeState; confirmation?: VoiceNativeConfirmation } {
  const confirmation = parseVoiceNativeConfirmation(input);
  if (!confirmation || !state.pending || !sameFence(state.pending.fence, fence) || !state.armed)
    return { state: { ...state, armed: false } };
  if (confirmation.kind === "confirm_answer" && state.pending.kind !== "question")
    return { state: { ...state, armed: false } };
  if (confirmation.kind === "confirm_approval" && state.pending.kind !== "approval")
    return { state: { ...state, armed: false } };
  return { state: { armed: false }, confirmation };
}

/** Convert an accepted local confirmation into an existing authoritative command payload. */
export function voiceNativeCommand(
  state: VoiceNativeState,
  confirmation: VoiceNativeConfirmation,
):
  | { type: "QuestionRespond"; payload: { questionId: string; answers: string[][] } }
  | {
      type: "ApprovalRespond";
      payload: { approvalId: string; decision: "approve" | "deny"; response?: string };
    }
  | { type: "TaskCancel"; payload: { reason: string } }
  | undefined {
  const pending = state.pending;
  if (!pending) return undefined;
  if (
    confirmation.kind === "confirm_answer" &&
    pending.kind === "question" &&
    pending.draft.kind === "question"
  )
    return {
      type: "QuestionRespond",
      payload: { questionId: pending.fence.requestId, answers: pending.draft.answers },
    };
  if (
    confirmation.kind === "confirm_approval" &&
    pending.kind === "approval" &&
    pending.draft.kind === "approval"
  )
    return {
      type: "ApprovalRespond",
      payload: {
        approvalId: pending.fence.requestId,
        decision: pending.draft.decision,
        ...(pending.draft.response ? { response: pending.draft.response } : {}),
      },
    };
  if (confirmation.kind === "cancel")
    return { type: "TaskCancel", payload: { reason: "Voice-native request cancelled" } };
  return undefined;
}

export function clearVoiceNativeState(): VoiceNativeState {
  return emptyVoiceNativeState();
}
