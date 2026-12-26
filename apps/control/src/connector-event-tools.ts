import type { OperatorToolBinding } from "@overseer/operator-contract";
import {
  connectorEventDeliveryActionSchema,
  connectorEventHydrationModeSchema,
  connectorEventSubscriptionCreateRequestSchema,
  connectorEventSubscriptionSummarySchema,
  connectorEventsSnapshotSchema,
  pluginNameSchema,
  type ConnectorEventSubscriptionSummary,
  type ConnectorEventsSnapshot,
} from "@overseer/protocol";
import { z } from "zod";
import {
  ConnectorEventManagerError,
  type ConnectorEventManager,
} from "./connector-event-manager.ts";
import type { PluginPermissionTier } from "./plugin-state-store.ts";
import { scrubEventErrorText } from "./portable-mcp-events.ts";
import {
  evaluatePluginToolPermission,
  type PortableMcpCallAuthorization,
} from "./portable-mcp-pool.ts";

const MAX_TOOL_ERROR_CODE_CHARS = 64;
const MAX_TOOL_ERROR_MESSAGE_CHARS = 600;
const MAX_SUBSCRIBE_ARGUMENTS_BYTES = 16_384;
const MAX_APPROVAL_ARGUMENTS_SUMMARY_CHARS = 400;

export const LIST_CONNECTOR_EVENTS_TOOL_NAME = "list_connector_events";
export const LIST_CONNECTOR_EVENT_SUBSCRIPTIONS_TOOL_NAME = "list_connector_event_subscriptions";
export const SUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME = "subscribe_connector_event";
export const UPDATE_CONNECTOR_EVENT_SUBSCRIPTION_TOOL_NAME = "update_connector_event_subscription";
export const UNSUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME = "unsubscribe_connector_event";

export const connectorEventToolNames = [
  LIST_CONNECTOR_EVENTS_TOOL_NAME,
  LIST_CONNECTOR_EVENT_SUBSCRIPTIONS_TOOL_NAME,
  SUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME,
  UPDATE_CONNECTOR_EVENT_SUBSCRIPTION_TOOL_NAME,
  UNSUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME,
] as const;

export type ConnectorEventToolName = (typeof connectorEventToolNames)[number];

const listConnectorEventsArgsSchema = z
  .strictObject({
    plugin: pluginNameSchema.optional(),
    server: z.string().trim().min(1).max(120).optional(),
    refresh: z.boolean().optional(),
  })
  .refine(
    (value) => value.refresh !== true || value.server === undefined || value.plugin !== undefined,
    "Refreshing a single server also requires its plugin.",
  );

const listConnectorEventSubscriptionsArgsSchema = z.strictObject({
  plugin: pluginNameSchema.optional(),
  server: z.string().trim().min(1).max(120).optional(),
});

const subscribeConnectorEventArgsSchema = connectorEventSubscriptionCreateRequestSchema.refine(
  (value) => {
    if (value.arguments === undefined) return true;
    try {
      const serialized = JSON.stringify(value.arguments);
      return (
        typeof serialized === "string" &&
        Buffer.byteLength(serialized, "utf8") <= MAX_SUBSCRIBE_ARGUMENTS_BYTES
      );
    } catch {
      return false;
    }
  },
  `Event subscription arguments must be JSON-serializable and at most ${MAX_SUBSCRIBE_ARGUMENTS_BYTES} bytes.`,
);

const updateConnectorEventSubscriptionArgsSchema = z
  .strictObject({
    id: z.string().trim().min(1).max(128),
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

const unsubscribeConnectorEventArgsSchema = z.strictObject({
  id: z.string().trim().min(1).max(128),
});

export type ConnectorEventToolsManager = Pick<
  ConnectorEventManager,
  | "isConfigured"
  | "snapshot"
  | "refreshCatalogs"
  | "getSubscriptionSummary"
  | "subscribe"
  | "updateSubscription"
  | "unsubscribe"
>;

export type BindConnectorEventToolsOptions = {
  connectorEvents: ConnectorEventToolsManager;
  getPermissionTier: (plugin: string) => PluginPermissionTier;
  isPluginEnabled?: (plugin: string) => boolean;
  isCurrent: () => boolean;
  isTurnTainted: () => boolean;
  /** Whether a follow-up of Overseer's own asks, with no word of the owner since the last reply. */
  isOwnerSilent?: () => boolean;
  authorizePluginCall?: PortableMcpCallAuthorization;
};

type ConnectorEventToolError = {
  kind: "error";
  code: string;
  message: string;
};

type ConnectorEventToolDenied = {
  kind: "denied";
  reason: string;
};

const INACTIVE_DENIED: ConnectorEventToolDenied = {
  kind: "denied",
  reason: "Connector event tool binding is no longer active.",
};

function formatZodIssues(error: z.ZodError): string {
  return error.issues.map((issue) => issue.message).join("; ");
}

function toToolError(error: unknown): ConnectorEventToolError {
  if (error instanceof ConnectorEventManagerError) {
    const cleanCode =
      scrubEventErrorText(error.code).trim().slice(0, MAX_TOOL_ERROR_CODE_CHARS) ||
      "connector_event_error";
    const cleanMessage =
      scrubEventErrorText(error.message).trim().slice(0, MAX_TOOL_ERROR_MESSAGE_CHARS) ||
      "Connector event operation failed.";
    return {
      kind: "error",
      code: cleanCode,
      message: cleanMessage,
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    kind: "error",
    code: "connector_event_error",
    message:
      scrubEventErrorText(message || "Connector event operation failed.")
        .trim()
        .slice(0, MAX_TOOL_ERROR_MESSAGE_CHARS) || "Connector event operation failed.",
  };
}

function clampApprovalArgumentsSummary(args: Record<string, unknown>): string {
  try {
    const raw = JSON.stringify(args);
    if (raw.length <= MAX_APPROVAL_ARGUMENTS_SUMMARY_CHARS) return raw;
    return `${raw.slice(0, MAX_APPROVAL_ARGUMENTS_SUMMARY_CHARS - 3)}...`;
  } catch {
    return "(unserializable arguments)";
  }
}

function parseSafeSummary(
  summary: ConnectorEventSubscriptionSummary,
): ConnectorEventSubscriptionSummary {
  return connectorEventSubscriptionSummarySchema.parse({
    id: summary.id,
    plugin: summary.plugin,
    server: summary.server,
    eventName: summary.eventName,
    arguments: summary.arguments,
    remoteSubscriptionId: summary.remoteSubscriptionId,
    state: summary.state,
    ttlMs: summary.ttlMs,
    refreshBeforeMs: summary.refreshBeforeMs,
    hydrationMode: summary.hydrationMode,
    deliveryAction: summary.deliveryAction,
    instructions: summary.instructions,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    lastEventAt: summary.lastEventAt,
    lastError: summary.lastError,
    consecutiveFailures: summary.consecutiveFailures,
  });
}

function filterCatalogs(
  snapshot: ConnectorEventsSnapshot,
  filter: { plugin?: string; server?: string },
) {
  return snapshot.catalogs
    .filter(
      (catalog) =>
        (filter.plugin === undefined || catalog.plugin === filter.plugin) &&
        (filter.server === undefined || catalog.server === filter.server),
    )
    .map((catalog) => ({
      plugin: catalog.plugin,
      server: catalog.server,
      eventsRevision: catalog.eventsRevision,
      updatedAt: catalog.updatedAt,
      events: catalog.events.map((event) => ({
        name: event.name,
        ...(event.title !== undefined && { title: event.title }),
        ...(event.description !== undefined && { description: event.description }),
        delivery: event.delivery,
        inputSchema: event.inputSchema,
        ...(event.payloadSchema !== undefined && { payloadSchema: event.payloadSchema }),
      })),
    }));
}

function filterSubscriptions(
  snapshot: ConnectorEventsSnapshot,
  filter: { plugin?: string; server?: string },
): ConnectorEventSubscriptionSummary[] {
  return snapshot.subscriptions
    .filter(
      (sub) =>
        (filter.plugin === undefined || sub.plugin === filter.plugin) &&
        (filter.server === undefined || sub.server === filter.server),
    )
    .map(parseSafeSummary);
}

/**
 * Binds the 5 daemon-owned Brain tools for discovering and managing MCP connector webhook event
 * subscriptions. Mutating tools require explicit owner approval whenever the target plugin is on
 * `ask` tier or the current turn has been tainted by untrusted content.
 */
export function bindConnectorEventTools(
  options: BindConnectorEventToolsOptions,
): OperatorToolBinding {
  const {
    connectorEvents,
    getPermissionTier,
    isPluginEnabled,
    isCurrent,
    isTurnTainted,
    isOwnerSilent,
    authorizePluginCall,
  } = options;

  async function authorizeMutation(params: {
    toolName:
      | typeof SUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME
      | typeof UPDATE_CONNECTOR_EVENT_SUBSCRIPTION_TOOL_NAME
      | typeof UNSUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME;
    plugin: string;
    server: string;
    safeSummaryArgs: Record<string, unknown>;
    signal?: AbortSignal;
    untrustedSources?: readonly string[];
  }): Promise<ConnectorEventToolDenied | undefined> {
    if (params.signal?.aborted || !isCurrent()) return INACTIVE_DENIED;

    const permissionTier = getPermissionTier(params.plugin);
    const annotations = {
      readOnlyHint: false,
      destructiveHint: params.toolName === UNSUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME,
    };
    const permissionDecision = evaluatePluginToolPermission(permissionTier, annotations);
    const tainted = isTurnTainted() || Boolean(params.untrustedSources?.length);
    const requiresApproval =
      permissionDecision === "require_approval" || tainted || isOwnerSilent?.() === true;
    if (!requiresApproval) return undefined;

    if (!authorizePluginCall) {
      return {
        kind: "denied",
        reason: tainted
          ? "Owner approval is required to modify connector event subscriptions after untrusted content was read in this turn, and no approval channel is available."
          : `Owner approval is required for plugin "${params.plugin}" (permission tier: ${permissionTier}), and no approval channel is available.`,
      };
    }

    let approved = false;
    try {
      approved = await authorizePluginCall({
        plugin: params.plugin,
        server: params.server,
        tool: {
          name: params.toolName,
          inputSchema: { type: "object" },
          annotations,
        },
        arguments: params.safeSummaryArgs,
        permissionTier,
        decision: "require_approval",
        tainted,
        ...(params.signal && { signal: params.signal }),
      });
    } catch {
      approved = false;
    }

    if (params.signal?.aborted || !isCurrent()) return INACTIVE_DENIED;
    if (!approved) {
      return {
        kind: "denied",
        reason: tainted
          ? "Owner approval was denied or unavailable for modifying a connector event subscription after untrusted content was read in this turn."
          : `Owner approval was denied or unavailable for plugin "${params.plugin}" (permission tier: ${permissionTier}).`,
      };
    }
    return undefined;
  }

  return {
    tools: [
      {
        name: LIST_CONNECTOR_EVENTS_TOOL_NAME,
        description:
          "List MCP connector event catalogs available to subscribe to, including event names, titles, descriptions, delivery modes, input schemas, and payload schemas. Set refresh=true to fetch fresh catalogs from enabled plugin servers.",
        inputSchema: listConnectorEventsArgsSchema,
        validateRawArguments: true as const,
      },
      {
        name: LIST_CONNECTOR_EVENT_SUBSCRIPTIONS_TOOL_NAME,
        description:
          "List current MCP connector event subscriptions (safe summaries only: state, target event, arguments, delivery action, hydration mode, and instructions). Optionally filter by plugin or server.",
        inputSchema: listConnectorEventSubscriptionsArgsSchema,
        validateRawArguments: true as const,
      },
      {
        name: SUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME,
        description:
          "Subscribe to a webhook-capable MCP connector event on an enabled plugin server so Overseer watches for incoming events and delivers them according to hydrationMode, deliveryAction, and instructions.",
        inputSchema: subscribeConnectorEventArgsSchema,
        validateRawArguments: true as const,
      },
      {
        name: UPDATE_CONNECTOR_EVENT_SUBSCRIPTION_TOOL_NAME,
        description:
          "Update an existing MCP connector event subscription by id: pause or resume delivery, or change hydrationMode, deliveryAction, or instructions.",
        inputSchema: updateConnectorEventSubscriptionArgsSchema,
        validateRawArguments: true as const,
      },
      {
        name: UNSUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME,
        description:
          "Unsubscribe and remove an existing MCP connector event subscription by id, revoking its remote webhook delivery.",
        inputSchema: unsubscribeConnectorEventArgsSchema,
        validateRawArguments: true as const,
      },
    ],
    async invoke(name, rawArgs, call) {
      if (call.signal?.aborted || !isCurrent()) return INACTIVE_DENIED;

      if (name === LIST_CONNECTOR_EVENTS_TOOL_NAME) {
        const parsed = listConnectorEventsArgsSchema.safeParse(
          rawArgs === undefined ? {} : rawArgs,
        );
        if (!parsed.success) {
          return {
            kind: "denied",
            reason: `Invalid list_connector_events arguments: ${formatZodIssues(parsed.error)}`,
          };
        }

        try {
          const snapshot =
            parsed.data.refresh === true
              ? connectorEventsSnapshotSchema.parse(
                  await connectorEvents.refreshCatalogs(
                    parsed.data.plugin !== undefined || parsed.data.server !== undefined
                      ? {
                          ...(parsed.data.plugin !== undefined && { plugin: parsed.data.plugin }),
                          ...(parsed.data.server !== undefined && { server: parsed.data.server }),
                        }
                      : undefined,
                    { signal: call.signal },
                  ),
                )
              : connectorEventsSnapshotSchema.parse(connectorEvents.snapshot());
          if (call.signal?.aborted || !isCurrent()) return INACTIVE_DENIED;
          return {
            kind: "untrusted" as const,
            source: "portable-mcp",
            data: {
              configured: snapshot.configured,
              eventsOrigin: snapshot.eventsOrigin,
              catalogs: filterCatalogs(snapshot, parsed.data),
            },
          };
        } catch (error) {
          if (call.signal?.aborted || !isCurrent()) return INACTIVE_DENIED;
          return toToolError(error);
        }
      }

      if (name === LIST_CONNECTOR_EVENT_SUBSCRIPTIONS_TOOL_NAME) {
        const parsed = listConnectorEventSubscriptionsArgsSchema.safeParse(
          rawArgs === undefined ? {} : rawArgs,
        );
        if (!parsed.success) {
          return {
            kind: "denied",
            reason: `Invalid list_connector_event_subscriptions arguments: ${formatZodIssues(parsed.error)}`,
          };
        }

        try {
          const snapshot = connectorEventsSnapshotSchema.parse(connectorEvents.snapshot());
          if (call.signal?.aborted || !isCurrent()) return INACTIVE_DENIED;
          return {
            kind: "untrusted" as const,
            source: "connector-events",
            data: {
              configured: snapshot.configured,
              eventsOrigin: snapshot.eventsOrigin,
              subscriptions: filterSubscriptions(snapshot, parsed.data),
            },
          };
        } catch (error) {
          if (call.signal?.aborted || !isCurrent()) return INACTIVE_DENIED;
          return toToolError(error);
        }
      }

      if (name === SUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME) {
        const parsed = subscribeConnectorEventArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            kind: "denied",
            reason: `Invalid subscribe_connector_event arguments: ${formatZodIssues(parsed.error)}`,
          };
        }

        if (!connectorEvents.isConfigured()) {
          return {
            kind: "error",
            code: "unconfigured",
            message:
              "Connector event subscriptions require OVERSEER_EVENTS_ORIGIN to be configured with a dedicated webhook-only HTTPS origin (not Tailscale Serve).",
          };
        }
        if (isPluginEnabled && !isPluginEnabled(parsed.data.plugin)) {
          return {
            kind: "error",
            code: "invalid_request",
            message: `Plugin "${parsed.data.plugin}" is not enabled.`,
          };
        }

        const denied = await authorizeMutation({
          toolName: SUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME,
          plugin: parsed.data.plugin,
          server: parsed.data.server,
          // Place security-critical controls before bounded arguments so card truncation can never
          // hide deliveryAction, hydrationMode, or attacker-crafted instructions.
          safeSummaryArgs: {
            eventName: parsed.data.eventName,
            ...(parsed.data.deliveryAction !== undefined && {
              deliveryAction: parsed.data.deliveryAction,
            }),
            ...(parsed.data.hydrationMode !== undefined && {
              hydrationMode: parsed.data.hydrationMode,
            }),
            ...(parsed.data.instructions !== undefined && {
              instructions: parsed.data.instructions,
            }),
            ...(parsed.data.ttlMs !== undefined && { ttlMs: parsed.data.ttlMs }),
            ...(parsed.data.arguments !== undefined && {
              arguments: clampApprovalArgumentsSummary(parsed.data.arguments),
            }),
          },
          signal: call.signal,
          untrustedSources: call.untrustedSources,
        });
        if (denied) return denied;

        try {
          const summary = await connectorEvents.subscribe(parsed.data, { signal: call.signal });
          if (call.signal?.aborted || !isCurrent()) return INACTIVE_DENIED;
          return {
            kind: "untrusted" as const,
            source: "connector-events",
            data: parseSafeSummary(summary),
          };
        } catch (error) {
          if (call.signal?.aborted || !isCurrent()) return INACTIVE_DENIED;
          return toToolError(error);
        }
      }

      if (name === UPDATE_CONNECTOR_EVENT_SUBSCRIPTION_TOOL_NAME) {
        const parsed = updateConnectorEventSubscriptionArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            kind: "denied",
            reason: `Invalid update_connector_event_subscription arguments: ${formatZodIssues(parsed.error)}`,
          };
        }

        const existing = connectorEvents.getSubscriptionSummary(parsed.data.id);
        if (!existing) {
          return {
            kind: "error",
            code: "not_found",
            message: `Subscription "${parsed.data.id}" was not found.`,
          };
        }
        if (existing.state === "pending") {
          return {
            kind: "error",
            code: "conflict",
            message: `Subscription "${parsed.data.id}" cannot be updated while pending.`,
          };
        }

        const denied = await authorizeMutation({
          toolName: UPDATE_CONNECTOR_EVENT_SUBSCRIPTION_TOOL_NAME,
          plugin: existing.plugin,
          server: existing.server,
          safeSummaryArgs: {
            id: parsed.data.id,
            eventName: existing.eventName,
            ...(parsed.data.action !== undefined && { action: parsed.data.action }),
            ...(parsed.data.hydrationMode !== undefined && {
              hydrationMode: parsed.data.hydrationMode,
            }),
            ...(parsed.data.deliveryAction !== undefined && {
              deliveryAction: parsed.data.deliveryAction,
            }),
            ...(parsed.data.instructions !== undefined && {
              instructions: parsed.data.instructions,
            }),
          },
          signal: call.signal,
          untrustedSources: call.untrustedSources,
        });
        if (denied) return denied;

        try {
          const { id, ...patch } = parsed.data;
          const summary = await connectorEvents.updateSubscription(id, patch);
          if (call.signal?.aborted || !isCurrent()) return INACTIVE_DENIED;
          return {
            kind: "untrusted" as const,
            source: "connector-events",
            data: parseSafeSummary(summary),
          };
        } catch (error) {
          if (call.signal?.aborted || !isCurrent()) return INACTIVE_DENIED;
          return toToolError(error);
        }
      }

      if (name === UNSUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME) {
        const parsed = unsubscribeConnectorEventArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            kind: "denied",
            reason: `Invalid unsubscribe_connector_event arguments: ${formatZodIssues(parsed.error)}`,
          };
        }

        const existing = connectorEvents.getSubscriptionSummary(parsed.data.id);
        if (!existing) {
          return {
            kind: "error",
            code: "not_found",
            message: `Subscription "${parsed.data.id}" was not found.`,
          };
        }

        const denied = await authorizeMutation({
          toolName: UNSUBSCRIBE_CONNECTOR_EVENT_TOOL_NAME,
          plugin: existing.plugin,
          server: existing.server,
          safeSummaryArgs: {
            id: parsed.data.id,
            eventName: existing.eventName,
          },
          signal: call.signal,
          untrustedSources: call.untrustedSources,
        });
        if (denied) return denied;

        try {
          await connectorEvents.unsubscribe(parsed.data.id, { signal: call.signal });
          if (call.signal?.aborted || !isCurrent()) return INACTIVE_DENIED;
          return { removed: true, id: parsed.data.id };
        } catch (error) {
          if (call.signal?.aborted || !isCurrent()) return INACTIVE_DENIED;
          return toToolError(error);
        }
      }

      return { kind: "denied", reason: `Unknown connector event tool "${name}".` };
    },
  };
}
