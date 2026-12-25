import { SQLiteError } from "bun:sqlite";
import {
  sessionPlanItemPatchRequestSchema,
  sessionPlanReplaceRequestSchema,
} from "@overseer/protocol";
import type { SessionPlanStore } from "./session-plan-store.ts";

const PLAN_BODY_MAX_BYTES = 512 * 1024;

const json = (value: unknown, status = 200) => Response.json(value, { status });
const errorResponse = (code: string, message: string, status = 400) =>
  json({ error: { code, message } }, status);

/** Another process holds the ledger. */
export const busy = (error: unknown) =>
  error instanceof SQLiteError &&
  /^SQLITE_(?:BUSY(?:_[A-Z]+)?|LOCKED_SHAREDCACHE)$/.test(error.code ?? "");

export type SessionPlanRouteMatch =
  | { kind: "plan"; sessionId: string }
  | { kind: "item"; sessionId: string; itemId: string };

function decodeComponent(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const decoded = decodeURIComponent(value);
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
}

export function matchSessionPlanRoute(pathname: string): SessionPlanRouteMatch | undefined {
  const itemMatch = /^\/v1\/sessions\/([^/]+)\/plan\/items\/([^/]+)$/.exec(pathname);
  if (itemMatch) {
    const sessionId = decodeComponent(itemMatch[1]);
    const itemId = decodeComponent(itemMatch[2]);
    if (sessionId && itemId) return { kind: "item", sessionId, itemId };
    return undefined;
  }
  const planMatch = /^\/v1\/sessions\/([^/]+)\/plan$/.exec(pathname);
  if (planMatch) {
    const sessionId = decodeComponent(planMatch[1]);
    if (sessionId) return { kind: "plan", sessionId };
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return "Invalid session plan request";
  return error.message.length > 200 ? error.message.slice(0, 200) : error.message;
}

async function readJson(
  request: Request,
  readBody: (request: Request, maxBytes: number) => Promise<string>,
): Promise<unknown> {
  const text = await readBody(request, PLAN_BODY_MAX_BYTES);
  return text ? (JSON.parse(text) as unknown) : undefined;
}

export async function handleSessionPlanRoute(input: {
  request: Request;
  match: SessionPlanRouteMatch;
  store: SessionPlanStore;
  authorize: (sessionId: string) => number;
  readBody: (request: Request, maxBytes: number) => Promise<string>;
}): Promise<Response> {
  const { request, match, store } = input;
  let threadGeneration: number;
  try {
    threadGeneration = input.authorize(match.sessionId);
  } catch (error) {
    if (busy(error)) return errorResponse("unavailable", "The ledger is busy; retry", 503);
    return errorResponse("forbidden", "This session is unavailable", 403);
  }

  if (match.kind === "plan") {
    if (request.method === "GET") {
      return json({ ok: true, plan: store.getPlan(match.sessionId, threadGeneration) });
    }
    if (request.method === "PUT") {
      let parsed;
      try {
        parsed = sessionPlanReplaceRequestSchema.safeParse(await readJson(request, input.readBody));
      } catch {
        return errorResponse("invalid_request", "Invalid session plan request", 400);
      }
      if (!parsed.success) {
        return errorResponse(
          "invalid_request",
          parsed.error.issues[0]?.message ?? "Invalid session plan request",
          400,
        );
      }
      try {
        const result = store.replacePlan({
          voiceSessionId: match.sessionId,
          threadGeneration,
          expectedRevision: parsed.data.expectedRevision,
          ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
          items: parsed.data.items,
          updatedBy: "user",
        });
        return json(result, result.ok ? 200 : result.conflict ? 409 : 404);
      } catch (error) {
        if (busy(error)) return errorResponse("unavailable", "The ledger is busy; retry", 503);
        return errorResponse("invalid_request", errorMessage(error), 400);
      }
    }
    return errorResponse("method_not_allowed", "Unsupported session plan request", 405);
  }

  if (request.method !== "PATCH") {
    return errorResponse("method_not_allowed", "Unsupported session plan item request", 405);
  }
  let parsed;
  try {
    parsed = sessionPlanItemPatchRequestSchema.safeParse(await readJson(request, input.readBody));
  } catch {
    return errorResponse("invalid_request", "Invalid session plan item patch", 400);
  }
  if (!parsed.success) {
    return errorResponse(
      "invalid_request",
      parsed.error.issues[0]?.message ?? "Invalid session plan item patch",
      400,
    );
  }
  try {
    const patch = parsed.data;
    const result = store.patchItem({
      voiceSessionId: match.sessionId,
      threadGeneration,
      expectedRevision: patch.expectedRevision,
      itemId: match.itemId,
      patch: {
        ...(patch.text !== undefined ? { text: patch.text } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
        ...(patch.delete === true ? { delete: true } : {}),
      },
      updatedBy: "user",
    });
    return json(result, result.ok ? 200 : result.conflict ? 409 : 404);
  } catch (error) {
    if (busy(error)) return errorResponse("unavailable", "The ledger is busy; retry", 503);
    return errorResponse("invalid_request", errorMessage(error), 400);
  }
}
