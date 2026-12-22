import { expect } from "bun:test";
import type { PortableMcpEventDescriptor } from "./portable-mcp-events.ts";
import { signStandardWebhook } from "./standard-webhooks.ts";

export const WHATSAPP_EVENTS: PortableMcpEventDescriptor[] = [
  {
    name: "whatsapp.chat_activity",
    title: "Chat activity",
    description: "New WhatsApp activity in watched chats.",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        chat_id: { type: "string" },
        include_groups: { type: "boolean" },
      },
    },
    payloadSchema: {
      type: "object",
      required: ["chat_id", "kind"],
      properties: {
        chat_id: { type: "string" },
        kind: { type: "string", enum: ["message", "missed_call"] },
      },
    },
  },
  {
    name: "whatsapp.send_failed",
    description: "A message send failed.",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
];

type RpcCall = {
  method: string;
  params: Record<string, unknown>;
};

export type MockServerBehavior = {
  events?: PortableMcpEventDescriptor[];
  onSubscribe?: (
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  onUnsubscribe?: (
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  verifyWebhook?: boolean;
  nowSec?: () => number;
};

/** A loopback MCP server that lists events and verifies each webhook with a signed challenge. */
export function startMockMcpEventsServer(initial: MockServerBehavior = {}) {
  const behavior: MockServerBehavior = {
    events: WHATSAPP_EVENTS,
    verifyWebhook: true,
    ...initial,
  };
  const calls: RpcCall[] = [];
  let subSeq = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });
      if (req.method === "GET") return new Response("No SSE", { status: 405 });
      if (req.method === "DELETE") return new Response(null, { status: 204 });
      if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

      const sessionId = req.headers.get("mcp-session-id") ?? `sess-${crypto.randomUUID()}`;
      const body = (await req.json()) as {
        jsonrpc: "2.0";
        id?: string | number;
        method: string;
        params?: Record<string, unknown>;
      };

      if (body.id === undefined) {
        return new Response(null, { status: 202, headers: { "mcp-session-id": sessionId } });
      }

      const reply = (payload: Record<string, unknown>) =>
        Response.json(payload, { status: 200, headers: { "mcp-session-id": sessionId } });

      if (body.method === "initialize") {
        return reply({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: { listChanged: false }, events: {} },
            serverInfo: { name: "mock-connector", version: "1.0.0" },
          },
        });
      }

      if (body.method === "tools/list") {
        return reply({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [
              {
                name: "list_chats",
                description: "List chats",
                inputSchema: { type: "object", properties: {} },
                annotations: { readOnlyHint: true },
              },
            ],
          },
        });
      }

      if (body.method === "events/list") {
        calls.push({ method: "events/list", params: body.params ?? {} });
        return reply({
          jsonrpc: "2.0",
          id: body.id,
          result: { events: behavior.events ?? WHATSAPP_EVENTS },
        });
      }

      if (body.method === "events/subscribe") {
        const params = body.params ?? {};
        calls.push({ method: "events/subscribe", params });
        if (behavior.onSubscribe) {
          const custom = await behavior.onSubscribe(params);
          if ("error" in custom) {
            return reply({ jsonrpc: "2.0", id: body.id, error: custom.error });
          }
          return reply({ jsonrpc: "2.0", id: body.id, result: custom });
        }

        const delivery = params.delivery as { url: string; secret: string };
        if (behavior.verifyWebhook !== false) {
          const challenge = `chal_${crypto.randomUUID()}`;
          const challengeBody = JSON.stringify({ type: "verification", challenge });
          const nowSec = behavior.nowSec ? behavior.nowSec() : Math.floor(Date.now() / 1000);
          const headers = signStandardWebhook({
            id: `msg_verify_${crypto.randomUUID()}`,
            timestampSec: nowSec,
            body: challengeBody,
            secrets: [delivery.secret],
          });
          const res = await fetch(delivery.url, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: challengeBody,
          });
          if (!res.ok) {
            return reply({
              jsonrpc: "2.0",
              id: body.id,
              error: {
                code: -32002,
                message: `Webhook verification failed with HTTP ${res.status}`,
                data: { reason: "verification_failed" },
              },
            });
          }
          const echoed = (await res.json()) as { challenge?: string };
          if (echoed.challenge !== challenge) {
            return reply({
              jsonrpc: "2.0",
              id: body.id,
              error: {
                code: -32002,
                message: "Webhook verification challenge mismatch",
                data: { reason: "verification_mismatch" },
              },
            });
          }
          expect(res.headers.get("cache-control")).toBe("no-store");
        }

        subSeq += 1;
        const ttlMs = typeof params.ttlMs === "number" ? params.ttlMs : 3_600_000;
        const baseNowMs = behavior.nowSec ? behavior.nowSec() * 1000 : Date.now();
        return reply({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            resultType: "complete",
            id: `remote_sub_${subSeq}`,
            refreshBefore: new Date(baseNowMs + ttlMs).toISOString(),
            cursor: null,
            truncated: false,
          },
        });
      }

      if (body.method === "events/unsubscribe") {
        const params = body.params ?? {};
        calls.push({ method: "events/unsubscribe", params });
        if (behavior.onUnsubscribe) {
          const custom = await behavior.onUnsubscribe(params);
          if ("error" in custom) {
            return reply({ jsonrpc: "2.0", id: body.id, error: custom.error });
          }
          return reply({ jsonrpc: "2.0", id: body.id, result: custom });
        }
        return reply({ jsonrpc: "2.0", id: body.id, result: {} });
      }

      return reply({
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32601, message: `Unknown method ${body.method}` },
      });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    calls,
    behavior,
    close: () => server.stop(true),
  };
}
