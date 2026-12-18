import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { validateHeaderValue } from "node:http";
import { z } from "zod";
import { sanitize } from "./diagnostic-sanitize.ts";
import { fingerprint, PortableMcpError } from "./portable-mcp-target.ts";

export const MAX_MCP_EVENTS = 64;
export const DEFAULT_EVENT_LIST_TIMEOUT_MS = 15_000;
export const DEFAULT_EVENT_SUBSCRIBE_TIMEOUT_MS = 20_000;
export const DEFAULT_EVENT_UNSUBSCRIBE_TIMEOUT_MS = 15_000;

export const portableMcpEventDescriptorSchema = z.object({
  name: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  delivery: z.array(z.string().min(1)).min(1),
  inputSchema: z.record(z.string(), z.unknown()),
  payloadSchema: z.record(z.string(), z.unknown()).optional(),
});
export type PortableMcpEventDescriptor = z.infer<typeof portableMcpEventDescriptorSchema>;

export const eventsListResultSchema = z.object({
  events: z.array(portableMcpEventDescriptorSchema),
});

export const eventsSubscribeWireResultSchema = z.object({
  resultType: z.literal("complete"),
  id: z.string().min(1),
  refreshBefore: z.iso.datetime({ offset: true }),
  cursor: z.string().nullable().optional(),
  truncated: z.boolean().optional(),
});

export const eventsUnsubscribeResultSchema = z.looseObject({});

export type PortableMcpEventCache = {
  getCachedEvents(
    plugin: string,
    server: string,
  ): { eventsRevision: string; events: PortableMcpEventDescriptor[] } | undefined;
  saveCachedEvents(
    plugin: string,
    server: string,
    eventsRevision: string,
    events: PortableMcpEventDescriptor[],
  ): unknown;
};

export type PortableMcpListEventsResult = {
  events: PortableMcpEventDescriptor[];
  eventsRevision: string;
  supported: boolean;
};

export type PortableMcpWebhookDelivery = {
  mode: "webhook";
  url: string;
  secret: string;
};

export type PortableMcpSubscribeEventParams = {
  name: string;
  arguments?: Record<string, unknown>;
  cursor?: string | null;
  ttlMs?: number | null;
  delivery: PortableMcpWebhookDelivery;
};

export type PortableMcpSubscribeEventResult = {
  resultType: "complete";
  id: string;
  refreshBefore: string;
  cursor: string | null;
  truncated: boolean;
};

export type PortableMcpUnsubscribeEventParams = {
  name: string;
  arguments?: Record<string, unknown>;
  delivery: {
    mode: "webhook";
    url: string;
  };
};

export class PortableMcpEventError extends PortableMcpError {
  readonly rpcCode?: number;
  readonly rpcReason?: string;

  constructor(message: string, details?: { rpcCode?: number; rpcReason?: string }) {
    super(message);
    this.rpcCode = details?.rpcCode;
    this.rpcReason = details?.rpcReason;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function computeEventsRevision(events: readonly PortableMcpEventDescriptor[]): string {
  return fingerprint(
    events.map(({ name, title, description, delivery, inputSchema, payloadSchema }) => ({
      name,
      title: title ?? null,
      description: description ?? null,
      delivery,
      inputSchema,
      payloadSchema: payloadSchema ?? null,
    })),
  );
}

/** Validate cardinality and uniqueness, sort deterministically by name, and compute revision. */
export function normalizeEventCatalog(rawEvents: readonly PortableMcpEventDescriptor[]): {
  events: PortableMcpEventDescriptor[];
  eventsRevision: string;
} {
  if (rawEvents.length > MAX_MCP_EVENTS) {
    throw new PortableMcpError("The MCP event catalog exceeds the maximum allowed size.");
  }
  const seen = new Set<string>();
  for (const event of rawEvents) {
    if (seen.has(event.name)) {
      throw new PortableMcpError("The MCP event catalog contains duplicate event names.");
    }
    seen.add(event.name);
  }
  const events = [...rawEvents].toSorted((a, b) => a.name.localeCompare(b.name, "en"));
  return {
    events,
    eventsRevision: computeEventsRevision(events),
  };
}

export function normalizeSubscribeResult(
  raw: z.infer<typeof eventsSubscribeWireResultSchema>,
): PortableMcpSubscribeEventResult {
  return {
    resultType: raw.resultType,
    id: raw.id,
    refreshBefore: raw.refreshBefore,
    cursor: raw.cursor ?? null,
    truncated: raw.truncated ?? false,
  };
}

export function isMethodNotFoundError(error: unknown): boolean {
  if (error instanceof McpError && error.code === ErrorCode.MethodNotFound) return true;
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === ErrorCode.MethodNotFound
  ) {
    return true;
  }
  return false;
}

/** Remove any raw or encoded copies of a webhook secret (and standard credentials) from error text. */
export function scrubEventErrorText(message: string, secret?: string): string {
  let scrubbed = message;
  const variants: string[] = [];
  if (secret && secret.length > 0) {
    variants.push(secret);
    const trimmed = secret.trim();
    if (trimmed.length > 0 && trimmed !== secret) variants.push(trimmed);
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    if (jsonEscaped !== secret) variants.push(jsonEscaped);
    try {
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) variants.push(encoded);
    } catch {
      // Ignore malformed UTF-16 surrogates.
    }
  }
  for (const variant of variants) {
    scrubbed = scrubbed.replaceAll(variant, "[redacted]");
  }
  scrubbed = scrubbed
    .replace(/\bwhsec_[A-Za-z0-9+/=_-]{16,}/gu, "whsec_[redacted]")
    .replace(
      /\/v1\/plugins\/events\/webhook\/[A-Za-z0-9._~%-]+/gu,
      "/v1/plugins/events/webhook/[redacted]",
    );
  const sanitized = sanitize({ message: scrubbed }, variants);
  return typeof sanitized.message === "string" ? sanitized.message : scrubbed;
}

export function extractRpcReason(data: unknown, secret?: string): string | undefined {
  if (!isRecord(data) || typeof data.reason !== "string" || data.reason.length === 0) {
    return undefined;
  }
  return scrubEventErrorText(data.reason, secret);
}

function decodeBodyText(body: BodyInit | null | undefined): string | undefined {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  return undefined;
}

function collectInitializeIdsFromValue(value: unknown, ids: Set<string | number>): void {
  const items = Array.isArray(value) ? value : [value];
  for (const item of items) {
    if (
      isRecord(item) &&
      item.method === "initialize" &&
      (typeof item.id === "string" || typeof item.id === "number")
    ) {
      ids.add(item.id);
    }
  }
}

export type OutgoingMcpPostInfo = {
  initializeIds: Set<string | number>;
  mcpEventName?: string;
  isEventRpc: boolean;
};

/** Inspect an outgoing Streamable HTTP POST body for `initialize` IDs and event mutation names. */
export function inspectOutgoingMcpPostBody(body: BodyInit | null | undefined): OutgoingMcpPostInfo {
  const initializeIds = new Set<string | number>();
  const text = decodeBodyText(body);
  if (!text) return { initializeIds, isEventRpc: false };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { initializeIds, isEventRpc: false };
  }

  collectInitializeIdsFromValue(parsed, initializeIds);

  const items = Array.isArray(parsed) ? parsed : [parsed];
  const eventNames = new Set<string>();
  let isEventRpc = false;
  for (const item of items) {
    if (!isRecord(item)) continue;
    if (
      item.method === "events/list" ||
      item.method === "events/subscribe" ||
      item.method === "events/unsubscribe"
    ) {
      isEventRpc = true;
      if (
        (item.method === "events/subscribe" || item.method === "events/unsubscribe") &&
        isRecord(item.params) &&
        typeof item.params.name === "string" &&
        item.params.name
      ) {
        eventNames.add(item.params.name);
      }
    }
  }

  return {
    initializeIds,
    ...(eventNames.size === 1 && { mcpEventName: [...eventNames][0] }),
    isEventRpc,
  };
}

/**
 * Detect `result.capabilities.events` from a raw JSON-RPC payload matching an `initialize` request ID.
 * Returns `true`/`false` once an initialize response is observed, or `undefined` if not yet found.
 */
export function detectEventsCapabilityFromPayload(
  payload: unknown,
  initializeIds: ReadonlySet<string | number>,
): boolean | undefined {
  if (initializeIds.size === 0) return undefined;
  const items = Array.isArray(payload) ? payload : [payload];
  for (const item of items) {
    if (!isRecord(item)) continue;
    if ("method" in item && item.method !== undefined) continue;
    if (typeof item.id !== "string" && typeof item.id !== "number") continue;
    if (!initializeIds.has(item.id)) continue;
    if ("error" in item && item.error !== undefined) return false;
    if (isRecord(item.result) && isRecord(item.result.capabilities)) {
      const eventsCap = item.result.capabilities.events;
      return eventsCap !== undefined && eventsCap !== null && eventsCap !== false;
    }
    return false;
  }
  return undefined;
}

function mediaTypeEssence(contentType: string | null): string {
  if (!contentType) return "";
  return contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function createSseEventSniffer(initializeIds: ReadonlySet<string | number>) {
  let dataLines: string[] = [];

  const flush = (): boolean | undefined => {
    if (dataLines.length === 0) return undefined;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    if (!payload) return undefined;
    try {
      return detectEventsCapabilityFromPayload(JSON.parse(payload), initializeIds);
    } catch {
      return undefined;
    }
  };

  return {
    pushLine(rawLine: string): boolean | undefined {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line === "") return flush();
      if (line.startsWith("data:")) {
        const valuePart = line.slice(5);
        dataLines.push(valuePart.startsWith(" ") ? valuePart.slice(1) : valuePart);
      }
      return undefined;
    },
    finish: flush,
  };
}

function sniffEventsCapabilityFromSseText(
  text: string,
  initializeIds: ReadonlySet<string | number>,
): boolean | undefined {
  const sniffer = createSseEventSniffer(initializeIds);
  for (const line of text.split(/\r?\n/)) {
    const detected = sniffer.pushLine(line);
    if (detected !== undefined) return detected;
  }
  return sniffer.finish();
}

async function sniffEventsCapabilityFromSseStream(
  response: Response,
  initializeIds: ReadonlySet<string | number>,
): Promise<boolean | undefined> {
  if (!response.body) {
    return sniffEventsCapabilityFromSseText(await response.text(), initializeIds);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const sniffer = createSseEventSniffer(initializeIds);
  let buffer = "";

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const detected = sniffer.pushLine(line);
        if (detected !== undefined) return detected;
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      const detected = sniffer.pushLine(buffer);
      if (detected !== undefined) return detected;
    }
    return sniffer.finish();
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

/**
 * Clone and inspect a Streamable HTTP `initialize` response (JSON or SSE) before
 * `@modelcontextprotocol/sdk` parses and strips unknown `capabilities.events` fields.
 */
export async function sniffEventsCapabilityFromHttpResponse(
  response: Response,
  initializeIds: ReadonlySet<string | number>,
): Promise<boolean | undefined> {
  if (!response.ok || initializeIds.size === 0) return undefined;
  const mediaType = mediaTypeEssence(response.headers.get("content-type"));
  if (mediaType !== "application/json" && mediaType !== "text/event-stream") {
    return undefined;
  }
  const cloned = response.clone();
  try {
    if (mediaType === "application/json") {
      const payload = await cloned.json();
      return detectEventsCapabilityFromPayload(payload, initializeIds);
    }
    return await sniffEventsCapabilityFromSseStream(cloned, initializeIds);
  } catch {
    void cloned.body?.cancel().catch(() => undefined);
    return undefined;
  }
}

/**
 * Wrap `fetch` for Streamable HTTP MCP transports to:
 * 1. Attach `Mcp-Name` on `events/subscribe` and `events/unsubscribe` without mutating caller objects.
 * 2. Sniff `result.capabilities.events` from raw `initialize` responses (JSON and SSE).
 * 3. Enforce per-request deadlines and disable redirects.
 */
export function createMcpEventsFetch(options: {
  baseFetch: typeof fetch;
  timeoutMs: number;
  eventRpcMaxTimeoutMs?: number;
  onEventsCapability: (supported: boolean) => void;
}): FetchLike {
  return async (resource, init) => {
    const isPost = (init?.method ?? "GET").toUpperCase() === "POST";
    const postInfo = isPost
      ? inspectOutgoingMcpPostBody(init?.body)
      : { initializeIds: new Set<string | number>(), isEventRpc: false };

    const effectiveTimeoutMs = postInfo.isEventRpc
      ? Math.max(
          options.timeoutMs,
          options.eventRpcMaxTimeoutMs ?? DEFAULT_EVENT_SUBSCRIBE_TIMEOUT_MS,
        )
      : options.timeoutMs;
    const deadline = AbortSignal.timeout(effectiveTimeoutMs);
    const combined = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;

    let nextInit: RequestInit = { ...init, signal: combined, redirect: "error" };
    if (postInfo.mcpEventName) {
      validateHeaderValue("Mcp-Name", postInfo.mcpEventName);
      const headers = new Headers(init?.headers);
      headers.set("Mcp-Name", postInfo.mcpEventName);
      nextInit = { ...nextInit, headers };
    }

    const response = await options.baseFetch(resource, nextInit);
    if (postInfo.initializeIds.size > 0 && response.ok) {
      const detected = await sniffEventsCapabilityFromHttpResponse(
        response,
        postInfo.initializeIds,
      );
      if (detected !== undefined) {
        options.onEventsCapability(detected);
      }
    }
    return response;
  };
}

/**
 * Intercept raw `initialize` responses on a stdio transport before `Client` strips
 * `capabilities.events`. Must be called before `client.connect(transport)` so `Protocol.connect`
 * chains this `onmessage` observer ahead of its response handler.
 */
export function attachStdioEventsCapabilitySniffer(
  transport: Pick<Transport, "send" | "onmessage">,
  onEventsCapability: (supported: boolean) => void,
): void {
  const initializeIds = new Set<string | number>();
  const originalSend = transport.send.bind(transport);
  transport.send = (message, sendOptions) => {
    collectInitializeIdsFromValue(message, initializeIds);
    return originalSend(message, sendOptions);
  };

  const previousOnMessage = transport.onmessage;
  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- SDK transport hook
  transport.onmessage = <T extends JSONRPCMessage>(
    message: T,
    extra?: Parameters<NonNullable<Transport["onmessage"]>>[1],
  ) => {
    const detected = detectEventsCapabilityFromPayload(message, initializeIds);
    if (detected !== undefined) {
      onEventsCapability(detected);
    }
    previousOnMessage?.(message, extra);
  };
}

/** Issue `events/list` over an initialized MCP client, treating `-32601` as unsupported. */
export async function fetchEventsCatalog(
  client: Client,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<PortableMcpListEventsResult> {
  try {
    const raw = await client.request(
      { method: "events/list", params: {} },
      eventsListResultSchema,
      {
        timeout: options.timeoutMs ?? DEFAULT_EVENT_LIST_TIMEOUT_MS,
        ...(options.signal && { signal: options.signal }),
      },
    );
    const normalized = normalizeEventCatalog(raw.events);
    return {
      events: normalized.events,
      eventsRevision: normalized.eventsRevision,
      supported: true,
    };
  } catch (error) {
    if (isMethodNotFoundError(error)) {
      return {
        events: [],
        eventsRevision: computeEventsRevision([]),
        supported: false,
      };
    }
    throw error;
  }
}
