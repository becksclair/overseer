import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syntheticWhatsApp, whatsappPlugin } from "./synthetic-whatsapp.ts";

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
