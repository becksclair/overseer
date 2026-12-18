import { expect, test } from "bun:test";
import {
  cachedMcpEventSchema,
  connectorEventCatalogSummarySchema,
  connectorEventSubscriptionCreateRequestSchema,
  connectorEventSubscriptionSummarySchema,
  connectorEventSubscriptionUpdateRequestSchema,
  connectorEventsRefreshRequestSchema,
  connectorEventsSnapshotSchema,
  normalizeConnectorEventsOrigin,
  type ConnectorEventSubscriptionSummary,
} from "./connector-events.ts";

const subscription: ConnectorEventSubscriptionSummary = {
  id: "sub_1",
  plugin: "whatsapp",
  server: "waconnectd",
  eventName: "message.received",
  arguments: { chatId: "123@s.whatsapp.net" },
  remoteSubscriptionId: "remote_1",
  state: "active",
  ttlMs: 3_600_000,
  refreshBeforeMs: 600_000,
  hydrationMode: "read_only_summary",
  deliveryAction: "nudge",
  instructions: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  lastEventAt: null,
  lastError: null,
  consecutiveFailures: 0,
};

test("cachedMcpEventSchema accepts an advertised event and rejects malformed ones", () => {
  const event = {
    name: "message.received",
    title: "Message received",
    description: "A new WhatsApp message arrived.",
    delivery: ["webhook"],
    inputSchema: { type: "object" },
    payloadSchema: { type: "object", required: ["messageId"] },
  };
  expect(cachedMcpEventSchema.parse(event)).toEqual(event);
  expect(cachedMcpEventSchema.parse({ name: "x", delivery: ["webhook"], inputSchema: {} })).toEqual(
    { name: "x", delivery: ["webhook"], inputSchema: {} },
  );

  expect(cachedMcpEventSchema.safeParse({ ...event, name: "" }).success).toBe(false);
  expect(cachedMcpEventSchema.safeParse({ ...event, name: "a".repeat(161) }).success).toBe(false);
  expect(cachedMcpEventSchema.safeParse({ ...event, delivery: [] }).success).toBe(false);
  expect(
    cachedMcpEventSchema.safeParse({ ...event, delivery: Array.from({ length: 17 }, () => "w") })
      .success,
  ).toBe(false);
  expect(cachedMcpEventSchema.safeParse({ ...event, unexpected: true }).success).toBe(false);
});

test("connectorEventCatalogSummarySchema requires a plugin, revision and bounded events", () => {
  const catalog = {
    plugin: "whatsapp",
    server: "waconnectd",
    eventsRevision: "rev-7",
    events: [{ name: "message.received", delivery: ["webhook"], inputSchema: {} }],
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  expect(connectorEventCatalogSummarySchema.parse(catalog)).toEqual(catalog);
  expect(
    connectorEventCatalogSummarySchema.safeParse({ ...catalog, plugin: "Not A Plugin" }).success,
  ).toBe(false);
  expect(
    connectorEventCatalogSummarySchema.safeParse({ ...catalog, eventsRevision: "" }).success,
  ).toBe(false);
  expect(connectorEventCatalogSummarySchema.safeParse({ ...catalog, server: "" }).success).toBe(
    false,
  );
});

test("connectorEventSubscriptionSummarySchema round-trips a summary", () => {
  expect(connectorEventSubscriptionSummarySchema.parse(subscription)).toEqual(subscription);
  expect(
    connectorEventSubscriptionSummarySchema.parse({
      ...subscription,
      remoteSubscriptionId: null,
      refreshBeforeMs: null,
      instructions: "Tell me when Kate messages.",
      lastEventAt: "2026-01-01T01:00:00.000Z",
      lastError: "upstream 503",
      consecutiveFailures: 3,
    }),
  ).toBeTruthy();
  expect(
    connectorEventSubscriptionSummarySchema.safeParse({ ...subscription, ttlMs: 0 }).success,
  ).toBe(false);
  expect(
    connectorEventSubscriptionSummarySchema.safeParse({ ...subscription, consecutiveFailures: -1 })
      .success,
  ).toBe(false);
  expect(
    connectorEventSubscriptionSummarySchema.safeParse({
      ...subscription,
      lastError: "a".repeat(601),
    }).success,
  ).toBe(false);
  expect(
    connectorEventSubscriptionSummarySchema.safeParse({ ...subscription, state: "unknown" })
      .success,
  ).toBe(false);
});

test("connectorEventSubscriptionSummarySchema never carries signing material", () => {
  for (const leaked of [
    { secret: "whsec_secret" },
    { previousSecret: "whsec_previous" },
    { callbackToken: "token" },
    { callbackUrl: "https://events.example.com/callback" },
  ])
    expect(
      connectorEventSubscriptionSummarySchema.safeParse({ ...subscription, ...leaked }).success,
    ).toBe(false);
});

test("connectorEventsSnapshotSchema validates catalogs and subscriptions", () => {
  const snapshot = {
    configured: true,
    eventsOrigin: "https://events.example.com",
    allowLoopback: false,
    catalogs: [
      {
        plugin: "whatsapp",
        server: "waconnectd",
        eventsRevision: "rev-7",
        events: [{ name: "message.received", delivery: ["webhook"], inputSchema: {} }],
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    subscriptions: [subscription],
  };
  expect(connectorEventsSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  expect(
    connectorEventsSnapshotSchema.parse({
      ...snapshot,
      configured: false,
      eventsOrigin: null,
      catalogs: [],
      subscriptions: [],
    }),
  ).toBeTruthy();
  expect(connectorEventsSnapshotSchema.safeParse({ ...snapshot, eventsOrigin: "" }).success).toBe(
    false,
  );
  expect(
    connectorEventsSnapshotSchema.safeParse({
      ...snapshot,
      subscriptions: [{ ...subscription, callbackToken: "nope" }],
    }).success,
  ).toBe(false);
});

test("connectorEventsRefreshRequestSchema requires a plugin alongside a server", () => {
  expect(connectorEventsRefreshRequestSchema.parse({})).toEqual({});
  expect(connectorEventsRefreshRequestSchema.parse({ plugin: "whatsapp" })).toEqual({
    plugin: "whatsapp",
  });
  expect(
    connectorEventsRefreshRequestSchema.parse({ plugin: "whatsapp", server: "waconnectd" }),
  ).toEqual({ plugin: "whatsapp", server: "waconnectd" });
  expect(connectorEventsRefreshRequestSchema.safeParse({ server: "waconnectd" }).success).toBe(
    false,
  );
  expect(
    connectorEventsRefreshRequestSchema.safeParse({ plugin: "whatsapp", extra: 1 }).success,
  ).toBe(false);
});

test("connectorEventSubscriptionCreateRequestSchema bounds the TTL and trims text", () => {
  expect(
    connectorEventSubscriptionCreateRequestSchema.parse({
      plugin: "whatsapp",
      server: " waconnectd ",
      eventName: " message.received ",
      arguments: { chatId: "1" },
      hydrationMode: "pointer_only",
      deliveryAction: "auto",
      instructions: " ping me ",
      ttlMs: 60_000,
    }),
  ).toEqual({
    plugin: "whatsapp",
    server: "waconnectd",
    eventName: "message.received",
    arguments: { chatId: "1" },
    hydrationMode: "pointer_only",
    deliveryAction: "auto",
    instructions: "ping me",
    ttlMs: 60_000,
  });

  const minimal = { plugin: "whatsapp", server: "waconnectd", eventName: "message.received" };
  expect(connectorEventSubscriptionCreateRequestSchema.parse(minimal)).toEqual(minimal);
  expect(
    connectorEventSubscriptionCreateRequestSchema.parse({
      ...minimal,
      ttlMs: 7 * 24 * 60 * 60 * 1000,
    }),
  ).toBeTruthy();

  for (const ttlMs of [59_999, 7 * 24 * 60 * 60 * 1000 + 1, 1_000.5]) {
    expect(
      connectorEventSubscriptionCreateRequestSchema.safeParse({ ...minimal, ttlMs }).success,
    ).toBe(false);
  }
  expect(
    connectorEventSubscriptionCreateRequestSchema.safeParse({ ...minimal, hydrationMode: "full" })
      .success,
  ).toBe(false);
  expect(
    connectorEventSubscriptionCreateRequestSchema.safeParse({ ...minimal, deliveryAction: "shout" })
      .success,
  ).toBe(false);
  expect(
    connectorEventSubscriptionCreateRequestSchema.safeParse({
      ...minimal,
      instructions: "a".repeat(1001),
    }).success,
  ).toBe(false);
});

test("connectorEventSubscriptionUpdateRequestSchema requires at least one field", () => {
  expect(connectorEventSubscriptionUpdateRequestSchema.parse({ action: "pause" })).toEqual({
    action: "pause",
  });
  expect(
    connectorEventSubscriptionUpdateRequestSchema.parse({
      action: "resume",
      hydrationMode: "pointer_only",
      deliveryAction: "silent",
      instructions: null,
    }),
  ).toEqual({
    action: "resume",
    hydrationMode: "pointer_only",
    deliveryAction: "silent",
    instructions: null,
  });
  expect(connectorEventSubscriptionUpdateRequestSchema.parse({ instructions: null })).toEqual({
    instructions: null,
  });

  expect(connectorEventSubscriptionUpdateRequestSchema.safeParse({}).success).toBe(false);
  expect(
    connectorEventSubscriptionUpdateRequestSchema.safeParse({ action: "delete" }).success,
  ).toBe(false);
  expect(
    connectorEventSubscriptionUpdateRequestSchema.safeParse({ instructions: "a".repeat(1001) })
      .success,
  ).toBe(false);
  expect(
    connectorEventSubscriptionUpdateRequestSchema.safeParse({ action: "pause", state: "active" })
      .success,
  ).toBe(false);
});

test("normalizeConnectorEventsOrigin accepts public HTTPS origins only", () => {
  expect(normalizeConnectorEventsOrigin(undefined)).toBeUndefined();
  expect(normalizeConnectorEventsOrigin("   ")).toBeUndefined();
  expect(normalizeConnectorEventsOrigin(" https://events.example.com/ ")).toBe(
    "https://events.example.com",
  );
  expect(normalizeConnectorEventsOrigin("https://events.example.com:8443")).toBe(
    "https://events.example.com:8443",
  );
  expect(normalizeConnectorEventsOrigin("https://events.example.com:443")).toBe(
    "https://events.example.com",
  );

  for (const raw of [
    "http://events.example.com",
    "https://sub.events.example.com/path",
    "https://events.example.com/?a=1",
    "https://events.example.com/#frag",
    "https://user:pass@events.example.com",
    "https://user@events.example.com",
    "not a url",
    "https://",
    "https://127.0.0.1",
    "https://[::1]",
    "https://[::1]:8443",
    "https://localhost",
    "https://localhost:8443",
    "https://app.localhost",
    "https://overseer.local",
    "https://events.internal",
    "https://intranet",
    "https://-bad.example.com",
    "https://bad_label.example.com",
    "https://events.example.com:0",
    "https://events.example.com..",
  ])
    expect(() => normalizeConnectorEventsOrigin(raw)).toThrow();
});

test("normalizeConnectorEventsOrigin refuses Tailscale names with an explanatory error", () => {
  expect(() => normalizeConnectorEventsOrigin("https://vesper.tail1234.ts.net")).toThrow(
    /Tailscale|ts\.net/,
  );
  expect(() =>
    normalizeConnectorEventsOrigin("https://vesper.tail1234.ts.net", { allowLoopback: true }),
  ).toThrow(/Tailscale|ts\.net/);
});

test("normalizeConnectorEventsOrigin allows loopback HTTP only when explicitly enabled", () => {
  expect(normalizeConnectorEventsOrigin("http://127.0.0.1:8080", { allowLoopback: true })).toBe(
    "http://127.0.0.1:8080",
  );
  expect(normalizeConnectorEventsOrigin("http://[::1]:8080", { allowLoopback: true })).toBe(
    "http://[::1]:8080",
  );
  expect(normalizeConnectorEventsOrigin("http://localhost:8080", { allowLoopback: true })).toBe(
    "http://localhost:8080",
  );
  expect(() => normalizeConnectorEventsOrigin("http://127.0.0.1:8080")).toThrow();

  // Loopback opt-in never widens anything else.
  expect(() =>
    normalizeConnectorEventsOrigin("http://example.com", { allowLoopback: true }),
  ).toThrow();
  expect(() =>
    normalizeConnectorEventsOrigin("http://10.0.0.5:8080", { allowLoopback: true }),
  ).toThrow();
  expect(() =>
    normalizeConnectorEventsOrigin("https://10.0.0.5", { allowLoopback: true }),
  ).toThrow();
  expect(() =>
    normalizeConnectorEventsOrigin("https://192.168.1.2", { allowLoopback: true }),
  ).toThrow();
  expect(() =>
    normalizeConnectorEventsOrigin("http://127.0.0.1:8080/callback", { allowLoopback: true }),
  ).toThrow();
  expect(() =>
    normalizeConnectorEventsOrigin("http://user:pass@127.0.0.1:8080", { allowLoopback: true }),
  ).toThrow();
  expect(() =>
    normalizeConnectorEventsOrigin("http://127.0.0.1:8080", { allowLoopback: false }),
  ).toThrow();
});
