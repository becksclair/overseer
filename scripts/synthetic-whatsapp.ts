/**
 * A WhatsApp connector on loopback for voice evaluations: an MCP server the daemon connects to like
 * the real one, with signed activity webhooks. What its two read tools answer is up to the caller.
 */
import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { signStandardWebhook } from "../apps/control/src/standard-webhooks.ts";

export const whatsappPlugin = "whatsapp-mcp";
export const whatsappActivity = "whatsapp.chat_activity";

export type SyntheticChat = { id: string; kind: string; name: string };
type Delivery = { url: string; secret: string };
type Answer = (tool: string, args: Record<string, unknown>) => unknown;

export function syntheticWhatsApp(answer: Answer) {
  let origin: string;
  let replacement: string;
  let subscriptions = 0;
  let delivery: Delivery | undefined;

  async function post(target: Delivery, body: string) {
    if (new URL(target.url).origin !== origin) throw new Error("Unexpected callback origin");
    const headers = signStandardWebhook({
      id: crypto.randomUUID(),
      timestampSec: Math.floor(Date.now() / 1000),
      body,
      secrets: [target.secret],
    });
    const response = await fetch(target.url, { method: "POST", headers, body, redirect: "error" });
    if (!response.ok) throw new Error("Webhook failed: " + response.status);
    return response.json();
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = (await req.json()) as {
        id?: number;
        method: string;
        params: { name: string; delivery: Delivery; arguments: Record<string, unknown> };
      };
      if (id === undefined) return new Response(null, { status: 202 });
      const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize")
        return ok({
          protocolVersion: "2025-11-25",
          capabilities: { events: {}, tools: {} },
          serverInfo: { name: "synthetic", version: "1.0.0" },
        });
      if (method === "tools/list")
        return ok({
          tools: ["search_messages", "get_unread_messages"].map((name) => ({
            name,
            inputSchema: { type: "object" },
            annotations: { readOnlyHint: true },
          })),
        });
      if (method === "events/list")
        return ok({
          events: [whatsappActivity, "whatsapp.send_failed"].map((name) => ({
            name,
            delivery: ["webhook"],
            inputSchema: { type: "object" },
            payloadSchema: { type: "object" },
          })),
        });
      if (method === "events/subscribe") {
        const challenge = crypto.randomUUID();
        const echo = (await post(
          params.delivery,
          JSON.stringify({ type: "verification", challenge }),
        )) as { challenge: string };
        if (echo.challenge !== challenge) throw new Error("Verification failed");
        if (params.name === whatsappActivity && params.arguments.include_groups === true) {
          delivery = params.delivery;
          subscriptions++;
        }
        return ok({
          resultType: "complete",
          id: crypto.randomUUID(),
          refreshBefore: new Date(Date.now() + 3600000).toISOString(),
          cursor: null,
          truncated: false,
        });
      }
      if (method === "events/unsubscribe") return ok({ resultType: "complete" });
      if (method === "tools/call") {
        const data = answer(params.name, params.arguments);
        return ok({
          structuredContent: data,
          content: [{ type: "text", text: JSON.stringify(data) }],
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Unknown method" },
      });
    },
  });

  return {
    stop: () => server.stop(true),
    /** The current webhook target, absent until the daemon has subscribed. */
    delivery: () => delivery,
    subscriptions: () => subscriptions,
    /** The same plugin at a later version, for an upgrade during a call. */
    replacement: () => replacement,
    plugin: {
      name: whatsappPlugin,
      async setup(home: string, control: string) {
        origin = control;
        const dir = join(home, ".overseer", "plugins", whatsappPlugin);
        const manifest = (target: string, version: string, description: string) =>
          writeFile(
            join(target, ".claude-plugin", "plugin.json"),
            JSON.stringify({ name: whatsappPlugin, version, description }),
          );
        await mkdir(join(dir, ".claude-plugin"), { recursive: true });
        await writeFile(
          join(dir, ".mcp.json"),
          JSON.stringify({
            mcpServers: { whatsapp: { type: "streamable-http", url: server.url.href + "mcp" } },
          }),
        );
        await manifest(dir, "1.0.0", "Synthetic WhatsApp inbox");
        replacement = join(home, "upgrade", whatsappPlugin);
        await cp(dir, replacement, { recursive: true });
        await manifest(replacement, "2.0.0", "Updated synthetic WhatsApp inbox");
      },
    },
    /** Announce activity in a chat, as the connector does once it has stored a message. */
    async announce({ id, kind }: SyntheticChat, kinds = ["message"]) {
      if (!delivery) throw new Error("The daemon has not subscribed to WhatsApp activity");
      await post(
        delivery,
        JSON.stringify({
          eventId: crypto.randomUUID(),
          name: whatsappActivity,
          timestamp: new Date().toISOString(),
          data: { chat_id: id, chat_kind: kind, kinds },
        }),
      );
    },
  };
}
