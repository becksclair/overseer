/**
 * A connector on loopback, for evaluations that need a service which cannot be played for real, such
 * as Google Maps or what the owner's phone knows. Its tools only read, unless they say otherwise. It
 * can have one event, which the lab subscribes her to.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { signStandardWebhook } from "../apps/control/src/standard-webhooks.ts";
import type { PluginPermissionTier } from "../packages/protocol/src/index.ts";

export type SyntheticTool = {
  name: string;
  description: string;
  inputSchema: object;
  annotations?: object;
};

export type WebhookTarget = { url: string; secret: string };
/** A signed webhook, as a connector sends one. */
export async function postWebhook(target: WebhookTarget, body: object) {
  const text = JSON.stringify(body);
  const headers = signStandardWebhook({
    id: crypto.randomUUID(),
    timestampSec: Math.floor(Date.now() / 1000),
    body: text,
    secrets: [target.secret],
  });
  const response = await fetch(target.url, {
    method: "POST",
    headers,
    body: text,
    redirect: "error",
  });
  if (!response.ok) throw new Error("Webhook failed: " + response.status);
  return response.json();
}
/** Answers `events/subscribe`, once the daemon has shown that the address is its own. */
export async function subscribed(target: WebhookTarget, post: typeof postWebhook = postWebhook) {
  const challenge = crypto.randomUUID();
  const echo = (await post(target, { type: "verification", challenge })) as { challenge: string };
  if (echo.challenge !== challenge) throw new Error("Verification failed");
  return {
    resultType: "complete",
    id: crypto.randomUUID(),
    refreshBefore: new Date(Date.now() + 3_600_000).toISOString(),
    cursor: null,
    truncated: false,
  };
}

export function syntheticConnector(
  name: string,
  title: string,
  tools: readonly SyntheticTool[],
  answer: (tool: string, args: Record<string, unknown>) => unknown,
  /** What the owner lets it do without a card. */
  permissionTier: PluginPermissionTier = "allow_low_risk",
  /** What it gives out at an address of its own, such as a download link. */
  download: (path: string) => Response | undefined = () => undefined,
  event?: { name: string; title: string; description: string },
) {
  let subscriber: WebhookTarget | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST")
        return download(new URL(request.url).pathname) ?? new Response(null, { status: 405 });
      const { id, method, params } = (await request.json()) as {
        id?: number;
        method: string;
        params: { name: string; arguments?: Record<string, unknown>; delivery: WebhookTarget };
      };
      if (id === undefined) return new Response(null, { status: 202 });
      const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize")
        return ok({
          protocolVersion: "2025-11-25",
          capabilities: { tools: {}, ...(event && { events: {} }) },
          serverInfo: { name, version: "1.0.0" },
        });
      if (method === "tools/list")
        return ok({
          tools: tools.map((tool) => ({ annotations: { readOnlyHint: true }, ...tool })),
        });
      if (event && method === "events/list")
        return ok({
          events: [
            {
              ...event,
              delivery: ["webhook"],
              inputSchema: { type: "object" },
              payloadSchema: { type: "object" },
            },
          ],
        });
      if (event && method === "events/subscribe") {
        const answered = await subscribed(params.delivery);
        subscriber = params.delivery;
        return ok(answered);
      }
      if (event && method === "events/unsubscribe") return ok({ resultType: "complete" });
      if (method === "tools/call") {
        const data = await answer(params.name, params.arguments ?? {});
        if (typeof data === "string") return ok({ content: [{ type: "text", text: data }] });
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
    name,
    permissionTier,
    event: event?.name,
    /** Tells the daemon that something happened. */
    async announce(data: object, timestamp = new Date().toISOString()) {
      if (!event || !subscriber) throw new Error(`The daemon has not subscribed to ${name}`);
      await postWebhook(subscriber, {
        eventId: crypto.randomUUID(),
        name: event.name,
        timestamp,
        data,
      });
    },
    port: server.port!,
    url: server.url.href,
    stop: () => server.stop(true),
    async setup(home: string) {
      const dir = join(home, ".overseer", "plugins", name);
      await mkdir(join(dir, ".claude-plugin"), { recursive: true });
      await writeFile(
        join(dir, ".mcp.json"),
        JSON.stringify({
          mcpServers: { [name]: { type: "streamable-http", url: server.url.href + "mcp" } },
        }),
      );
      await writeFile(
        join(dir, ".claude-plugin", "plugin.json"),
        JSON.stringify({
          name,
          version: "1.0.0",
          description: title,
          extensions: { "com.openai": { interface: { displayName: title } } },
        }),
      );
    },
  };
}

export type SyntheticConnector = ReturnType<typeof syntheticConnector>;
