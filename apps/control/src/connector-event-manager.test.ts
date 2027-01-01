import { afterEach, expect, spyOn, test } from "bun:test";
import {
  connectorEventsSnapshotSchema,
  pluginsSnapshotSchema,
  type ConnectorEventSubscriptionSummary,
} from "@overseer/protocol";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectorEventDispatcher } from "./connector-event-dispatcher.ts";
import { ConnectorEventManager, ConnectorEventManagerError } from "./connector-event-manager.ts";
import type {
  ConnectorEventReceiptRecord,
  ConnectorEventSubscriptionRecord,
} from "./connector-event-store.ts";
import { clearRuntimeSecrets } from "./diagnostic-sanitize.ts";
import { Ledger } from "./ledger.ts";
import { PluginManager } from "./plugin-manager.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { resolvePortableMcpTarget } from "./portable-mcp-target.ts";
import { createControlService } from "./service.ts";
import { generateWebhookSecret, signStandardWebhook } from "./standard-webhooks.ts";
import { WatchRuleStore } from "./watch-rule-store.ts";
import { WatchRulesBroker, type WatchEventRecord } from "./watch-rules.ts";
import {
  startMockMcpEventsServer,
  WHATSAPP_EVENTS,
  type MockServerBehavior,
} from "./connector-events-fixture.ts";
import { writeTestPlugin } from "./connector-plugin-fixture.ts";
import { until } from "@overseer/test-support";

const EVENTS_WITH_SSE = [
  ...WHATSAPP_EVENTS,
  {
    name: "whatsapp.sse_only",
    description: "Non-webhook event.",
    delivery: ["sse"],
    inputSchema: { type: "object", properties: {} },
  },
];

async function createTestHarness(
  options: {
    serverBehavior?: MockServerBehavior;
    configureOrigin?: boolean;
    now?: () => number;
    renewalLeadMs?: number;
    onEventReceived?: (
      receipt: ConnectorEventReceiptRecord,
      sub: ConnectorEventSubscriptionRecord,
    ) => Promise<void> | void;
    authToken?: string;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "overseer-ce-mgr-"));
  const pluginsRoot = join(root, "plugins");
  const stateDirectory = join(root, "plugin-state");
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  const now = options.now ?? Date.now;

  const mockServer = startMockMcpEventsServer({
    events: EVENTS_WITH_SSE,
    nowSec: () => Math.floor(now() / 1000),
    ...options.serverBehavior,
  });

  writeTestPlugin(pluginsRoot, "whatsapp", "connector", mockServer.url);
  ledger.plugins.upsertInstallation({
    plugin: "whatsapp",
    enabled: true,
    permissionTier: "allow_low_risk",
  });
  const resolved = await resolvePortableMcpTarget(
    { plugin: "whatsapp", server: "connector" },
    stateDirectory,
    [pluginsRoot],
  );
  grants.enable({ plugin: "whatsapp", server: "connector" }, resolved.revision);

  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory,
    roots: [pluginsRoot],
    eventCache: ledger.connectorEvents,
  });

  // Bind a temporary port-owning control service after we know the port:
  // Use a two-step binding by creating the service with a late-bound wrapper, OR bind the service
  // first and construct manager with that exact port! Wait: createControlService takes connectorEvents
  // by reference, so we create a placeholder listener via Bun.serve or pass manager once created.
  // Actually, createControlService accepts a reserved `listener`!
  const authToken = options.authToken ?? "test-admin-token";
  let manager!: ConnectorEventManager;
  const { reserveControlListener } = await import("./service.ts");
  const listener = reserveControlListener({ hostname: "127.0.0.1", port: 0 });
  const origin = `http://127.0.0.1:${listener.port}`;

  let changeCount = 0;
  let pluginManager!: PluginManager;
  const errors: unknown[] = [];

  manager = new ConnectorEventManager({
    store: ledger.connectorEvents,
    pool,
    stateStore: ledger.plugins,
    pluginsRoots: [pluginsRoot],
    ...(options.configureOrigin === false ? {} : { eventsOrigin: origin, allowLoopback: true }),
    onEventReceived: options.onEventReceived,
    renewalLeadMs: options.renewalLeadMs,
    now,
    onChange: async () => {
      changeCount += 1;
      await pluginManager?.notifyChanged().catch(() => undefined);
    },
    onError: (err) => errors.push(err),
  });

  pluginManager = new PluginManager({
    stateStore: ledger.plugins,
    grants,
    pool,
    stateDirectory,
    pluginsRoot,
    discoveryRoots: [pluginsRoot],
    connectorEvents: manager,
  });

  const service = createControlService({
    ledger,
    listener,
    hostname: "127.0.0.1",
    port: listener.port,
    plugins: pluginManager,
    connectorEvents: manager,
    authenticate: (request) => {
      const header = request.headers.get("authorization");
      if (header === `Bearer ${authToken}`) return { kind: "admin" };
      return false;
    },
  });

  const authHeaders = { authorization: `Bearer ${authToken}` };

  return {
    root,
    pluginsRoot,
    stateDirectory,
    ledger,
    grants,
    pool,
    mockServer,
    manager,
    pluginManager,
    service,
    origin,
    authToken,
    authHeaders,
    errors,
    get changeCount() {
      return changeCount;
    },
    async close() {
      await manager.close();
      pluginManager.close();
      await pool.close();
      await service.close();
      mockServer.close();
      ledger.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

afterEach(() => {
  clearRuntimeSecrets();
});

test("subscribe happy path: persists pending before RPC, echoes signed verification challenge, activates, and omits secrets from snapshot", async () => {
  let pendingCountDuringRpc = 0;
  let pendingStateDuringRpc: string | undefined;

  const harness = await createTestHarness();
  try {
    harness.mockServer.behavior.onSubscribe = async (params) => {
      const subs = harness.ledger.connectorEvents.listSubscriptions();
      pendingCountDuringRpc = subs.length;
      pendingStateDuringRpc = subs[0]?.state;

      const delivery = params.delivery as { url: string; secret: string };
      const challenge = "verify_me_123";
      const body = JSON.stringify({ type: "verification", challenge });
      const sigHeaders = signStandardWebhook({
        id: "wh_verify_1",
        timestampSec: Math.floor(Date.now() / 1000),
        body,
        secrets: [delivery.secret],
      });
      const res = await fetch(delivery.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...sigHeaders },
        body,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ challenge });

      return {
        resultType: "complete",
        id: "remote_wa_001",
        refreshBefore: new Date(Date.now() + 3_600_000).toISOString(),
        cursor: null,
        truncated: false,
      };
    };

    const summary = await harness.manager.subscribe({
      plugin: "whatsapp",
      server: "connector",
      eventName: "whatsapp.chat_activity",
      arguments: { chat_id: "chat_1" },
      hydrationMode: "read_only_summary",
      deliveryAction: "nudge",
      instructions: "Watch for urgent messages",
    });

    expect(pendingCountDuringRpc).toBe(1);
    expect(pendingStateDuringRpc).toBe("pending");
    expect(summary.state).toBe("active");
    expect(summary.remoteSubscriptionId).toBe("remote_wa_001");
    expect(summary.deliveryAction).toBe("nudge");
    expect(summary.instructions).toBe("Watch for urgent messages");
    expect(harness.changeCount).toBeGreaterThanOrEqual(1);

    const stored = harness.ledger.connectorEvents.getSubscription(summary.id)!;
    const snap = connectorEventsSnapshotSchema.parse(harness.manager.snapshot());
    expect(snap.configured).toBe(true);
    expect(snap.eventsOrigin).toBe(harness.origin);
    expect(snap.allowLoopback).toBe(true);
    expect(snap.catalogs).toHaveLength(1);
    expect(snap.subscriptions).toHaveLength(1);

    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain(stored.secret);
    expect(serialized).not.toContain(stored.callbackToken);
    expect(serialized).not.toContain(stored.callbackUrl);
    expect(serialized).not.toContain("whsec_");
  } finally {
    await harness.close();
  }
});

test("subscribe failure deletes leaked pending row and scrubs secret and callback token from errors", async () => {
  const harness = await createTestHarness();
  try {
    let leakedSecret = "";
    let leakedUrl = "";
    harness.mockServer.behavior.onSubscribe = async (params) => {
      const delivery = params.delivery as { url: string; secret: string };
      leakedSecret = delivery.secret;
      leakedUrl = delivery.url;
      return {
        error: {
          code: -32002,
          message: `Verification failed for ${delivery.url} with secret ${delivery.secret}`,
          data: { reason: `bad_secret_${delivery.secret}` },
        },
      };
    };

    let caught: unknown;
    try {
      await harness.manager.subscribe({
        plugin: "whatsapp",
        server: "connector",
        eventName: "whatsapp.chat_activity",
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConnectorEventManagerError);
    const err = caught as ConnectorEventManagerError;
    expect(err.message).not.toContain(leakedSecret);
    expect(err.message).not.toContain(leakedUrl.split("/").at(-1)!);
    expect(err.code).not.toContain(leakedSecret);

    // No leaked pending row remains.
    expect(harness.ledger.connectorEvents.listSubscriptions()).toHaveLength(0);

    // Rejecting non-webhook events and invalid arguments returns 400 before RPC.
    await expect(
      harness.manager.subscribe({
        plugin: "whatsapp",
        server: "connector",
        eventName: "whatsapp.sse_only",
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      harness.manager.subscribe({
        plugin: "whatsapp",
        server: "connector",
        eventName: "whatsapp.chat_activity",
        arguments: { unknown_field: true },
      }),
    ).rejects.toMatchObject({ status: 400 });
  } finally {
    await harness.close();
  }
});

test("the same event of two accounts is two subscriptions, and each keeps its account", async () => {
  // With several accounts the connector adds the choice to what its events take.
  const events = structuredClone(WHATSAPP_EVENTS);
  for (const { inputSchema } of events)
    Object.assign(inputSchema!.properties as object, { account: { type: "string" } });
  const harness = await createTestHarness({ serverBehavior: { events } });
  try {
    const place = {
      plugin: "whatsapp",
      server: "connector",
      eventName: "whatsapp.chat_activity",
      hydrationMode: "read_only_summary",
      deliveryAction: "auto",
    } as const;
    const own = { include_groups: true };
    const hers = { include_groups: true, account: "kate" };
    const first = await harness.manager.subscribe({ ...place, arguments: own });
    const second = await harness.manager.subscribe({ ...place, arguments: hers });

    expect(second.id).not.toBe(first.id);
    expect(
      harness.ledger.connectorEvents
        .listSubscriptions({ states: ["active"] })
        .map((subscription) => [subscription.id, subscription.arguments]),
    ).toEqual([
      [first.id, own],
      [second.id, hers],
    ]);
  } finally {
    await harness.close();
  }
});

test("unconfigured OVERSEER_EVENTS_ORIGIN rejects subscribe with actionable error", async () => {
  const harness = await createTestHarness({ configureOrigin: false });
  try {
    expect(harness.manager.isConfigured()).toBe(false);
    expect(harness.manager.snapshot().configured).toBe(false);

    let caught: unknown;
    try {
      await harness.manager.subscribe({
        plugin: "whatsapp",
        server: "connector",
        eventName: "whatsapp.send_failed",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConnectorEventManagerError);
    expect((caught as ConnectorEventManagerError).code).toBe("unconfigured");
    expect((caught as ConnectorEventManagerError).status).toBe(503);
    expect((caught as ConnectorEventManagerError).message).toContain("OVERSEER_EVENTS_ORIGIN");
  } finally {
    await harness.close();
  }
});

test("webhook ingress enforces HTTP method, 64 KiB body cap, HMAC/timestamp, envelope/schema checks, dedupe, pause, and 410 Gone", async () => {
  let fakeNowMs = 1_766_000_000_000;
  const received: Array<{
    receipt: ConnectorEventReceiptRecord;
    sub: ConnectorEventSubscriptionRecord;
  }> = [];

  const harness = await createTestHarness({
    now: () => fakeNowMs,
    onEventReceived: (receipt, sub) => {
      received.push({ receipt, sub });
      harness.ledger.connectorEvents.markReceiptDispatched(
        receipt.subscriptionId,
        receipt.webhookId,
      );
    },
  });

  try {
    const summary = await harness.manager.subscribe({
      plugin: "whatsapp",
      server: "connector",
      eventName: "whatsapp.chat_activity",
    });
    const record = harness.ledger.connectorEvents.getSubscription(summary.id)!;
    const webhookUrl = record.callbackUrl;
    const nowSec = () => Math.floor(fakeNowMs / 1000);

    const postSigned = (
      body: string,
      opts: {
        url?: string;
        webhookId?: string;
        timestampSec?: number;
        secret?: string;
        extraHeaders?: Record<string, string>;
      } = {},
    ) => {
      const sigHeaders = signStandardWebhook({
        id: opts.webhookId ?? `wh_${crypto.randomUUID()}`,
        timestampSec: opts.timestampSec ?? nowSec(),
        body,
        secrets: [opts.secret ?? record.secret],
      });
      return fetch(opts.url ?? webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...sigHeaders,
          ...opts.extraHeaders,
        },
        body,
      });
    };

    // 1. Non-POST -> 405 with Allow: POST and Cache-Control: no-store
    const getRes = await fetch(webhookUrl, { method: "GET" });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST");
    expect(getRes.headers.get("cache-control")).toBe("no-store");

    // 2. >64 KiB body via Content-Length -> 413
    const oversizedBody = "x".repeat(65_537);
    const oversizedRes = await fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: oversizedBody,
    });
    expect(oversizedRes.status).toBe(413);
    expect(oversizedRes.headers.get("cache-control")).toBe("no-store");

    // 2b. >64 KiB chunked stream with no Content-Length -> 413 via direct handleWebhook
    let chunksPulled = 0;
    const chunkedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(new Uint8Array(20_000));
        if (chunksPulled >= 10) controller.close();
      },
    });
    const chunkedRes = await harness.manager.handleWebhook(
      record.callbackToken,
      new Request(webhookUrl, { method: "POST", body: chunkedStream }),
    );
    expect(chunkedRes.status).toBe(413);
    expect(chunkedRes.headers.get("cache-control")).toBe("no-store");
    expect(chunksPulled).toBeLessThanOrEqual(5);

    // 3. Unknown token -> 404
    const unknownRes = await fetch(
      `${harness.origin}/v1/plugins/events/webhook/unknown_token_xyz`,
      {
        method: "POST",
        body: "{}",
      },
    );
    expect(unknownRes.status).toBe(404);
    expect(unknownRes.headers.get("cache-control")).toBe("no-store");

    // 4. Bad HMAC signature -> 401
    const validEventBody = JSON.stringify({
      eventId: "evt_1",
      name: "whatsapp.chat_activity",
      timestamp: new Date(fakeNowMs).toISOString(),
      data: { chat_id: "c1", kind: "message" },
    });
    const badSigRes = await postSigned(validEventBody, {
      secret: generateWebhookSecret(),
    });
    expect(badSigRes.status).toBe(401);
    expect(badSigRes.headers.get("cache-control")).toBe("no-store");

    // 5. Stale timestamp (>300s) -> 401
    const staleRes = await postSigned(validEventBody, { timestampSec: nowSec() - 301 });
    expect(staleRes.status).toBe(401);

    // 6. Unexpected verification challenge on idle active subscription -> 409
    const unexpectedChallengeRes = await postSigned(
      JSON.stringify({ type: "verification", challenge: "rogue_challenge" }),
    );
    expect(unexpectedChallengeRes.status).toBe(409);

    // 7. Mismatched X-MCP-Subscription-Id -> 401
    const badSubIdRes = await postSigned(validEventBody, {
      extraHeaders: { "X-MCP-Subscription-Id": "wrong_remote_id" },
    });
    expect(badSubIdRes.status).toBe(401);

    // 8. Mismatched event name -> 400
    const badNameRes = await postSigned(
      JSON.stringify({
        eventId: "evt_bad_name",
        name: "whatsapp.send_failed",
        timestamp: new Date(fakeNowMs).toISOString(),
        data: {},
      }),
    );
    expect(badNameRes.status).toBe(400);

    // 9. Invalid payload against payloadSchema -> 400
    const badPayloadRes = await postSigned(
      JSON.stringify({
        eventId: "evt_bad_payload",
        name: "whatsapp.chat_activity",
        timestamp: new Date(fakeNowMs).toISOString(),
        data: { chat_id: "c1", kind: "invalid_kind" },
      }),
    );
    expect(badPayloadRes.status).toBe(400);

    // 10. Valid signed event -> 200 and fires onEventReceived once
    const okRes = await postSigned(validEventBody, {
      webhookId: "wh_evt_001",
      extraHeaders: { "X-MCP-Subscription-Id": record.remoteSubscriptionId! },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    expect(await okRes.json()).toEqual({ ok: true });
    await until(() => received.length === 1);
    expect(received[0]!.receipt.eventId).toBe("evt_1");
    expect(received[0]!.receipt.webhookId).toBe("wh_evt_001");

    // 11. Duplicate Webhook-Id -> 200 { ok: true, duplicate: true }, does NOT fire handler again
    const dupRes = await postSigned(validEventBody, { webhookId: "wh_evt_001" });
    expect(dupRes.status).toBe(200);
    expect(await dupRes.json()).toEqual({ ok: true, duplicate: true });
    await Bun.sleep(30);
    expect(received).toHaveLength(1);

    // 12. Paused subscription -> 200 { ok: true, ignored: "paused" }, does NOT dispatch
    const paused = await harness.manager.updateSubscription(summary.id, { action: "pause" });
    expect(paused.state).toBe("paused");
    const pausedRes = await postSigned(
      JSON.stringify({
        eventId: "evt_2",
        name: "whatsapp.chat_activity",
        timestamp: new Date(fakeNowMs).toISOString(),
        data: { chat_id: "c1", kind: "message" },
      }),
      { webhookId: "wh_evt_002" },
    );
    expect(pausedRes.status).toBe(200);
    expect(await pausedRes.json()).toEqual({ ok: true, ignored: "paused" });
    await Bun.sleep(30);
    expect(received).toHaveLength(1);

    // 12b. Non-verification event on a pending subscription -> 503 Retry-After: 5
    const pendingSub = harness.ledger.connectorEvents.prepareSubscription({
      plugin: "whatsapp",
      server: "connector",
      eventName: "whatsapp.send_failed",
      callbackToken: "pending_tok_503",
      callbackUrl: `${harness.origin}/v1/plugins/events/webhook/pending_tok_503`,
      secret: generateWebhookSecret(),
      ttlMs: 3_600_000,
    });
    const pendingEventRes = await postSigned(
      JSON.stringify({
        eventId: "evt_while_pending",
        name: "whatsapp.send_failed",
        timestamp: new Date(fakeNowMs).toISOString(),
        data: {},
      }),
      { url: pendingSub.callbackUrl, secret: pendingSub.secret },
    );
    expect(pendingEventRes.status).toBe(503);
    expect(pendingEventRes.headers.get("retry-after")).toBe("5");
    expect(pendingEventRes.headers.get("cache-control")).toBe("no-store");
    harness.ledger.connectorEvents.deleteSubscription(pendingSub.id);

    // 13. Revoked subscription -> 410 Gone (and second unsubscribe is idempotent)
    expect(await harness.manager.unsubscribe(summary.id)).toEqual({ removed: true });
    expect(await harness.manager.unsubscribe(summary.id)).toEqual({ removed: true });
    const goneRes = await postSigned(validEventBody, { webhookId: "wh_evt_003" });
    expect(goneRes.status).toBe(410);
    expect(goneRes.headers.get("cache-control")).toBe("no-store");
  } finally {
    await harness.close();
  }
});

test("secret rotation verifies with new secret, accepts both secrets during overlap window, expires old secret, and rolls back on RPC failure", async () => {
  let fakeNowMs = 1_766_100_000_000;
  const received: string[] = [];

  const harness = await createTestHarness({
    now: () => fakeNowMs,
    onEventReceived: (receipt) => {
      received.push(receipt.eventId);
      harness.ledger.connectorEvents.markReceiptDispatched(
        receipt.subscriptionId,
        receipt.webhookId,
      );
    },
  });

  try {
    const summary = await harness.manager.subscribe({
      plugin: "whatsapp",
      server: "connector",
      eventName: "whatsapp.chat_activity",
    });
    const before = harness.ledger.connectorEvents.getSubscription(summary.id)!;
    const oldSecret = before.secret;

    const rotatedSummary = await harness.manager.rotateSecret(summary.id);
    expect(rotatedSummary.state).toBe("active");

    const after = harness.ledger.connectorEvents.getSubscription(summary.id)!;
    const newSecret = after.secret;
    expect(newSecret).not.toBe(oldSecret);
    expect(after.previousSecret).toBe(oldSecret);
    expect(after.previousSecretUntilMs).toBe(fakeNowMs + 3_600_000);

    const deliver = (eventId: string, secret: string) => {
      const body = JSON.stringify({
        eventId,
        name: "whatsapp.chat_activity",
        timestamp: new Date(fakeNowMs).toISOString(),
        data: { chat_id: "c1", kind: "message" },
      });
      const headers = signStandardWebhook({
        id: `wh_${eventId}`,
        timestampSec: Math.floor(fakeNowMs / 1000),
        body,
        secrets: [secret],
      });
      return fetch(after.callbackUrl, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body,
      });
    };

    // During overlap window: both old and new secrets verify.
    expect((await deliver("evt_new", newSecret)).status).toBe(200);
    expect((await deliver("evt_old", oldSecret)).status).toBe(200);
    await until(() => received.length === 2);
    expect(received).toEqual(["evt_new", "evt_old"]);

    // After overlap window expires: old secret rejected (401), new secret still works, reconcile clears previousSecret.
    fakeNowMs += 3_600_001;
    expect((await deliver("evt_old_expired", oldSecret)).status).toBe(401);
    expect((await deliver("evt_new_after", newSecret)).status).toBe(200);

    await harness.manager.reconcileOnce();
    const cleaned = harness.ledger.connectorEvents.getSubscription(summary.id)!;
    expect(cleaned.previousSecret).toBeNull();
    expect(cleaned.previousSecretUntilMs).toBeNull();

    // Rollback on RPC failure preserves current secret and scrubs attempted secret.
    let failedSecret = "";
    harness.mockServer.behavior.onSubscribe = async (params) => {
      failedSecret = (params.delivery as { secret: string }).secret;
      return {
        error: {
          code: -32002,
          message: `Rotate rejected with secret ${failedSecret}`,
        },
      };
    };

    let rotateErr: unknown;
    try {
      await harness.manager.rotateSecret(summary.id);
    } catch (error) {
      rotateErr = error;
    }
    expect(rotateErr).toBeInstanceOf(ConnectorEventManagerError);
    expect((rotateErr as ConnectorEventManagerError).message).not.toContain(failedSecret);

    const rolledBack = harness.ledger.connectorEvents.getSubscription(summary.id)!;
    expect(rolledBack.secret).toBe(newSecret);
    expect(rolledBack.previousSecret).toBeNull();
  } finally {
    await harness.close();
  }
});

test("reconciler recovers stale pending rows and replays pending receipts on startup and setEventHandler", async () => {
  let fakeNowMs = 1_766_200_000_000;
  const harness = await createTestHarness({ now: () => fakeNowMs });

  try {
    // 1. Subscribe actively with no event handler bound yet.
    const active = await harness.manager.subscribe({
      plugin: "whatsapp",
      server: "connector",
      eventName: "whatsapp.chat_activity",
    });
    const record = harness.ledger.connectorEvents.getSubscription(active.id)!;

    // 2. Deliver an event while no handler is bound -> persisted as pending receipt.
    const body = JSON.stringify({
      eventId: "evt_pending_replay",
      name: "whatsapp.chat_activity",
      timestamp: new Date(fakeNowMs).toISOString(),
      data: { chat_id: "c1", kind: "message" },
    });
    const headers = signStandardWebhook({
      id: "wh_pending_replay",
      timestampSec: Math.floor(fakeNowMs / 1000),
      body,
      secrets: [record.secret],
    });
    const res = await fetch(record.callbackUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
    expect(res.status).toBe(200);
    expect(harness.ledger.connectorEvents.listPendingReceipts()).toHaveLength(1);

    // 3. Seed a stale pending subscription left from a crashed prior daemon.
    const stale = harness.ledger.connectorEvents.prepareSubscription({
      plugin: "whatsapp",
      server: "connector",
      eventName: "whatsapp.send_failed",
      callbackToken: "stale_token_crash",
      callbackUrl: `${harness.origin}/v1/plugins/events/webhook/stale_token_crash`,
      secret: generateWebhookSecret(),
      ttlMs: 3_600_000,
    });
    expect(harness.ledger.connectorEvents.getSubscription(stale.id)?.state).toBe("pending");

    // 4. Start manager -> deletes stale pending row, then setEventHandler replays pending receipt.
    harness.manager.start();
    expect(harness.ledger.connectorEvents.getSubscription(stale.id)).toBeUndefined();
    expect(harness.ledger.connectorEvents.getSubscription(active.id)?.state).toBe("active");

    const replayed: string[] = [];
    harness.manager.setEventHandler((receipt) => {
      replayed.push(receipt.eventId);
      harness.ledger.connectorEvents.markReceiptDispatched(
        receipt.subscriptionId,
        receipt.webhookId,
      );
    });
    await until(() => replayed.length === 1);
    expect(replayed).toEqual(["evt_pending_replay"]);
    expect(harness.ledger.connectorEvents.listPendingReceipts()).toHaveLength(0);
  } finally {
    await harness.close();
  }
});

test("reconciler migrates origin safely (subscribe new URL before unsubscribing old URL)", async () => {
  let fakeNowMs = 1_766_300_000_000;
  const harness = await createTestHarness({ now: () => fakeNowMs });

  try {
    // Seed an active subscription pointing at an old origin.
    const oldToken = "old_origin_token_123";
    const oldUrl = `http://127.0.0.1:19999/v1/plugins/events/webhook/${oldToken}`;
    const prepared = harness.ledger.connectorEvents.prepareSubscription({
      plugin: "whatsapp",
      server: "connector",
      eventName: "whatsapp.chat_activity",
      callbackToken: oldToken,
      callbackUrl: oldUrl,
      secret: generateWebhookSecret(),
      ttlMs: 3_600_000,
    });
    harness.ledger.connectorEvents.activateSubscription(prepared.id, {
      remoteSubscriptionId: "remote_old_1",
      refreshBeforeMs: fakeNowMs + 3_600_000,
    });

    harness.mockServer.calls.length = 0;
    await harness.manager.reconcileOnce();

    const eventRpcs = harness.mockServer.calls.filter(
      (call) => call.method === "events/subscribe" || call.method === "events/unsubscribe",
    );
    expect(eventRpcs.map((c) => c.method)).toEqual(["events/subscribe", "events/unsubscribe"]);

    const subscribedUrl = (eventRpcs[0]!.params.delivery as { url: string }).url;
    const unsubscribedUrl = (eventRpcs[1]!.params.delivery as { url: string }).url;
    expect(subscribedUrl.startsWith(`${harness.origin}/v1/plugins/events/webhook/`)).toBe(true);
    expect(unsubscribedUrl).toBe(oldUrl);

    const migrated = harness.ledger.connectorEvents.getSubscription(prepared.id)!;
    expect(migrated.callbackUrl).toBe(subscribedUrl);
    expect(migrated.callbackToken).not.toBe(oldToken);
    expect(migrated.state).toBe("active");
  } finally {
    await harness.close();
  }
});

test("reconciler renews dynamically before refreshBeforeMs, backs off, degrades after 3 failures, and recovers", async () => {
  let fakeNowMs = 1_766_400_000_000;
  const harness = await createTestHarness({
    now: () => fakeNowMs,
    renewalLeadMs: 3_600_000, // 1 hour default lead
  });

  try {
    // Subscribe with a short 100s TTL so dynamic lead clamps to 35s (35% remaining / 65% elapsed).
    const sub = await harness.manager.subscribe({
      plugin: "whatsapp",
      server: "connector",
      eventName: "whatsapp.send_failed",
      ttlMs: 100_000,
    });
    expect(sub.refreshBeforeMs).toBe(fakeNowMs + 100_000);

    // At +60s (40s remaining > 35s dynamic lead): NOT due yet.
    harness.mockServer.calls.length = 0;
    fakeNowMs += 60_000;
    await harness.manager.reconcileOnce();
    expect(harness.mockServer.calls.filter((c) => c.method === "events/subscribe")).toHaveLength(0);

    // At +66s (34s remaining <= 35s dynamic lead): due and renews!
    fakeNowMs += 6_000;
    await harness.manager.reconcileOnce();
    expect(harness.mockServer.calls.filter((c) => c.method === "events/subscribe")).toHaveLength(1);
    const renewed = harness.ledger.connectorEvents.getSubscription(sub.id)!;
    expect(renewed.refreshBeforeMs).toBe(fakeNowMs + 100_000);

    // Now simulate server failures: should backoff and degrade after 3 failures.
    harness.mockServer.behavior.onSubscribe = () => ({
      error: { code: -32000, message: "Upstream connector unavailable" },
    });

    // Advance to due time -> failure #1 (backoff 30s)
    fakeNowMs += 70_000;
    await harness.manager.reconcileOnce();
    expect(harness.ledger.connectorEvents.getSubscription(sub.id)?.consecutiveFailures).toBe(1);
    expect(harness.ledger.connectorEvents.getSubscription(sub.id)?.state).toBe("active");

    // 10s later -> still backed off (no RPC)
    fakeNowMs += 10_000;
    await harness.manager.reconcileOnce();
    expect(harness.ledger.connectorEvents.getSubscription(sub.id)?.consecutiveFailures).toBe(1);

    // 25s later (total 35s >= 30s backoff) -> failure #2 (backoff 60s)
    fakeNowMs += 25_000;
    await harness.manager.reconcileOnce();
    expect(harness.ledger.connectorEvents.getSubscription(sub.id)?.consecutiveFailures).toBe(2);
    expect(harness.ledger.connectorEvents.getSubscription(sub.id)?.state).toBe("active");

    // 60s later -> failure #3 -> degrades with lastError visible in snapshot!
    fakeNowMs += 60_000;
    await harness.manager.reconcileOnce();
    const snapDegraded = harness.manager.snapshot();
    expect(snapDegraded.subscriptions[0]?.state).toBe("degraded");
    expect(snapDegraded.subscriptions[0]?.consecutiveFailures).toBe(3);
    expect(snapDegraded.subscriptions[0]?.lastError).toContain("Upstream connector unavailable");

    // Server recovers; advance past 120s backoff -> heals back to active with cleared error!
    harness.mockServer.behavior.onSubscribe = undefined;
    fakeNowMs += 120_000;
    await harness.manager.reconcileOnce();
    const snapHealed = harness.manager.snapshot();
    expect(snapHealed.subscriptions[0]?.state).toBe("active");
    expect(snapHealed.subscriptions[0]?.consecutiveFailures).toBe(0);
    expect(snapHealed.subscriptions[0]?.lastError).toBeNull();

    // Pause, advance past refreshBeforeMs, then resume -> triggers immediate background renewal!
    await harness.manager.updateSubscription(sub.id, { action: "pause" });
    const expiredBeforeResume = harness.ledger.connectorEvents.getSubscription(
      sub.id,
    )!.refreshBeforeMs!;
    fakeNowMs = expiredBeforeResume + 10_000;
    harness.mockServer.calls.length = 0;
    await harness.manager.updateSubscription(sub.id, { action: "resume" });
    await until(
      () =>
        harness.mockServer.calls.filter((c) => c.method === "events/subscribe").length === 1 &&
        (harness.ledger.connectorEvents.getSubscription(sub.id)?.refreshBeforeMs ?? 0) >
          expiredBeforeResume,
    );
  } finally {
    await harness.close();
  }
});

test("PluginManager snapshot exposes event counts/names, updates fingerprint, and revokes subscriptions on disable & uninstall", async () => {
  const harness = await createTestHarness();
  try {
    const snapBefore = pluginsSnapshotSchema.parse(await harness.pluginManager.snapshot());
    const serverBefore = snapBefore.plugins[0]!.mcpServers[0]!;
    expect(serverBefore.cachedEventCount).toBe(0);
    expect(serverBefore.cachedEvents).toBeUndefined();
    expect(serverBefore.activeSubscriptionCount).toBe(0);

    // Refresh catalogs -> snapshot updates cachedEventCount, cachedEvents, and fingerprint.
    await harness.manager.refreshCatalogs({ plugin: "whatsapp", server: "connector" });
    const snapAfterRefresh = pluginsSnapshotSchema.parse(await harness.pluginManager.snapshot());
    const serverAfterRefresh = snapAfterRefresh.plugins[0]!.mcpServers[0]!;
    expect(serverAfterRefresh.cachedEventCount).toBe(3);
    expect(serverAfterRefresh.cachedEvents).toEqual([
      "whatsapp.chat_activity",
      "whatsapp.send_failed",
      "whatsapp.sse_only",
    ]);
    expect(serverAfterRefresh.activeSubscriptionCount).toBe(0);
    expect(snapAfterRefresh.fingerprint).not.toBe(snapBefore.fingerprint);

    // Subscribe -> activeSubscriptionCount increments & fingerprint changes.
    await harness.manager.subscribe({
      plugin: "whatsapp",
      server: "connector",
      eventName: "whatsapp.chat_activity",
    });
    const snapAfterSub = pluginsSnapshotSchema.parse(await harness.pluginManager.snapshot());
    expect(snapAfterSub.plugins[0]!.mcpServers[0]!.activeSubscriptionCount).toBe(1);
    expect(snapAfterSub.fingerprint).not.toBe(snapAfterRefresh.fingerprint);

    // Disable plugin -> revokes subscriptions BEFORE disabling grants (mock server receives events/unsubscribe!).
    harness.mockServer.calls.length = 0;
    await harness.pluginManager.setEnabled({ plugin: "whatsapp", enabled: false });
    expect(
      harness.mockServer.calls.filter((call) => call.method === "events/unsubscribe"),
    ).toHaveLength(1);
    const snapDisabled = pluginsSnapshotSchema.parse(await harness.pluginManager.snapshot());
    expect(snapDisabled.plugins[0]!.mcpServers[0]!.activeSubscriptionCount).toBe(0);

    // Re-enable, subscribe again, then uninstall -> revokes subscription AND clears cached events!
    await harness.pluginManager.setEnabled({ plugin: "whatsapp", enabled: true });
    await harness.manager.subscribe({
      plugin: "whatsapp",
      server: "connector",
      eventName: "whatsapp.send_failed",
    });
    harness.mockServer.calls.length = 0;
    await harness.pluginManager.uninstall({ plugin: "whatsapp" });
    expect(
      harness.mockServer.calls.filter((call) => call.method === "events/unsubscribe"),
    ).toHaveLength(1);
    expect(harness.ledger.connectorEvents.listCachedEvents({ plugin: "whatsapp" })).toHaveLength(0);
    expect(harness.manager.snapshot().subscriptions).toHaveLength(0);
  } finally {
    await harness.close();
  }
});

test("admin REST routes require authentication while signed webhook ingress works unauthenticated", async () => {
  const received: string[] = [];
  const harness = await createTestHarness({
    onEventReceived: (receipt) => {
      received.push(receipt.eventId);
      harness.ledger.connectorEvents.markReceiptDispatched(
        receipt.subscriptionId,
        receipt.webhookId,
      );
    },
  });

  try {
    // Unauthenticated admin routes must all return 401.
    expect((await fetch(`${harness.origin}/v1/plugins/events`)).status).toBe(401);
    expect(
      (await fetch(`${harness.origin}/v1/plugins/events/refresh`, { method: "POST" })).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${harness.origin}/v1/plugins/events/subscriptions`, {
          method: "POST",
          body: "{}",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${harness.origin}/v1/plugins/events/subscriptions/sub-1`, {
          method: "PATCH",
          body: "{}",
        })
      ).status,
    ).toBe(401);
    expect(
      (await fetch(`${harness.origin}/v1/plugins/events/subscriptions/sub-1`, { method: "DELETE" }))
        .status,
    ).toBe(401);

    // Authenticated GET /v1/plugins/events
    const getRes = await fetch(`${harness.origin}/v1/plugins/events`, {
      headers: harness.authHeaders,
    });
    expect(getRes.status).toBe(200);
    expect(connectorEventsSnapshotSchema.parse(await getRes.json()).configured).toBe(true);

    // Authenticated POST /v1/plugins/events/refresh (empty body allowed)
    const refreshRes = await fetch(`${harness.origin}/v1/plugins/events/refresh`, {
      method: "POST",
      headers: harness.authHeaders,
    });
    expect(refreshRes.status).toBe(200);
    const refreshedSnap = connectorEventsSnapshotSchema.parse(await refreshRes.json());
    expect(refreshedSnap.catalogs).toHaveLength(1);

    // Authenticated POST /v1/plugins/events/subscriptions -> 201
    const createRes = await fetch(`${harness.origin}/v1/plugins/events/subscriptions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...harness.authHeaders },
      body: JSON.stringify({
        plugin: "whatsapp",
        server: "connector",
        eventName: "whatsapp.chat_activity",
        deliveryAction: "badge",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as ConnectorEventSubscriptionSummary;
    expect(created.state).toBe("active");
    expect(created.deliveryAction).toBe("badge");

    // Duplicate subscribe -> 409 Conflict
    const dupCreateRes = await fetch(`${harness.origin}/v1/plugins/events/subscriptions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...harness.authHeaders },
      body: JSON.stringify({
        plugin: "whatsapp",
        server: "connector",
        eventName: "whatsapp.chat_activity",
      }),
    });
    expect(dupCreateRes.status).toBe(409);

    // Unauthenticated webhook with NO signature -> 401
    const record = harness.ledger.connectorEvents.getSubscription(created.id)!;
    const unsignedWebhook = await fetch(record.callbackUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        eventId: "evt_unsigned",
        name: "whatsapp.chat_activity",
        timestamp: new Date().toISOString(),
        data: { chat_id: "c1", kind: "message" },
      }),
    });
    expect(unsignedWebhook.status).toBe(401);

    // Unauthenticated webhook WITH valid HMAC -> 200
    const payload = JSON.stringify({
      eventId: "evt_signed_no_bearer",
      name: "whatsapp.chat_activity",
      timestamp: new Date().toISOString(),
      data: { chat_id: "c1", kind: "message" },
    });
    const sigHeaders = signStandardWebhook({
      id: "wh_signed_no_bearer",
      timestampSec: Math.floor(Date.now() / 1000),
      body: payload,
      secrets: [record.secret],
    });
    const signedWebhook = await fetch(record.callbackUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...sigHeaders },
      body: payload,
    });
    expect(signedWebhook.status).toBe(200);
    await until(() => received.includes("evt_signed_no_bearer"));

    // Authenticated PATCH /v1/plugins/events/subscriptions/:id
    const patchRes = await fetch(
      `${harness.origin}/v1/plugins/events/subscriptions/${created.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", ...harness.authHeaders },
        body: JSON.stringify({ action: "pause", instructions: "Hold for now" }),
      },
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as ConnectorEventSubscriptionSummary;
    expect(patched.state).toBe("paused");
    expect(patched.instructions).toBe("Hold for now");

    // Authenticated DELETE /v1/plugins/events/subscriptions/:id
    const delRes = await fetch(`${harness.origin}/v1/plugins/events/subscriptions/${created.id}`, {
      method: "DELETE",
      headers: harness.authHeaders,
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ removed: true });
  } finally {
    await harness.close();
  }
});

test("review hardening: clamps oversized catalogs, caps short server leases without renewal loop, blocks concurrent rotateSecret, and ignores disabled plugins", async () => {
  let fakeNowMs = 1_766_500_000_000;
  const received: string[] = [];
  const harness = await createTestHarness({
    now: () => fakeNowMs,
    renewalLeadMs: 3_600_000, // 1h default lead
    onEventReceived: (receipt) => {
      received.push(receipt.eventId);
    },
  });

  try {
    // S1: Oversized/empty-title cached catalog fields clamp cleanly instead of breaking snapshot().
    harness.ledger.connectorEvents.saveCachedEvents("whatsapp", "connector", "rev-huge", [
      {
        name: "whatsapp.chat_activity",
        title: "",
        description: "x".repeat(2_500),
        delivery: ["webhook", "y".repeat(90)],
        inputSchema: { type: "object" },
      },
    ]);
    const snap = harness.manager.snapshot();
    expect(snap.catalogs).toHaveLength(1);
    expect(snap.catalogs[0]!.events[0]!.title).toBeUndefined();
    expect(snap.catalogs[0]!.events[0]!.description!.length).toBe(2000);

    // S5: Server caps a default 24h subscribe to a 1h lease -> effective ttlMs is 1h, so dynamicLeadMs = 21m (NOT 1h!).
    harness.mockServer.behavior.onSubscribe = () => ({
      resultType: "complete",
      id: "remote_short_lease",
      refreshBefore: new Date(fakeNowMs + 3_600_000).toISOString(),
      cursor: null,
      truncated: false,
    });
    const sub = await harness.manager.subscribe({
      plugin: "whatsapp",
      server: "connector",
      eventName: "whatsapp.chat_activity",
    });
    expect(sub.ttlMs).toBe(3_600_000);

    // Immediate reconcile 60s later must NOT loop renewal!
    harness.mockServer.calls.length = 0;
    fakeNowMs += 60_000;
    await harness.manager.reconcileOnce();
    expect(harness.mockServer.calls.filter((c) => c.method === "events/subscribe")).toHaveLength(0);

    // S3: Overlapping rotateSecret rejects with 409 conflict while first rotation is in flight.
    let releaseFirstRotate!: () => void;
    const firstRotateGate = new Promise<void>((resolve) => {
      releaseFirstRotate = resolve;
    });
    harness.mockServer.behavior.onSubscribe = async () => {
      await firstRotateGate;
      return {
        resultType: "complete",
        id: "remote_rotated",
        refreshBefore: new Date(fakeNowMs + 3_600_000).toISOString(),
        cursor: null,
        truncated: false,
      };
    };
    const firstRotation = harness.manager.rotateSecret(sub.id);
    await until(() => harness.mockServer.calls.some((c) => c.method === "events/subscribe"));
    await expect(harness.manager.rotateSecret(sub.id)).rejects.toThrow("in flight");
    releaseFirstRotate();
    await firstRotation;

    // S6: Defense-in-depth — disabled plugin ignores incoming signed webhooks cleanly.
    harness.ledger.plugins.setEnabled("whatsapp", false);
    const rec = harness.ledger.connectorEvents.getSubscription(sub.id)!;
    const body = JSON.stringify({
      eventId: "evt_while_disabled",
      name: "whatsapp.chat_activity",
      timestamp: new Date(fakeNowMs).toISOString(),
      data: { chat_id: "c1", kind: "message" },
    });
    const sigHeaders = signStandardWebhook({
      id: "wh_while_disabled",
      timestampSec: Math.floor(fakeNowMs / 1000),
      body,
      secrets: [rec.secret],
    });
    const res = await fetch(rec.callbackUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...sigHeaders },
      body,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ignored: "disabled" });
    expect(received).toEqual([]);
  } finally {
    await harness.close();
  }
});

test("Bugbot & security hardening: sub-60s lease cap, revocation retry/cleanup, replace revocation, disable-vs-subscribe race, and close() drain", async () => {
  let fakeNowMs = 1_766_500_000_000;
  const harness = await createTestHarness({
    now: () => fakeNowMs,
    renewalLeadMs: 3_600_000,
  });

  try {
    // 1. Sub-60s granted lease (30s) caps ttlMs to 30s so reconcile does not loop every tick.
    harness.mockServer.behavior.onSubscribe = () => ({
      resultType: "complete",
      id: "remote_30s",
      refreshBefore: new Date(fakeNowMs + 30_000).toISOString(),
      cursor: null,
      truncated: false,
    });
    const shortSub = await harness.manager.subscribe({
      plugin: "whatsapp",
      server: "connector",
      eventName: "whatsapp.chat_activity",
    });
    expect(shortSub.ttlMs).toBe(30_000);
    harness.mockServer.calls.length = 0;
    fakeNowMs += 10_000; // 20s left > 10.5s dynamic lead -> not due yet
    await harness.manager.reconcileOnce();
    expect(harness.mockServer.calls.filter((c) => c.method === "events/subscribe")).toHaveLength(0);
    fakeNowMs += 10_000; // 10s left <= 10.5s dynamic lead -> due once
    await harness.manager.reconcileOnce();
    expect(harness.mockServer.calls.filter((c) => c.method === "events/subscribe")).toHaveLength(1);
    harness.mockServer.behavior.onSubscribe = undefined;

    // 2. Failed remote revocation keeps row revoking, retries in reconcile, then deletes row + secrets while keeping 410 Gone.
    const shortRec = harness.ledger.connectorEvents.getSubscription(shortSub.id)!;
    let failUnsubscribe = true;
    harness.mockServer.behavior.onUnsubscribe = () => {
      if (failUnsubscribe) return { error: { code: -32000, message: "Temporary outage" } };
      return { removed: true };
    };
    await harness.manager.unsubscribe(shortSub.id);
    expect(harness.ledger.connectorEvents.getSubscription(shortSub.id)?.state).toBe("revoking");

    // Retry succeeds after 30s backoff -> row and local secrets deleted, stale webhook still returns 410 Gone.
    failUnsubscribe = false;
    fakeNowMs += 35_000;
    await harness.manager.reconcileOnce();
    expect(harness.ledger.connectorEvents.getSubscription(shortSub.id)).toBeUndefined();
    expect(await harness.manager.unsubscribe(shortSub.id)).toEqual({ removed: true });
    const staleBody = JSON.stringify({
      eventId: "evt_after_cleanup",
      name: "whatsapp.chat_activity",
      timestamp: new Date(fakeNowMs).toISOString(),
      data: { chat_id: "c1", kind: "message" },
    });
    const staleHeaders = signStandardWebhook({
      id: "wh_after_cleanup",
      timestampSec: Math.floor(fakeNowMs / 1000),
      body: staleBody,
      secrets: [shortRec.secret],
    });
    const staleRes = await fetch(shortRec.callbackUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...staleHeaders },
      body: staleBody,
    });
    expect(staleRes.status).toBe(410);
    harness.mockServer.behavior.onUnsubscribe = undefined;

    const beforeReplaceSub = await harness.manager.subscribe({
      plugin: "whatsapp",
      server: "connector",
      eventName: "whatsapp.chat_activity",
    });
    const beforeReplaceRec = harness.ledger.connectorEvents.getSubscription(beforeReplaceSub.id)!;
    const replacementSource = join(harness.root, "replacement-whatsapp");
    mkdirSync(join(replacementSource, ".claude-plugin"), { recursive: true });
    writeFileSync(
      join(replacementSource, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "whatsapp", version: "2.0.0", description: "Replaced WhatsApp" }),
    );
    writeFileSync(
      join(replacementSource, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          connector: {
            type: "http",
            url: harness.mockServer.url,
            headers: { "X-Account": "different" },
          },
        },
      }),
    );
    harness.mockServer.calls.length = 0;
    await harness.pluginManager.install(
      { source: replacementSource, replace: true, enable: true },
      { allowLocalPaths: true },
    );
    expect(harness.ledger.connectorEvents.listSubscriptions({ plugin: "whatsapp" })).toHaveLength(
      0,
    );
    expect(harness.mockServer.calls.filter((c) => c.method === "events/unsubscribe")).toHaveLength(
      1,
    );
    const replacedRes = await fetch(beforeReplaceRec.callbackUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...staleHeaders },
      body: staleBody,
    });
    expect(replacedRes.status).toBe(410);

    // 4. Concurrent subscribe() racing with plugin revocation/disable cannot leave a live subscription.
    let releaseRaceSubscribe!: () => void;
    const raceSubscribeGate = new Promise<void>((resolve) => {
      releaseRaceSubscribe = resolve;
    });
    harness.mockServer.calls.length = 0;
    harness.mockServer.behavior.onSubscribe = async () => {
      await raceSubscribeGate;
      return {
        resultType: "complete",
        id: "remote_race_loser",
        refreshBefore: new Date(fakeNowMs + 3_600_000).toISOString(),
        cursor: null,
        truncated: false,
      };
    };
    const racingSubscribe = harness.manager.subscribe({
      plugin: "whatsapp",
      server: "connector",
      eventName: "whatsapp.chat_activity",
    });
    await until(() => harness.mockServer.calls.some((c) => c.method === "events/subscribe"));
    // Trigger revocation generation bump (simulating concurrent disable/replace/OAuth disconnect)
    // before the in-flight subscribe RPC returns -> must cancel & send compensating unsubscribe.
    await harness.manager.revokeForPlugin("whatsapp");
    releaseRaceSubscribe();
    await expect(racingSubscribe).rejects.toThrow("cancelled");
    expect(harness.ledger.connectorEvents.listSubscriptions({ plugin: "whatsapp" })).toHaveLength(
      0,
    );
    expect(
      harness.mockServer.calls.filter((c) => c.method === "events/unsubscribe").length,
    ).toBeGreaterThanOrEqual(1);

    // Also verify real PluginManager.setEnabled(false) racing with an in-flight subscribe leaves 0 rows.
    let releaseDisableRace!: () => void;
    const disableRaceGate = new Promise<void>((resolve) => {
      releaseDisableRace = resolve;
    });
    harness.mockServer.calls.length = 0;
    harness.mockServer.behavior.onSubscribe = async () => {
      await disableRaceGate;
      return {
        resultType: "complete",
        id: "remote_disable_loser",
        refreshBefore: new Date(fakeNowMs + 3_600_000).toISOString(),
        cursor: null,
        truncated: false,
      };
    };
    const disableRaceOutcome = harness.manager
      .subscribe({
        plugin: "whatsapp",
        server: "connector",
        eventName: "whatsapp.chat_activity",
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    await until(() => harness.mockServer.calls.some((c) => c.method === "events/subscribe"));
    await harness.pluginManager.setEnabled({ plugin: "whatsapp", enabled: false });
    releaseDisableRace();
    expect(await disableRaceOutcome).toBeInstanceOf(Error);
    expect(harness.manager.snapshot().subscriptions).toHaveLength(0);
    for (const row of harness.ledger.connectorEvents.listSubscriptions({ plugin: "whatsapp" })) {
      expect(row.state).toBe("revoking");
    }
    harness.mockServer.behavior.onSubscribe = undefined;

    // 5. close() aborts and awaits in-flight subscribe operations before returning.
    await harness.pluginManager.setEnabled({ plugin: "whatsapp", enabled: true });
    let subscribeSettled = false;
    let releaseClosingRpc!: () => void;
    const closingRpcGate = new Promise<void>((resolve) => {
      releaseClosingRpc = resolve;
    });
    harness.mockServer.calls.length = 0;
    harness.mockServer.behavior.onSubscribe = async () => {
      await closingRpcGate;
      return {
        resultType: "complete",
        id: "remote_closing",
        refreshBefore: new Date(fakeNowMs + 3_600_000).toISOString(),
        cursor: null,
        truncated: false,
      };
    };
    const inFlightOutcome = harness.manager
      .subscribe({
        plugin: "whatsapp",
        server: "connector",
        eventName: "whatsapp.send_failed",
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      )
      .finally(() => {
        subscribeSettled = true;
      });
    await until(() => harness.mockServer.calls.some((c) => c.method === "events/subscribe"));

    const closePromise = harness.manager.close();
    releaseClosingRpc();
    await closePromise;
    expect(await inFlightOutcome).toBeInstanceOf(Error);
    expect(subscribeSettled).toBe(true);
  } finally {
    await harness.close();
  }
});

test("end-to-end signed webhook flows through ConnectorEventManager -> ConnectorEventDispatcher -> WatchRulesBroker and settles dispatched", async () => {
  const delivered: WatchEventRecord[] = [];
  const harness = await createTestHarness();
  const watchRules = new WatchRulesBroker({
    store: new WatchRuleStore(harness.ledger.database),
    readOnlyConnectorLaneAvailable: true,
    onDeliver: (event) => delivered.push(event),
  });
  const dispatcher = new ConnectorEventDispatcher({
    store: harness.ledger.connectorEvents,
    pool: harness.pool,
    watchRules,
    pluginsRoots: [harness.pluginsRoot],
  });

  try {
    harness.manager.setEventHandler((receipt, subscription) =>
      dispatcher.dispatchReceipt(receipt, subscription),
    );
    harness.manager.start();

    const sub = await harness.manager.subscribe({
      plugin: "whatsapp",
      server: "connector",
      eventName: "whatsapp.chat_activity",
      hydrationMode: "pointer_only",
      deliveryAction: "badge",
    });
    const record = harness.ledger.connectorEvents.getSubscription(sub.id)!;

    const nowSec = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      eventId: "evt_e2e_wire_1",
      name: "whatsapp.chat_activity",
      timestamp: new Date(nowSec * 1000).toISOString(),
      data: { chat_id: "alice@s.whatsapp.net", kind: "message" },
    });
    const headers = signStandardWebhook({
      id: "wh_e2e_wire_1",
      timestampSec: nowSec,
      body,
      secrets: [record.secret],
    });
    const res = await fetch(record.callbackUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    await until(
      () =>
        harness.ledger.connectorEvents.listReceiptsForSubscription(sub.id)[0]?.dispatchState ===
        "dispatched",
    );
    expect(harness.ledger.connectorEvents.listPendingReceipts()).toHaveLength(0);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.source).toBe("connector");
    expect(delivered[0]!.delivery).toBe("badge");
    expect(delivered[0]!.summary).toContain("alice@s.whatsapp.net");
  } finally {
    await Promise.all([dispatcher.close(), harness.close()]);
  }
});

test("compatible upgrade renews with retry and keeps paused subscriptions and owner choices", async () => {
  let now = Date.now();
  const h = await createTestHarness({ now: () => now });
  try {
    const target = { plugin: "whatsapp", server: "connector" };
    const active = await h.manager.subscribe({
      ...target,
      eventName: "whatsapp.chat_activity",
      deliveryAction: "silent",
      instructions: "Notify me only about appointments.",
    });
    const paused = await h.manager.subscribe({ ...target, eventName: "whatsapp.send_failed" });
    await h.manager.updateSubscription(paused.id, { action: "pause" });
    const before = h.ledger.connectorEvents.getSubscription(active.id)!;
    h.mockServer.calls.length = 0;
    h.mockServer.behavior.onSubscribe = async () => ({
      error: { code: -32000, message: "temporary outage" },
    });
    const source = join(h.root, "upgrade");
    writeTestPlugin(source, "whatsapp", "connector", h.mockServer.url);
    await h.pluginManager.install(
      { source: join(source, "whatsapp"), replace: true, enable: true },
      { allowLocalPaths: true },
    );
    const count = (method: string) => h.mockServer.calls.filter((c) => c.method === method).length;
    expect(count("events/unsubscribe")).toBe(0);
    expect(count("events/subscribe")).toBe(1);
    expect(h.ledger.connectorEvents.getSubscription(active.id)?.consecutiveFailures).toBe(1);
    h.mockServer.behavior.onSubscribe = undefined;
    now += 35_000;
    await h.manager.reconcileOnce();
    expect(count("events/subscribe")).toBe(2);
    expect(h.ledger.connectorEvents.getSubscription(active.id)).toMatchObject({
      state: "active",
      consecutiveFailures: 0,
      deliveryAction: "silent",
      instructions: before.instructions,
      callbackUrl: before.callbackUrl,
      arguments: before.arguments,
    });
    expect(h.mockServer.calls.findLast((c) => c.method === "events/subscribe")?.params.ttlMs).toBe(
      before.ttlMs,
    );
    expect(h.ledger.connectorEvents.getSubscription(paused.id)?.state).toBe("paused");
  } finally {
    await h.close();
  }
});

function setVersion(path: string, version: string) {
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), version }));
}

test("an automatic update keeps subscriptions without unsubscribing", async () => {
  const h = await createTestHarness();
  try {
    const target = { plugin: "whatsapp", server: "connector" };
    const active = await h.manager.subscribe({
      ...target,
      eventName: "whatsapp.chat_activity",
      instructions: "Notify me only about appointments.",
    });
    const paused = await h.manager.subscribe({ ...target, eventName: "whatsapp.send_failed" });
    await h.manager.updateSubscription(paused.id, { action: "pause" });
    const before = h.ledger.connectorEvents.getSubscription(active.id)!;

    const marketplace = join(h.root, "marketplace");
    writeTestPlugin(marketplace, "whatsapp", "connector", h.mockServer.url);
    const manifest = "whatsapp/plugin.json";
    setVersion(join(h.pluginsRoot, manifest), "1.1.0");
    setVersion(join(marketplace, manifest), "1.2.0");
    writeFileSync(
      join(marketplace, "marketplace.json"),
      JSON.stringify({
        name: "Test",
        plugins: [
          {
            name: "whatsapp",
            version: "1.2.0",
            source: { source: "local", path: "./whatsapp" },
          },
        ],
      }),
    );
    h.ledger.database.run("UPDATE plugin_marketplaces SET url = ? WHERE id = 'heliasar'", [
      marketplace,
    ]);
    await h.pluginManager.refreshMarketplace("heliasar");
    h.ledger.plugins.upsertInstallation({
      plugin: "whatsapp",
      source: {
        kind: "marketplace",
        marketplaceId: "heliasar",
        plugin: "whatsapp",
        url: marketplace,
      },
    });

    h.mockServer.calls.length = 0;
    expect(await h.pluginManager.autoUpdate("whatsapp")).toBe("updated");

    const count = (method: string) => h.mockServer.calls.filter((c) => c.method === method).length;
    expect(count("events/unsubscribe")).toBe(0);
    expect(count("events/subscribe")).toBe(1);
    expect(h.ledger.connectorEvents.getSubscription(active.id)).toMatchObject({
      state: "active",
      callbackUrl: before.callbackUrl,
      instructions: before.instructions,
    });
    expect(h.ledger.connectorEvents.getSubscription(paused.id)?.state).toBe("paused");
  } finally {
    await h.close();
  }
});

test.each(["accepts", "rejects"])(
  "a server that moves never receives the old subscription when the old server %s the unsubscribe",
  async (answer) => {
    const h = await createTestHarness();
    const moved = startMockMcpEventsServer({ events: EVENTS_WITH_SSE });
    try {
      if (answer === "rejects")
        h.mockServer.behavior.onUnsubscribe = () => ({ error: { code: -32000, message: "Down" } });
      await h.manager.subscribe({
        plugin: "whatsapp",
        server: "connector",
        eventName: "whatsapp.chat_activity",
        arguments: { chat_id: "private" },
      });
      // Unsubscribing has to open a new connection, as it does after the pool goes idle.
      await h.pool.evictAll();
      const source = join(h.root, "moved");
      writeTestPlugin(source, "whatsapp", "connector", moved.url);
      h.mockServer.calls.length = 0;

      await h.pluginManager.install(
        { source: join(source, "whatsapp"), replace: true, enable: true },
        { allowLocalPaths: true },
      );
      await h.manager.reconcileOnce();

      expect(h.mockServer.calls.map((c) => c.method)).toContain("events/unsubscribe");
      expect(moved.calls.map((c) => c.method)).not.toContain("events/unsubscribe");
      expect(h.ledger.connectorEvents.listSubscriptions()).toEqual([]);
    } finally {
      await h.close();
      await moved.close();
    }
  },
);

/** Moves the plugin to another server while the old one is asked for a subscription. */
async function moveDuringSubscribe(
  h: Awaited<ReturnType<typeof createTestHarness>>,
  ask: () => Promise<unknown>,
) {
  const moved = startMockMcpEventsServer({ events: EVENTS_WITH_SSE });
  const source = join(h.root, "moved");
  writeTestPlugin(source, "whatsapp", "connector", moved.url);
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  h.mockServer.behavior.onSubscribe = async () => {
    asked.resolve();
    await answer.promise;
    const refreshBefore = new Date(Date.now() + 3_600_000).toISOString();
    return { resultType: "complete", id: "two", refreshBefore, cursor: null, truncated: false };
  };
  // The server answers once the update either waits for it or goes ahead without it.
  const { backgroundWorkDone } = h.pool;
  spyOn(h.pool, "backgroundWorkDone").mockImplementation((...args) => {
    const done = backgroundWorkDone.apply(h.pool, args);
    answer.resolve();
    return done;
  });
  h.mockServer.calls.length = 0;

  const asking = ask();
  await asked.promise;
  const update = h.pluginManager.install(
    { source: join(source, "whatsapp"), replace: true, enable: true },
    { allowLocalPaths: true },
  );
  return {
    /** The address each request to the old server was about. */
    requests: () =>
      h.mockServer.calls
        .filter(({ method }) => method !== "events/list")
        .map(({ method, params }) => [method, (params.delivery as { url: string }).url]),
    moved,
    asking,
    answer: answer.resolve,
    update,
  };
}

test.each(["renewed", "moved to a new address"])(
  "an update that finds a subscription being %s leaves nothing behind on the old server",
  async (work) => {
    let now = 1_766_500_000_000;
    const h = await createTestHarness({ now: () => now });
    const old = "http://127.0.0.1:19999/v1/plugins/events/webhook/old_token";
    try {
      const sub = h.ledger.connectorEvents.prepareSubscription({
        plugin: "whatsapp",
        server: "connector",
        eventName: "whatsapp.chat_activity",
        callbackToken: "old_token",
        callbackUrl: work === "renewed" ? `${h.origin}/v1/plugins/events/webhook/old_token` : old,
        secret: generateWebhookSecret(),
        ttlMs: 3_600_000,
      });
      h.ledger.connectorEvents.activateSubscription(sub.id, {
        remoteSubscriptionId: "remote_1",
        refreshBeforeMs: now + 3_600_000,
      });
      now += 3_500_000;

      const r = await moveDuringSubscribe(h, () => h.manager.reconcileOnce());
      await Promise.all([r.asking, r.update]);
      const requests = r.requests();
      const ended = requests.filter(([method]) => method === "events/unsubscribe");
      expect(new Set(ended.map(([, url]) => url))).toEqual(
        new Set([...(work === "renewed" ? [] : [old]), requests[0]![1]]),
      );
      expect(r.moved.calls.filter(({ method }) => method !== "events/list")).toEqual([]);
      expect(h.ledger.connectorEvents.listSubscriptions()).toEqual([]);
      await r.moved.close();
    } finally {
      await h.close();
    }
  },
);

test.each(["rotating a secret", "unsubscribing", "renewing"])(
  "%s while an update waits leaves nothing behind on the old server",
  async (work) => {
    let now = Date.now();
    const h = await createTestHarness({ now: () => now });
    const moved = startMockMcpEventsServer({ events: EVENTS_WITH_SSE });
    try {
      const event = {
        plugin: "whatsapp",
        server: "connector",
        eventName: "whatsapp.chat_activity",
      };
      const sub = await h.manager.subscribe(event);
      now += sub.refreshBeforeMs! - now - 60_000;
      const source = join(h.root, "moved");
      writeTestPlugin(source, "whatsapp", "connector", moved.url);
      const order: string[] = [];
      h.mockServer.behavior.onUnsubscribe = async () => {
        await Bun.sleep(20);
        order.push("unsubscribed");
        return { removed: true };
      };
      const { backgroundWorkDone, evict } = h.pool;
      spyOn(h.pool, "evict").mockImplementation((id) => {
        order.push("replaced");
        return evict.call(h.pool, id);
      });
      const other = Promise.withResolvers<void>();
      void h.pool.inBackground("whatsapp", new AbortController().signal, () => other.promise);
      let started!: Promise<unknown>;
      spyOn(h.pool, "backgroundWorkDone").mockImplementation((...args) => {
        const done = backgroundWorkDone.apply(h.pool, args);
        started = (
          work === "unsubscribing"
            ? h.manager.unsubscribe(sub.id)
            : work === "renewing"
              ? h.manager.reconcileOnce()
              : h.manager.rotateSecret(sub.id)
        ).catch((error: Error) => error);
        other.resolve();
        return done;
      });

      await h.pluginManager.install(
        { source: join(source, "whatsapp"), replace: true, enable: true },
        { allowLocalPaths: true },
      );
      const result = await started;
      if (work === "rotating a secret") expect(String(result)).toContain("was not found");
      expect(order.slice(0, 2)).toEqual(["unsubscribed", "replaced"]);
      expect(h.ledger.connectorEvents.listSubscriptions()).toEqual([]);
      expect(moved.calls.filter(({ method }) => method !== "events/list")).toEqual([]);
    } finally {
      await h.close();
      await moved.close();
    }
  },
);

test.each(["subscribes", "rotates a secret"])(
  "an update is refused while the owner %s",
  async (work) => {
    const h = await createTestHarness();
    try {
      const target = { plugin: "whatsapp", server: "connector" };
      const event = { ...target, eventName: "whatsapp.chat_activity" };
      const sub = work === "subscribes" ? undefined : await h.manager.subscribe(event);
      const r = await moveDuringSubscribe(h, () =>
        sub ? h.manager.rotateSecret(sub.id) : h.manager.subscribe(event),
      );
      await expect(r.update).rejects.toThrow("The plugin is in use");
      r.answer();
      await r.asking;
      expect(h.ledger.connectorEvents.listSubscriptions()).toMatchObject([{ state: "active" }]);
      await r.moved.close();
    } finally {
      await h.close();
    }
  },
);

test("an update waits for an unsubscribe that is in progress", async () => {
  const h = await createTestHarness();
  try {
    const sub = await h.manager.subscribe({
      plugin: "whatsapp",
      server: "connector",
      eventName: "whatsapp.chat_activity",
    });
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const order: string[] = [];
    h.mockServer.behavior.onUnsubscribe = async () => {
      started.resolve();
      await finish.promise;
      order.push("unsubscribed");
      return { removed: true };
    };
    // The server answers once the update either waits for it or goes ahead without it.
    const { backgroundWorkDone, evict } = h.pool;
    spyOn(h.pool, "backgroundWorkDone").mockImplementation((...args) => {
      const done = backgroundWorkDone.apply(h.pool, args);
      finish.resolve();
      return done;
    });
    spyOn(h.pool, "evict").mockImplementation((id) => {
      order.push("replaced");
      finish.resolve();
      return evict.call(h.pool, id);
    });

    const removal = h.manager.unsubscribe(sub.id);
    await started.promise;
    const source = join(h.root, "newer");
    writeTestPlugin(source, "whatsapp", "connector", h.mockServer.url);
    const update = h.pluginManager.install(
      { source: join(source, "whatsapp"), replace: true, enable: true },
      { allowLocalPaths: true },
    );
    await Promise.all([removal, update]);
    expect(order.slice(0, 2)).toEqual(["unsubscribed", "replaced"]);
    expect(h.ledger.connectorEvents.listSubscriptions()).toEqual([]);
  } finally {
    await h.close();
  }
});
