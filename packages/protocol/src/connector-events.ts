import { z } from "zod";
import { pluginNameSchema } from "./plugins.ts";

/** How a connector event is handed to the model: a bare pointer, or an untrusted read-only summary. */
export const connectorEventHydrationModeSchema = z.enum(["pointer_only", "read_only_summary"]);
export type ConnectorEventHydrationMode = z.infer<typeof connectorEventHydrationModeSchema>;

/** What overseer does when a subscribed event arrives: decide, nudge, badge only, or stay quiet. */
export const connectorEventDeliveryActionSchema = z.enum(["auto", "nudge", "badge", "silent"]);
export type ConnectorEventDeliveryAction = z.infer<typeof connectorEventDeliveryActionSchema>;

export const connectorEventSubscriptionStateSchema = z.enum([
  "pending",
  "active",
  "degraded",
  "paused",
  "revoking",
]);
export type ConnectorEventSubscriptionState = z.infer<typeof connectorEventSubscriptionStateSchema>;

/** Delivery state of the local receipt that mirrors a received event into the session. */
export const connectorEventReceiptDispatchStateSchema = z.enum(["pending", "dispatched", "failed"]);
export type ConnectorEventReceiptDispatchState = z.infer<
  typeof connectorEventReceiptDispatchStateSchema
>;

/** One event a plugin's MCP server advertises, cached from `events/list` together with its revision. */
export const cachedMcpEventSchema = z.strictObject({
  name: z.string().min(1).max(160),
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
  delivery: z.array(z.string().min(1).max(64)).min(1).max(16),
  inputSchema: z.record(z.string(), z.unknown()),
  payloadSchema: z.record(z.string(), z.unknown()).optional(),
});
export type CachedMcpEvent = z.infer<typeof cachedMcpEventSchema>;

export const connectorEventCatalogSummarySchema = z.strictObject({
  plugin: pluginNameSchema,
  server: z.string().min(1).max(120),
  eventsRevision: z.string().min(1).max(128),
  events: z.array(cachedMcpEventSchema).max(64),
  updatedAt: z.string(),
});
export type ConnectorEventCatalogSummary = z.infer<typeof connectorEventCatalogSummarySchema>;

/**
 * A connector event subscription as surfaced to clients.
 *
 * The signing secret, its rotation predecessor, and the callback token/URL are deliberately absent:
 * they never leave the daemon, so they can never be echoed back through a snapshot.
 */
export const connectorEventSubscriptionSummarySchema = z.strictObject({
  id: z.string().min(1).max(128),
  plugin: pluginNameSchema,
  server: z.string().min(1).max(120),
  eventName: z.string().min(1).max(160),
  arguments: z.record(z.string(), z.unknown()),
  remoteSubscriptionId: z.string().min(1).max(256).nullable(),
  state: connectorEventSubscriptionStateSchema,
  ttlMs: z.number().int().positive(),
  refreshBeforeMs: z.number().int().positive().nullable(),
  hydrationMode: connectorEventHydrationModeSchema,
  deliveryAction: connectorEventDeliveryActionSchema,
  instructions: z.string().max(1000).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastEventAt: z.string().nullable(),
  lastError: z.string().max(600).nullable(),
  consecutiveFailures: z.number().int().min(0),
});
export type ConnectorEventSubscriptionSummary = z.infer<
  typeof connectorEventSubscriptionSummarySchema
>;

export const connectorEventsSnapshotSchema = z.strictObject({
  configured: z.boolean(),
  eventsOrigin: z.string().min(1).max(1024).nullable(),
  allowLoopback: z.boolean(),
  catalogs: z.array(connectorEventCatalogSummarySchema).max(256),
  subscriptions: z.array(connectorEventSubscriptionSummarySchema).max(256),
});
export type ConnectorEventsSnapshot = z.infer<typeof connectorEventsSnapshotSchema>;

export const connectorEventsRefreshRequestSchema = z
  .strictObject({
    plugin: pluginNameSchema.optional(),
    server: z.string().trim().min(1).max(120).optional(),
  })
  .refine(
    (value) => value.server === undefined || value.plugin !== undefined,
    "Refreshing a single server also requires its plugin.",
  );
export type ConnectorEventsRefreshRequest = z.infer<typeof connectorEventsRefreshRequestSchema>;

const CONNECTOR_EVENT_MIN_TTL_MS = 60_000;
const CONNECTOR_EVENT_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const connectorEventSubscriptionCreateRequestSchema = z.strictObject({
  plugin: pluginNameSchema,
  server: z.string().trim().min(1).max(120),
  eventName: z.string().trim().min(1).max(160),
  arguments: z.record(z.string(), z.unknown()).optional(),
  hydrationMode: connectorEventHydrationModeSchema.optional(),
  deliveryAction: connectorEventDeliveryActionSchema.optional(),
  instructions: z.string().trim().max(1000).optional(),
  ttlMs: z
    .number()
    .int()
    .min(CONNECTOR_EVENT_MIN_TTL_MS)
    .max(CONNECTOR_EVENT_MAX_TTL_MS)
    .optional(),
});
export type ConnectorEventSubscriptionCreateRequest = z.infer<
  typeof connectorEventSubscriptionCreateRequestSchema
>;

export const connectorEventSubscriptionUpdateRequestSchema = z
  .strictObject({
    action: z.enum(["pause", "resume"]).optional(),
    hydrationMode: connectorEventHydrationModeSchema.optional(),
    deliveryAction: connectorEventDeliveryActionSchema.optional(),
    instructions: z.string().trim().max(1000).nullable().optional(),
  })
  .refine(
    (value) =>
      value.action !== undefined ||
      value.hydrationMode !== undefined ||
      value.deliveryAction !== undefined ||
      value.instructions !== undefined,
    "At least one subscription field must be provided.",
  );
export type ConnectorEventSubscriptionUpdateRequest = z.infer<
  typeof connectorEventSubscriptionUpdateRequestSchema
>;

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "[::1]", "localhost"]);
const TAILSCALE_HOST_SUFFIX = ".ts.net";
const PRIVATE_HOST_SUFFIXES = [".localhost", ".local", ".internal"];
const DNS_HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const IPV4_HOSTNAME = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname);
}

function assertPublicHostname(hostname: string): void {
  if (hostname.endsWith(TAILSCALE_HOST_SUFFIX))
    throw new Error(
      "Connector events origin cannot use a *.ts.net host: Tailscale resolves it to the shared " +
        "100.64.0.0/10 CGNAT range, which public connectors refuse. Use a public HTTPS hostname.",
    );
  if (hostname.startsWith("[") || IPV4_HOSTNAME.test(hostname))
    throw new Error("Connector events origin must use a public hostname, not an IP address.");
  if (PRIVATE_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix)))
    throw new Error("Connector events origin must be a public hostname, not a private one.");
  if (!hostname.includes("."))
    throw new Error("Connector events origin must use a fully qualified public hostname.");
  if (
    hostname.length > 253 ||
    !hostname.split(".").every((label) => DNS_HOSTNAME_LABEL.test(label))
  )
    throw new Error("Connector events origin hostname is not a valid DNS name.");
}

/**
 * Canonical origin that connector webhook callbacks are published under.
 *
 * Public connectors must reach the callback, so a public HTTPS hostname is required. Loopback HTTP
 * is accepted only when `allowLoopback` is set, and Tailscale `*.ts.net` names are always refused.
 * Returns `undefined` when no origin is configured.
 */
export function normalizeConnectorEventsOrigin(
  raw: string | undefined,
  options?: { allowLoopback?: boolean },
): string | undefined {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "") return undefined;

  const url = URL.parse(trimmed);
  if (!url) throw new Error(`Connector events origin is not a valid URL: ${trimmed}`);
  if (url.port === "0") throw new Error("Connector events origin cannot use port 0.");
  if (url.username !== "" || url.password !== "")
    throw new Error("Connector events origin cannot embed credentials.");
  if (url.search !== "" || url.hash !== "")
    throw new Error("Connector events origin cannot include a query string or fragment.");
  if (url.pathname !== "/")
    throw new Error("Connector events origin must be a bare origin without a path.");

  const allowLoopback = options?.allowLoopback === true;
  if (isLoopbackHostname(url.hostname)) {
    if (!allowLoopback)
      throw new Error(
        "Connector events origin cannot be loopback; enable loopback explicitly to allow it.",
      );
    if (url.protocol !== "http:" && url.protocol !== "https:")
      throw new Error("Connector events loopback origin must use http or https.");
    return url.origin;
  }

  if (url.protocol !== "https:")
    throw new Error("Connector events origin must use https for non-loopback hosts.");
  assertPublicHostname(url.hostname);
  return url.origin;
}
