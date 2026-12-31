import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ledgerHint } from "./ledger-hint.ts";
import { canonicalJson } from "./portable-mcp-target.ts";

export type ConnectorEventHydrationMode = "pointer_only" | "read_only_summary";
export type ConnectorEventDeliveryAction = "auto" | "nudge" | "badge" | "silent";
export type ConnectorEventSubscriptionState =
  | "pending"
  | "active"
  | "degraded"
  | "paused"
  | "revoking";
export type ConnectorEventReceiptDispatchState = "pending" | "dispatched" | "failed";

export type CachedMcpEvent = {
  name: string;
  title?: string;
  description?: string;
  delivery: string[];
  inputSchema: Record<string, unknown>;
  payloadSchema?: Record<string, unknown>;
};

export type CachedMcpEventCatalogRecord = {
  plugin: string;
  server: string;
  eventsRevision: string;
  events: CachedMcpEvent[];
  updatedAt: string;
};

/**
 * Safe subscription shape for clients and logs. It structurally omits the callback token, callback
 * URL, current and previous HMAC secrets, and the canonical argument key.
 */
export type ConnectorEventSubscriptionSummary = {
  id: string;
  plugin: string;
  server: string;
  eventName: string;
  arguments: Record<string, unknown>;
  remoteSubscriptionId: string | null;
  state: ConnectorEventSubscriptionState;
  ttlMs: number;
  refreshBeforeMs: number | null;
  hydrationMode: ConnectorEventHydrationMode;
  deliveryAction: ConnectorEventDeliveryAction;
  instructions: string | null;
  createdAt: string;
  updatedAt: string;
  lastEventAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
};

/** Internal daemon record. Never hand this to a client or a log sink. */
export type ConnectorEventSubscriptionRecord = ConnectorEventSubscriptionSummary & {
  canonicalArgsKey: string;
  callbackToken: string;
  callbackUrl: string;
  secret: string;
  previousSecret: string | null;
  previousSecretUntilMs: number | null;
};

export type ConnectorEventReceiptRecord = {
  subscriptionId: string;
  webhookId: string;
  eventId: string;
  payload: unknown;
  receivedAt: string;
  dispatchState: ConnectorEventReceiptDispatchState;
  dispatchError: string | null;
  dispatchedAt: string | null;
};

/** States that hold the one-live-subscription slot for a (server, event, arguments) key. */
const liveStatesSql = `('pending', 'active', 'degraded', 'paused')`;
/** States that occupy a server's subscription budget. */
const countedStatesSql = `('active', 'degraded', 'paused')`;

const DEFAULT_MAX_RETAINED_RECEIPTS = 500;
const DEFAULT_PENDING_RECEIPT_LIMIT = 100;
const DEFAULT_RECEIPT_LIMIT = 100;
const DEFAULT_MARK_DEGRADED_AFTER = 3;

const cachedMcpEventSchema = z.object({
  name: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  delivery: z.array(z.string()),
  inputSchema: z.record(z.string(), z.unknown()),
  payloadSchema: z.record(z.string(), z.unknown()).optional(),
});

export class ConnectorEventConflictError extends Error {}

/** Deterministic key for one subscription's arguments, matching the partial unique index. */
export function canonicalEventArgumentsKey(args: Record<string, unknown> | undefined): string {
  return canonicalJson(JSON.parse(JSON.stringify(args ?? {})) as unknown);
}

/**
 * Schema 63: durable MCP connector event subscriptions, their cached event catalogs, and received
 * webhook receipts. Idempotent so an interrupted upgrade can run again.
 */
export function migrateConnectorEventStore(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS portable_mcp_event_cache (
      plugin TEXT NOT NULL,
      server TEXT NOT NULL,
      events_revision TEXT NOT NULL,
      catalog_json TEXT NOT NULL CHECK (json_valid(catalog_json)),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (plugin, server)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS connector_event_subscriptions (
      id TEXT PRIMARY KEY,
      plugin TEXT NOT NULL,
      server TEXT NOT NULL,
      event_name TEXT NOT NULL,
      arguments_json TEXT NOT NULL CHECK (json_valid(arguments_json)),
      canonical_args_key TEXT NOT NULL,
      callback_token TEXT NOT NULL UNIQUE,
      callback_url TEXT NOT NULL,
      secret TEXT NOT NULL,
      previous_secret TEXT,
      previous_secret_until_ms INTEGER,
      remote_subscription_id TEXT,
      state TEXT NOT NULL
        CHECK (state IN ('pending', 'active', 'degraded', 'paused', 'revoking')),
      ttl_ms INTEGER NOT NULL CHECK (ttl_ms > 0),
      refresh_before_ms INTEGER,
      hydration_mode TEXT NOT NULL DEFAULT 'read_only_summary'
        CHECK (hydration_mode IN ('pointer_only', 'read_only_summary')),
      delivery_action TEXT NOT NULL DEFAULT 'auto'
        CHECK (delivery_action IN ('auto', 'nudge', 'badge', 'silent')),
      instructions TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_event_at TEXT,
      last_error TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0)
    ) STRICT;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_connector_event_subs_active_key
      ON connector_event_subscriptions (plugin, server, event_name, canonical_args_key)
      WHERE state IN ${liveStatesSql};
    CREATE INDEX IF NOT EXISTS idx_connector_event_subs_server
      ON connector_event_subscriptions (plugin, server);
    CREATE INDEX IF NOT EXISTS idx_connector_event_subs_renewal
      ON connector_event_subscriptions (state, refresh_before_ms);

    CREATE TABLE IF NOT EXISTS connector_event_receipts (
      subscription_id TEXT NOT NULL
        REFERENCES connector_event_subscriptions(id) ON DELETE CASCADE,
      webhook_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
      received_at TEXT NOT NULL,
      dispatch_state TEXT NOT NULL DEFAULT 'pending'
        CHECK (dispatch_state IN ('pending', 'dispatched', 'failed')),
      dispatch_error TEXT,
      dispatched_at TEXT,
      PRIMARY KEY (subscription_id, webhook_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_connector_event_receipts_dispatch
      ON connector_event_receipts (dispatch_state, received_at);
    CREATE INDEX IF NOT EXISTS idx_connector_event_receipts_subscription
      ON connector_event_receipts (subscription_id, received_at);
  `);
}

type EventCacheRow = {
  plugin: string;
  server: string;
  events_revision: string;
  catalog_json: string;
  updated_at: string;
};

type SubscriptionRow = {
  id: string;
  plugin: string;
  server: string;
  event_name: string;
  arguments_json: string;
  canonical_args_key: string;
  callback_token: string;
  callback_url: string;
  secret: string;
  previous_secret: string | null;
  previous_secret_until_ms: number | null;
  remote_subscription_id: string | null;
  state: string;
  ttl_ms: number;
  refresh_before_ms: number | null;
  hydration_mode: string;
  delivery_action: string;
  instructions: string | null;
  created_at: string;
  updated_at: string;
  last_event_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
};

type ReceiptRow = {
  subscription_id: string;
  webhook_id: string;
  event_id: string;
  payload_json: string;
  received_at: string;
  dispatch_state: string;
  dispatch_error: string | null;
  dispatched_at: string | null;
};

const subscriptionColumns = `id, plugin, server, event_name, arguments_json, canonical_args_key,
  callback_token, callback_url, secret, previous_secret, previous_secret_until_ms,
  remote_subscription_id, state, ttl_ms, refresh_before_ms, hydration_mode, delivery_action,
  instructions, created_at, updated_at, last_event_at, last_error, consecutive_failures`;

const receiptColumns = `subscription_id, webhook_id, event_id, payload_json, received_at,
  dispatch_state, dispatch_error, dispatched_at`;

function mapEventCatalog(row: EventCacheRow): CachedMcpEventCatalogRecord | undefined {
  let events: CachedMcpEvent[];
  try {
    events = z.array(cachedMcpEventSchema).parse(JSON.parse(row.catalog_json));
  } catch {
    return undefined;
  }
  return {
    plugin: row.plugin,
    server: row.server,
    eventsRevision: row.events_revision,
    events,
    updatedAt: row.updated_at,
  };
}

function mapSubscription(row: SubscriptionRow): ConnectorEventSubscriptionRecord {
  return {
    id: row.id,
    plugin: row.plugin,
    server: row.server,
    eventName: row.event_name,
    arguments: JSON.parse(row.arguments_json) as Record<string, unknown>,
    canonicalArgsKey: row.canonical_args_key,
    callbackToken: row.callback_token,
    callbackUrl: row.callback_url,
    secret: row.secret,
    previousSecret: row.previous_secret,
    previousSecretUntilMs: row.previous_secret_until_ms,
    remoteSubscriptionId: row.remote_subscription_id,
    state: row.state as ConnectorEventSubscriptionState,
    ttlMs: row.ttl_ms,
    refreshBeforeMs: row.refresh_before_ms,
    hydrationMode: row.hydration_mode as ConnectorEventHydrationMode,
    deliveryAction: row.delivery_action as ConnectorEventDeliveryAction,
    instructions: row.instructions,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastEventAt: row.last_event_at,
    lastError: row.last_error,
    consecutiveFailures: row.consecutive_failures,
  };
}

function mapReceipt(row: ReceiptRow): ConnectorEventReceiptRecord {
  return {
    subscriptionId: row.subscription_id,
    webhookId: row.webhook_id,
    eventId: row.event_id,
    payload: JSON.parse(row.payload_json) as unknown,
    receivedAt: row.received_at,
    dispatchState: row.dispatch_state as ConnectorEventReceiptDispatchState,
    dispatchError: row.dispatch_error,
    dispatchedAt: row.dispatched_at,
  };
}

/**
 * Durable MCP connector event state on the ledger's shared connection (ADR 0004): the cached event
 * catalog per plugin server, the subscription lifecycle with rotating HMAC secrets, and an
 * at-most-once receipt log that deduplicates webhook redeliveries across restarts.
 */
export class ConnectorEventStore {
  readonly #database: Database;

  constructor(database: Database) {
    this.#database = database;
  }

  /** Keep only deadlines, never the secret-bearing subscriptions or their callback URLs. */
  reconciliationSchedule(
    origin: string | undefined,
    renewalAt: (refresh: number, ttl: number) => number,
  ) {
    return ledgerHint(this.#database, () => {
      let cleanup = Infinity;
      let reconcile = Infinity;
      const subscriptions = this.#database
        .query<
          Pick<
            SubscriptionRow,
            "previous_secret_until_ms" | "state" | "callback_url" | "refresh_before_ms" | "ttl_ms"
          >,
          []
        >(
          `SELECT previous_secret_until_ms, state, callback_url, refresh_before_ms, ttl_ms
           FROM connector_event_subscriptions`,
        )
        .all();
      for (const sub of subscriptions) {
        cleanup = Math.min(cleanup, sub.previous_secret_until_ms ?? Infinity);
        if (sub.state === "revoking") reconcile = -Infinity;
        if (sub.state !== "active" && sub.state !== "degraded") continue;
        if (
          sub.refresh_before_ms === null ||
          (origin && URL.parse(sub.callback_url)?.origin !== origin)
        )
          reconcile = -Infinity;
        else reconcile = Math.min(reconcile, renewalAt(sub.refresh_before_ms, sub.ttl_ms));
      }
      return { cleanup, reconcile };
    });
  }

  #transaction<T>(operation: () => T): T {
    return this.#database.transaction(operation).immediate();
  }

  /** Cached event catalog for one plugin MCP server, or undefined when absent or unreadable. */
  getCachedEvents(plugin: string, server: string): CachedMcpEventCatalogRecord | undefined {
    const row = this.#database
      .query<EventCacheRow, [string, string]>(
        `SELECT plugin, server, events_revision, catalog_json, updated_at
         FROM portable_mcp_event_cache WHERE plugin = ? AND server = ?`,
      )
      .get(plugin, server);
    return row ? mapEventCatalog(row) : undefined;
  }

  listCachedEvents(
    filter: { plugin?: string; server?: string } = {},
  ): CachedMcpEventCatalogRecord[] {
    const conditions: string[] = [];
    const parameters: string[] = [];
    if (filter.plugin !== undefined) {
      conditions.push("plugin = ?");
      parameters.push(filter.plugin);
    }
    if (filter.server !== undefined) {
      conditions.push("server = ?");
      parameters.push(filter.server);
    }
    const where = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
    return this.#database
      .query<EventCacheRow, string[]>(
        `SELECT plugin, server, events_revision, catalog_json, updated_at
         FROM portable_mcp_event_cache${where} ORDER BY plugin, server`,
      )
      .all(...parameters)
      .flatMap((row) => {
        const catalog = mapEventCatalog(row);
        return catalog ? [catalog] : [];
      });
  }

  saveCachedEvents(
    plugin: string,
    server: string,
    eventsRevision: string,
    events: readonly CachedMcpEvent[],
    now = new Date().toISOString(),
  ): CachedMcpEventCatalogRecord {
    const validated = z.array(cachedMcpEventSchema).parse(events);
    this.#database.run(
      `INSERT INTO portable_mcp_event_cache
         (plugin, server, events_revision, catalog_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (plugin, server) DO UPDATE SET
         events_revision = excluded.events_revision,
         catalog_json = excluded.catalog_json,
         updated_at = excluded.updated_at`,
      [plugin, server, eventsRevision, JSON.stringify(validated), now],
    );
    return this.getCachedEvents(plugin, server)!;
  }

  clearCachedEvents(plugin: string, server?: string): void {
    if (server !== undefined) {
      this.#database.run("DELETE FROM portable_mcp_event_cache WHERE plugin = ? AND server = ?", [
        plugin,
        server,
      ]);
      return;
    }
    this.#database.run("DELETE FROM portable_mcp_event_cache WHERE plugin = ?", [plugin]);
  }

  /**
   * Inserts a `pending` subscription before the daemon calls the remote MCP server. Throws
   * `ConnectorEventConflictError` when a live subscription already holds the same key.
   */
  prepareSubscription(input: {
    id?: string;
    plugin: string;
    server: string;
    eventName: string;
    arguments?: Record<string, unknown>;
    callbackToken: string;
    callbackUrl: string;
    secret: string;
    ttlMs: number;
    hydrationMode?: ConnectorEventHydrationMode;
    deliveryAction?: ConnectorEventDeliveryAction;
    instructions?: string | null;
    now?: string;
  }): ConnectorEventSubscriptionRecord {
    const now = input.now ?? new Date().toISOString();
    const argumentsJson = JSON.stringify(input.arguments ?? {});
    const canonicalArgsKey = canonicalEventArgumentsKey(input.arguments);
    const id = input.id ?? randomUUID();

    return this.#transaction(() => {
      const existing = this.findActiveByKey(
        input.plugin,
        input.server,
        input.eventName,
        input.arguments,
      );
      if (existing) {
        throw new ConnectorEventConflictError(
          `A ${existing.state} subscription already covers ${input.plugin}/${input.server}/${input.eventName}.`,
        );
      }

      this.#database.run(
        `INSERT INTO connector_event_subscriptions
           (id, plugin, server, event_name, arguments_json, canonical_args_key, callback_token,
            callback_url, secret, state, ttl_ms, hydration_mode, delivery_action, instructions,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.plugin,
          input.server,
          input.eventName,
          argumentsJson,
          canonicalArgsKey,
          input.callbackToken,
          input.callbackUrl,
          input.secret,
          input.ttlMs,
          input.hydrationMode ?? "read_only_summary",
          input.deliveryAction ?? "auto",
          input.instructions ?? null,
          now,
          now,
        ],
      );

      return this.getSubscription(id)!;
    });
  }

  /** Keep the existing callback live through a compatible upgrade, including a daemon restart. */
  requestRenewal(id: string): void {
    this.#database.run(
      "UPDATE connector_event_subscriptions SET refresh_before_ms = NULL WHERE id = ? AND state IN ('active', 'degraded', 'paused')",
      [id],
    );
  }

  /** Marks a `pending`, `degraded` or `active` subscription active after a remote subscription. */
  activateSubscription(
    id: string,
    input: { remoteSubscriptionId: string; refreshBeforeMs: number; ttlMs?: number; now?: string },
  ): ConnectorEventSubscriptionRecord | undefined {
    const now = input.now ?? new Date().toISOString();
    return this.#transaction(() => {
      const existing = this.getSubscription(id);
      if (!existing || !["pending", "active", "degraded"].includes(existing.state))
        return undefined;
      this.#database.run(
        `UPDATE connector_event_subscriptions
         SET state = 'active', remote_subscription_id = ?, refresh_before_ms = ?,
             ttl_ms = COALESCE(?, ttl_ms), last_error = NULL, consecutive_failures = 0, updated_at = ?
         WHERE id = ?`,
        [input.remoteSubscriptionId, input.refreshBeforeMs, input.ttlMs ?? null, now, id],
      );
      return this.getSubscription(id);
    });
  }

  /**
   * Counts a refresh or delivery failure. An `active` subscription degrades once it reaches
   * `markDegradedAfter` consecutive failures; `pending`, `paused` and `revoking` keep their state.
   */
  recordSubscriptionFailure(
    id: string,
    input: { error: string; markDegradedAfter?: number; now?: string },
  ): ConnectorEventSubscriptionRecord | undefined {
    const now = input.now ?? new Date().toISOString();
    return this.#transaction(() => {
      const existing = this.getSubscription(id);
      if (!existing) return undefined;
      const consecutiveFailures = existing.consecutiveFailures + 1;
      const threshold = input.markDegradedAfter ?? DEFAULT_MARK_DEGRADED_AFTER;
      const state =
        existing.state === "active" && consecutiveFailures >= threshold
          ? "degraded"
          : existing.state;
      this.#database.run(
        `UPDATE connector_event_subscriptions
         SET state = ?, last_error = ?, consecutive_failures = ?, updated_at = ?
         WHERE id = ?`,
        [state, input.error, consecutiveFailures, now, id],
      );
      return this.getSubscription(id);
    });
  }

  /** Keeps the current secret valid during an overlap window while the new one goes live. */
  beginSecretRotation(
    id: string,
    input: { newSecret: string; overlapUntilMs: number; now?: string },
  ): ConnectorEventSubscriptionRecord | undefined {
    const now = input.now ?? new Date().toISOString();
    return this.#transaction(() => {
      const existing = this.getSubscription(id);
      if (!existing || existing.state === "revoking") return undefined;
      this.#database.run(
        `UPDATE connector_event_subscriptions
         SET previous_secret = secret, previous_secret_until_ms = ?, secret = ?, updated_at = ?
         WHERE id = ?`,
        [input.overlapUntilMs, input.newSecret, now, id],
      );
      return this.getSubscription(id);
    });
  }

  /** Restores the pre-rotation secret after a rotation RPC failed before the remote switched. */
  rollbackSecretRotation(
    id: string,
    now = new Date().toISOString(),
  ): ConnectorEventSubscriptionRecord | undefined {
    return this.#transaction(() => {
      const existing = this.getSubscription(id);
      if (!existing) return undefined;
      if (existing.previousSecret === null) return existing;
      this.#database.run(
        `UPDATE connector_event_subscriptions
         SET secret = previous_secret, previous_secret = NULL, previous_secret_until_ms = NULL,
             updated_at = ?
         WHERE id = ?`,
        [now, id],
      );
      return this.getSubscription(id);
    });
  }

  /** Drops overlap secrets whose window has closed. Returns the number of rows cleared. */
  clearExpiredPreviousSecrets(nowMs: number): number {
    const result = this.#database.run(
      `UPDATE connector_event_subscriptions
       SET previous_secret = NULL, previous_secret_until_ms = NULL
       WHERE previous_secret_until_ms IS NOT NULL AND previous_secret_until_ms <= ?`,
      [nowMs],
    );
    return result.changes;
  }

  /** Repoints a subscription after `OVERSEER_EVENTS_ORIGIN` changes and the daemon re-subscribes. */
  updateCallbackTarget(
    id: string,
    input: {
      callbackToken: string;
      callbackUrl: string;
      remoteSubscriptionId?: string;
      refreshBeforeMs?: number;
      now?: string;
    },
  ): ConnectorEventSubscriptionRecord | undefined {
    const now = input.now ?? new Date().toISOString();
    return this.#transaction(() => {
      const existing = this.getSubscription(id);
      if (!existing || existing.state === "revoking") return undefined;
      this.#database.run(
        `UPDATE connector_event_subscriptions
         SET callback_token = ?, callback_url = ?,
             remote_subscription_id = COALESCE(?, remote_subscription_id),
             refresh_before_ms = COALESCE(?, refresh_before_ms), updated_at = ?
         WHERE id = ?`,
        [
          input.callbackToken,
          input.callbackUrl,
          input.remoteSubscriptionId ?? null,
          input.refreshBeforeMs ?? null,
          now,
          id,
        ],
      );
      return this.getSubscription(id);
    });
  }

  /**
   * User-facing preferences. Pausing is allowed from `active` or `degraded`; resuming is allowed
   * from `paused`. Any other state transition returns undefined, so `pending` and `revoking` can
   * only move through the subscription lifecycle.
   */
  updateSubscriptionPreferences(
    id: string,
    input: {
      state?: "paused" | "active";
      hydrationMode?: ConnectorEventHydrationMode;
      deliveryAction?: ConnectorEventDeliveryAction;
      instructions?: string | null;
      now?: string;
    },
  ): ConnectorEventSubscriptionRecord | undefined {
    const now = input.now ?? new Date().toISOString();
    return this.#transaction(() => {
      const existing = this.getSubscription(id);
      if (!existing) return undefined;
      if (input.state !== undefined && input.state !== existing.state) {
        if (input.state === "paused" && !["active", "degraded"].includes(existing.state)) {
          return undefined;
        }
        if (input.state === "active" && existing.state !== "paused") return undefined;
      }

      const assignments = ["state = ?", "updated_at = ?"];
      const parameters: (string | null)[] = [input.state ?? existing.state, now];
      if (input.hydrationMode !== undefined) {
        assignments.push("hydration_mode = ?");
        parameters.push(input.hydrationMode);
      }
      if (input.deliveryAction !== undefined) {
        assignments.push("delivery_action = ?");
        parameters.push(input.deliveryAction);
      }
      if (input.instructions !== undefined) {
        assignments.push("instructions = ?");
        parameters.push(input.instructions);
      }
      this.#database.run(
        `UPDATE connector_event_subscriptions SET ${assignments.join(", ")} WHERE id = ?`,
        [...parameters, id],
      );
      return this.getSubscription(id);
    });
  }

  /**
   * Frees the live key while the row stays readable, so stale webhooks can still answer `410 Gone`
   * and the reconciler can finish revoking the remote subscription.
   */
  markRevoking(
    id: string,
    now = new Date().toISOString(),
  ): ConnectorEventSubscriptionRecord | undefined {
    return this.#transaction(() => {
      const existing = this.getSubscription(id);
      if (!existing) return undefined;
      if (existing.state !== "revoking") {
        this.#database.run(
          "UPDATE connector_event_subscriptions SET state = 'revoking', updated_at = ? WHERE id = ?",
          [now, id],
        );
      }
      return this.getSubscription(id);
    });
  }

  /** Hard-deletes a subscription and, by cascade, its receipts. */
  deleteSubscription(id: string): boolean {
    return (
      this.#database.run("DELETE FROM connector_event_subscriptions WHERE id = ?", [id]).changes > 0
    );
  }

  getSubscription(id: string): ConnectorEventSubscriptionRecord | undefined {
    const row = this.#database
      .query<SubscriptionRow, [string]>(
        `SELECT ${subscriptionColumns} FROM connector_event_subscriptions WHERE id = ?`,
      )
      .get(id);
    return row ? mapSubscription(row) : undefined;
  }

  getSubscriptionByCallbackToken(
    callbackToken: string,
  ): ConnectorEventSubscriptionRecord | undefined {
    const row = this.#database
      .query<SubscriptionRow, [string]>(
        `SELECT ${subscriptionColumns} FROM connector_event_subscriptions WHERE callback_token = ?`,
      )
      .get(callbackToken);
    return row ? mapSubscription(row) : undefined;
  }

  findActiveByKey(
    plugin: string,
    server: string,
    eventName: string,
    args?: Record<string, unknown>,
  ): ConnectorEventSubscriptionRecord | undefined {
    const row = this.#database
      .query<SubscriptionRow, [string, string, string, string]>(
        `SELECT ${subscriptionColumns} FROM connector_event_subscriptions
         WHERE plugin = ? AND server = ? AND event_name = ? AND canonical_args_key = ?
           AND state IN ${liveStatesSql}`,
      )
      .get(plugin, server, eventName, canonicalEventArgumentsKey(args));
    return row ? mapSubscription(row) : undefined;
  }

  listSubscriptions(
    filter: {
      plugin?: string;
      server?: string;
      states?: ConnectorEventSubscriptionState[];
    } = {},
  ): ConnectorEventSubscriptionRecord[] {
    const conditions: string[] = [];
    const parameters: string[] = [];
    if (filter.plugin !== undefined) {
      conditions.push("plugin = ?");
      parameters.push(filter.plugin);
    }
    if (filter.server !== undefined) {
      conditions.push("server = ?");
      parameters.push(filter.server);
    }
    if (filter.states !== undefined) {
      if (filter.states.length === 0) return [];
      conditions.push(`state IN (${filter.states.map(() => "?").join(", ")})`);
      parameters.push(...filter.states);
    }
    const where = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
    return this.#database
      .query<SubscriptionRow, string[]>(
        `SELECT ${subscriptionColumns} FROM connector_event_subscriptions${where}
         ORDER BY created_at, id`,
      )
      .all(...parameters)
      .map(mapSubscription);
  }

  /** Subscriptions shaped for clients, revoking rows hidden unless explicitly requested. */
  listSafeSummaries(
    filter: { plugin?: string; server?: string; includeRevoking?: boolean } = {},
  ): ConnectorEventSubscriptionSummary[] {
    return this.listSubscriptions({
      ...(filter.plugin !== undefined && { plugin: filter.plugin }),
      ...(filter.server !== undefined && { server: filter.server }),
    })
      .filter((record) => filter.includeRevoking === true || record.state !== "revoking")
      .map((record) => this.toSafeSummary(record));
  }

  toSafeSummary(record: ConnectorEventSubscriptionRecord): ConnectorEventSubscriptionSummary {
    return {
      id: record.id,
      plugin: record.plugin,
      server: record.server,
      eventName: record.eventName,
      arguments: record.arguments,
      remoteSubscriptionId: record.remoteSubscriptionId,
      state: record.state,
      ttlMs: record.ttlMs,
      refreshBeforeMs: record.refreshBeforeMs,
      hydrationMode: record.hydrationMode,
      deliveryAction: record.deliveryAction,
      instructions: record.instructions,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      lastEventAt: record.lastEventAt,
      lastError: record.lastError,
      consecutiveFailures: record.consecutiveFailures,
    };
  }

  /** `active` and `degraded` subscriptions due for a refresh before or at `nowMs + leadMs`. */
  listDueForRenewal(nowMs: number, leadMs = 0): ConnectorEventSubscriptionRecord[] {
    return this.#database
      .query<SubscriptionRow, [number]>(
        `SELECT ${subscriptionColumns} FROM connector_event_subscriptions
         WHERE state IN ('active', 'degraded')
           AND (refresh_before_ms IS NULL OR refresh_before_ms <= ?)
         ORDER BY (refresh_before_ms IS NULL), refresh_before_ms, created_at, id`,
      )
      .all(nowMs + leadMs)
      .map(mapSubscription);
  }

  listForPlugin(plugin: string): ConnectorEventSubscriptionRecord[] {
    return this.listSubscriptions({ plugin });
  }

  /**
   * Budgeted subscriptions per plugin server, keyed `${plugin}\0${server}`. Counts `active`,
   * `degraded` and `paused` rows: the states that still hold a remote subscription.
   */
  countActiveByServer(): Map<string, number> {
    const rows = this.#database
      .query<{ plugin: string; server: string; count: number }, []>(
        `SELECT plugin, server, COUNT(*) AS count FROM connector_event_subscriptions
         WHERE state IN ${countedStatesSql} GROUP BY plugin, server ORDER BY plugin, server`,
      )
      .all();
    return new Map(rows.map((row) => [`${row.plugin}\u0000${row.server}`, row.count]));
  }

  /**
   * Records one webhook delivery in a single `BEGIN IMMEDIATE` transaction. A redelivery of the same
   * `(subscription, webhook)` pair reports `duplicate: true` and changes nothing, so a crash after
   * processing cannot dispatch the same event twice.
   */
  recordReceipt(input: {
    subscriptionId: string;
    webhookId: string;
    eventId: string;
    payload: unknown;
    now?: string;
    maxRetainedPerSubscription?: number;
  }): { duplicate: boolean; receipt: ConnectorEventReceiptRecord } {
    const now = input.now ?? new Date().toISOString();
    const retained = input.maxRetainedPerSubscription ?? DEFAULT_MAX_RETAINED_RECEIPTS;
    if (!Number.isSafeInteger(retained) || retained < 1) {
      throw new Error(`Invalid receipt retention ${retained}`);
    }
    const payloadJson = JSON.stringify(input.payload ?? null);

    return this.#transaction(() => {
      const inserted = this.#database.run(
        `INSERT INTO connector_event_receipts
           (subscription_id, webhook_id, event_id, payload_json, received_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (subscription_id, webhook_id) DO NOTHING`,
        [input.subscriptionId, input.webhookId, input.eventId, payloadJson, now],
      );
      const receipt = this.#getReceipt(input.subscriptionId, input.webhookId);
      if (!receipt) throw new Error("The connector event receipt was not persisted.");
      if (inserted.changes === 0) return { duplicate: true, receipt };

      this.#database.run(
        "UPDATE connector_event_subscriptions SET last_event_at = ? WHERE id = ?",
        [now, input.subscriptionId],
      );
      // Trim only finished receipts: a `pending` row is still owed a dispatch after a restart.
      this.#database.run(
        `DELETE FROM connector_event_receipts
         WHERE subscription_id = ? AND dispatch_state <> 'pending'
           AND rowid NOT IN (
             SELECT rowid FROM connector_event_receipts
             WHERE subscription_id = ? AND dispatch_state <> 'pending'
             ORDER BY received_at DESC, rowid DESC LIMIT ?
           )`,
        [input.subscriptionId, input.subscriptionId, retained],
      );
      return { duplicate: false, receipt };
    });
  }

  /** Settles a receipt as delivered and clears any earlier dispatch error. */
  markReceiptDispatched(
    subscriptionId: string,
    webhookId: string,
    now = new Date().toISOString(),
  ): void {
    this.#database.run(
      `UPDATE connector_event_receipts
       SET dispatch_state = 'dispatched', dispatch_error = NULL, dispatched_at = ?
       WHERE subscription_id = ? AND webhook_id = ?`,
      [now, subscriptionId, webhookId],
    );
  }

  /**
   * Atomically settles a batch of receipts as delivered in one SQLite transaction, together with
   * what `alongside` saves.
   */
  markReceiptsDispatched(
    subscriptionId: string,
    webhookIds: readonly string[],
    alongside?: () => void,
  ): void {
    if (webhookIds.length === 0) return;
    const now = new Date().toISOString();
    this.#transaction(() => {
      alongside?.();
      for (const webhookId of webhookIds) {
        this.#database.run(
          `UPDATE connector_event_receipts
           SET dispatch_state = 'dispatched', dispatch_error = NULL, dispatched_at = ?
           WHERE subscription_id = ? AND webhook_id = ?`,
          [now, subscriptionId, webhookId],
        );
      }
    });
  }

  /**
   * Settles a receipt as failed. `dispatchedAt` records when the attempt finished, so a failure is
   * distinguishable from a receipt that is still `pending` after a crash.
   */
  markReceiptFailed(
    subscriptionId: string,
    webhookId: string,
    error: string,
    now = new Date().toISOString(),
  ): void {
    this.#database.run(
      `UPDATE connector_event_receipts
       SET dispatch_state = 'failed', dispatch_error = ?, dispatched_at = ?
       WHERE subscription_id = ? AND webhook_id = ?`,
      [error, now, subscriptionId, webhookId],
    );
  }

  /** The same for a batch of receipts that failed. */
  markReceiptsFailed(
    subscriptionId: string,
    webhookIds: readonly string[],
    error: string,
    alongside?: () => void,
  ): void {
    if (webhookIds.length === 0) return;
    const now = new Date().toISOString();
    this.#transaction(() => {
      alongside?.();
      for (const webhookId of webhookIds) {
        this.#database.run(
          `UPDATE connector_event_receipts
           SET dispatch_state = 'failed', dispatch_error = ?, dispatched_at = ?
           WHERE subscription_id = ? AND webhook_id = ?`,
          [error, now, subscriptionId, webhookId],
        );
      }
    });
  }

  /** Receipts still owed a dispatch, oldest first so crash recovery drains in arrival order. */
  listPendingReceipts(limit = DEFAULT_PENDING_RECEIPT_LIMIT): ConnectorEventReceiptRecord[] {
    return this.#database
      .query<ReceiptRow, [number]>(
        `SELECT ${receiptColumns} FROM connector_event_receipts
         WHERE dispatch_state = 'pending' ORDER BY received_at, rowid LIMIT ?`,
      )
      .all(limit)
      .map(mapReceipt);
  }

  /** One subscription's receipts, newest first. */
  listReceiptsForSubscription(
    subscriptionId: string,
    limit = DEFAULT_RECEIPT_LIMIT,
  ): ConnectorEventReceiptRecord[] {
    return this.#database
      .query<ReceiptRow, [string, number]>(
        `SELECT ${receiptColumns} FROM connector_event_receipts
         WHERE subscription_id = ? ORDER BY received_at DESC, rowid DESC LIMIT ?`,
      )
      .all(subscriptionId, limit)
      .map(mapReceipt);
  }

  #getReceipt(subscriptionId: string, webhookId: string): ConnectorEventReceiptRecord | undefined {
    const row = this.#database
      .query<ReceiptRow, [string, string]>(
        `SELECT ${receiptColumns} FROM connector_event_receipts
         WHERE subscription_id = ? AND webhook_id = ?`,
      )
      .get(subscriptionId, webhookId);
    return row ? mapReceipt(row) : undefined;
  }
}
