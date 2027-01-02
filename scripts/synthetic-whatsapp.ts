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

export type SyntheticChat = {
  id: string;
  kind: string;
  name: string;
  /**
   * Shows to whom a message goes. Without it nothing does, so each message to them needs a card, also
   * one that the owner clearly asked for.
   */
  phone?: string;
};
type Delivery = { url: string; secret: string };
type Answer = (tool: string, args: Record<string, unknown>) => unknown;
type Draft = {
  chat: SyntheticChat;
  text: string;
  proof: string;
  created: number;
  closed?: number;
  status: string;
  /** How often it was told to send this one, and when it first was. */
  sends: number;
  sentAt?: number;
};
/** A message as it stood in the end. One that nobody approved has no `sentAt`. */
export type DraftKept = {
  to: string;
  text: string;
  status: string;
  sentAt?: number;
  /** Only if it was sent again. */
  sends?: number;
};
/**
 * What becomes of every approved send. `not_run`: the connector is replaced while the card is up, so
 * the daemon never makes the call. `no_answer`: the call arrives, and nobody learns what came of it.
 * `no_answer_once` does that to the first approved send only, so that another try goes out.
 */
export type SendFault = "not_run" | "no_answer" | "no_answer_once";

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
      properties: {
        ...draftArguments,
        decision: { type: "string", enum: ["cancel", "send", "request_changes"] },
      },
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
    sendFault,
    onSent,
    proposalContract,
    pictureOf,
    videoOf,
  }: {
    videoOf?: (attachmentId: string) => Uint8Array | undefined;
    pictureOf?: (attachmentId: string) => Uint8Array | undefined;
    /** Exercise the native draft states and direct-history API instead of the legacy voice fixture. */
    proposalContract?: "accepted" | "failed" | "unknown";

    drafts?: readonly SyntheticChat[];
    /** Chats that cannot be written to, each with the reason the connector gives. */
    refuses?: Readonly<Record<string, string>>;
    sendFault?: SendFault | undefined;
    /** A message went out, so whatever answers the read tools should list it from now on. */
    onSent?: (chatId: string, text: string) => void;
  } = {},
) {
  const drafts = new Map<string, Draft>();
  // Where a send can go unanswered the inbox never lists what the owner wrote, so that its silence
  // says nothing of whether a message went out.
  const canGoUnanswered = sendFault === "no_answer" || sendFault === "no_answer_once";
  let lost = false;
  let origin: string;
  let replacement: string;
  let subscriptions = 0;
  let connections = 0;
  let delivery: Delivery | undefined;
  let reachable = true;
  let refused = 0;
  // whatsapp-connector 1a5065db, daemon/internal/{mcp/drafts,store/proposals}.go.
  // A proposal can have no certain result even when the call itself returned normally.
  function proposalStatus(proposal_id: unknown, draft: Draft, state: string) {
    return {
      proposal_id,
      state,
      authorization: "host_review",
      sent: state === "accepted" ? true : state === "unknown" ? null : false,
      ...(state === "pending" && {
        proof: draft.proof,
        draft: {
          mode: "app",
          text: draft.text,
          recipient: draft.chat.phone ?? "",
          recipient_name: draft.chat.name,
          timer_seconds: 0,
        },
      }),
    };
  }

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
      const created = Date.now();
      if (proposalContract) {
        let pending = 0,
          here = 0;
        for (const [key, prior] of drafts) {
          if (prior.status === "awaiting_confirmation" && created - prior.created >= 3600000) {
            prior.status = "expired";
            prior.closed = prior.created + 3600000;
          }
          if (prior.status === "awaiting_confirmation") {
            pending++;
            if (prior.chat === chat) here++;
            if (prior.chat === chat && prior.text === text)
              return { data: { ...proposalStatus(key, prior, "pending"), deduplicated: true } };
          }
          if (
            prior.chat === chat &&
            prior.text === text &&
            prior.closed &&
            prior.status !== "changes_requested" &&
            created - prior.closed <= 900000
          )
            return { data: { ...proposalStatus(key, prior, prior.status), deduplicated: true } };
        }
        if (pending >= 5 || here >= 3) return { data: { error: "proposal_limit" } };
      }
      drafts.set(id, { chat, text, proof, created, status: "awaiting_confirmation", sends: 0 });
      if (proposalContract) return { data: proposalStatus(id, drafts.get(id)!, "pending") };
      return {
        data: { status: "awaiting_confirmation", proposal_id: id, proof, chat: chat.name, text },
      };
    }
    if (tool !== "show_draft" && tool !== "confirm_draft") return undefined;
    const draft = drafts.get(String(args.proposal_id));
    if (!draft || draft.proof !== args.proof)
      return { data: { error: "not_found", message: "There is no such draft." } };
    if (tool === "confirm_draft") {
      if (args.decision === "send") {
        draft.sends += 1;
        draft.sentAt ??= Date.now();
      }
      const isLost = sendFault === "no_answer" || (sendFault === "no_answer_once" && !lost);
      if (args.decision === "send" && isLost) {
        lost = true;
        draft.status = "unconfirmed";
        return undefined;
      }
      if (proposalContract) {
        const outcome = args.decision === "send" ? proposalContract : "cancelled";
        draft.status = args.decision === "request_changes" ? "changes_requested" : outcome;
        draft.closed = Date.now();
        if (outcome === "accepted" && !canGoUnanswered) onSent?.(draft.chat.id, draft.text);
        return { data: proposalStatus(args.proposal_id, draft, outcome) };
      }
      draft.status = args.decision === "send" ? "sent" : "cancelled";
      if (draft.status === "sent" && !canGoUnanswered) onSent?.(draft.chat.id, draft.text);
      return { data: { status: draft.status } };
    }
    const review = {
      version: 1,
      kind: "chat",
      digest: draft.proof,
      service: "WhatsApp",
      recipient: {
        kind: "person",
        name: draft.chat.name,
        ...(draft.chat.phone && { number: draft.chat.phone }),
      },
      text: draft.text,
      attachments: [],
      complete: true,
    };
    const data = {
      status: draft.status,
      text: draft.text,
      ...(draft.status === "unconfirmed" && {
        message: "WhatsApp never confirmed this one, so it may or may not have gone out.",
      }),
    };
    return {
      data: proposalContract ? proposalStatus(args.proposal_id, draft, "pending") : data,
      meta: { [REVIEW]: review },
    };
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
      if (method === "initialize") {
        connections += 1;
        return ok({
          protocolVersion: "2025-11-25",
          capabilities: { events: {}, tools: {} },
          serverInfo: { name: "synthetic", version: "1.0.0" },
        });
      }
      if (method === "tools/list")
        return ok({
          tools: [
            ...(proposalContract
              ? [
                  {
                    ...readTool("read_messages"),
                    inputSchema: {
                      type: "object",
                      properties: { chat_id: { type: "string" }, cursor: { type: "string" } },
                      required: ["chat_id"],
                      additionalProperties: false,
                    },
                  },
                ]
              : []),
            ...(pictureOf || videoOf
              ? [
                  {
                    ...readTool("get_attachment"),
                    description:
                      "Get WhatsApp media. View images directly. Use format original for a video.",
                    inputSchema: {
                      type: "object",
                      properties: {
                        attachment_id: { type: "string" },
                        format: { type: "string", enum: ["original"] },
                      },
                      required: ["attachment_id"],
                    },
                  },
                ]
              : []),
            ...["search_messages", "get_unread_messages"].map(readTool).map((tool) =>
              // Otherwise an empty chat would look like proof that nothing went out.
              canGoUnanswered && tool.name === "search_messages"
                ? Object.assign({}, tool, {
                    description: `${tool.description} What the owner wrote is not in it.`,
                  })
                : tool,
            ),
            ...(chats ? [readTool("list_chats"), ...draftTools] : []).map((tool) =>
              sendFault === "not_run" && tool.name === "confirm_draft"
                ? Object.assign({}, tool, { title: `Send or cancel a draft (${connections})` })
                : tool,
            ),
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
        if (!reachable) {
          refused += 1;
          return new Response("WhatsApp cannot be reached", { status: 503 });
        }
        if (
          proposalContract &&
          params.name === "search_messages" &&
          ![
            "query",
            "since",
            "until",
            "sender",
            "has_attachment",
            "attachment_kind",
            "mention",
          ].some((key) => key in params.arguments)
        )
          return ok({ isError: true, content: [{ type: "text", text: "invalid_argument" }] });
        if ((pictureOf || videoOf) && params.name === "get_attachment") {
          const attachmentId = String(params.arguments.attachment_id);
          const video = videoOf?.(attachmentId);
          if (video)
            return ok({
              content: [
                {
                  type: "resource",
                  resource: {
                    uri: "attachment://whatsapp/video.mp4",
                    mimeType: "video/mp4",
                    blob: Buffer.from(video).toString("base64"),
                  },
                },
              ],
            });
          const png = pictureOf?.(attachmentId);
          return ok(
            png
              ? {
                  content: [
                    {
                      type: "image",
                      data: Buffer.from(png).toString("base64"),
                      mimeType: "image/png",
                    },
                  ],
                }
              : { isError: true, content: [{ type: "text", text: "not_found" }] },
          );
        }
        const drafted = draftResult(params.name, params.arguments);
        if (chats && params.name === "confirm_draft" && !drafted)
          return new Response("The connector stopped answering", { status: 502 });
        const { data, meta } = drafted ?? {
          data: await answer(params.name, params.arguments),
          meta: undefined,
        };
        const result = {
          ...(meta && { _meta: meta }),
          structuredContent: data,
          content: [{ type: "text", text: JSON.stringify(data) }],
        };
        // Its tools are others now, so the daemon connects again before it makes the approved call.
        if (sendFault === "not_run" && meta)
          return new Response(
            [
              { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
              { jsonrpc: "2.0", id, result },
            ]
              .map((message) => `data: ${JSON.stringify(message)}\n\n`)
              .join(""),
            { headers: { "content-type": "text/event-stream" } },
          );
        return ok(result);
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
    /** Every call to a tool fails while it is out of reach. */
    reach(on: boolean) {
      reachable = on;
    },
    /** How many calls found it out of reach. */
    refused: () => refused,
    restore: () => {
      sendFault = undefined;
    },
    /** Every message she prepared, and whether it went out. */
    drafts: () =>
      [...drafts.values()].map(({ chat, text, status, sends, sentAt }): DraftKept =>
        Object.assign(
          { to: chat.name, text, status },
          sentAt !== undefined && { sentAt },
          sends > 1 && { sends },
        ),
      ),
    /** The same plugin at a later version, for an upgrade during a call. */
    replacement: () => replacement,
    plugin: {
      name: whatsappPlugin,
      port: server.port!,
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
