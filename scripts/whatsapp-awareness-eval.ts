import { mkdir, writeFile, cp } from "node:fs/promises";
import { join } from "node:path";
import { signStandardWebhook } from "../apps/control/src/standard-webhooks.ts";
import { FIREWORKS_BRAIN_MODEL } from "../packages/operator-contract/src/index.ts";
import { placeCall, until } from "./voice-selftest.ts";

const now = () => new Date().toISOString();
const activityName = "whatsapp.chat_activity";
const plugin = "whatsapp-mcp";
const direct = { id: "direct", kind: "direct", name: "Nora" };
const group = { id: "group", kind: "group", name: "Neighbours" };
const message = (chat_id: string, text: string) => ({
  id: crypto.randomUUID(),
  chat_id,
  text,
  from_me: false,
  time: now(),
  kind: "text",
});
type Delivery = { url: string; secret: string };

function fixture() {
  let origin: string;
  let replacement: string;
  let subscriptions = 0;
  let delivery: Delivery | undefined;
  // This unread predates the subscription even with WhatsApp's whole-second timestamps.
  const startup = {
    ...message("direct", "The courier left the parcel at the blue gate."),
    time: new Date(Date.now() - 3_600_000).toISOString(),
  };
  const noise = message("group", "The compost truck is green.");
  const ping = message("group", "@1234 The lift is fixed.");
  let mention = false;
  let messages: unknown[] = [];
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
          events: [activityName, "whatsapp.send_failed"].map((name) => ({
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
        if (params.name === activityName && params.arguments.include_groups === true) {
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
        const data =
          params.name === "search_messages"
            ? { chats: [direct], messages }
            : params.arguments.actionable
              ? {
                  chats: [
                    {
                      ...group,
                      messages: [noise, ping],
                      signals: mention ? [{ reason: "possible_mention", message_id: ping.id }] : [],
                    },
                  ],
                }
              : { chats: [{ ...direct, messages: [startup] }] };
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
    plugin: {
      name: plugin,
      async setup(home: string, control: string) {
        origin = control;
        const dir = join(home, ".overseer", "plugins", plugin);
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, ".mcp.json"),
          JSON.stringify({
            mcpServers: { whatsapp: { type: "streamable-http", url: server.url.href + "mcp" } },
          }),
        );
        await mkdir(join(dir, ".claude-plugin"));
        await writeFile(
          join(dir, ".claude-plugin", "plugin.json"),
          JSON.stringify({
            name: plugin,
            version: "1.0.0",
            description: "Synthetic WhatsApp inbox",
          }),
        );
        replacement = join(home, "upgrade", plugin);
        await cp(dir, replacement, { recursive: true });
        await writeFile(
          join(replacement, ".claude-plugin", "plugin.json"),
          JSON.stringify({
            name: plugin,
            version: "2.0.0",
            description: "Updated synthetic WhatsApp inbox",
          }),
        );
      },
    },
    async upgrade(install: (source: string) => Promise<void>) {
      const previous = delivery;
      await install(replacement);
      await until("renewed subscription after upgrade", 70000, () =>
        delivery !== previous ? true : undefined,
      );
      if (subscriptions !== 2) throw new Error("Unexpected number of WhatsApp subscriptions");
    },
    async push(kind: "aside" | "noise" | "mention" | "reply" | "retry") {
      const chat = kind === "noise" || kind === "mention" ? group : direct;
      const target = await until("WhatsApp subscription", 70000, async () => delivery);
      if (kind === "mention") {
        mention = true;
        ping.time = now();
      }
      if (kind === "aside") {
        const sent = {
          ...message(chat.id, "When is the survey?"),
          from_me: true,
          origin: "connector",
          send_outcome: "accepted",
        };
        messages = [message(chat.id, "My cat is sleeping on the radiator."), sent];
      }
      if (kind === "reply") {
        messages = [message(chat.id, "The survey moved to Thursday at the glass studio.")];
      }
      await post(
        target,
        JSON.stringify({
          eventId: crypto.randomUUID(),
          name: activityName,
          timestamp: now(),
          data: { chat_id: chat.id, chat_kind: chat.kind, kinds: ["message"] },
        }),
      );
    },
  };
}

if (import.meta.main) {
  const lab = fixture();
  process.env.OVERSEER_BRAIN_MODEL = FIREWORKS_BRAIN_MODEL;
  try {
    const { report: result, evidence } = await placeCall(
      [
        "--with-brain",
        "--persona",
        "sky",
        "--voice",
        "female",
        // Leave time for the silent DM and the reply before Live enters standby.
        "--quiet-ms",
        "1250",
        "--no-live-context",
        ...(process.argv.includes("--no-build") ? ["--no-build"] : []),
      ],
      undefined,
      async ({ say, page, report, installFixtureUpgrade }) => {
        const speech = () =>
          page.evaluate<string>(
            'window.overseerSyntheticMic.trace.filter(e=>e.type==="session.output_transcript.delta").map(e=>e.transcript??"").join("")',
          );
        const badge = async () => {
          const label = await page.evaluate<string>(
            'document.querySelector(".phone-inbox-arrival")?.getAttribute("aria-label") ?? ""',
          );
          report.whatsappBadge = label;
          return label;
        };
        const heard = await say("Where did the courier leave my parcel?");
        report.whatsappStartup = heard;
        if (!/blue gate/i.test(heard.assistant)) throw new Error("Missing startup fact");
        await lab.push("noise");
        await Bun.sleep(2000);
        if (await badge()) throw new Error("Group chatter reached the drawer");
        await lab.upgrade(installFixtureUpgrade);
        report.whatsappUpgraded = true;
        await say(
          "We are waiting for Nora to confirm the survey. Let's talk about something else. What's a good snack for a hike?",
        );
        const before = await speech();
        if (/compost|glass studio/i.test(before)) throw new Error("Unexpected disclosure");
        await lab.push("aside");
        await until("quiet DM", 20000, async () => /1 unread/.test(await badge()) || undefined);
        await Bun.sleep(3500);
        await lab.push("reply");
        await lab.push("retry");
        await until(
          "the reply and the quiet DM",
          20000,
          async () => /2 unread/.test(await badge()) || undefined,
        );
        const reply = await until("unprompted answer", 45000, async () => {
          const words = (await speech()).slice(before.length);
          if (
            await page.evaluate<boolean>(
              'window.overseerSyntheticMic.trace.findLast(e=>e.type==="session.paused"||e.type==="session.resumed")?.type==="session.paused"',
            )
          )
            throw new Error("Live entered standby before announcing the reply");
          return /Thursday/i.test(words) && /glass studio/i.test(words) ? words : undefined;
        });
        report.whatsappReply = reply;
        await Bun.sleep(2000);
        await lab.push("mention");
        await until(
          "three distinct updates",
          15000,
          async () => /3 unread/.test(await badge()) || undefined,
        );
        await page.evaluate('document.querySelector(".phone-inbox-arrival").click()');
        await until(
          "group preview",
          5000,
          async () =>
            await page.evaluate<boolean>(
              'document.querySelector(".phone-inbox-preview")?.textContent.includes("lift") || undefined',
            ),
        );
        await page.evaluate('document.querySelector(".phone-inbox-preview__detail").click()');
        const cards = await page.evaluate<string[]>(
          'Array.from(document.querySelectorAll("article[data-kind=whatsapp][data-unread=true]"),el=>el.textContent)',
        );
        report.whatsappCards = cards;
        if (
          cards.length !== 3 ||
          cards.some((card) => !card.includes("Reply")) ||
          !cards.some((c) => c.includes("radiator")) ||
          /radiator|cat\b/i.test((await speech()).slice(before.length)) ||
          !cards.some((c) => c.includes("Thursday") && c.includes("High")) ||
          !cards.some((c) => c.includes("lift")) ||
          /compost/i.test(cards.join("") + (await speech()))
        )
          throw new Error("Unexpected drawer or transcript");
      },
      { isolatedHome: true, fixturePlugin: lab.plugin },
    );
    console.log({
      evidence,
      startup: result.whatsappStartup,
      upgraded: result.whatsappUpgraded,
      reply: result.whatsappReply,
      cards: result.whatsappCards,
      error: result.error,
    });
    if (result.error || !result.whatsappCards) process.exitCode = 1;
  } finally {
    lab.stop();
  }
}
