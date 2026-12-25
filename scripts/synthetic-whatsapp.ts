/**
 * A WhatsApp connector on loopback for voice evaluations: an MCP server the daemon connects to like
 * the real one, with signed activity webhooks. What its two read tools answer is up to the caller.
 * With `drafts` it also prepares and sends messages, named and reviewed like the real connector's.
 */
import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { signStandardWebhook } from "../apps/control/src/standard-webhooks.ts";

export const whatsappPlugin = "whatsapp-mcp";
export const whatsappActivity = "whatsapp.chat_activity";

export type SyntheticChat = { id: string; kind: string; name: string };
type Delivery = { url: string; secret: string };
type Answer = (tool: string, args: Record<string, unknown>) => unknown;
type Draft = { chat: SyntheticChat; text: string; proof: string; status: string };

const REVIEW = "heliasar/message-review";
const readTool = (name: string) => ({
  name,
  // Said so that a worker does not try one argument after another to search by words.
  ...(name === "search_messages" && {
    description:
      "Messages of one chat or of all, newest first, between optional times. It does not search by words.",
  }),
  inputSchema: { type: "object" },
  annotations: { readOnlyHint: true },
});
const draftArguments = { proposal_id: { type: "string" }, proof: { type: "string" } };
const draftTools = [
  {
    name: "prepare_draft",
    description:
      "Prepare an exact WhatsApp message for a chat from list_chats. Preparing sends nothing.",
    inputSchema: {
      type: "object",
      properties: { chat_id: { type: "string" }, text: { type: "string" } },
      required: ["chat_id", "text"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "show_draft",
    description: "Read a waiting WhatsApp draft exactly as confirm_draft would send it.",
    inputSchema: { type: "object", properties: draftArguments, required: ["proposal_id", "proof"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "confirm_draft",
    description: "Send or cancel a prepared draft, by the proposal_id and proof of its result.",
    inputSchema: {
      type: "object",
      properties: { ...draftArguments, decision: { type: "string", enum: ["cancel", "send"] } },
      required: ["proposal_id", "proof", "decision"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    _meta: {
      [REVIEW]: {
        tool: "show_draft",
        arguments: ["proposal_id", "proof"],
        digest: "proof",
        when: { decision: "send" },
        otherwise: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
    },
  },
];

export function syntheticWhatsApp(
  answer: Answer,
  {
    drafts: chats,
    refuses = {},
  }: {
    drafts?: readonly SyntheticChat[];
    /** Chats that cannot be written to, each with the reason the connector gives. */
    refuses?: Readonly<Record<string, string>>;
  } = {},
) {
  const drafts = new Map<string, Draft>();
  let origin: string;
  let replacement: string;
  let subscriptions = 0;
  let delivery: Delivery | undefined;

  /** What a draft tool returns, or nothing for a tool that only reads messages. */
  function draftResult(tool: string, args: Record<string, unknown>) {
    if (!chats) return undefined;
    if (tool === "list_chats") return { data: { chats } };
    if (tool === "prepare_draft") {
      const chat = chats.find(({ id }) => id === args.chat_id);
      if (!chat) return { data: { error: "not_found", message: "There is no such chat." } };
      if (refuses[chat.id])
        return { data: { error: "recipient_unavailable", message: refuses[chat.id] } };
      const [id, proof] = [crypto.randomUUID(), crypto.randomUUID()];
      const text = String(args.text);
      drafts.set(id, { chat, text, proof, status: "awaiting_confirmation" });
      return {
        data: { status: "awaiting_confirmation", proposal_id: id, proof, chat: chat.name, text },
      };
    }
    if (tool !== "show_draft" && tool !== "confirm_draft") return undefined;
    const draft = drafts.get(String(args.proposal_id));
    if (!draft || draft.proof !== args.proof)
      return { data: { error: "not_found", message: "There is no such draft." } };
    if (tool === "confirm_draft") {
      draft.status = args.decision === "send" ? "sent" : "cancelled";
      return { data: { status: draft.status } };
    }
    const review = {
      version: 1,
      kind: "chat",
      digest: draft.proof,
      service: "WhatsApp",
      recipient: { kind: "person", name: draft.chat.name },
      text: draft.text,
      attachments: [],
      complete: true,
    };
    return { data: { status: draft.status, text: draft.text }, meta: { [REVIEW]: review } };
  }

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
          tools: [
            ...["search_messages", "get_unread_messages"].map(readTool),
            ...(chats ? [readTool("list_chats"), ...draftTools] : []),
          ],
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
        const { data, meta } = draftResult(params.name, params.arguments) ?? {
          data: await answer(params.name, params.arguments),
          meta: undefined,
        };
        return ok({
          ...(meta && { _meta: meta }),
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
    /** Every message she prepared, and whether it went out. */
    drafts: () =>
      [...drafts.values()].map(({ chat, text, status }) => ({ to: chat.name, text, status })),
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
            JSON.stringify({
              name: whatsappPlugin,
              version,
              description,
              extensions: { "com.openai": { interface: { displayName: "WhatsApp" } } },
            }),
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
