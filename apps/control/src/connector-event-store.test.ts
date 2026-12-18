import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConnectorEventConflictError,
  ConnectorEventStore,
  canonicalEventArgumentsKey,
  migrateConnectorEventStore,
  type CachedMcpEvent,
  type ConnectorEventSubscriptionRecord,
} from "./connector-event-store.ts";
import { Ledger, SCHEMA_VERSION } from "./ledger.ts";

const connectorEventTables = [
  "connector_event_receipts",
  "connector_event_subscriptions",
  "portable_mcp_event_cache",
];

const cachedEvents: CachedMcpEvent[] = [
  {
    name: "pull_request.opened",
    title: "Pull request opened",
    description: "A pull request was opened in a watched repository.",
    delivery: ["webhook"],
    inputSchema: { type: "object", properties: { repo: { type: "string" } } },
  },
  {
    name: "issue.comment",
    delivery: ["webhook", "poll"],
    inputSchema: { type: "object" },
    payloadSchema: { type: "object", properties: { body: { type: "string" } } },
  },
];

type SubscriptionInput = Parameters<ConnectorEventStore["prepareSubscription"]>[0];

function prepare(
  store: ConnectorEventStore,
  overrides: Partial<SubscriptionInput> = {},
): ConnectorEventSubscriptionRecord {
  return store.prepareSubscription({
    plugin: "heliasar",
    server: "github",
    eventName: "pull_request.opened",
    ttlMs: 3_600_000,
    callbackToken: "callback-token-1",
    callbackUrl: "https://events.example.test/v1/connector-events/callback-token-1",
    secret: "secret-1",
    ...overrides,
  });
}

function makeLedger() {
  const dir = mkdtempSync(join(tmpdir(), "overseer-connector-events-"));
  const path = join(dir, "ledger.sqlite");
  const ledger = new Ledger(path);
  return {
    dir,
    path,
    ledger,
    [Symbol.dispose]() {
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("schema 62 upgrades to 63 with the connector event tables usable", () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-connector-events-"));
  const path = join(dir, "ledger.sqlite");
  try {
    const first = new Ledger(path);
    first.database.exec(`
      DROP TABLE connector_event_receipts;
      DROP TABLE connector_event_subscriptions;
      DROP TABLE portable_mcp_event_cache;
      PRAGMA user_version = 62;
    `);
    first.close();

    const upgraded = new Ledger(path);
    try {
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(63);
      expect(upgraded.database.query("PRAGMA user_version").get()).toEqual({
        user_version: SCHEMA_VERSION,
      });
      const tables = upgraded.database
        .query<{ name: string }, string[]>(
          `SELECT name FROM sqlite_master
           WHERE type = 'table' AND name IN (?, ?, ?) ORDER BY name`,
        )
        .all(...connectorEventTables);
      expect(tables.map((table) => table.name)).toEqual(connectorEventTables);

      const store = upgraded.connectorEvents;
      store.saveCachedEvents("heliasar", "github", "rev-1", cachedEvents);
      const subscription = prepare(store);
      const receipt = store.recordReceipt({
        subscriptionId: subscription.id,
        webhookId: "webhook-1",
        eventId: "event-1",
        payload: { repo: "overseer" },
      });
      expect(receipt.duplicate).toBe(false);
      expect(store.listPendingReceipts()).toHaveLength(1);
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("caches the event catalog per plugin server and survives a reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-connector-events-"));
  const path = join(dir, "ledger.sqlite");
  try {
    const first = new Ledger(path);
    try {
      const store = first.connectorEvents;
      expect(store.getCachedEvents("heliasar", "github")).toBeUndefined();

      const saved = store.saveCachedEvents("heliasar", "github", "rev-1", cachedEvents);
      expect(saved).toEqual({
        plugin: "heliasar",
        server: "github",
        eventsRevision: "rev-1",
        events: cachedEvents,
        updatedAt: saved.updatedAt,
      });
      store.saveCachedEvents("heliasar", "linear", "rev-linear", cachedEvents.slice(0, 1));
      store.saveCachedEvents("other-plugin", "github", "rev-other", []);

      expect(store.listCachedEvents({ plugin: "heliasar" })).toHaveLength(2);
      expect(store.listCachedEvents({ server: "github" })).toHaveLength(2);
      expect(store.listCachedEvents({ plugin: "heliasar", server: "github" })).toHaveLength(1);

      store.saveCachedEvents("heliasar", "github", "rev-2", cachedEvents.slice(1));
      const replaced = store.getCachedEvents("heliasar", "github");
      expect(replaced?.eventsRevision).toBe("rev-2");
      expect(replaced?.events).toEqual(cachedEvents.slice(1));

      // A catalog row that no longer parses is treated as absent instead of crashing a client.
      first.database.run(
        "UPDATE portable_mcp_event_cache SET catalog_json = ? WHERE plugin = 'other-plugin'",
        [JSON.stringify({ not: "an array" })],
      );
      expect(store.getCachedEvents("other-plugin", "github")).toBeUndefined();
      expect(store.listCachedEvents({ plugin: "other-plugin" })).toEqual([]);

      store.clearCachedEvents("heliasar", "linear");
      expect(store.getCachedEvents("heliasar", "linear")).toBeUndefined();
    } finally {
      first.close();
    }

    const reopened = new Ledger(path);
    try {
      expect(reopened.connectorEvents.getCachedEvents("heliasar", "github")?.events).toEqual(
        cachedEvents.slice(1),
      );
      // The corrupt catalog row stays skipped after the reopen.
      expect(reopened.connectorEvents.listCachedEvents()).toHaveLength(1);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one live subscription per event key, freed once revoking", () => {
  using ctx = makeLedger();
  const store = ctx.ledger.connectorEvents;

  const pending = prepare(store, { arguments: { repo: "overseer", branch: "main" } });
  expect(pending.state).toBe("pending");
  // Canonical keys ignore argument order.
  expect(
    store.findActiveByKey("heliasar", "github", "pull_request.opened", {
      branch: "main",
      repo: "overseer",
    })?.id,
  ).toBe(pending.id);
  expect(
    store.findActiveByKey("heliasar", "github", "pull_request.opened", { repo: "other" }),
  ).toBeUndefined();

  expect(() => prepare(store, { arguments: { repo: "overseer", branch: "main" } })).toThrow(
    ConnectorEventConflictError,
  );

  // Different arguments, and the same arguments on another event, both take their own slot.
  const otherArguments = prepare(store, {
    arguments: { repo: "other" },
    callbackToken: "callback-token-2",
  });
  const otherEvent = prepare(store, {
    eventName: "issue.comment",
    callbackToken: "callback-token-3",
  });
  expect(otherArguments.id).not.toBe(pending.id);
  expect(otherEvent.id).not.toBe(pending.id);
  const otherServer = prepare(store, {
    server: "linear",
    callbackToken: "callback-token-4",
  });
  expect(otherServer.id).not.toBe(pending.id);

  store.activateSubscription(pending.id, {
    remoteSubscriptionId: "remote-1",
    refreshBeforeMs: 1_000,
  });
  expect(() => prepare(store, { arguments: { repo: "overseer", branch: "main" } })).toThrow(
    "already covers heliasar/github/pull_request.opened",
  );

  store.activateSubscription(otherEvent.id, {
    remoteSubscriptionId: "remote-event",
    refreshBeforeMs: 2_000,
  });
  store.updateSubscriptionPreferences(otherEvent.id, { state: "paused" });
  expect(() =>
    prepare(store, { eventName: "issue.comment", callbackToken: "callback-token-5" }),
  ).toThrow(ConnectorEventConflictError);

  store.recordSubscriptionFailure(otherArguments.id, {
    error: "refresh rejected",
    markDegradedAfter: 1,
  });
  expect(store.getSubscription(otherArguments.id)?.state).toBe("pending");

  expect(store.markRevoking(pending.id)?.state).toBe("revoking");
  const resubscribed = prepare(store, {
    arguments: { repo: "overseer", branch: "main" },
    callbackToken: "callback-token-6",
  });
  expect(resubscribed.id).not.toBe(pending.id);
  expect(store.getSubscription(pending.id)?.state).toBe("revoking");
  expect(store.listSubscriptions()).toHaveLength(5);
  // Only active, degraded and paused rows hold budget; pending and revoking rows do not.
  expect(store.countActiveByServer().get("heliasar\u0000github")).toBe(1);
  expect(store.countActiveByServer().get("heliasar\u0000linear")).toBeUndefined();
});

test("activation resets failures and repeated failures degrade an active subscription", () => {
  using ctx = makeLedger();
  const store = ctx.ledger.connectorEvents;
  const subscription = prepare(store);

  expect(
    store.recordSubscriptionFailure(subscription.id, { error: "first", markDegradedAfter: 1 })
      ?.state,
  ).toBe("pending");

  const active = store.activateSubscription(subscription.id, {
    remoteSubscriptionId: "remote-1",
    refreshBeforeMs: 2_000,
    ttlMs: 7_200_000,
  });
  expect(active?.state).toBe("active");
  expect(active?.remoteSubscriptionId).toBe("remote-1");
  expect(active?.refreshBeforeMs).toBe(2_000);
  expect(active?.ttlMs).toBe(7_200_000);
  expect(active?.lastError).toBeNull();
  expect(active?.consecutiveFailures).toBe(0);

  expect(
    store.recordSubscriptionFailure(subscription.id, { error: "boom" })?.consecutiveFailures,
  ).toBe(1);
  const secondFailure = store.recordSubscriptionFailure(subscription.id, { error: "boom" });
  expect(secondFailure?.consecutiveFailures).toBe(2);
  expect(secondFailure?.state).toBe("active");

  const degraded = store.recordSubscriptionFailure(subscription.id, { error: "still boom" });
  expect(degraded?.consecutiveFailures).toBe(3);
  expect(degraded?.state).toBe("degraded");
  expect(degraded?.lastError).toBe("still boom");

  const recovered = store.activateSubscription(subscription.id, {
    remoteSubscriptionId: "remote-2",
    refreshBeforeMs: 3_000,
  });
  expect(recovered?.state).toBe("active");
  expect(recovered?.consecutiveFailures).toBe(0);
  expect(recovered?.lastError).toBeNull();

  expect(store.markRevoking(subscription.id)?.state).toBe("revoking");
  expect(
    store.recordSubscriptionFailure(subscription.id, { error: "ignored", markDegradedAfter: 1 })
      ?.state,
  ).toBe("revoking");
});

test("secret rotation keeps an overlap secret, rolls back and expires", () => {
  using ctx = makeLedger();
  const store = ctx.ledger.connectorEvents;
  const subscription = prepare(store, { secret: "secret-old" });

  const rotating = store.beginSecretRotation(subscription.id, {
    newSecret: "secret-new",
    overlapUntilMs: 5_000,
  });
  expect(rotating?.secret).toBe("secret-new");
  expect(rotating?.previousSecret).toBe("secret-old");
  expect(rotating?.previousSecretUntilMs).toBe(5_000);

  const rolledBack = store.rollbackSecretRotation(subscription.id);
  expect(rolledBack?.secret).toBe("secret-old");
  expect(rolledBack?.previousSecret).toBeNull();
  expect(rolledBack?.previousSecretUntilMs).toBeNull();
  // A second rollback with no pending rotation is a no-op rather than an error.
  expect(store.rollbackSecretRotation(subscription.id)?.secret).toBe("secret-old");

  store.beginSecretRotation(subscription.id, { newSecret: "secret-newer", overlapUntilMs: 9_000 });
  expect(store.clearExpiredPreviousSecrets(8_999)).toBe(0);
  expect(store.getSubscription(subscription.id)?.previousSecret).toBe("secret-old");
  expect(store.clearExpiredPreviousSecrets(9_000)).toBe(1);
  const cleared = store.getSubscription(subscription.id);
  expect(cleared?.secret).toBe("secret-newer");
  expect(cleared?.previousSecret).toBeNull();
  expect(cleared?.previousSecretUntilMs).toBeNull();
  expect(store.rollbackSecretRotation("missing-id")).toBeUndefined();
});

test("updateCallbackTarget repoints the callback token and URL", () => {
  using ctx = makeLedger();
  const store = ctx.ledger.connectorEvents;
  const subscription = prepare(store);
  store.activateSubscription(subscription.id, {
    remoteSubscriptionId: "remote-1",
    refreshBeforeMs: 4_000,
  });

  const updated = store.updateCallbackTarget(subscription.id, {
    callbackToken: "callback-token-new",
    callbackUrl: "https://new-origin.example.test/v1/connector-events/callback-token-new",
    remoteSubscriptionId: "remote-2",
    refreshBeforeMs: 8_000,
  });
  expect(updated?.callbackToken).toBe("callback-token-new");
  expect(updated?.callbackUrl).toBe(
    "https://new-origin.example.test/v1/connector-events/callback-token-new",
  );
  expect(updated?.remoteSubscriptionId).toBe("remote-2");
  expect(updated?.refreshBeforeMs).toBe(8_000);
  expect(updated?.secret).toBe(subscription.secret);
  expect(store.getSubscriptionByCallbackToken("callback-token-new")?.id).toBe(subscription.id);
  expect(store.getSubscriptionByCallbackToken(subscription.callbackToken)).toBeUndefined();

  // Omitting the remote fields keeps the current values.
  const preserved = store.updateCallbackTarget(subscription.id, {
    callbackToken: "callback-token-third",
    callbackUrl: "https://new-origin.example.test/v1/connector-events/callback-token-third",
  });
  expect(preserved?.remoteSubscriptionId).toBe("remote-2");
  expect(preserved?.refreshBeforeMs).toBe(8_000);
  expect(
    store.updateCallbackTarget("missing-id", {
      callbackToken: "x",
      callbackUrl: "https://events.example.test/x",
    }),
  ).toBeUndefined();
});

test("preferences pause and resume only live states and update delivery settings", () => {
  using ctx = makeLedger();
  const store = ctx.ledger.connectorEvents;
  const subscription = prepare(store);

  expect(
    store.updateSubscriptionPreferences(subscription.id, {
      state: "paused",
      deliveryAction: "silent",
    }),
  ).toBeUndefined();
  expect(store.getSubscription(subscription.id)?.deliveryAction).toBe("auto");

  store.activateSubscription(subscription.id, {
    remoteSubscriptionId: "remote-1",
    refreshBeforeMs: 5_000,
  });
  const paused = store.updateSubscriptionPreferences(subscription.id, {
    state: "paused",
    hydrationMode: "pointer_only",
    deliveryAction: "nudge",
    instructions: "Summarise the pull request.",
  });
  expect(paused?.state).toBe("paused");
  expect(paused?.hydrationMode).toBe("pointer_only");
  expect(paused?.deliveryAction).toBe("nudge");
  expect(paused?.instructions).toBe("Summarise the pull request.");

  const resumed = store.updateSubscriptionPreferences(subscription.id, {
    state: "active",
    instructions: null,
  });
  expect(resumed?.state).toBe("active");
  expect(resumed?.instructions).toBeNull();
  expect(resumed?.deliveryAction).toBe("nudge");

  store.markRevoking(subscription.id);
  expect(store.updateSubscriptionPreferences(subscription.id, { state: "paused" })).toBeUndefined();
  expect(
    store.updateSubscriptionPreferences(subscription.id, { deliveryAction: "badge" })?.state,
  ).toBe("revoking");
});

test("receipts deduplicate webhook redelivery in one transaction", () => {
  using ctx = makeLedger();
  const store = ctx.ledger.connectorEvents;
  const subscription = prepare(store);

  const first = store.recordReceipt({
    subscriptionId: subscription.id,
    webhookId: "webhook-1",
    eventId: "event-1",
    payload: { repo: "overseer", action: "opened" },
    now: "2026-12-18T10:00:00.000Z",
  });
  expect(first.duplicate).toBe(false);
  expect(first.receipt).toEqual({
    subscriptionId: subscription.id,
    webhookId: "webhook-1",
    eventId: "event-1",
    payload: { repo: "overseer", action: "opened" },
    receivedAt: "2026-12-18T10:00:00.000Z",
    dispatchState: "pending",
    dispatchError: null,
    dispatchedAt: null,
  });
  expect(store.getSubscription(subscription.id)?.lastEventAt).toBe("2026-12-18T10:00:00.000Z");

  const redelivered = store.recordReceipt({
    subscriptionId: subscription.id,
    webhookId: "webhook-1",
    eventId: "event-1",
    payload: { repo: "overseer", action: "opened" },
    now: "2026-12-18T11:00:00.000Z",
  });
  expect(redelivered.duplicate).toBe(true);
  expect(redelivered.receipt.receivedAt).toBe("2026-12-18T10:00:00.000Z");
  expect(store.getSubscription(subscription.id)?.lastEventAt).toBe("2026-12-18T10:00:00.000Z");
  expect(store.listReceiptsForSubscription(subscription.id)).toHaveLength(1);

  store.markReceiptDispatched(subscription.id, "webhook-1", "2026-12-18T10:00:01.000Z");
  expect(store.listPendingReceipts()).toEqual([]);
  expect(store.listReceiptsForSubscription(subscription.id)[0]?.dispatchState).toBe("dispatched");
  expect(store.listReceiptsForSubscription(subscription.id)[0]?.dispatchedAt).toBe(
    "2026-12-18T10:00:01.000Z",
  );

  store.recordReceipt({
    subscriptionId: subscription.id,
    webhookId: "webhook-2",
    eventId: "event-2",
    payload: { repo: "overseer" },
  });
  store.markReceiptFailed(
    subscription.id,
    "webhook-2",
    "brain turn rejected",
    "2026-12-18T10:00:02.000Z",
  );
  const failed = store
    .listReceiptsForSubscription(subscription.id)
    .find((receipt) => receipt.webhookId === "webhook-2");
  expect(failed?.dispatchState).toBe("failed");
  expect(failed?.dispatchError).toBe("brain turn rejected");

  // Deleting a subscription takes its receipts with it.
  expect(store.deleteSubscription(subscription.id)).toBe(true);
  expect(store.listReceiptsForSubscription(subscription.id)).toEqual([]);
  expect(store.deleteSubscription(subscription.id)).toBe(false);
});

test("receipt retention trims finished receipts and never evicts pending ones", () => {
  using ctx = makeLedger();
  const store = ctx.ledger.connectorEvents;
  const subscription = prepare(store);

  for (let index = 0; index < 6; index += 1) {
    store.recordReceipt({
      subscriptionId: subscription.id,
      webhookId: `webhook-${index}`,
      eventId: `event-${index}`,
      payload: { index },
      now: `2026-12-18T10:00:0${index}.000Z`,
    });
    store.markReceiptDispatched(subscription.id, `webhook-${index}`);
  }

  store.recordReceipt({
    subscriptionId: subscription.id,
    webhookId: "webhook-pending",
    eventId: "event-pending",
    payload: { index: 6 },
    now: "2026-12-18T10:00:06.000Z",
    maxRetainedPerSubscription: 3,
  });

  const retained = store.listReceiptsForSubscription(subscription.id, 100);
  expect(retained.map((receipt) => receipt.webhookId)).toEqual([
    "webhook-pending",
    "webhook-5",
    "webhook-4",
    "webhook-3",
  ]);

  const other = prepare(store, {
    server: "linear",
    callbackToken: "callback-token-pending",
  });
  for (let index = 0; index < 5; index += 1) {
    store.recordReceipt({
      subscriptionId: other.id,
      webhookId: `pending-${index}`,
      eventId: `event-pending-${index}`,
      payload: { index },
      now: `2026-12-18T10:00:1${index}.000Z`,
      maxRetainedPerSubscription: 2,
    });
  }
  const pending = store.listReceiptsForSubscription(other.id, 100);
  expect(pending).toHaveLength(5);
  expect(pending.every((receipt) => receipt.dispatchState === "pending")).toBe(true);
});

test("safe summaries structurally omit secrets, tokens and callback identity", () => {
  using ctx = makeLedger();
  const store = ctx.ledger.connectorEvents;
  const subscription = prepare(store, { arguments: { repo: "overseer" }, secret: "super-secret" });
  store.beginSecretRotation(subscription.id, {
    newSecret: "rotated-secret",
    overlapUntilMs: 6_000,
  });
  const summary = store.listSafeSummaries()[0]!;

  expect(Object.keys(summary).toSorted()).toEqual([
    "arguments",
    "consecutiveFailures",
    "createdAt",
    "deliveryAction",
    "eventName",
    "hydrationMode",
    "id",
    "instructions",
    "lastError",
    "lastEventAt",
    "plugin",
    "refreshBeforeMs",
    "remoteSubscriptionId",
    "server",
    "state",
    "ttlMs",
    "updatedAt",
  ]);
  expect(Object.keys(summary).some((key) => /secret|token|callback|canonical/i.test(key))).toBe(
    false,
  );
  const serialised = JSON.stringify(summary);
  expect(serialised).not.toContain("super-secret");
  expect(serialised).not.toContain("rotated-secret");
  expect(serialised).not.toContain("callback-token-1");
  expect(serialised).not.toContain("events.example.test");
  expect(summary.arguments).toEqual({ repo: "overseer" });

  store.markRevoking(subscription.id);
  expect(store.listSafeSummaries()).toEqual([]);
  expect(store.listSafeSummaries({ includeRevoking: true })[0]?.state).toBe("revoking");
  expect(store.listSafeSummaries({ plugin: "nope" })).toEqual([]);
});

test("renewal queries and pending receipt recovery drain in order", () => {
  using ctx = makeLedger();
  const store = ctx.ledger.connectorEvents;
  const base = 1_000_000;

  const first = prepare(store, { now: "2026-12-18T10:00:00.000Z" });
  const second = prepare(store, {
    server: "linear",
    callbackToken: "callback-token-2",
    now: "2026-12-18T10:00:01.000Z",
  });
  const third = prepare(store, {
    server: "sentry",
    callbackToken: "callback-token-3",
    now: "2026-12-18T10:00:02.000Z",
  });
  store.activateSubscription(first.id, { remoteSubscriptionId: "r1", refreshBeforeMs: base + 100 });
  store.activateSubscription(second.id, {
    remoteSubscriptionId: "r2",
    refreshBeforeMs: base + 500,
  });
  store.activateSubscription(third.id, { remoteSubscriptionId: "r3", refreshBeforeMs: base + 900 });

  expect(store.listDueForRenewal(base + 50).map((record) => record.id)).toEqual([]);
  expect(store.listDueForRenewal(base + 600).map((record) => record.id)).toEqual([
    first.id,
    second.id,
  ]);
  expect(store.listDueForRenewal(base + 10_000, 0).map((record) => record.id)).toEqual([
    first.id,
    second.id,
    third.id,
  ]);

  store.updateSubscriptionPreferences(second.id, { state: "paused" });
  expect(store.listDueForRenewal(base + 10_000).map((record) => record.id)).toEqual([
    first.id,
    third.id,
  ]);
  expect(store.listForPlugin("heliasar").map((record) => record.id)).toEqual([
    first.id,
    second.id,
    third.id,
  ]);
  expect(store.listDueForRenewal(base + 1_000).every((record) => record.state !== "paused")).toBe(
    true,
  );

  for (const [index, receivedAt] of [
    "2026-12-18T09:00:00.000Z",
    "2026-12-18T07:00:00.000Z",
    "2026-12-18T08:00:00.000Z",
  ].entries()) {
    store.recordReceipt({
      subscriptionId: first.id,
      webhookId: `webhook-${index}`,
      eventId: `event-${index}`,
      payload: { index },
      now: receivedAt,
    });
  }
  expect(store.listPendingReceipts().map((receipt) => receipt.receivedAt)).toEqual([
    "2026-12-18T07:00:00.000Z",
    "2026-12-18T08:00:00.000Z",
    "2026-12-18T09:00:00.000Z",
  ]);
  expect(store.listPendingReceipts(2).map((receipt) => receipt.webhookId)).toEqual([
    "webhook-1",
    "webhook-2",
  ]);
});

test("a standalone store applies its own immediate transaction", () => {
  const database = new Database(":memory:", { create: true, strict: true });
  try {
    database.exec("PRAGMA foreign_keys = ON");
    migrateConnectorEventStore(database);
    const store = new ConnectorEventStore(database);
    const subscription = prepare(store);

    const first = store.recordReceipt({
      subscriptionId: subscription.id,
      webhookId: "webhook-1",
      eventId: "event-1",
      payload: { ok: true },
    });
    const duplicate = store.recordReceipt({
      subscriptionId: subscription.id,
      webhookId: "webhook-1",
      eventId: "event-1",
      payload: { ok: true },
    });
    expect(first.duplicate).toBe(false);
    expect(duplicate.duplicate).toBe(true);
    expect(store.listPendingReceipts()).toHaveLength(1);
    expect(canonicalEventArgumentsKey(undefined)).toBe("{}");
    expect(canonicalEventArgumentsKey({ b: 2, a: 1 })).toBe(
      canonicalEventArgumentsKey({ a: 1, b: 2 }),
    );
  } finally {
    database.close();
  }
});

test("review fixes: undefined arg normalization, nested transactions, idempotent preferences, revoking guards, and strict receipt insert", () => {
  using env = makeLedger();
  const { ledger } = env;
  const store = ledger.connectorEvents;

  // S1: undefined properties match omitted properties under JSON semantics and unique index.
  expect(canonicalEventArgumentsKey({ repo: "overseer", branch: undefined })).toBe(
    canonicalEventArgumentsKey({ repo: "overseer" }),
  );
  const sub = prepare(store, { arguments: { repo: "overseer", branch: undefined } });
  expect(
    store.findActiveByKey("heliasar", "github", "pull_request.opened", sub.arguments)?.id,
  ).toBe(sub.id);
  expect(() =>
    prepare(store, { arguments: { repo: "overseer" }, callbackToken: "tok-dup" }),
  ).toThrow(ConnectorEventConflictError);

  // S2: write methods succeed inside an outer database.transaction(...) via SQLite savepoints.
  const nestedActivated = ledger.database.transaction(() =>
    store.activateSubscription(sub.id, {
      remoteSubscriptionId: "remote-nested",
      refreshBeforeMs: 9_000,
    }),
  )();
  expect(nestedActivated?.state).toBe("active");

  // S3: updateSubscriptionPreferences is idempotent when state already matches.
  expect(
    store.updateSubscriptionPreferences(sub.id, { state: "active", deliveryAction: "badge" })
      ?.deliveryAction,
  ).toBe("badge");
  expect(store.updateSubscriptionPreferences(sub.id, { state: "paused" })?.state).toBe("paused");
  expect(
    store.updateSubscriptionPreferences(sub.id, { state: "paused", hydrationMode: "pointer_only" })
      ?.hydrationMode,
  ).toBe("pointer_only");

  // S4: updateCallbackTarget and beginSecretRotation refuse revoking subscriptions.
  store.markRevoking(sub.id);
  expect(
    store.updateCallbackTarget(sub.id, {
      callbackToken: "tok-clobber",
      callbackUrl: "https://new.example/hook",
      remoteSubscriptionId: "remote-clobber",
    }),
  ).toBeUndefined();
  expect(
    store.beginSecretRotation(sub.id, { newSecret: "whsec_new", overlapUntilMs: 99_999 }),
  ).toBeUndefined();
  expect(store.getSubscription(sub.id)?.callbackToken).toBe(sub.callbackToken);

  // S6: ON CONFLICT DO NOTHING still throws on foreign-key violation instead of swallowing it.
  expect(() =>
    store.recordReceipt({
      subscriptionId: "missing-subscription-id",
      webhookId: "wh-fk",
      eventId: "evt-fk",
      payload: {},
    }),
  ).toThrow(/FOREIGN KEY/i);
});
