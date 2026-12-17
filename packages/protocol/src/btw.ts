import { z } from "zod";

export const BTW_QUESTION_MAX_LENGTH = 4000;
export const BTW_REQUEST_ID_MAX_LENGTH = 128;

const btwQuestionSchema = z.string().trim().min(1).max(BTW_QUESTION_MAX_LENGTH);
const btwRequestIdSchema = z.string().trim().min(1).max(BTW_REQUEST_ID_MAX_LENGTH);
const btwSessionIdSchema = z.string().min(1).max(512);
const btwReasonSchema = z.string().trim().min(1).max(2000);

/** HTTP `POST /v1/sessions/:id/btw` request body. */
export const btwAskRequestSchema = z.strictObject({
  question: btwQuestionSchema,
  requestId: btwRequestIdSchema.optional(),
});
export type BtwAskRequest = z.infer<typeof btwAskRequestSchema>;

/** HTTP response when the ephemeral side question produced an answer. */
export const btwAskSuccessResponseSchema = z.strictObject({
  ok: z.literal(true),
  requestId: btwRequestIdSchema,
  question: btwQuestionSchema,
  answer: z.string().trim().min(1),
  durationMs: z.number().int().nonnegative(),
});
export type BtwAskSuccessResponse = z.infer<typeof btwAskSuccessResponseSchema>;

/** HTTP response when the side question was cancelled, timed out, or failed. */
export const btwAskFailureResponseSchema = z.strictObject({
  ok: z.literal(false),
  requestId: btwRequestIdSchema,
  reason: btwReasonSchema,
  cancelled: z.boolean().optional(),
});
export type BtwAskFailureResponse = z.infer<typeof btwAskFailureResponseSchema>;

export const btwAskResponseSchema = z.discriminatedUnion("ok", [
  btwAskSuccessResponseSchema,
  btwAskFailureResponseSchema,
]);
export type BtwAskResponse = z.infer<typeof btwAskResponseSchema>;

/** WebSocket client command asking an ephemeral side question. */
export const btwAskCommandSchema = z.strictObject({
  type: z.literal("btw.ask"),
  sessionId: btwSessionIdSchema,
  requestId: btwRequestIdSchema,
  question: btwQuestionSchema,
});
export type BtwAskCommand = z.infer<typeof btwAskCommandSchema>;

/** WebSocket client command cancelling one or all side questions for a session. */
export const btwCancelCommandSchema = z.strictObject({
  type: z.literal("btw.cancel"),
  sessionId: btwSessionIdSchema,
  requestId: btwRequestIdSchema.optional(),
});
export type BtwCancelCommand = z.infer<typeof btwCancelCommandSchema>;

export const btwClientCommandSchema = z.discriminatedUnion("type", [
  btwAskCommandSchema,
  btwCancelCommandSchema,
]);
export type BtwClientCommand = z.infer<typeof btwClientCommandSchema>;

/** WebSocket server event with the ephemeral answer. */
export const btwResultEventSchema = z.strictObject({
  type: z.literal("btw.result"),
  sessionId: btwSessionIdSchema,
  requestId: btwRequestIdSchema,
  question: btwQuestionSchema,
  answer: z.string().trim().min(1),
  durationMs: z.number().int().nonnegative(),
});
export type BtwResultEvent = z.infer<typeof btwResultEventSchema>;

/** WebSocket server event when the side question was cancelled, timed out, or failed. */
export const btwErrorEventSchema = z.strictObject({
  type: z.literal("btw.error"),
  sessionId: btwSessionIdSchema,
  requestId: btwRequestIdSchema,
  reason: btwReasonSchema,
  cancelled: z.boolean().optional(),
});
export type BtwErrorEvent = z.infer<typeof btwErrorEventSchema>;

export const btwServerEventSchema = z.discriminatedUnion("type", [
  btwResultEventSchema,
  btwErrorEventSchema,
]);
export type BtwServerEvent = z.infer<typeof btwServerEventSchema>;
