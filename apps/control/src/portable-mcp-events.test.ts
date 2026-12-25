import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stoppedClock } from "@overseer/test-support/clock";
import { arrival, until } from "@overseer/test-support";
import { clearRuntimeSecrets, sanitize } from "./diagnostic-sanitize.ts";
import { Ledger } from "./ledger.ts";
import {
  attachStdioEventsCapabilitySniffer,
  computeEventsRevision,
  createMcpEventsFetch,
  detectEventsCapabilityFromPayload,
  normalizeEventCatalog,
  PortableMcpEventError,
  type PortableMcpEventCache,
  type PortableMcpEventDescriptor,
} from "./portable-mcp-events.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { PortableMcpError, resolvePortableMcpTarget } from "./portable-mcp-target.ts";

const WHATSAPP_EVENTS: PortableMcpEventDescriptor[] = [
  {
    name: "whatsapp.send_failed",
    description: "A message this agent asked to send has definitively failed.",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      required: ["proposal_id"],
      properties: {
        proposal_id: { type: "string" },
      },
    },
  },
  {
    name: "whatsapp.chat_activity",
    description: "New WhatsApp activity in watched chats.",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        chat_id: { type: "string" },
        include_groups: { type: "boolean", default: false },
        include_missed_calls: { type: "boolean", default: true },
      },
    },
    payloadSchema: {
      type: "object",
      required: ["chat_id", "chat_kind", "kinds"],
      properties: {
        chat_id: { type: "string" },
        chat_kind: { type: "string", enum: ["direct", "group", "self"] },
        kinds: { type: "array", items: { type: "string", enum: ["message", "missed_call"] } },
      },
    },
  },
];

type MockEventServerConfig = {
  responseMode?: "json" | "sse";
  advertiseEventsCapability?: boolean;
  eventsListMode?: "ok" | "method_not_found" | "non_webhook" | "extra_metadata";
  subscribeHandler?: (
    params: Record<string, unknown>,
    headers: Headers,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  unsubscribeHandler?: (
    params: Record<string, unknown>,
    headers: Headers,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  listEventsDelayMs?: number;
};

type JsonRpcReq = {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
};

function startMockEventsHttpServer(initialConfig: MockEventServerConfig = {}) {
  const config: MockEventServerConfig = {
    responseMode: "json",
    advertiseEventsCapability: true,
    eventsListMode: "ok",
    ...initialConfig,
  };

  let initializeCount = 0;
  let listToolsCount = 0;
  let callToolCount = 0;
  let listEventsCount = 0;
  let subscribeCount = 0;
  let unsubscribeCount = 0;
  const receivedHeaders: Array<{ method: string; mcpName: string | null }> = [];

  function formatResponse(payload: unknown, sessionId: string): Response {
    if (config.responseMode === "sse") {
      // Include a priming event and comment line before the JSON-RPC message to exercise SSE parsing.
      const sseBody =
        `: connected\n` +
        `id: prime-1\n` +
        `data:\n\n` +
        `event: message\n` +
        `data: ${JSON.stringify(payload)}\n\n`;
      return new Response(sseBody, {
        status: 200,
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "mcp-session-id": sessionId,
        },
      });
    }
    return Response.json(payload, {
      status: 200,
      headers: {
        "mcp-session-id": sessionId,
      },
    });
  }

  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });
      if (req.method === "GET") return new Response("No SSE stream", { status: 405 });
      if (req.method === "DELETE") return new Response(null, { status: 204 });
      if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

      const sessionId = req.headers.get("mcp-session-id") ?? `sess-${crypto.randomUUID()}`;
      const body = (await req.json()) as JsonRpcReq;

      if (body.id === undefined) {
        return new Response(null, {
          status: 202,
          headers: { "mcp-session-id": sessionId },
        });
      }

      receivedHeaders.push({
        method: body.method,
        mcpName: req.headers.get("mcp-name"),
      });

      if (body.method === "initialize") {
        initializeCount += 1;
        const capabilities: Record<string, unknown> = {
          tools: { listChanged: false },
          ...(config.advertiseEventsCapability ? { events: {} } : {}),
        };
        return formatResponse(
          {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities,
              serverInfo: { name: "mock-whatsapp-connector", version: "1.0.0" },
            },
          },
          sessionId,
        );
      }

      if (body.method === "tools/list") {
        listToolsCount += 1;
        return formatResponse(
          {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "list_chats",
                  description: "List WhatsApp chats.",
                  inputSchema: {
                    type: "object",
                    properties: { limit: { type: "number" } },
                  },
                  annotations: { readOnlyHint: true },
                },
                {
                  name: "send_message",
                  description: "Send a WhatsApp message.",
                  inputSchema: {
                    type: "object",
                    properties: { chat_id: { type: "string" }, text: { type: "string" } },
                    required: ["chat_id", "text"],
                  },
                  annotations: { readOnlyHint: false, destructiveHint: false },
                },
                {
                  name: "unannotated_tool",
                  description: "Tool with omitted annotations.",
                  inputSchema: {
                    type: "object",
                    properties: {},
                  },
                },
              ],
            },
          },
          sessionId,
        );
      }

      if (body.method === "tools/call") {
        callToolCount += 1;
        const toolName = String(body.params?.name ?? "");
        return formatResponse(
          {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: `called:${toolName}` }],
              structuredContent: { tool: toolName },
            },
          },
          sessionId,
        );
      }

      if (body.method === "events/list") {
        listEventsCount += 1;
        if (config.listEventsDelayMs) {
          await Bun.sleep(config.listEventsDelayMs);
        }
        if (config.eventsListMode === "method_not_found") {
          return formatResponse(
            {
              jsonrpc: "2.0",
              id: body.id,
              error: { code: -32601, message: "Method not found" },
            },
            sessionId,
          );
        }
        if (config.eventsListMode === "non_webhook") {
          return formatResponse(
            {
              jsonrpc: "2.0",
              id: body.id,
              result: {
                events: [
                  {
                    name: "whatsapp.sse_only",
                    description: "SSE-only event.",
                    delivery: ["sse"],
                    inputSchema: { type: "object", additionalProperties: false },
                  },
                ],
              },
            },
            sessionId,
          );
        }
        const events =
          config.eventsListMode === "extra_metadata"
            ? WHATSAPP_EVENTS.map((event) => ({
                ...event,
                futureField: { nested: true },
                version: 2,
              }))
            : WHATSAPP_EVENTS;
        return formatResponse(
          {
            jsonrpc: "2.0",
            id: body.id,
            result: { events, _meta: { source: "waconnectd" } },
          },
          sessionId,
        );
      }

      if (body.method === "events/subscribe") {
        subscribeCount += 1;
        const params = body.params ?? {};
        const headerName = req.headers.get("mcp-name");
        if (headerName !== null && headerName !== params.name) {
          return formatResponse(
            {
              jsonrpc: "2.0",
              id: body.id,
              error: {
                code: -32001,
                message: "Mcp-Name must match the event name.",
                data: { reason: "header_mismatch" },
              },
            },
            sessionId,
          );
        }
        if (config.subscribeHandler) {
          const custom = await config.subscribeHandler(params, req.headers);
          if ("error" in custom) {
            return formatResponse({ jsonrpc: "2.0", id: body.id, error: custom.error }, sessionId);
          }
          return formatResponse({ jsonrpc: "2.0", id: body.id, result: custom }, sessionId);
        }
        return formatResponse(
          {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              resultType: "complete",
              id: "sub_wa_001",
              refreshBefore: "2026-12-20T08:40:52.123456789Z",
              cursor: null,
              truncated: false,
            },
          },
          sessionId,
        );
      }

      if (body.method === "events/unsubscribe") {
        unsubscribeCount += 1;
        const params = body.params ?? {};
        const headerName = req.headers.get("mcp-name");
        if (headerName !== null && headerName !== params.name) {
          return formatResponse(
            {
              jsonrpc: "2.0",
              id: body.id,
              error: {
                code: -32001,
                message: "Mcp-Name must match the event name.",
                data: { reason: "header_mismatch" },
              },
            },
            sessionId,
          );
        }
        if (config.unsubscribeHandler) {
          const custom = await config.unsubscribeHandler(params, req.headers);
          if ("error" in custom) {
            return formatResponse({ jsonrpc: "2.0", id: body.id, error: custom.error }, sessionId);
          }
          return formatResponse({ jsonrpc: "2.0", id: body.id, result: custom }, sessionId);
        }
        return formatResponse({ jsonrpc: "2.0", id: body.id, result: {} }, sessionId);
      }

      return formatResponse(
        {
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32601, message: "Method not found" },
        },
        sessionId,
      );
    },
  });

  return {
    url: `http://127.0.0.1:${http.port}/mcp`,
    config,
    receivedHeaders,
    counts: () => ({
      initializeCount,
      listToolsCount,
      callToolCount,
      listEventsCount,
      subscribeCount,
      unsubscribeCount,
    }),
    [Symbol.dispose]() {
      http.stop(true);
    },
  };
}

function createMemoryEventCache(): PortableMcpEventCache & {
  store: Map<string, { eventsRevision: string; events: PortableMcpEventDescriptor[] }>;
} {
  const store = new Map<string, { eventsRevision: string; events: PortableMcpEventDescriptor[] }>();
  return {
    store,
    getCachedEvents(plugin, server) {
      return store.get(`${plugin}\0${server}`);
    },
    saveCachedEvents(plugin, server, eventsRevision, events) {
      store.set(`${plugin}\0${server}`, { eventsRevision, events });
    },
  };
}

async function createPoolFixture(
  mcpUrl: string,
  options: {
    permissionTier?: "ask" | "allow_low_risk" | "full_access";
    idleTtlMs?: number;
    defaultCallTimeoutMs?: number;
    eventCache?: PortableMcpEventCache;
    protectSecret?: (secret: string) => void;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "overseer-mcp-events-"));
  const pluginsRoot = join(root, "plugins");
  const stateDir = join(root, "plugin-state");
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  const id = { plugin: "whatsapp", server: "connector" };

  const dir = join(pluginsRoot, "whatsapp");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "whatsapp",
      version: "1.0.0",
      description: "Mock WhatsApp connector plugin",
    }),
  );
  writeFileSync(
    join(dir, "mcp.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        connector: {
          type: "streamable-http",
          url: mcpUrl,
        },
      },
    }),
  );

  const resolved = await resolvePortableMcpTarget(id, stateDir, [pluginsRoot]);
  grants.enable(id, resolved.revision);
  ledger.plugins.upsertInstallation({
    plugin: id.plugin,
    enabled: true,
    permissionTier: options.permissionTier ?? "allow_low_risk",
  });

  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory: stateDir,
    roots: [pluginsRoot],
    idleTtlMs: options.idleTtlMs,
    defaultCallTimeoutMs: options.defaultCallTimeoutMs,
    eventCache: options.eventCache,
    protectSecret: options.protectSecret,
  });

  return {
    id,
    pool,
    grants,
    ledger,
    async cleanup() {
      clearRuntimeSecrets();
      await pool.close();
      ledger.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("sniffs capabilities.events on both application/json and text/event-stream initialize responses even though SDK strips it", async () => {
  for (const responseMode of ["json", "sse"] as const) {
    using server = startMockEventsHttpServer({
      responseMode,
      advertiseEventsCapability: true,
      eventsListMode: "extra_metadata",
    });

    // Confirm the underlying SDK strips capabilities.events on its own.
    const rawClient = new Client({ name: "raw-probe", version: "1" });
    const rawTransport = new StreamableHTTPClientTransport(new URL(server.url));
    await rawClient.connect(rawTransport);
    const sdkCaps = rawClient.getServerCapabilities() as Record<string, unknown> | undefined;
    expect(sdkCaps?.events).toBeUndefined();
    await rawClient.close();

    const eventCache = createMemoryEventCache();
    const fixture = await createPoolFixture(server.url, { eventCache });
    try {
      // Connecting via listTools immediately sniffs capabilities.events and populates eventCache.
      await fixture.pool.listTools(fixture.id);
      expect(fixture.pool.supportsEvents(fixture.id)).toBe(true);
      expect(server.counts().listEventsCount).toBe(1);

      const cached = fixture.pool.getCachedEvents(fixture.id);
      expect(cached).toBeDefined();
      expect(cached!.events.map((e) => e.name)).toEqual([
        "whatsapp.chat_activity",
        "whatsapp.send_failed",
      ]);
      // Unknown keys on event descriptors were stripped cleanly.
      expect("futureField" in cached!.events[0]!).toBe(false);
      expect(cached!.eventsRevision).toBe(computeEventsRevision(cached!.events));

      // After eviction, listEvents serves directly from eventCache with zero network calls.
      await fixture.pool.evict(fixture.id);
      const initBefore = server.counts().initializeCount;
      const listBefore = server.counts().listEventsCount;
      const fromCache = await fixture.pool.listEvents(fixture.id);
      expect(fromCache.supported).toBe(true);
      expect(fromCache.events.map((e) => e.name)).toEqual([
        "whatsapp.chat_activity",
        "whatsapp.send_failed",
      ]);
      expect(fromCache.eventsRevision).toBe(cached!.eventsRevision);
      expect(server.counts().initializeCount).toBe(initBefore);
      expect(server.counts().listEventsCount).toBe(listBefore);
      expect(fixture.pool.supportsEvents(fixture.id)).toBe(true);

      // refresh: true reconnects and re-fetches events/list.
      const refreshed = await fixture.pool.listEvents(fixture.id, { refresh: true });
      expect(refreshed.supported).toBe(true);
      expect(server.counts().listEventsCount).toBe(listBefore + 1);
    } finally {
      await fixture.cleanup();
    }
  }
});

test("listEvents treats JSON-RPC -32601 (Method not found) as unsupported without throwing", async () => {
  // Case 1: Server does NOT advertise capabilities.events; refresh: true probes once and handles -32601.
  using unadvertisedServer = startMockEventsHttpServer({
    advertiseEventsCapability: false,
    eventsListMode: "method_not_found",
  });
  const cache1 = createMemoryEventCache();
  const fixture1 = await createPoolFixture(unadvertisedServer.url, { eventCache: cache1 });
  try {
    const initial = await fixture1.pool.listEvents(fixture1.id);
    expect(initial.supported).toBe(false);
    expect(initial.events).toEqual([]);
    expect(unadvertisedServer.counts().listEventsCount).toBe(0);

    const probed = await fixture1.pool.listEvents(fixture1.id, { refresh: true });
    expect(probed.supported).toBe(false);
    expect(probed.events).toEqual([]);
    expect(probed.eventsRevision).toBe(computeEventsRevision([]));
    expect(unadvertisedServer.counts().listEventsCount).toBe(1);
    expect(fixture1.pool.supportsEvents(fixture1.id)).toBe(false);
    expect(cache1.getCachedEvents("whatsapp", "connector")?.events).toEqual([]);
  } finally {
    await fixture1.cleanup();
  }

  // Case 2: Server advertises capabilities.events = {} but returns -32601 on events/list.
  using advertisedServer = startMockEventsHttpServer({
    advertiseEventsCapability: true,
    eventsListMode: "method_not_found",
  });
  const cache2 = createMemoryEventCache();
  const fixture2 = await createPoolFixture(advertisedServer.url, { eventCache: cache2 });
  try {
    const res = await fixture2.pool.listEvents(fixture2.id);
    expect(res.supported).toBe(false);
    expect(res.events).toEqual([]);
    expect(advertisedServer.counts().listEventsCount).toBe(1);
    expect(fixture2.pool.supportsEvents(fixture2.id)).toBe(false);
  } finally {
    await fixture2.cleanup();
  }
});

test("subscribeEvent validates inputSchema, attaches Mcp-Name header, parses wire response, and enforces webhook delivery", async () => {
  using server = startMockEventsHttpServer({ responseMode: "sse" });
  const fixture = await createPoolFixture(server.url);
  try {
    // Rejects invalid arguments before hitting the remote server.
    await expect(
      fixture.pool.subscribeEvent(fixture.id, {
        name: "whatsapp.chat_activity",
        arguments: { include_groups: "not-a-bool" },
        delivery: {
          mode: "webhook",
          url: "https://overseer.example/hooks/wa",
          secret: "whsec_valid_secret_12345",
        },
      }),
    ).rejects.toThrow("did not match the event schema");
    expect(server.counts().subscribeCount).toBe(0);

    // Rejects unknown additionalProperties before wire execution.
    await expect(
      fixture.pool.subscribeEvent(fixture.id, {
        name: "whatsapp.send_failed",
        arguments: { unexpected: true },
        delivery: {
          mode: "webhook",
          url: "https://overseer.example/hooks/wa",
          secret: "whsec_valid_secret_12345",
        },
      }),
    ).rejects.toThrow("did not match the event schema");
    expect(server.counts().subscribeCount).toBe(0);

    // Valid subscription sends Mcp-Name header and parses RFC3339Nano refreshBefore + defaults.
    let capturedParams: Record<string, unknown> | undefined;
    server.config.subscribeHandler = (params) => {
      capturedParams = params;
      return {
        resultType: "complete",
        id: "sub_chat_42",
        refreshBefore: "2026-12-20T09:15:00.987654321Z",
      };
    };

    const result = await fixture.pool.subscribeEvent(fixture.id, {
      name: "whatsapp.chat_activity",
      arguments: { chat_id: "chat-123", include_groups: true },
      ttlMs: 3_600_000,
      delivery: {
        mode: "webhook",
        url: "https://overseer.example/hooks/wa",
        secret: "whsec_chat_secret_abcdef",
      },
    });

    expect(result).toEqual({
      resultType: "complete",
      id: "sub_chat_42",
      refreshBefore: "2026-12-20T09:15:00.987654321Z",
      cursor: null,
      truncated: false,
    });
    expect(capturedParams).toEqual({
      name: "whatsapp.chat_activity",
      arguments: { chat_id: "chat-123", include_groups: true },
      ttlMs: 3_600_000,
      delivery: {
        mode: "webhook",
        url: "https://overseer.example/hooks/wa",
        secret: "whsec_chat_secret_abcdef",
      },
    });
    const subHeader = server.receivedHeaders.find((entry) => entry.method === "events/subscribe");
    expect(subHeader?.mcpName).toBe("whatsapp.chat_activity");

    // Rejects invalid refreshBefore from a misbehaving server.
    server.config.subscribeHandler = () => ({
      resultType: "complete",
      id: "sub_bad_date",
      refreshBefore: "tomorrow-ish",
      cursor: null,
    });
    await expect(
      fixture.pool.subscribeEvent(fixture.id, {
        name: "whatsapp.send_failed",
        delivery: {
          mode: "webhook",
          url: "https://overseer.example/hooks/wa",
          secret: "whsec_bad_date_secret_999",
        },
      }),
    ).rejects.toBeInstanceOf(PortableMcpError);
  } finally {
    await fixture.cleanup();
  }

  // Non-webhook event is rejected before wire execution.
  using nonWebhookServer = startMockEventsHttpServer({ eventsListMode: "non_webhook" });
  const nonWebhookFixture = await createPoolFixture(nonWebhookServer.url);
  try {
    await expect(
      nonWebhookFixture.pool.subscribeEvent(nonWebhookFixture.id, {
        name: "whatsapp.sse_only",
        delivery: {
          mode: "webhook",
          url: "https://overseer.example/hooks/wa",
          secret: "whsec_non_webhook_secret",
        },
      }),
    ).rejects.toThrow("does not support webhook delivery");
    expect(nonWebhookServer.counts().subscribeCount).toBe(0);
  } finally {
    await nonWebhookFixture.cleanup();
  }
});

test("subscribeEvent registers delivery.secret for protection and never leaks it even if the server echoes it in errors", async () => {
  const secret = "whsec_top_secret_do_not_leak_8675309";
  using server = startMockEventsHttpServer({
    subscribeHandler: () => ({
      error: {
        code: -32027,
        message: `Callback verification failed for secret=${secret} encoded=${encodeURIComponent(secret)}`,
        data: { reason: `echoed:${secret}` },
      },
    }),
  });

  const protectedSecrets: string[] = [];
  const fixture = await createPoolFixture(server.url, {
    protectSecret: (value) => protectedSecrets.push(value),
  });
  try {
    let thrown: unknown;
    try {
      await fixture.pool.subscribeEvent(fixture.id, {
        name: "whatsapp.chat_activity",
        delivery: {
          mode: "webhook",
          url: "https://overseer.example/hooks/wa",
          secret,
        },
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(PortableMcpError);
    expect(thrown).toBeInstanceOf(PortableMcpEventError);
    const eventErr = thrown as PortableMcpEventError;
    expect(eventErr.rpcCode).toBe(-32027);
    expect(eventErr.message).not.toContain(secret);
    expect(eventErr.message).not.toContain(encodeURIComponent(secret));
    expect(eventErr.rpcReason).not.toContain(secret);
    expect(protectedSecrets).toContain(secret);
    expect(sanitize({ detail: `leaked ${secret}` })).toEqual({ detail: "leaked [redacted]" });
  } finally {
    await fixture.cleanup();
  }
});

test("unsubscribeEvent sends Mcp-Name header, handles {} idempotently, works even for events absent from catalog, and fails closed after grant invalidation", async () => {
  using server = startMockEventsHttpServer();
  const fixture = await createPoolFixture(server.url);
  try {
    // Event name not present in WHATSAPP_EVENTS still unsubscribes cleanly.
    await fixture.pool.unsubscribeEvent(fixture.id, {
      name: "whatsapp.removed_legacy_event",
      arguments: { chat_id: "chat-old" },
      delivery: {
        mode: "webhook",
        url: "https://overseer.example/hooks/wa",
      },
    });
    // Second call is idempotent on empty {}.
    await fixture.pool.unsubscribeEvent(fixture.id, {
      name: "whatsapp.removed_legacy_event",
      delivery: {
        mode: "webhook",
        url: "https://overseer.example/hooks/wa",
      },
    });

    expect(server.counts().unsubscribeCount).toBe(2);
    const unsubHeaders = server.receivedHeaders.filter(
      (entry) => entry.method === "events/unsubscribe",
    );
    expect(unsubHeaders.map((entry) => entry.mcpName)).toEqual([
      "whatsapp.removed_legacy_event",
      "whatsapp.removed_legacy_event",
    ]);

    // Once the grant is disabled, unsubscribe fails closed.
    fixture.grants.disable(fixture.id);
    await expect(
      fixture.pool.unsubscribeEvent(fixture.id, {
        name: "whatsapp.chat_activity",
        delivery: {
          mode: "webhook",
          url: "https://overseer.example/hooks/wa",
        },
      }),
    ).rejects.toThrow("Enable plugin MCP server");
  } finally {
    await fixture.cleanup();
  }
});

test("callReadOnlyTool and callTool({ readOnlyOnly: true }) allow readOnlyHint tools and refuse non-read-only or unannotated tools even under full_access", async () => {
  using server = startMockEventsHttpServer();
  const fixture = await createPoolFixture(server.url, { permissionTier: "full_access" });
  try {
    // readOnlyHint: true succeeds via both callReadOnlyTool and callTool(..., { readOnlyOnly: true }).
    const res1 = await fixture.pool.callReadOnlyTool(fixture.id, "list_chats", { limit: 10 });
    expect(res1.text).toBe("called:list_chats");
    const res2 = await fixture.pool.callTool(
      fixture.id,
      "list_chats",
      { limit: 5 },
      { readOnlyOnly: true },
    );
    expect(res2.text).toBe("called:list_chats");
    expect(server.counts().callToolCount).toBe(2);

    // readOnlyHint: false is rejected even under full_access, without invoking authorize or remote server.
    let authorizeCalls = 0;
    await expect(
      fixture.pool.callReadOnlyTool(
        fixture.id,
        "send_message",
        { chat_id: "c1", text: "hi" },
        {
          authorize: () => {
            authorizeCalls += 1;
            return true;
          },
        },
      ),
    ).rejects.toThrow(
      'MCP tool "send_message" is not marked readOnlyHint and cannot run in read-only mode.',
    );

    // Omitted annotations are also strictly refused under full_access.
    await expect(
      fixture.pool.callTool(
        fixture.id,
        "unannotated_tool",
        {},
        {
          readOnlyOnly: true,
          authorize: () => {
            authorizeCalls += 1;
            return true;
          },
        },
      ),
    ).rejects.toThrow(
      'MCP tool "unannotated_tool" is not marked readOnlyHint and cannot run in read-only mode.',
    );

    expect(authorizeCalls).toBe(0);
    expect(server.counts().callToolCount).toBe(2);

    // Regular callTool still allows non-read-only tools under full_access.
    const normalSend = await fixture.pool.callTool(fixture.id, "send_message", {
      chat_id: "c1",
      text: "hi",
    });
    expect(normalSend.text).toBe("called:send_message");
    expect(server.counts().callToolCount).toBe(3);
  } finally {
    await fixture.cleanup();
  }
});

test("in-flight event RPCs protect connections from idle eviction, restore idle timer after completion, and respect AbortSignal", async () => {
  using timers = stoppedClock();
  const answer = Promise.withResolvers<void>();
  using server = startMockEventsHttpServer({
    subscribeHandler: async () => {
      // The second one never gets an answer.
      if (server.counts().subscribeCount > 1) await new Promise(() => {});
      await answer.promise;
      return {
        resultType: "complete",
        id: "sub_slow_1",
        refreshBefore: "2026-12-20T08:40:52.000Z",
        cursor: "cur-1",
        truncated: true,
      };
    },
  });

  const fixture = await createPoolFixture(server.url, { idleTtlMs: 1_000 });
  try {
    // Slow subscribe outlives idleTtlMs (1000ms) while in-flight without being evicted.
    const pending = fixture.pool.subscribeEvent(fixture.id, {
      name: "whatsapp.chat_activity",
      delivery: {
        mode: "webhook",
        url: "https://overseer.example/hooks/wa",
        secret: "whsec_slow_inflight_secret",
      },
    });
    await until(() => server.counts().subscribeCount === 1, "the subscription to arrive");
    await timers.pass(1_250);
    answer.resolve();
    const slowSub = await pending;
    expect(slowSub.id).toBe("sub_slow_1");
    expect(slowSub.cursor).toBe("cur-1");
    expect(slowSub.truncated).toBe(true);
    expect(fixture.pool.activeConnectionCount()).toBe(1);

    // Aborting an in-flight subscribe rejects promptly and still releases inFlightCalls so idle timer fires.
    const controller = new AbortController();
    const abortedPromise = fixture.pool.subscribeEvent(
      fixture.id,
      {
        name: "whatsapp.chat_activity",
        delivery: {
          mode: "webhook",
          url: "https://overseer.example/hooks/wa",
          secret: "whsec_abort_secret_99999",
        },
      },
      { signal: controller.signal },
    );
    await until(() => server.counts().subscribeCount === 2, "the second one to arrive");
    controller.abort();
    await expect(abortedPromise).rejects.toThrow("aborted");

    // Pre-aborted signal fails immediately before hitting the wire.
    const preAborted = new AbortController();
    preAborted.abort();
    const unsubBefore = server.counts().unsubscribeCount;
    await expect(
      fixture.pool.unsubscribeEvent(
        fixture.id,
        {
          name: "whatsapp.chat_activity",
          delivery: { mode: "webhook", url: "https://overseer.example/hooks/wa" },
        },
        { signal: preAborted.signal },
      ),
    ).rejects.toThrow("aborted");
    expect(server.counts().unsubscribeCount).toBe(unsubBefore);

    // Once no calls are in flight, the restored idle timer evicts the connection after idleTtlMs.
    await timers.pass(1_000);
    await until(() => fixture.pool.activeConnectionCount() === 0, "the idle connection to close");
  } finally {
    await fixture.cleanup();
  }
});

test("normalizeEventCatalog enforces cardinality and uniqueness, and stdio sniffer detects capabilities.events", async () => {
  const duplicate = [WHATSAPP_EVENTS[0]!, WHATSAPP_EVENTS[0]!];
  expect(() => normalizeEventCatalog(duplicate)).toThrow("duplicate event names");

  const tooMany = Array.from({ length: 65 }, (_, index) => ({
    name: `evt.${index}`,
    delivery: ["webhook"],
    inputSchema: { type: "object" },
  }));
  expect(() => normalizeEventCatalog(tooMany)).toThrow("exceeds the maximum allowed size");

  // Verify attachStdioEventsCapabilitySniffer intercepts initialize responses on stdio-like transports.
  let detected: boolean | undefined;
  let receivedByDownstream = 0;
  const fakeTransport = {
    onmessage: undefined as
      | ((message: { jsonrpc: "2.0"; id: number; result: Record<string, unknown> }) => void)
      | undefined,
    async send() {},
  };
  attachStdioEventsCapabilitySniffer(fakeTransport as never, (supported) => {
    detected = supported;
  });

  // Simulate Protocol.connect chaining onmessage after our sniffer.
  const chained = fakeTransport.onmessage;
  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- SDK transport hook
  fakeTransport.onmessage = (message) => {
    chained?.(message);
    receivedByDownstream += 1;
  };

  await (fakeTransport.send as (msg: unknown) => Promise<void>)({
    jsonrpc: "2.0",
    id: 7,
    method: "initialize",
    params: {},
  });
  fakeTransport.onmessage({
    jsonrpc: "2.0",
    id: 7,
    result: {
      protocolVersion: "2025-11-25",
      capabilities: { events: {}, tools: {} },
    },
  });

  expect(detected).toBe(true);
  expect(receivedByDownstream).toBe(1);

  // Verify createMcpEventsFetch sets Mcp-Name on a cloned Headers object without mutating caller objects.
  const callerHeaders = new Headers({ "content-type": "application/json" });
  const callerInit: RequestInit = {
    method: "POST",
    headers: callerHeaders,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "events/subscribe",
      params: { name: "whatsapp.chat_activity" },
    }),
  };
  const seenMcpNames: Array<string | null> = [];
  const wrappedFetch = createMcpEventsFetch({
    baseFetch: (async (_resource, init) => {
      seenMcpNames.push(new Headers(init?.headers).get("mcp-name"));
      return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
    }) as typeof fetch,
    timeoutMs: 5_000,
    onEventsCapability: () => {},
  });
  await wrappedFetch("http://127.0.0.1/mcp", callerInit);
  expect(seenMcpNames).toEqual(["whatsapp.chat_activity"]);
  expect(callerHeaders.has("mcp-name")).toBe(false);

  // S3: detectEventsCapabilityFromPayload ignores JSON-RPC requests and capabilities.events === false.
  expect(
    detectEventsCapabilityFromPayload(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      new Set([1]),
    ),
  ).toBeUndefined();
  expect(
    detectEventsCapabilityFromPayload(
      { jsonrpc: "2.0", id: 1, result: { capabilities: { events: false } } },
      new Set([1]),
    ),
  ).toBe(false);
});

test("sniffing an open streaming SSE initialize response does not deadlock", async () => {
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let detected: boolean | undefined;
  const wrappedFetch = createMcpEventsFetch({
    baseFetch: (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          controller.enqueue(
            new TextEncoder().encode(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                result: { protocolVersion: "2025-11-25", capabilities: { events: {}, tools: {} } },
              })}\n\n`,
            ),
          );
          // Deliberately leave stream open (not closed) to simulate a keep-alive SSE response.
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch,
    timeoutMs: 5_000,
    onEventsCapability: (supported) => {
      detected = supported;
    },
  });

  const response = await arrival(
    wrappedFetch("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    }),
    "the SSE initialize response",
  );
  expect(detected).toBe(true);
  // Consumer branch still reads the original SSE payload cleanly.
  const reader = response.body!.getReader();
  const firstChunk = await reader.read();
  expect(new TextDecoder().decode(firstChunk.value)).toContain('"events":{}');
  streamController?.close();
  await reader.cancel();
});

test("does not serve stale eventCache after grant re-enable or when server stops advertising events", async () => {
  using server = startMockEventsHttpServer({ responseMode: "json" });
  const eventCache = createMemoryEventCache();
  const fixture = await createPoolFixture(server.url, { eventCache });
  try {
    const initial = await fixture.pool.listEvents(fixture.id);
    expect(initial.supported).toBe(true);
    expect(initial.events).toHaveLength(2);

    // Disable and re-enable grant (resets toolsRevision to undefined without clearing eventCache).
    const grant = fixture.grants.get(fixture.id)!;
    await fixture.pool.evict(fixture.id);
    fixture.grants.disablePlugin(fixture.id.plugin);
    fixture.grants.enable(fixture.id, grant.transportRevision);

    // Before reconnecting under the fresh grant, cached getters must not serve the stale cache.
    expect(fixture.pool.getCachedEvents(fixture.id)).toBeUndefined();
    expect(fixture.pool.supportsEvents(fixture.id)).toBe(false);

    // Server now stops advertising events; reconnecting via listTools must clear stale cache even after idle eviction without calling listEvents first.
    server.config.advertiseEventsCapability = false;
    server.config.eventsListMode = "method_not_found";
    await fixture.pool.listTools(fixture.id);
    expect(fixture.pool.supportsEvents(fixture.id)).toBe(false);
    expect(fixture.pool.getCachedEvents(fixture.id)?.events).toEqual([]);

    await fixture.pool.evict(fixture.id);
    expect(fixture.pool.supportsEvents(fixture.id)).toBe(false);
    expect(fixture.pool.getCachedEvents(fixture.id)?.events).toEqual([]);

    const afterReconnect = await fixture.pool.listEvents(fixture.id);
    expect(afterReconnect.supported).toBe(false);
    expect(afterReconnect.events).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

test("event RPCs with explicit timeoutMs above defaultCallTimeoutMs are not cut off by fetch deadline", async () => {
  using timers = stoppedClock();
  const answer = Promise.withResolvers<void>();
  using server = startMockEventsHttpServer({
    responseMode: "json",
    subscribeHandler: async () => {
      await answer.promise;
      return {
        resultType: "complete",
        id: "sub_slow",
        refreshBefore: "2026-12-20T09:15:00Z",
        cursor: null,
      };
    },
  });
  const fixture = await createPoolFixture(server.url, { defaultCallTimeoutMs: 1_000 });
  try {
    const pending = fixture.pool.subscribeEvent(
      fixture.id,
      {
        name: "whatsapp.send_failed",
        delivery: {
          mode: "webhook",
          url: "https://overseer.example/hooks/wa",
          secret: "whsec_slow_secret_12345",
        },
      },
      { timeoutMs: 4_000 },
    );
    await until(() => server.counts().subscribeCount === 1, "the subscription to arrive");
    await timers.pass(1_300);
    answer.resolve();
    const res = await pending;
    expect(res.id).toBe("sub_slow");
  } finally {
    await fixture.cleanup();
  }
});
