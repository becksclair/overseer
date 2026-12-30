import {
  areNamed,
  objectiveEndSchema,
  objectivePauseSchema,
  objectiveUpdateSchema,
  type Objective,
  type ObjectiveRefusal,
  type ObjectiveResult,
  type ObjectiveStamp,
} from "@overseer/protocol";
import type { z } from "zod";
import type { ObjectiveStore } from "./objective-store.ts";
import { busy } from "./session-plan-routes.ts";

const BODY_MAX_BYTES = 512 * 1024;
const STATUS: Record<ObjectiveRefusal["reason"], number> = {
  conflict: 409,
  ended: 409,
  unseen: 409,
  source_unavailable: 409,
  not_found: 404,
  needs_owner: 403,
  invalid: 400,
};

const errorResponse = (code: string, message: string, status: number) =>
  Response.json({ error: { code, message } }, { status });

/** The ID of a source, such as a chat, stays in the daemon. An output keeps its own `ref`. */
const withoutSourceIds = (_: string, value: unknown) =>
  value && typeof value === "object" && "sources" in value
    ? { ...value, sources: named(value.sources as ObjectiveStamp["sources"]) }
    : value;
const named = (sources: ObjectiveStamp["sources"]) =>
  areNamed(sources)
    ? sources.map(({ kind, name, isCarried }) => ({ kind, name, isCarried }))
    : sources;

// Keep the goal itself readable by clients that predate grants. They can still show the
// limit text and stop it, while newer clients also show the full agreement.
function forApp(value: object) {
  const key = "objective" in value ? "objective" : "current" in value ? "current" : undefined;
  if (!key) return value;
  // The pause timestamp orders owner requests in the daemon. Older apps
  // reject unknown fields on the goal, including in conflict responses.
  const { pausedAt: _pause, ...goal } = (value as Record<string, Objective>)[key]!;
  const agreements = goal.limits.filter((l) => l.grant || l.previousGrant || l.purchase?.condition);
  const limits = goal.limits.map(({ grant, previousGrant, purchaseGrantId: _linked, ...limit }) => {
    // Older clients parse the purchase strictly. Preserve the condition in the visible text.
    const condition = grant?.condition ?? previousGrant?.condition ?? limit.purchase?.condition;
    if (!condition) return limit;
    const { purchase, ...rest } = limit;
    const text = limit.text + " · " + condition;
    if (!purchase) return { ...rest, text };
    const { condition: _condition, ...order } = purchase;
    return { ...rest, text, purchase: order };
  });
  return { ...value, [key]: { ...goal, limits }, ...(agreements.length && { agreements }) };
}

const respond = (value: object, status = 200) =>
  new Response(JSON.stringify(forApp(value), withoutSourceIds), {
    status,
    headers: { "content-type": "application/json" },
  });

/** `/v1/objectives`, `/v1/objectives/<id>`, and `pause` or `end` below that. */
export const matchObjectiveRoute = (pathname: string) => {
  const match = /^\/v1\/objectives(?:\/([\w-]+)(?:\/(pause|end))?)?$/.exec(pathname);
  return match ? { id: match[1], action: match[2] } : undefined;
};

/** What the owner sees and changes in the apps. They see all of it, on every device. */
export async function handleObjectiveRoute({
  request,
  match: { id, action },
  store,
  enabled,
  confirm,
  readBody,
}: {
  request: Request;
  match: { id?: string; action?: string };
  store: ObjectiveStore;
  enabled: boolean;
  confirm?: (list: ReturnType<ObjectiveStore["list"]>) => string | undefined;
  readBody: (request: Request, maxBytes: number) => Promise<string>;
}): Promise<Response> {
  if (!store.isAvailable)
    return errorResponse("unavailable", "The main conversation is not available", 503);
  const { method } = request;
  try {
    if (!id) {
      if (method !== "GET")
        return errorResponse("method_not_allowed", "Objectives start in the conversation", 405);
      const objectives = store.list();
      return respond({ enabled, objectives, watch: confirm?.(objectives) });
    }
    if (method === "GET" && !action) {
      const objective = store.read(id);
      return objective
        ? respond({ objective, origin: store.origin(objective) })
        : errorResponse("not_found", "There is no such objective", 404);
    }
    if (method !== (action ? "POST" : "PATCH"))
      return errorResponse("method_not_allowed", "Unsupported objective request", 405);

    let body: unknown;
    try {
      body = JSON.parse(await readBody(request, BODY_MAX_BYTES));
    } catch {
      return errorResponse("invalid_request", "Invalid objective request", 400);
    }
    const change = <T>(schema: z.ZodType<T>, apply: (input: T) => ObjectiveResult) => {
      const input = schema.safeParse(body);
      if (!input.success)
        return errorResponse("invalid_request", input.error.issues[0]!.message, 400);
      const result = apply(input.data);
      return respond(result, result.ok ? 200 : STATUS[result.reason]);
    };
    const owner = { by: "user" } as const;
    if (action === "pause")
      return change(objectivePauseSchema, (input) => store.pause(id, input, owner));
    if (action === "end") return change(objectiveEndSchema, (input) => store.end(id, input, owner));
    return change(objectiveUpdateSchema, (input) => store.update(id, input, owner));
  } catch (error) {
    if (busy(error)) return errorResponse("unavailable", "The ledger is busy; retry", 503);
    throw error;
  }
}
