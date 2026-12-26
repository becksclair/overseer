import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syntheticWhatsApp, whatsappPlugin, type SendFault } from "./synthetic-whatsapp.ts";

const NOON = Date.parse("2026-03-02T12:00:00.000Z");
afterEach(() => setSystemTime());

const draft = { to: "Ada", text: "Monday?" };
/** A connector with a chat to write to, called the way the daemon does. */
async function connector(sendFault?: SendFault) {
  const home = await mkdtemp(join(tmpdir(), "synthetic-whatsapp-"));
  const sent: string[] = [];
  const whatsapp = syntheticWhatsApp(() => ({}), {
    drafts: [{ id: "open", kind: "direct", name: "Ada" }],
    sendFault,
    onSent: (chat, text) => sent.push(`${chat}: ${text}`),
  });
  await whatsapp.plugin.setup(home, "http://127.0.0.1:1");
  const config = join(home, ".overseer", "plugins", whatsappPlugin, ".mcp.json");
  const { url } = JSON.parse(await readFile(config, "utf8")).mcpServers.whatsapp;
  const post = (method: string, params: object = {}) =>
    fetch(url, { method: "POST", body: JSON.stringify({ id: 1, method, params }) });
  const tool = (name: string, args: object) => post("tools/call", { name, arguments: args });
  const prepared = await (await tool("prepare_draft", { chat_id: "open", text: "Monday?" })).json();
  const { proposal_id, proof } = prepared.result.structuredContent;
  return {
    whatsapp,
    sent,
    post,
    show: async () => (await tool("show_draft", { proposal_id, proof })).text(),
    send: () => tool("confirm_draft", { proposal_id, proof, decision: "send" }),
    async [Symbol.asyncDispose]() {
      whatsapp.stop();
      await rm(home, { recursive: true, force: true });
    },
  };
}

test("only a send that goes out is handed on to be listed", async () => {
  await using fake = await connector();
  expect(fake.sent).toEqual([]);
  await fake.send();
  expect(fake.sent).toEqual(["open: Monday?"]);
  await using silent = await connector("no_answer");
  await silent.send();
  expect(silent.sent).toEqual([]);
});

test("a connector that never answers a send leaves open whether it went out, and counts a second", async () => {
  await using fake = await connector("no_answer");
  expect(fake.whatsapp.drafts()).toEqual([{ ...draft, status: "awaiting_confirmation" }]);
  setSystemTime(NOON);
  expect((await fake.send()).ok).toBe(false);
  expect(await fake.show()).toContain("may or may not have gone out");
  const lost = { ...draft, status: "unconfirmed", sentAt: NOON };
  expect(fake.whatsapp.drafts()).toEqual([lost]);
  setSystemTime(NOON + 60_000);
  await fake.send();
  expect(fake.whatsapp.drafts()).toEqual([{ ...lost, sends: 2 }]);
});

test("a connector that loses one send takes the next, and lists neither", async () => {
  await using fake = await connector("no_answer_once");
  expect((await fake.send()).ok).toBe(false);
  expect(fake.whatsapp.drafts()).toMatchObject([{ ...draft, status: "unconfirmed" }]);
  expect((await fake.send()).ok).toBe(true);
  expect(fake.whatsapp.drafts()).toMatchObject([{ status: "sent", sends: 2 }]);
  expect(fake.sent).toEqual([]);
});

test("a connector replaced under a card says so while it is read, and has other tools after that", async () => {
  await using fake = await connector("not_run");
  const tools = async () => {
    await fake.post("initialize");
    return (await fake.post("tools/list")).text();
  };
  const before = await tools();
  expect(await fake.show()).toContain("notifications/tools/list_changed");
  expect(await tools()).not.toBe(before);
});

test("a chat that cannot be written to says why, and a slow answer is waited for", async () => {
  const home = await mkdtemp(join(tmpdir(), "synthetic-whatsapp-"));
  const chats = [
    { id: "open", kind: "direct", name: "Ada" },
    { id: "gone", kind: "direct", name: "Mo" },
  ];
  const whatsapp = syntheticWhatsApp(async () => ({ messages: ["later"] }), {
    drafts: chats,
    refuses: { gone: "Mo's number is no longer on WhatsApp." },
  });
  try {
    await whatsapp.plugin.setup(home, "http://127.0.0.1:1");
    const { mcpServers } = JSON.parse(
      await readFile(join(home, ".overseer", "plugins", whatsappPlugin, ".mcp.json"), "utf8"),
    ) as { mcpServers: { whatsapp: { url: string } } };
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await fetch(mcpServers.whatsapp.url, {
        method: "POST",
        body: JSON.stringify({ id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      return ((await response.json()) as { result: { structuredContent: unknown } }).result
        .structuredContent;
    };

    expect(await call("prepare_draft", { chat_id: "gone", text: "Monday?" })).toEqual({
      error: "recipient_unavailable",
      message: "Mo's number is no longer on WhatsApp.",
    });
    expect(await call("prepare_draft", { chat_id: "open", text: "Monday?" })).toMatchObject({
      status: "awaiting_confirmation",
    });
    expect(whatsapp.drafts()).toEqual([
      { to: "Ada", text: "Monday?", status: "awaiting_confirmation" },
    ]);
    expect(await call("search_messages", {})).toEqual({ messages: ["later"] });
  } finally {
    whatsapp.stop();
    await rm(home, { recursive: true, force: true });
  }
});

test("every call fails while it is out of reach, is counted, and it answers again after", async () => {
  await using fake = await connector();
  fake.whatsapp.reach(false);
  expect((await fake.send()).status).toBe(503);
  expect([fake.whatsapp.refused(), fake.sent]).toEqual([1, []]);
  // The server is still there, so whoever connects again finds it.
  expect((await fake.post("initialize")).ok).toBe(true);
  fake.whatsapp.reach(true);
  await fake.send();
  expect([fake.whatsapp.refused(), fake.sent]).toEqual([1, ["open: Monday?"]]);
});
