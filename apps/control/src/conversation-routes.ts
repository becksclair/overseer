import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { CONVERSATION_PAGE_DEFAULT_LIMIT, CONVERSATION_PAGE_MAX_LIMIT } from "@overseer/protocol";
import {
  PositionError,
  StalePositionError,
  type ConversationReader,
  type Reader,
} from "./conversation-reader.ts";
import { busy } from "./session-plan-routes.ts";

const respond = (value: object, status = 200) =>
  Response.json(value, { status, headers: { "cache-control": "private, no-store" } });
const refuse = (code: string, message: string, status: number) =>
  respond({ error: { code, message } }, status);

const compress = promisify(gzip);
const forbidden = () => refuse("forbidden", "This device is not enrolled any more", 403);

async function sendHistory(request: Request, value: object, authorized: () => boolean) {
  const headers = new Headers({
    "cache-control": "private, no-store",
    "content-type": "application/json;charset=utf-8",
    vary: "Accept-Encoding",
  });
  const body = Buffer.from(JSON.stringify(value));
  const acceptsGzip = request.headers
    .get("accept-encoding")
    ?.toLowerCase()
    .split(",")
    .some((coding) => coding.trim() === "gzip");
  if (acceptsGzip && body.length >= 1024) {
    const encoded = await compress(body, { level: 1 });
    // A phone can be revoked while the compression worker has the page.
    if (!authorized()) return forbidden();
    if (encoded.length < body.length) {
      headers.set("content-encoding", "gzip");
      return new Response(encoded, { headers });
    }
  }
  return new Response(body, { headers });
}

const PATHS = new Map([
  ["/v1/conversation", "page"],
  ["/v1/conversation/updates", "updates"],
] as const);

/** `/v1/conversation`, and what came after a read of it. */
export const matchConversationRoute = (pathname: string) =>
  PATHS.get(pathname as Parameters<typeof PATHS.get>[0]);

class RequestError extends Error {}

/** A parameter that the request has at most once. */
function readParameters(url: URL, names: readonly string[]): Record<string, string | undefined> {
  const found = Object.fromEntries(names.map((name) => [name, url.searchParams.getAll(name)]));
  if ([...url.searchParams.keys()].some((name) => !(name in found)))
    throw new RequestError(`Only ${names.join(" and ")} can be given`);
  return Object.fromEntries(
    Object.entries(found).map(([name, values]) => {
      if (values.length > 1 || values[0] === "") throw new RequestError(`One ${name} is expected`);
      return [name, values[0]];
    }),
  );
}

function readLimit(value: string | undefined): number {
  const limit = value === undefined ? CONVERSATION_PAGE_DEFAULT_LIMIT : Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > CONVERSATION_PAGE_MAX_LIMIT)
    throw new RequestError(`limit is a whole number from 1 to ${CONVERSATION_PAGE_MAX_LIMIT}`);
  return limit;
}

/** The owner's one conversation, for the desktop and each phone that is still enrolled. */
export async function handleConversationRoute({
  request,
  match,
  reader,
  conversation,
}: {
  request: Request;
  match: "page" | "updates";
  reader: Reader;
  conversation: ConversationReader | undefined;
}): Promise<Response> {
  if (request.method !== "GET")
    return refuse("method_not_allowed", "The conversation is only read here", 405);
  if (!conversation?.isAvailable)
    return refuse("unavailable", "The main conversation is not available", 503);
  const authorized = () => conversation.isOwnersDevice(reader);
  if (!authorized()) return forbidden();
  try {
    const url = new URL(request.url);
    if (match === "updates") {
      const { after } = readParameters(url, ["after"]);
      if (!after) throw new RequestError("after is missing");
      return await sendHistory(request, conversation.updates(reader, after), authorized);
    }
    const { before, limit } = readParameters(url, ["before", "limit"]);
    return await sendHistory(
      request,
      conversation.page(reader, { before, limit: readLimit(limit) }),
      authorized,
    );
  } catch (error) {
    if (busy(error)) return refuse("unavailable", "The ledger is busy; retry the request", 503);
    // The device reads the newest page again, as it does on a `conversation.reload`.
    if (error instanceof StalePositionError) return refuse("reload", error.message, 409);
    if (error instanceof RequestError || error instanceof PositionError)
      return refuse("invalid_request", error.message, 400);
    throw error;
  }
}
