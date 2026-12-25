import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import {
  connectorEventsSnapshotSchema,
  normalizeConnectorEventsOrigin,
  type ConnectorEventSubscriptionCreateRequest,
  type ConnectorEventSubscriptionSummary,
  type ConnectorEventSubscriptionUpdateRequest,
  type ConnectorEventsSnapshot,
} from "@overseer/protocol";
import { SQLiteError } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import {
  ConnectorEventConflictError,
  type ConnectorEventReceiptRecord,
  type ConnectorEventStore,
  type ConnectorEventSubscriptionRecord,
} from "./connector-event-store.ts";
import { protectText } from "./diagnostic-note.ts";
import type { PluginStateStore } from "./plugin-state-store.ts";
import { PortableMcpEventError, scrubEventErrorText } from "./portable-mcp-events.ts";
import { PortableMcpAuthRequiredError } from "./portable-mcp-oauth.ts";
import { awaitWithAbort, type PortableMcpPool } from "./portable-mcp-pool.ts";
import { PortableMcpError } from "./portable-mcp-target.ts";
import { discoverPortablePluginPackages } from "./portable-plugins.ts";
import {
  DEFAULT_WEBHOOK_TOLERANCE_SEC,
  generateWebhookSecret,
  verifyStandardWebhook,
} from "./standard-webhooks.ts";

const DEFAULT_RECONCILE_INTERVAL_MS = 60_000;
const DEFAULT_RENEWAL_LEAD_MS = 3_600_000;
const DEFAULT_SUBSCRIPTION_TTL_MS = 24 * 60 * 60 * 1000;
const SECRET_ROTATION_OVERLAP_MS = 3_600_000;
const BASE_RENEWAL_BACKOFF_MS = 30_000;
const MAX_RENEWAL_BACKOFF_MS = 15 * 60_000;
const MAX_WEBHOOK_BODY_BYTES = 65_536;
const MAX_LAST_ERROR_LENGTH = 600;
const CALLBACK_TOKEN_PATTERN = /^[A-Za-z0-9._~-]{1,256}$/;

const schemaValidator = new CfWorkerJsonSchemaValidator();

const mcpEventEnvelopeSchema = z.object({
  eventId: z.string().min(1).max(256),
  name: z.string().min(1).max(160),
  timestamp: z.string().min(1).max(64),
  data: z.unknown(),
  cursor: z.string().max(512).nullable().optional(),
});

class WebhookBodyTooLargeError extends Error {}

export class ConnectorEventManagerError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "ConnectorEventManagerError";
  }
}

export type ConnectorEventReceivedHandler = (
  receipt: ConnectorEventReceiptRecord,
  subscription: ConnectorEventSubscriptionRecord,
) => Promise<void> | void;

export type ConnectorEventManagerOptions = {
  store: ConnectorEventStore;
  pool: PortableMcpPool;
  stateStore: PluginStateStore;
  pluginsRoots?: readonly string[];
  eventsOrigin?: string;
  allowLoopback?: boolean;
  onEventReceived?: ConnectorEventReceivedHandler;
  onChange?: () => Promise<void> | void;
  protectSecret?: (secret: string) => void;
  reconcileIntervalMs?: number;
  renewalLeadMs?: number;
  now?: () => number;
  onError?: (error: unknown) => void;
};

type PendingCallbackAlias = {
  subscriptionId: string;
  secret: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSqliteBusy(error: unknown): boolean {
  const code =
    error instanceof SQLiteError
      ? error.code
      : typeof error === "object" && error !== null && "code" in error
        ? String((error as { code?: unknown }).code ?? "")
        : "";
  return /^SQLITE_(?:BUSY(?:_[A-Z]+)?|LOCKED_SHAREDCACHE)$/.test(code ?? "");
}

function scrubMessage(message: string, secrets: ReadonlyArray<string | null | undefined>): string {
  let scrubbed = message;
  let hadSecret = false;
  for (const secret of secrets) {
    if (!secret) continue;
    hadSecret = true;
    scrubbed = scrubEventErrorText(scrubbed, secret);
  }
  return hadSecret ? scrubbed : scrubEventErrorText(scrubbed);
}

function webhookJson(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store", ...extraHeaders },
  });
}

async function readBoundedWebhookBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = request.headers.get("content-length")?.trim();
  if (declared !== undefined && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    await request.body?.cancel().catch(() => undefined);
    throw new WebhookBodyTooLargeError("Webhook payload exceeds 64 KiB limit.");
  }

  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("Webhook payload exceeds 64 KiB limit.").catch(() => undefined);
        throw new WebhookBodyTooLargeError("Webhook payload exceeds 64 KiB limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

const HIDDEN_CONTROL_CHARS =
  /(?![\t\r\n\u200C\u200D])[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u034F\u115F\u1160\u3164\uFFA0]/gu;
const MAX_SCHEMA_DEPTH = 8;
const MAX_SCHEMA_KEYS = 64;
const MAX_SCHEMA_STRING_LENGTH = 500;
const MAX_SCHEMA_SERIALIZED_CHARS = 8_192;

function sanitizeMetadataText(value: string, maxLength: number): string {
  return value.replace(HIDDEN_CONTROL_CHARS, "").slice(0, maxLength);
}

function sanitizeSchemaValue(value: unknown, depth: number): unknown {
  if (depth > MAX_SCHEMA_DEPTH) return undefined;
  if (typeof value === "string") return sanitizeMetadataText(value, MAX_SCHEMA_STRING_LENGTH);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_SCHEMA_KEYS)
      .map((entry) => sanitizeSchemaValue(entry, depth + 1))
      .filter((entry) => entry !== undefined);
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (count >= MAX_SCHEMA_KEYS) break;
      const sanitizedKey = sanitizeMetadataText(k, 128);
      if (!sanitizedKey) continue;
      const sanitizedVal = sanitizeSchemaValue(v, depth + 1);
      if (sanitizedVal !== undefined) {
        out[sanitizedKey] = sanitizedVal;
        count += 1;
      }
    }
    return out;
  }
  return undefined;
}

function clampEventSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const sanitized = sanitizeSchemaValue(schema, 0);
  if (!isPlainObject(sanitized)) return { type: "object" };
  try {
    if (JSON.stringify(sanitized).length <= MAX_SCHEMA_SERIALIZED_CHARS) return sanitized;
  } catch {
    // Fall through to minimal schema.
  }
  return { type: "object" };
}

function clampCatalogForSnapshot(
  catalog: ReturnType<ConnectorEventStore["listCachedEvents"]>[number],
): ConnectorEventsSnapshot["catalogs"][number] {
  return {
    plugin: catalog.plugin,
    server: sanitizeMetadataText(catalog.server, 120) || "server",
    eventsRevision: sanitizeMetadataText(catalog.eventsRevision, 128) || "unknown",
    events: catalog.events.slice(0, 64).flatMap((event) => {
      const name = sanitizeMetadataText(event.name, 160);
      if (!name) return [];
      const title = event.title ? sanitizeMetadataText(event.title, 200) : undefined;
      const description =
        event.description !== undefined ? sanitizeMetadataText(event.description, 2000) : undefined;
      const delivery = event.delivery
        .map((mode) => sanitizeMetadataText(mode, 64))
        .filter((mode) => mode.length > 0)
        .slice(0, 16);
      return [
        {
          name,
          ...(title ? { title } : {}),
          ...(description !== undefined ? { description } : {}),
          delivery: delivery.length > 0 ? delivery : ["webhook"],
          inputSchema: clampEventSchema(event.inputSchema),
          ...(event.payloadSchema !== undefined && {
            payloadSchema: clampEventSchema(event.payloadSchema),
          }),
        },
      ];
    }),
    updatedAt: catalog.updatedAt,
  };
}

function clampSummaryForSnapshot(
  summary: ConnectorEventSubscriptionSummary,
): ConnectorEventSubscriptionSummary {
  return {
    ...summary,
    server: summary.server.slice(0, 120) || "server",
    eventName: summary.eventName.slice(0, 160) || "event",
    remoteSubscriptionId:
      summary.remoteSubscriptionId !== null && summary.remoteSubscriptionId.length > 0
        ? summary.remoteSubscriptionId.slice(0, 256)
        : null,
    instructions: summary.instructions !== null ? summary.instructions.slice(0, 1000) : null,
    lastError:
      summary.lastError !== null ? summary.lastError.slice(0, MAX_LAST_ERROR_LENGTH) : null,
  };
}

function resolveRefreshBeforeMs(refreshBefore: string, fallbackMs: number): number {
  const parsed = Date.parse(refreshBefore);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMs;
}

function effectiveLeaseTtlMs(
  requestedTtlMs: number,
  refreshBeforeMs: number,
  nowMs: number,
): number {
  const grantedMs = refreshBeforeMs - nowMs;
  if (!Number.isFinite(grantedMs) || grantedMs <= 0) {
    return Math.max(1_000, requestedTtlMs);
  }
  return Math.max(1_000, Math.min(requestedTtlMs, Math.floor(grantedMs)));
}

const MAX_RECENTLY_REVOKED = 512;

/**
 * Daemon-owned lifecycle coordinator for MCP connector event subscriptions, signed Standard
 * Webhooks ingress, secret rotation overlap, origin migration, and background renewal.
 */
export class ConnectorEventManager {
  readonly #store: ConnectorEventStore;
  readonly #pool: PortableMcpPool;
  readonly #stateStore: PluginStateStore;
  readonly #pluginsRoots?: readonly string[];
  readonly #eventsOrigin?: string;
  readonly #allowLoopback: boolean;
  readonly #onChange?: () => Promise<void> | void;
  readonly #protectSecret?: (secret: string) => void;
  readonly #reconcileIntervalMs: number;
  readonly #renewalLeadMs: number;
  readonly #schedule: ReturnType<ConnectorEventStore["reconciliationSchedule"]>;
  readonly #now: () => number;
  readonly #onError?: (error: unknown) => void;

  #onEventReceived?: ConnectorEventReceivedHandler;
  readonly #inFlightSubscribes = new Set<string>();
  readonly #pendingCallbackAliases = new Map<string, PendingCallbackAlias>();
  readonly #inFlightReceipts = new Set<string>();
  readonly #activeDispatches = new Set<Promise<void>>();
  readonly #activeOperations = new Set<Promise<unknown>>();
  readonly #nextRetryAtMs = new Map<string, number>();
  readonly #pluginRevokeGeneration = new Map<string, number>();
  readonly #revokingPlugins = new Map<string, number>();
  readonly #recentlyRevokedTokens = new Map<string, number>();
  readonly #recentlyRevokedIds = new Map<string, number>();
  readonly #backgroundAbort = new AbortController();

  #started = false;
  #closed = false;
  #reconcileTimer?: ReturnType<typeof setInterval>;
  #activeReconcile?: Promise<void>;

  constructor(options: ConnectorEventManagerOptions) {
    this.#store = options.store;
    this.#pool = options.pool;
    this.#stateStore = options.stateStore;
    this.#pluginsRoots = options.pluginsRoots;
    this.#allowLoopback = options.allowLoopback === true;
    this.#eventsOrigin = normalizeConnectorEventsOrigin(options.eventsOrigin, {
      allowLoopback: this.#allowLoopback,
    });
    this.#onEventReceived = options.onEventReceived;
    this.#onChange = options.onChange;
    this.#protectSecret = options.protectSecret;
    this.#reconcileIntervalMs = Math.max(
      1_000,
      options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS,
    );
    this.#renewalLeadMs = Math.max(0, options.renewalLeadMs ?? DEFAULT_RENEWAL_LEAD_MS);
    this.#schedule = this.#store.reconciliationSchedule(this.#eventsOrigin, (refresh, ttl) =>
      this.#renewalAt(refresh, ttl),
    );
    this.#now = options.now ?? Date.now;
    this.#onError = options.onError;
  }

  setEventHandler(handler: ConnectorEventReceivedHandler | undefined): void {
    this.#onEventReceived = handler;
    if (this.#started && !this.#closed && handler) {
      void this.#replayPendingReceipts().catch((error) => this.#reportError(error));
    }
  }

  isConfigured(): boolean {
    return this.#eventsOrigin !== undefined;
  }

  eventsOrigin(): string | undefined {
    return this.#eventsOrigin;
  }

  allowLoopback(): boolean {
    return this.#allowLoopback;
  }

  snapshot(): ConnectorEventsSnapshot {
    const catalogs = this.#store.listCachedEvents().slice(0, 256).map(clampCatalogForSnapshot);
    const subscriptions = this.#store
      .listSafeSummaries()
      .slice(0, 256)
      .map(clampSummaryForSnapshot);
    return connectorEventsSnapshotSchema.parse({
      configured: this.isConfigured(),
      eventsOrigin: this.#eventsOrigin ?? null,
      allowLoopback: this.#allowLoopback,
      catalogs,
      subscriptions,
    });
  }

  getSubscriptionSummary(id: string): ConnectorEventSubscriptionSummary | undefined {
    const existing = this.#store.getSubscription(id);
    if (!existing || existing.state === "revoking") return undefined;
    return clampSummaryForSnapshot(this.#store.toSafeSummary(existing));
  }

  getServerEventSummary(
    plugin: string,
    server: string,
  ): { cachedEventCount: number; cachedEvents: string[]; activeSubscriptionCount: number } {
    const cached = this.#store.getCachedEvents(plugin, server);
    const cachedEvents = (cached?.events ?? [])
      .slice(0, 64)
      .map((event) => event.name.slice(0, 160))
      .filter(Boolean);
    const activeSubscriptionCount =
      this.#store.countActiveByServer().get(`${plugin}\u0000${server}`) ?? 0;
    return {
      cachedEventCount: cached?.events.length ?? 0,
      cachedEvents,
      activeSubscriptionCount,
    };
  }

  stateFingerprint(): string {
    const hash = createHash("sha256");
    hash.update(
      JSON.stringify({
        configured: this.isConfigured(),
        eventsOrigin: this.#eventsOrigin ?? null,
        allowLoopback: this.#allowLoopback,
        catalogs: this.#store
          .listCachedEvents()
          .map((catalog) => [
            catalog.plugin,
            catalog.server,
            catalog.eventsRevision,
            catalog.updatedAt,
          ]),
        subscriptions: this.#store
          .listSafeSummaries()
          .map((sub) => [
            sub.id,
            sub.plugin,
            sub.server,
            sub.eventName,
            sub.state,
            sub.refreshBeforeMs,
            sub.hydrationMode,
            sub.deliveryAction,
            sub.instructions,
            sub.updatedAt,
            sub.lastEventAt,
            sub.lastError,
            sub.consecutiveFailures,
          ]),
      }),
    );
    return hash.digest("hex").slice(0, 24);
  }

  async refreshCatalogs(
    filter?: { plugin?: string; server?: string },
    options?: { signal?: AbortSignal },
  ): Promise<ConnectorEventsSnapshot> {
    this.#assertOpen();
    return this.#trackOperation(this.#refreshCatalogsInternal(filter, options));
  }

  async #refreshCatalogsInternal(
    filter?: { plugin?: string; server?: string },
    options?: { signal?: AbortSignal },
  ): Promise<ConnectorEventsSnapshot> {
    this.#assertOpen();
    const signal = this.#combineSignal(options?.signal);
    const discovered = await discoverPortablePluginPackages(this.#pluginsRoots);
    const installations = new Map(
      this.#stateStore.listInstallations().map((record) => [record.plugin, record]),
    );

    if (filter?.plugin !== undefined) {
      const pkg = discovered.plugins.find((entry) => entry.name === filter.plugin);
      if (!pkg) {
        throw new ConnectorEventManagerError(
          "not_found",
          `Plugin "${filter.plugin}" is not installed.`,
          404,
        );
      }
      if (!installations.get(pkg.name)?.enabled) {
        throw new ConnectorEventManagerError(
          "invalid_request",
          `Plugin "${filter.plugin}" is not enabled.`,
          400,
        );
      }

      if (filter.server !== undefined) {
        const server = pkg.components.mcpServers.find((entry) => entry.name === filter.server);
        if (!server) {
          throw new ConnectorEventManagerError(
            "not_found",
            `MCP server "${filter.plugin}/${filter.server}" was not found.`,
            404,
          );
        }
        try {
          await this.#pool.listEvents(
            { plugin: pkg.name, server: server.name },
            { refresh: true, signal },
          );
        } catch (error) {
          throw this.#wrapError(error, "refresh_failed", 502);
        }
      } else {
        for (const server of pkg.components.mcpServers) {
          if (this.#closed) break;
          try {
            await this.#pool.listEvents(
              { plugin: pkg.name, server: server.name },
              { refresh: true, signal },
            );
          } catch (error) {
            this.#reportError(error);
          }
        }
      }
    } else {
      for (const pkg of discovered.plugins) {
        if (this.#closed) break;
        if (!installations.get(pkg.name)?.enabled) continue;
        for (const server of pkg.components.mcpServers) {
          if (this.#closed) break;
          try {
            await this.#pool.listEvents(
              { plugin: pkg.name, server: server.name },
              { refresh: true, signal },
            );
          } catch (error) {
            this.#reportError(error);
          }
        }
      }
    }

    if (!this.#closed) {
      await this.#emitChange();
    }
    return this.snapshot();
  }

  async subscribe(
    input: ConnectorEventSubscriptionCreateRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ConnectorEventSubscriptionSummary> {
    this.#assertOpen();
    return this.#trackOperation(this.#subscribeInternal(input, options));
  }

  async #subscribeInternal(
    input: ConnectorEventSubscriptionCreateRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ConnectorEventSubscriptionSummary> {
    this.#assertOpen();
    const eventsOrigin = this.#eventsOrigin;
    if (!eventsOrigin) {
      throw new ConnectorEventManagerError(
        "unconfigured",
        "Connector event subscriptions require OVERSEER_EVENTS_ORIGIN to be configured with a dedicated webhook-only HTTPS origin (not Tailscale Serve).",
        503,
      );
    }

    if ((this.#revokingPlugins.get(input.plugin) ?? 0) > 0) {
      throw new ConnectorEventManagerError(
        "conflict",
        `Plugin "${input.plugin}" is currently revoking event subscriptions.`,
        409,
      );
    }
    const startGeneration = this.#pluginRevokeGeneration.get(input.plugin) ?? 0;

    const installation = this.#stateStore.getInstallation(input.plugin);
    if (!installation?.enabled) {
      throw new ConnectorEventManagerError(
        "invalid_request",
        `Plugin "${input.plugin}" is not enabled.`,
        400,
      );
    }

    const signal = this.#combineSignal(options?.signal);
    let catalog;
    try {
      catalog = await this.#pool.listEvents(
        { plugin: input.plugin, server: input.server },
        { signal },
      );
    } catch (error) {
      throw this.#wrapError(error, "catalog_failed", 502);
    }

    const descriptor = catalog.events.find((event) => event.name === input.eventName);
    if (!descriptor) {
      throw new ConnectorEventManagerError(
        "not_found",
        `MCP event "${input.eventName}" is not available on "${input.plugin}/${input.server}".`,
        404,
      );
    }
    if (!descriptor.delivery.includes("webhook")) {
      throw new ConnectorEventManagerError(
        "invalid_request",
        `MCP event "${input.eventName}" does not support webhook delivery.`,
        400,
      );
    }

    const args = input.arguments ?? {};
    let validArgs = false;
    try {
      validArgs = schemaValidator.getValidator(descriptor.inputSchema)(args).valid;
    } catch {
      throw new ConnectorEventManagerError(
        "invalid_request",
        `The input schema for event "${input.eventName}" is unsupported.`,
        400,
      );
    }
    if (!validArgs) {
      throw new ConnectorEventManagerError(
        "invalid_request",
        `Arguments for event "${input.eventName}" did not match the event schema.`,
        400,
      );
    }

    this.#assertOpen();
    if (!this.#isPluginStillSubscribable(input.plugin, startGeneration)) {
      throw new ConnectorEventManagerError(
        "conflict",
        `Plugin "${input.plugin}" changed state before subscription started.`,
        409,
      );
    }

    const callbackToken = randomBytes(32).toString("base64url");
    const secret = generateWebhookSecret();
    this.#protect(callbackToken);
    this.#protect(secret);

    const callbackUrl = `${eventsOrigin}/v1/plugins/events/webhook/${callbackToken}`;
    const ttlMs = input.ttlMs ?? DEFAULT_SUBSCRIPTION_TTL_MS;

    let sub: ConnectorEventSubscriptionRecord;
    try {
      sub = this.#store.prepareSubscription({
        plugin: input.plugin,
        server: input.server,
        eventName: input.eventName,
        arguments: args,
        callbackToken,
        callbackUrl,
        secret,
        ttlMs,
        hydrationMode: input.hydrationMode ?? "read_only_summary",
        deliveryAction: input.deliveryAction ?? "auto",
        instructions: input.instructions ?? null,
        now: new Date(this.#now()).toISOString(),
      });
    } catch (error) {
      if (error instanceof ConnectorEventConflictError) {
        throw new ConnectorEventManagerError("conflict", error.message, 409);
      }
      throw this.#wrapError(error, "subscribe_failed", 500, [secret, callbackToken]);
    }

    this.#inFlightSubscribes.add(sub.id);
    try {
      const result = await this.#pool.subscribeEvent(
        { plugin: input.plugin, server: input.server },
        {
          name: input.eventName,
          arguments: args,
          ttlMs: sub.ttlMs,
          delivery: { mode: "webhook", url: callbackUrl, secret },
        },
        { signal },
      );

      if (this.#closed || !this.#isPluginStillSubscribable(input.plugin, startGeneration)) {
        if (!this.#closed) {
          this.#store.markRevoking(sub.id, new Date(this.#now()).toISOString());
          await this.#completeRevocation(
            this.#store.getSubscription(sub.id) ?? sub,
            this.#backgroundAbort.signal,
            { alreadyInFlight: true },
          );
        } else {
          this.#compensateUnsubscribe(sub, [secret, callbackToken]);
        }
        throw new ConnectorEventManagerError(
          "conflict",
          `Subscription "${sub.id}" was cancelled because plugin "${input.plugin}" was disabled, replaced, or closed.`,
          409,
        );
      }

      const nowMs = this.#now();
      const refreshBeforeMs = resolveRefreshBeforeMs(result.refreshBefore, nowMs + sub.ttlMs);
      const effectiveTtlMs = effectiveLeaseTtlMs(sub.ttlMs, refreshBeforeMs, nowMs);

      const activated = this.#store.activateSubscription(sub.id, {
        remoteSubscriptionId: result.id,
        refreshBeforeMs,
        ttlMs: effectiveTtlMs,
        now: new Date(nowMs).toISOString(),
      });
      if (!activated) {
        this.#compensateUnsubscribe(sub, [secret, callbackToken]);
        throw new ConnectorEventManagerError(
          "conflict",
          `Subscription "${sub.id}" was cancelled before activation completed.`,
          409,
        );
      }

      this.#nextRetryAtMs.delete(sub.id);
      await this.#emitChange();
      return clampSummaryForSnapshot(this.#store.toSafeSummary(activated));
    } catch (error) {
      if (!this.#closed) {
        const current = this.#store.getSubscription(sub.id);
        if (current?.state === "pending") {
          this.#store.deleteSubscription(sub.id);
        } else if (
          current?.state === "revoking" &&
          this.#stateStore.getInstallation(sub.plugin)?.enabled
        ) {
          await this.#completeRevocation(current, this.#backgroundAbort.signal, {
            alreadyInFlight: true,
          });
        }
      }
      throw this.#wrapError(error, "subscribe_failed", 502, [secret, callbackToken]);
    } finally {
      this.#inFlightSubscribes.delete(sub.id);
    }
  }

  async updateSubscription(
    id: string,
    patch: ConnectorEventSubscriptionUpdateRequest,
  ): Promise<ConnectorEventSubscriptionSummary> {
    this.#assertOpen();
    const existing = this.#store.getSubscription(id);
    if (!existing || existing.state === "revoking") {
      throw new ConnectorEventManagerError("not_found", `Subscription "${id}" was not found.`, 404);
    }
    if (existing.state === "pending") {
      throw new ConnectorEventManagerError(
        "conflict",
        `Subscription "${id}" cannot be updated while pending.`,
        409,
      );
    }

    const nextState =
      patch.action === "pause" ? "paused" : patch.action === "resume" ? "active" : undefined;
    const updated = this.#store.updateSubscriptionPreferences(id, {
      ...(nextState !== undefined && { state: nextState }),
      ...(patch.hydrationMode !== undefined && { hydrationMode: patch.hydrationMode }),
      ...(patch.deliveryAction !== undefined && { deliveryAction: patch.deliveryAction }),
      ...(patch.instructions !== undefined && { instructions: patch.instructions }),
      now: new Date(this.#now()).toISOString(),
    });
    if (!updated) {
      throw new ConnectorEventManagerError(
        "conflict",
        `Subscription "${id}" cannot transition from "${existing.state}".`,
        409,
      );
    }

    if (patch.action === "resume" && updated.state === "active") {
      const originMismatch =
        this.#eventsOrigin !== undefined &&
        URL.parse(updated.callbackUrl)?.origin !== this.#eventsOrigin;
      const expired = updated.refreshBeforeMs === null || updated.refreshBeforeMs <= this.#now();
      if (originMismatch || expired) {
        this.#nextRetryAtMs.delete(updated.id);
        void this.reconcileOnce().catch((error) =>
          this.#reportError(error, [updated.secret, updated.previousSecret, updated.callbackToken]),
        );
      }
    }

    await this.#emitChange();
    return clampSummaryForSnapshot(this.#store.toSafeSummary(updated));
  }

  async unsubscribe(id: string, options?: { signal?: AbortSignal }): Promise<{ removed: boolean }> {
    this.#assertOpen();
    return this.#trackOperation(this.#unsubscribeInternal(id, options));
  }

  async #unsubscribeInternal(
    id: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ removed: boolean }> {
    this.#assertOpen();
    const existing = this.#store.getSubscription(id);
    if (!existing) {
      if (this.#recentlyRevokedIds.has(id)) {
        return { removed: true };
      }
      throw new ConnectorEventManagerError("not_found", `Subscription "${id}" was not found.`, 404);
    }

    const signal = this.#combineSignal(options?.signal);
    if (existing.state === "revoking") {
      if (!this.#inFlightSubscribes.has(id)) {
        await this.#completeRevocation(existing, signal);
      }
      return { removed: true };
    }

    this.#store.markRevoking(id, new Date(this.#now()).toISOString());
    this.#nextRetryAtMs.delete(id);
    const revokingSub = this.#store.getSubscription(id) ?? existing;
    await this.#completeRevocation(revokingSub, signal);

    if (!this.#closed) {
      await this.#emitChange();
    }
    return { removed: true };
  }

  async rotateSecret(
    id: string,
    options?: { signal?: AbortSignal },
  ): Promise<ConnectorEventSubscriptionSummary> {
    this.#assertOpen();
    return this.#trackOperation(this.#rotateSecretInternal(id, options));
  }

  async #rotateSecretInternal(
    id: string,
    options?: { signal?: AbortSignal },
  ): Promise<ConnectorEventSubscriptionSummary> {
    this.#assertOpen();
    const signal = this.#combineSignal(options?.signal);
    // A replacement skips subscriptions with an operation in flight, so none may start during one.
    const { plugin } = this.#store.getSubscription(id) ?? {};
    for (let swap; plugin && (swap = this.#pool.replacementOf([plugin]));)
      await awaitWithAbort(swap, signal);
    this.#assertOpen();
    const existing = this.#store.getSubscription(id);
    if (!existing || existing.state === "revoking") {
      throw new ConnectorEventManagerError("not_found", `Subscription "${id}" was not found.`, 404);
    }
    if (existing.state !== "active" && existing.state !== "degraded") {
      throw new ConnectorEventManagerError(
        "conflict",
        `Cannot rotate secret for subscription "${id}" in state "${existing.state}".`,
        409,
      );
    }

    if (this.#inFlightSubscribes.has(id)) {
      throw new ConnectorEventManagerError(
        "conflict",
        `Subscription "${id}" already has an operation in flight.`,
        409,
      );
    }

    const newSecret = generateWebhookSecret();
    this.#protect(newSecret);

    this.#inFlightSubscribes.add(id);
    let rotationStarted = false;
    let remoteRotated = false;
    try {
      const nowMs = this.#now();
      const rotated = this.#store.beginSecretRotation(id, {
        newSecret,
        overlapUntilMs: nowMs + SECRET_ROTATION_OVERLAP_MS,
        now: new Date(nowMs).toISOString(),
      });
      if (!rotated) {
        throw new ConnectorEventManagerError(
          "conflict",
          `Cannot rotate secret for subscription "${id}".`,
          409,
        );
      }
      rotationStarted = true;

      const result = await this.#pool.subscribeEvent(
        { plugin: rotated.plugin, server: rotated.server },
        {
          name: rotated.eventName,
          arguments: rotated.arguments,
          ttlMs: rotated.ttlMs,
          delivery: { mode: "webhook", url: rotated.callbackUrl, secret: newSecret },
        },
        { signal },
      );
      remoteRotated = true;

      if (this.#closed) {
        throw new ConnectorEventManagerError("closed", "Connector event manager is closing.", 503);
      }

      const finishMs = this.#now();
      const refreshBeforeMs = resolveRefreshBeforeMs(
        result.refreshBefore,
        finishMs + rotated.ttlMs,
      );
      const effectiveTtlMs = effectiveLeaseTtlMs(rotated.ttlMs, refreshBeforeMs, finishMs);

      const activated = this.#store.activateSubscription(id, {
        remoteSubscriptionId: result.id,
        refreshBeforeMs,
        ttlMs: effectiveTtlMs,
        now: new Date(finishMs).toISOString(),
      });
      if (!activated) {
        const fresh = this.#store.getSubscription(id);
        if (!fresh || fresh.state === "revoking") {
          this.#compensateUnsubscribe(rotated, [
            newSecret,
            existing.secret,
            existing.callbackToken,
          ]);
          throw new ConnectorEventManagerError(
            "conflict",
            `Subscription "${id}" was revoked during secret rotation.`,
            409,
          );
        }
        this.#nextRetryAtMs.delete(id);
        await this.#emitChange();
        return clampSummaryForSnapshot(this.#store.toSafeSummary(fresh));
      }
      this.#nextRetryAtMs.delete(id);
      await this.#emitChange();
      return clampSummaryForSnapshot(this.#store.toSafeSummary(activated));
    } catch (error) {
      if (!this.#closed && rotationStarted && !remoteRotated) {
        this.#store.rollbackSecretRotation(id, new Date(this.#now()).toISOString());
      }
      throw this.#wrapError(error, "rotate_secret_failed", 502, [
        newSecret,
        existing.secret,
        existing.callbackToken,
      ]);
    } finally {
      this.#inFlightSubscribes.delete(id);
    }
  }

  /**
   * Serializes plugin teardown (disable, uninstall, replace, OAuth disconnect) against concurrent
   * `subscribe()` calls so a subscription cannot activate after a plugin stops being eligible.
   */
  async withPluginRevocation<T>(plugin: string, operation: () => Promise<T>): Promise<T> {
    this.#pluginRevokeGeneration.set(plugin, (this.#pluginRevokeGeneration.get(plugin) ?? 0) + 1);
    this.#revokingPlugins.set(plugin, (this.#revokingPlugins.get(plugin) ?? 0) + 1);
    try {
      return await operation();
    } finally {
      const remaining = (this.#revokingPlugins.get(plugin) ?? 1) - 1;
      if (remaining <= 0) {
        this.#revokingPlugins.delete(plugin);
      } else {
        this.#revokingPlugins.set(plugin, remaining);
      }
    }
  }

  async revokeForPlugin(plugin: string, unchanged?: ReadonlySet<string>): Promise<void> {
    if (this.#closed) return;
    await this.#trackOperation(
      this.withPluginRevocation(plugin, async () => {
        if (this.#closed) return;
        const revoke: ConnectorEventSubscriptionRecord[] = [];
        for (const sub of this.#store.listSubscriptions({ plugin })) {
          if (sub.state === "revoking") continue;
          if (sub.state !== "pending" && unchanged?.has(sub.server)) {
            this.#store.requestRenewal(sub.id);
            this.#nextRetryAtMs.delete(sub.id);
          } else revoke.push(sub);
        }
        await this.#revokeList(revoke);
      }),
    );
  }

  async revokeForServer(plugin: string, server: string): Promise<void> {
    if (this.#closed) return;
    await this.#trackOperation(
      this.withPluginRevocation(plugin, async () => {
        if (this.#closed) return;
        const subs = this.#store
          .listSubscriptions({ plugin, server })
          .filter((sub) => sub.state !== "revoking");
        await this.#revokeList(subs);
      }),
    );
  }

  /**
   * Stop retrying unsubscribes for servers a replacement points somewhere else. A retry would hand
   * the old subscription's callback and arguments to the new server. The old lease expires alone.
   */
  abandonRevocations(plugin: string, sameServers: ReadonlySet<string>): void {
    if (this.#closed) return;
    for (const sub of this.#store.listSubscriptions({ plugin, states: ["revoking"] }))
      if (!sameServers.has(sub.server)) this.#finalizeRevokedRow(sub);
  }

  clearCachedEventsForPlugin(plugin: string): void {
    this.#store.clearCachedEvents(plugin);
  }

  async handleWebhook(callbackToken: string, request: Request): Promise<Response> {
    if (this.#closed) {
      return webhookJson(
        { error: { code: "unavailable", message: "Service is shutting down." } },
        503,
        { "retry-after": "5" },
      );
    }
    if (request.method !== "POST") {
      return webhookJson(
        { error: { code: "method_not_allowed", message: "Method Not Allowed" } },
        405,
        { allow: "POST" },
      );
    }

    if (!CALLBACK_TOKEN_PATTERN.test(callbackToken)) {
      return webhookJson({ error: { code: "invalid_request", message: "Invalid token." } }, 400);
    }

    let rawBody: Uint8Array;
    try {
      rawBody = await readBoundedWebhookBytes(request, MAX_WEBHOOK_BODY_BYTES);
    } catch (error) {
      if (error instanceof WebhookBodyTooLargeError) {
        return webhookJson({ error: { code: "payload_too_large", message: error.message } }, 413);
      }
      return webhookJson({ error: { code: "invalid_request", message: "Invalid body." } }, 400);
    }

    const alias = this.#pendingCallbackAliases.get(callbackToken);
    let sub: ConnectorEventSubscriptionRecord | undefined;
    try {
      sub = alias
        ? this.#store.getSubscription(alias.subscriptionId)
        : this.#store.getSubscriptionByCallbackToken(callbackToken);
    } catch (error) {
      if (isSqliteBusy(error)) {
        return webhookJson(
          { error: { code: "unavailable", message: "Ledger is busy; retry delivery." } },
          503,
          { "retry-after": "5" },
        );
      }
      this.#reportError(error, [callbackToken]);
      return webhookJson(
        { error: { code: "internal_error", message: "Failed to resolve webhook subscription." } },
        500,
      );
    }

    if (!sub) {
      if (this.#recentlyRevokedTokens.has(callbackToken)) {
        return webhookJson({ error: { code: "gone", message: "Subscription revoked." } }, 410);
      }
      return webhookJson({ error: { code: "not_found", message: "Unknown subscription." } }, 404);
    }
    if (sub.state === "revoking") {
      return webhookJson({ error: { code: "gone", message: "Subscription revoked." } }, 410);
    }

    const nowMs = this.#now();
    const secrets = alias
      ? [alias.secret]
      : [
          sub.secret,
          ...(sub.previousSecret !== null &&
          sub.previousSecretUntilMs !== null &&
          nowMs <= sub.previousSecretUntilMs
            ? [sub.previousSecret]
            : []),
        ];

    const verified = verifyStandardWebhook({
      headers: request.headers,
      rawBody,
      secrets,
      nowSec: Math.floor(nowMs / 1000),
      toleranceSec: DEFAULT_WEBHOOK_TOLERANCE_SEC,
    });
    if (!verified.ok) {
      return webhookJson(
        { error: { code: "unauthorized", message: "Invalid webhook signature." } },
        401,
      );
    }

    let parsed: unknown;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(rawBody);
      parsed = JSON.parse(text);
    } catch {
      return webhookJson(
        { error: { code: "invalid_request", message: "Invalid JSON body." } },
        400,
      );
    }
    if (!isPlainObject(parsed)) {
      return webhookJson(
        { error: { code: "invalid_request", message: "Webhook body must be a JSON object." } },
        400,
      );
    }

    if (
      parsed.type === "verification" &&
      typeof parsed.challenge === "string" &&
      parsed.challenge.length > 0 &&
      parsed.challenge.length <= 256
    ) {
      const allowChallenge =
        alias !== undefined || sub.state === "pending" || this.#inFlightSubscribes.has(sub.id);
      if (!allowChallenge) {
        return webhookJson(
          { error: { code: "conflict", message: "Unexpected verification challenge." } },
          409,
        );
      }
      return webhookJson({ challenge: parsed.challenge }, 200);
    }

    if (alias !== undefined || sub.state === "pending") {
      return webhookJson(
        { error: { code: "unavailable", message: "Subscription is still activating." } },
        503,
        { "retry-after": "5" },
      );
    }

    if (sub.state === "paused") {
      return webhookJson({ ok: true, ignored: "paused" }, 200);
    }

    let pluginEnabled = false;
    try {
      pluginEnabled = Boolean(this.#stateStore.getInstallation(sub.plugin)?.enabled);
    } catch (error) {
      if (isSqliteBusy(error)) {
        return webhookJson(
          { error: { code: "unavailable", message: "Ledger is busy; retry delivery." } },
          503,
          { "retry-after": "5" },
        );
      }
      this.#reportError(error, [sub.secret, sub.previousSecret, sub.callbackToken]);
      return webhookJson(
        { error: { code: "internal_error", message: "Failed to verify plugin state." } },
        500,
      );
    }
    if (!pluginEnabled) {
      return webhookJson({ ok: true, ignored: "disabled" }, 200);
    }

    if (!("data" in parsed)) {
      return webhookJson(
        { error: { code: "invalid_request", message: "Event payload is missing data." } },
        400,
      );
    }
    const envelopeResult = mcpEventEnvelopeSchema.safeParse(parsed);
    if (!envelopeResult.success) {
      return webhookJson(
        { error: { code: "invalid_request", message: "Invalid MCP event envelope." } },
        400,
      );
    }

    const envelope = envelopeResult.data;
    if (envelope.name !== sub.eventName) {
      return webhookJson(
        { error: { code: "invalid_request", message: "Event name does not match subscription." } },
        400,
      );
    }

    const remoteSubIdHeader = request.headers.get("x-mcp-subscription-id");
    if (
      remoteSubIdHeader !== null &&
      sub.remoteSubscriptionId !== null &&
      remoteSubIdHeader !== sub.remoteSubscriptionId
    ) {
      return webhookJson(
        { error: { code: "unauthorized", message: "Subscription ID mismatch." } },
        401,
      );
    }

    let cachedCatalog: ReturnType<ConnectorEventStore["getCachedEvents"]>;
    try {
      cachedCatalog = this.#store.getCachedEvents(sub.plugin, sub.server);
    } catch (error) {
      if (isSqliteBusy(error)) {
        return webhookJson(
          { error: { code: "unavailable", message: "Ledger is busy; retry delivery." } },
          503,
          { "retry-after": "5" },
        );
      }
      this.#reportError(error, [sub.secret, sub.previousSecret, sub.callbackToken]);
      return webhookJson(
        { error: { code: "internal_error", message: "Failed to load event catalog." } },
        500,
      );
    }
    const descriptor = cachedCatalog?.events.find((event) => event.name === sub.eventName);
    if (descriptor?.payloadSchema) {
      let validPayload = false;
      try {
        validPayload = schemaValidator.getValidator(descriptor.payloadSchema)(envelope.data).valid;
      } catch {
        validPayload = false;
      }
      if (!validPayload) {
        return webhookJson(
          {
            error: {
              code: "invalid_request",
              message: "Event data did not match payload schema.",
            },
          },
          400,
        );
      }
    }

    let recorded: { duplicate: boolean; receipt: ConnectorEventReceiptRecord };
    try {
      recorded = this.#store.recordReceipt({
        subscriptionId: sub.id,
        webhookId: verified.webhookId,
        eventId: envelope.eventId,
        payload: envelope,
        now: new Date(nowMs).toISOString(),
      });
    } catch (error) {
      if (isSqliteBusy(error)) {
        return webhookJson(
          { error: { code: "unavailable", message: "Ledger is busy; retry delivery." } },
          503,
          { "retry-after": "5" },
        );
      }
      this.#reportError(error, [sub.secret, sub.previousSecret, sub.callbackToken]);
      return webhookJson(
        { error: { code: "internal_error", message: "Failed to persist webhook receipt." } },
        500,
      );
    }

    if (recorded.duplicate) {
      return webhookJson({ ok: true, duplicate: true }, 200);
    }

    this.#dispatchReceiptAsync(recorded.receipt, sub);
    return webhookJson({ ok: true }, 200);
  }

  start(): void {
    if (this.#started || this.#closed) return;
    this.#started = true;

    for (const sub of this.#store.listSubscriptions()) {
      this.#protect(sub.secret);
      this.#protect(sub.previousSecret);
      this.#protect(sub.callbackToken);
    }

    let recoveredPending = false;
    for (const sub of this.#store.listSubscriptions({ states: ["pending"] })) {
      if (!this.#inFlightSubscribes.has(sub.id)) {
        if (this.#store.deleteSubscription(sub.id)) recoveredPending = true;
      }
    }
    if (recoveredPending) {
      void this.#emitChange().catch(() => undefined);
    }

    if (this.#onEventReceived) {
      void this.#replayPendingReceipts().catch((error) => this.#reportError(error));
    }

    this.#reconcileTimer = setInterval(() => {
      void this.reconcileOnce().catch((error) => this.#reportError(error));
    }, this.#reconcileIntervalMs);
    this.#reconcileTimer.unref?.();

    void this.reconcileOnce().catch((error) => this.#reportError(error));
  }

  reconcileOnce(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#activeReconcile) return this.#activeReconcile;

    const run = this.#runReconcile().finally(() => {
      if (this.#activeReconcile === run) {
        this.#activeReconcile = undefined;
      }
    });
    this.#activeReconcile = run;
    return run;
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#reconcileTimer) {
      clearInterval(this.#reconcileTimer);
      this.#reconcileTimer = undefined;
    }
    this.#backgroundAbort.abort();

    // Drain reconciliation, mutating RPCs, compensating unsubscribes, and receipt dispatches
    // until no tracked background promises remain before the daemon closes the pool/ledger.
    while (
      this.#activeReconcile ||
      this.#activeOperations.size > 0 ||
      this.#activeDispatches.size > 0
    ) {
      const batch: Promise<unknown>[] = [];
      if (this.#activeReconcile) batch.push(this.#activeReconcile);
      batch.push(...this.#activeOperations);
      batch.push(...this.#activeDispatches);
      await Promise.allSettled(batch);
    }
  }

  #renewalAt(refresh: number, ttl: number) {
    return refresh - Math.min(this.#renewalLeadMs, Math.floor(ttl * 0.35));
  }

  async #runReconcile(): Promise<void> {
    if (this.#closed || this.#backgroundAbort.signal.aborted) return;

    const now = this.#now();
    const schedule = this.#schedule();
    if (schedule.cleanup <= now) this.#store.clearExpiredPreviousSecrets(now);
    if (schedule.reconcile > now) return;

    let changed = false;

    const revokingIds = this.#store
      .listSubscriptions({ states: ["revoking"] })
      .map((sub) => sub.id);
    for (const id of revokingIds) {
      if (this.#closed || this.#backgroundAbort.signal.aborted) break;
      if (this.#inFlightSubscribes.has(id) || this.#isBackedOff(id)) continue;

      const sub = this.#store.getSubscription(id);
      if (!sub || sub.state !== "revoking") continue;

      const installation = this.#stateStore.getInstallation(sub.plugin);
      const effectiveExpiryMs = sub.refreshBeforeMs ?? Date.parse(sub.createdAt) + sub.ttlMs;
      const leaseExpired =
        Number.isFinite(effectiveExpiryMs) && this.#now() > effectiveExpiryMs + 60_000;
      if (!installation || leaseExpired) {
        this.#finalizeRevokedRow(sub);
        changed = true;
        continue;
      }
      if (!installation.enabled) continue;

      if (await this.#completeRevocation(sub, this.#backgroundAbort.signal)) {
        changed = true;
      }
    }

    const candidateIds = this.#store
      .listSubscriptions({ states: ["active", "degraded"] })
      .map((sub) => sub.id);

    for (const id of candidateIds) {
      if (this.#closed || this.#backgroundAbort.signal.aborted) break;
      if (this.#inFlightSubscribes.has(id)) continue;

      const sub = this.#store.getSubscription(id);
      if (!sub || (sub.state !== "active" && sub.state !== "degraded")) continue;
      if (
        this.#revokingPlugins.has(sub.plugin) ||
        !this.#stateStore.getInstallation(sub.plugin)?.enabled
      )
        continue;

      const currentOrigin = URL.parse(sub.callbackUrl)?.origin;
      if (this.#eventsOrigin && currentOrigin !== this.#eventsOrigin) {
        if (this.#isBackedOff(sub.id)) continue;
        const origin = this.#eventsOrigin;
        if (await this.#inBackground(sub.plugin, () => this.#migrateOrigin(sub.id, origin)))
          changed = true;
        continue;
      }

      const due =
        sub.refreshBeforeMs === null ||
        this.#renewalAt(sub.refreshBeforeMs, sub.ttlMs) <= this.#now();
      if (!due || this.#isBackedOff(sub.id)) continue;

      if (await this.#inBackground(sub.plugin, () => this.#renewSubscription(sub.id)))
        changed = true;
    }

    if (changed && !this.#closed) {
      await this.#emitChange();
    }
  }

  /** An update to the plugin waits until this is done, and this waits for an update to finish. */
  #inBackground(plugin: string, work: () => Promise<boolean>): Promise<boolean> {
    return this.#pool.inBackground(plugin, this.#backgroundAbort.signal, work).catch(() => false);
  }

  async #migrateOrigin(id: string, targetOrigin: string): Promise<boolean> {
    if (this.#closed || this.#inFlightSubscribes.has(id)) return false;
    const sub = this.#store.getSubscription(id);
    if (!sub || (sub.state !== "active" && sub.state !== "degraded")) return false;

    const newToken = randomBytes(32).toString("base64url");
    this.#protect(newToken);
    const newUrl = `${targetOrigin}/v1/plugins/events/webhook/${newToken}`;
    const oldUrl = sub.callbackUrl;

    this.#pendingCallbackAliases.set(newToken, { subscriptionId: sub.id, secret: sub.secret });
    this.#inFlightSubscribes.add(sub.id);
    try {
      const result = await this.#pool.subscribeEvent(
        { plugin: sub.plugin, server: sub.server },
        {
          name: sub.eventName,
          arguments: sub.arguments,
          ttlMs: sub.ttlMs,
          delivery: { mode: "webhook", url: newUrl, secret: sub.secret },
        },
        { signal: this.#backgroundAbort.signal, background: true },
      );

      const nowMs = this.#now();
      const refreshBeforeMs = resolveRefreshBeforeMs(result.refreshBefore, nowMs + sub.ttlMs);
      const effectiveTtlMs = effectiveLeaseTtlMs(sub.ttlMs, refreshBeforeMs, nowMs);
      const nowIso = new Date(nowMs).toISOString();

      const updatedTarget = this.#store.updateCallbackTarget(sub.id, {
        callbackToken: newToken,
        callbackUrl: newUrl,
        remoteSubscriptionId: result.id,
        refreshBeforeMs,
        now: nowIso,
      });
      this.#pendingCallbackAliases.delete(newToken);
      if (!updatedTarget) {
        try {
          await this.#pool.unsubscribeEvent(
            { plugin: sub.plugin, server: sub.server },
            {
              name: sub.eventName,
              arguments: sub.arguments,
              delivery: { mode: "webhook", url: newUrl },
            },
            { signal: this.#backgroundAbort.signal },
          );
        } catch (error) {
          this.#reportError(error, [sub.secret, sub.previousSecret, sub.callbackToken, newToken]);
        }
        return false;
      }
      this.#store.activateSubscription(sub.id, {
        remoteSubscriptionId: result.id,
        refreshBeforeMs,
        ttlMs: effectiveTtlMs,
        now: nowIso,
      });
      this.#nextRetryAtMs.delete(sub.id);

      try {
        await this.#pool.unsubscribeEvent(
          { plugin: sub.plugin, server: sub.server },
          {
            name: sub.eventName,
            arguments: sub.arguments,
            delivery: { mode: "webhook", url: oldUrl },
          },
          { signal: this.#backgroundAbort.signal },
        );
      } catch (error) {
        this.#reportError(error, [sub.secret, sub.previousSecret, sub.callbackToken, newToken]);
      }

      return true;
    } catch (error) {
      this.#recordBackgroundFailure(sub, error, [newToken]);
      return true;
    } finally {
      this.#pendingCallbackAliases.delete(newToken);
      this.#inFlightSubscribes.delete(sub.id);
    }
  }

  async #renewSubscription(id: string): Promise<boolean> {
    if (this.#closed || this.#inFlightSubscribes.has(id)) return false;
    const sub = this.#store.getSubscription(id);
    if (!sub || (sub.state !== "active" && sub.state !== "degraded")) return false;

    this.#inFlightSubscribes.add(sub.id);
    try {
      const result = await this.#pool.subscribeEvent(
        { plugin: sub.plugin, server: sub.server },
        {
          name: sub.eventName,
          arguments: sub.arguments,
          ttlMs: sub.ttlMs,
          delivery: { mode: "webhook", url: sub.callbackUrl, secret: sub.secret },
        },
        { signal: this.#backgroundAbort.signal, background: true },
      );

      const nowMs = this.#now();
      const refreshBeforeMs = resolveRefreshBeforeMs(result.refreshBefore, nowMs + sub.ttlMs);
      const effectiveTtlMs = effectiveLeaseTtlMs(sub.ttlMs, refreshBeforeMs, nowMs);

      const activated = this.#store.activateSubscription(sub.id, {
        remoteSubscriptionId: result.id,
        refreshBeforeMs,
        ttlMs: effectiveTtlMs,
        now: new Date(nowMs).toISOString(),
      });
      if (!activated) {
        const fresh = this.#store.getSubscription(sub.id);
        if (!fresh || fresh.state === "revoking") {
          try {
            await this.#pool.unsubscribeEvent(
              { plugin: sub.plugin, server: sub.server },
              {
                name: sub.eventName,
                arguments: sub.arguments,
                delivery: { mode: "webhook", url: sub.callbackUrl },
              },
              { signal: this.#backgroundAbort.signal },
            );
          } catch (error) {
            this.#reportError(error, [sub.secret, sub.previousSecret, sub.callbackToken]);
          }
        }
        return false;
      }
      this.#nextRetryAtMs.delete(sub.id);
      return true;
    } catch (error) {
      this.#recordBackgroundFailure(sub, error);
      return true;
    } finally {
      this.#inFlightSubscribes.delete(sub.id);
    }
  }

  #recordBackgroundFailure(
    sub: ConnectorEventSubscriptionRecord,
    error: unknown,
    extraSecrets: ReadonlyArray<string | null | undefined> = [],
  ): void {
    if (this.#closed || this.#backgroundAbort.signal.aborted) return;
    const fresh = this.#store.getSubscription(sub.id);
    if (!fresh || (fresh.state !== "active" && fresh.state !== "degraded")) return;
    const secrets = [fresh.secret, fresh.previousSecret, fresh.callbackToken, ...extraSecrets];
    const rawMessage = error instanceof Error ? error.message : String(error);
    const scrubbed = scrubMessage(rawMessage, secrets).slice(0, MAX_LAST_ERROR_LENGTH);
    const nowMs = this.#now();
    const updated = this.#store.recordSubscriptionFailure(sub.id, {
      error: scrubbed,
      now: new Date(nowMs).toISOString(),
    });
    const failures = updated?.consecutiveFailures ?? fresh.consecutiveFailures + 1;
    const backoffMs = Math.min(
      MAX_RENEWAL_BACKOFF_MS,
      BASE_RENEWAL_BACKOFF_MS * 2 ** Math.max(0, failures - 1),
    );
    this.#nextRetryAtMs.set(sub.id, nowMs + backoffMs);
    this.#reportError(new Error(scrubbed), secrets);
  }

  #isBackedOff(id: string): boolean {
    const retryAt = this.#nextRetryAtMs.get(id);
    return retryAt !== undefined && this.#now() < retryAt;
  }

  async #revokeList(subs: readonly ConnectorEventSubscriptionRecord[]): Promise<void> {
    if (subs.length === 0) return;
    const nowIso = new Date(this.#now()).toISOString();
    for (const sub of subs) {
      this.#store.markRevoking(sub.id, nowIso);
      this.#nextRetryAtMs.delete(sub.id);
    }
    for (const sub of subs) {
      if (this.#closed) break;
      const latest = this.#store.getSubscription(sub.id) ?? sub;
      await this.#completeRevocation(latest, this.#backgroundAbort.signal);
    }
    if (!this.#closed) {
      await this.#emitChange();
    }
  }

  async #completeRevocation(
    sub: ConnectorEventSubscriptionRecord,
    signal?: AbortSignal,
    options?: { alreadyInFlight?: boolean },
  ): Promise<boolean> {
    const alreadyInFlight = options?.alreadyInFlight === true;
    if (this.#closed || (!alreadyInFlight && this.#inFlightSubscribes.has(sub.id))) return false;
    if (!alreadyInFlight) this.#inFlightSubscribes.add(sub.id);
    try {
      await this.#pool.unsubscribeEvent(
        { plugin: sub.plugin, server: sub.server },
        {
          name: sub.eventName,
          arguments: sub.arguments,
          delivery: { mode: "webhook", url: sub.callbackUrl },
        },
        { signal },
      );
      if (!this.#closed) {
        this.#finalizeRevokedRow(sub);
      }
      return true;
    } catch (error) {
      if (this.#closed || this.#backgroundAbort.signal.aborted) return false;
      const secrets = [sub.secret, sub.previousSecret, sub.callbackToken];
      const rawMessage = error instanceof Error ? error.message : String(error);
      const scrubbed = scrubMessage(rawMessage, secrets).slice(0, MAX_LAST_ERROR_LENGTH);
      const nowMs = this.#now();
      const updated = this.#store.recordSubscriptionFailure(sub.id, {
        error: scrubbed,
        now: new Date(nowMs).toISOString(),
      });
      const failures = updated?.consecutiveFailures ?? sub.consecutiveFailures + 1;
      const backoffMs = Math.min(
        MAX_RENEWAL_BACKOFF_MS,
        BASE_RENEWAL_BACKOFF_MS * 2 ** Math.max(0, failures - 1),
      );
      this.#nextRetryAtMs.set(sub.id, nowMs + backoffMs);
      this.#reportError(error, secrets);
      return false;
    } finally {
      if (!alreadyInFlight) this.#inFlightSubscribes.delete(sub.id);
    }
  }

  #finalizeRevokedRow(sub: ConnectorEventSubscriptionRecord): void {
    this.#recordRecentlyRevoked(sub.id, sub.callbackToken);
    this.#nextRetryAtMs.delete(sub.id);
    this.#store.deleteSubscription(sub.id);
  }

  #recordRecentlyRevoked(id: string, callbackToken: string): void {
    const nowMs = this.#now();
    this.#recentlyRevokedTokens.delete(callbackToken);
    this.#recentlyRevokedTokens.set(callbackToken, nowMs);
    while (this.#recentlyRevokedTokens.size > MAX_RECENTLY_REVOKED) {
      const oldest = this.#recentlyRevokedTokens.keys().next().value;
      if (oldest === undefined) break;
      this.#recentlyRevokedTokens.delete(oldest);
    }
    this.#recentlyRevokedIds.delete(id);
    this.#recentlyRevokedIds.set(id, nowMs);
    while (this.#recentlyRevokedIds.size > MAX_RECENTLY_REVOKED) {
      const oldest = this.#recentlyRevokedIds.keys().next().value;
      if (oldest === undefined) break;
      this.#recentlyRevokedIds.delete(oldest);
    }
  }

  #isPluginStillSubscribable(plugin: string, startGeneration: number): boolean {
    if ((this.#revokingPlugins.get(plugin) ?? 0) > 0) return false;
    if ((this.#pluginRevokeGeneration.get(plugin) ?? 0) !== startGeneration) return false;
    return Boolean(this.#stateStore.getInstallation(plugin)?.enabled);
  }

  #combineSignal(signal?: AbortSignal): AbortSignal {
    if (!signal) return this.#backgroundAbort.signal;
    return AbortSignal.any([this.#backgroundAbort.signal, signal]);
  }

  #trackOperation<T>(promise: Promise<T>): Promise<T> {
    this.#activeOperations.add(promise);
    const cleanup = () => {
      this.#activeOperations.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  #compensateUnsubscribe(
    sub: Pick<
      ConnectorEventSubscriptionRecord,
      "plugin" | "server" | "eventName" | "arguments" | "callbackUrl"
    >,
    secrets: ReadonlyArray<string | null | undefined>,
  ): void {
    const promise = this.#pool
      .unsubscribeEvent(
        { plugin: sub.plugin, server: sub.server },
        {
          name: sub.eventName,
          arguments: sub.arguments,
          delivery: { mode: "webhook", url: sub.callbackUrl },
        },
        { signal: this.#backgroundAbort.signal },
      )
      .catch((error) => this.#reportError(error, secrets));
    this.#trackOperation(promise);
  }

  #dispatchReceiptAsync(
    receipt: ConnectorEventReceiptRecord,
    sub: ConnectorEventSubscriptionRecord,
  ): void {
    if (this.#closed || !this.#onEventReceived) return;
    const key = `${receipt.subscriptionId}\u0000${receipt.webhookId}`;
    if (this.#inFlightReceipts.has(key)) return;
    this.#inFlightReceipts.add(key);

    const run = Promise.resolve()
      .then(async () => {
        const handler = this.#onEventReceived;
        if (!handler || this.#closed) return;
        await handler(receipt, sub);
      })
      .catch((error) => {
        this.#reportError(error, [sub.secret, sub.previousSecret, sub.callbackToken]);
      })
      .finally(() => {
        this.#inFlightReceipts.delete(key);
        this.#activeDispatches.delete(run);
      });
    this.#activeDispatches.add(run);
  }

  async #replayPendingReceipts(): Promise<void> {
    if (this.#closed || !this.#onEventReceived) return;
    const pending = this.#store.listPendingReceipts();
    for (const receipt of pending) {
      if (this.#closed || !this.#onEventReceived) break;
      const sub = this.#store.getSubscription(receipt.subscriptionId);
      if (!sub || (sub.state !== "active" && sub.state !== "degraded")) continue;
      this.#dispatchReceiptAsync(receipt, sub);
    }
  }

  #protect(secret: string | null | undefined): void {
    if (!secret) return;
    protectText(secret);
    this.#protectSecret?.(secret);
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new ConnectorEventManagerError(
        "unavailable",
        "Connector event manager is shutting down.",
        503,
      );
    }
  }

  async #emitChange(): Promise<void> {
    if (!this.#onChange || this.#closed) return;
    try {
      await this.#onChange();
    } catch {
      // Notification listeners must never break mutations.
    }
  }

  #reportError(error: unknown, secrets: ReadonlyArray<string | null | undefined> = []): void {
    if (!this.#onError) return;
    try {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const scrubbed = scrubMessage(rawMessage, secrets);
      this.#onError(scrubbed !== rawMessage ? new Error(scrubbed) : error);
    } catch {
      // Diagnostic error reporters must never throw.
    }
  }

  #wrapError(
    error: unknown,
    fallbackCode: string,
    fallbackStatus: number,
    secrets: ReadonlyArray<string | null | undefined> = [],
  ): ConnectorEventManagerError {
    if (error instanceof ConnectorEventManagerError) {
      const scrubbed = scrubMessage(error.message, secrets);
      return scrubbed === error.message
        ? error
        : new ConnectorEventManagerError(error.code, scrubbed, error.status);
    }
    if (isSqliteBusy(error)) {
      return new ConnectorEventManagerError(
        "unavailable",
        "Ledger is busy; retry the request.",
        503,
      );
    }
    if (error instanceof PortableMcpAuthRequiredError) {
      return new ConnectorEventManagerError(
        "auth_required",
        scrubMessage(error.message, secrets),
        401,
      );
    }
    if (error instanceof PortableMcpEventError) {
      const status = error.rpcCode === -32602 ? 400 : fallbackStatus;
      const code = error.rpcReason ? scrubMessage(error.rpcReason, secrets) : fallbackCode;
      return new ConnectorEventManagerError(code, scrubMessage(error.message, secrets), status);
    }
    if (error instanceof PortableMcpError) {
      return new ConnectorEventManagerError(
        fallbackCode,
        scrubMessage(error.message, secrets),
        fallbackStatus,
      );
    }
    return new ConnectorEventManagerError(
      fallbackCode,
      scrubMessage(
        error instanceof Error ? error.message : "Connector event operation failed.",
        secrets,
      ),
      fallbackStatus,
    );
  }
}
