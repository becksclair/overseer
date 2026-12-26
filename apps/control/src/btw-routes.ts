import {
  btwAskCommandSchema,
  btwAskRequestSchema,
  btwCancelCommandSchema,
  btwErrorEventSchema,
  btwResultEventSchema,
  type BtwAskRequest,
  type BtwAskResponse,
  type BtwServerEvent,
} from "@overseer/protocol";

export type BtwEndpoint = {
  ask(request: {
    sessionId: string;
    question: string;
    requestId: string;
  }): Promise<BtwAskResponse> | BtwAskResponse;
  cancel(request: {
    sessionId: string;
    requestId?: string;
  }): { cancelled: boolean } | Promise<{ cancelled: boolean }>;
  /** Whether an answer is still on its way. */
  isActive?(): boolean;
};

export const BTW_HTTP_BODY_MAX_BYTES = 16 * 1024;
export const BTW_WS_MESSAGE_TYPES = ["btw.ask", "btw.cancel"] as const;
const BTW_ERROR_REASON_MAX_CHARS = 2000;
const DEFAULT_BTW_ERROR_REASON = "Side question failed.";

function normalizeBtwErrorReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) return DEFAULT_BTW_ERROR_REASON;
  return trimmed.length > BTW_ERROR_REASON_MAX_CHARS
    ? trimmed.slice(0, BTW_ERROR_REASON_MAX_CHARS)
    : trimmed;
}

const json = (value: unknown, status = 200) => Response.json(value, { status });
const errorResponse = (code: string, message: string, status = 400) =>
  json({ error: { code, message } }, status);

/** Whether an incoming control frame is a `/btw` WebSocket command. */
export function isBtwWsMessage(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const type = (value as { type?: unknown }).type;
  return type === "btw.ask" || type === "btw.cancel";
}

/**
 * Handles `POST /v1/sessions/:id/btw`. Authentication and session authorization happen before
 * this helper; it validates the bounded JSON body and maps the endpoint outcome to HTTP.
 */
export async function handleBtwHttpRequest(input: {
  btw: BtwEndpoint;
  sessionId: string;
  body: string;
}): Promise<Response> {
  let body: unknown;
  try {
    body = JSON.parse(input.body);
  } catch {
    return errorResponse("invalid_request", "Invalid side question JSON", 400);
  }
  const parsed = btwAskRequestSchema.safeParse(body);
  if (!parsed.success)
    return errorResponse("invalid_request", "Invalid side question request", 400);
  const request: BtwAskRequest = parsed.data;
  const requestId = request.requestId ?? crypto.randomUUID();
  try {
    const result = await input.btw.ask({
      sessionId: input.sessionId,
      question: request.question,
      requestId,
    });
    return json(result, 200);
  } catch (error) {
    return json(
      {
        ok: false,
        requestId,
        reason: normalizeBtwErrorReason(error instanceof Error ? error.message : ""),
      } satisfies BtwAskResponse,
      200,
    );
  }
}

/**
 * Handles one WebSocket control frame for `btw.ask` / `btw.cancel`. Returns false for any other
 * frame so the main control dispatcher can continue. Server replies are `btw.result` / `btw.error`.
 */
export async function handleBtwWsMessage(input: {
  btw?: BtwEndpoint;
  value: unknown;
  sessionId?: string;
  authorize: (sessionId: string) => void;
  send: (event: BtwServerEvent) => void | boolean;
}): Promise<boolean> {
  if (!isBtwWsMessage(input.value)) return false;
  const value = input.value as Record<string, unknown>;
  const type = value.type as (typeof BTW_WS_MESSAGE_TYPES)[number];
  const rawRequestId =
    typeof value.requestId === "string" && value.requestId.trim().length > 0
      ? value.requestId.trim().slice(0, 128)
      : "invalid";
  const rawSessionId =
    typeof value.sessionId === "string" && value.sessionId.length > 0
      ? value.sessionId
      : input.sessionId && input.sessionId.length > 0
        ? input.sessionId
        : "unknown";
  const replyError = (requestId: string, reason: string, cancelled?: boolean) => {
    input.send(
      btwErrorEventSchema.parse({
        type: "btw.error",
        sessionId: rawSessionId,
        requestId,
        reason: normalizeBtwErrorReason(reason),
        ...(cancelled !== undefined ? { cancelled } : {}),
      }),
    );
  };

  try {
    if (!input.btw) throw new Error("Side questions are not available on this daemon");
    if (!input.sessionId) throw new Error("Control session is incomplete");

    if (type === "btw.ask") {
      const parsed = btwAskCommandSchema.safeParse(input.value);
      if (!parsed.success) throw new Error("Invalid side question request");
      if (parsed.data.sessionId !== input.sessionId)
        throw new Error("Side question session does not match the control session");
      input.authorize(input.sessionId);
      const result = await input.btw.ask({
        sessionId: input.sessionId,
        question: parsed.data.question,
        requestId: parsed.data.requestId,
      });
      if (result.ok) {
        input.send(
          btwResultEventSchema.parse({
            type: "btw.result",
            sessionId: input.sessionId,
            requestId: result.requestId,
            question: result.question,
            answer: result.answer,
            durationMs: result.durationMs,
          }),
        );
      } else {
        replyError(result.requestId, result.reason, result.cancelled);
      }
      return true;
    }

    const parsed = btwCancelCommandSchema.safeParse(input.value);
    if (!parsed.success) throw new Error("Invalid side-question cancellation request");
    if (parsed.data.sessionId !== input.sessionId)
      throw new Error("Side question session does not match the control session");
    input.authorize(input.sessionId);
    await input.btw.cancel({
      sessionId: input.sessionId,
      ...(parsed.data.requestId !== undefined ? { requestId: parsed.data.requestId } : {}),
    });
    return true;
  } catch (error) {
    replyError(
      rawRequestId,
      error instanceof Error && error.message ? error.message : "Side question failed",
    );
    return true;
  }
}
