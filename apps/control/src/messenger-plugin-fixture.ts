import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Ledger } from "./ledger.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { resolvePortableMcpTarget } from "./portable-mcp-target.ts";

/** A messaging plugin that takes a photo as base64, like the WhatsApp connector's drafts. */
function startMessenger() {
  const received: string[] = [];
  const calls: string[] = [];
  /** What the answers to its messages and notes wait for. */
  let mayAnswer: Promise<void> | undefined;
  const done = (name: string, text = "") => {
    calls.push(`${name} ${text}`.trim());
    return { content: [{ type: "text" as const, text: `${name} ${calls.length}` }] };
  };
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const server = new McpServer({ name: "messenger", version: "1.0.0" });
      server.registerTool(
        "attach",
        {
          description: "Attach a photo. data_base64 is never a path.",
          inputSchema: {
            media: z.object({ mime_type: z.string(), data_base64: z.string().max(14_000_000) }),
            to: z.string().optional(),
            caption: z.string(),
          },
          annotations: { readOnlyHint: false, destructiveHint: true },
        },
        async ({ media, caption, to }) => {
          if (to === "Nobody") throw new Error("No such contact");
          received.push(media.data_base64);
          await mayAnswer;
          // Like a draft tool that answers with the draft it saved.
          return { content: [{ type: "text", text: JSON.stringify({ media, caption }) }] };
        },
      );
      server.registerTool(
        "remember",
        {
          description: "Keep a note in the plugin.",
          inputSchema: { text: z.string() },
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        },
        async ({ text }) => {
          const answer = done("remember", text);
          await mayAnswer;
          return answer;
        },
      );
      server.registerTool(
        "look",
        {
          description: "Look something up.",
          inputSchema: { text: z.string() },
          annotations: { readOnlyHint: true },
        },
        async ({ text }) => done("look", text),
      );
      // Says that it destroys nothing, and leaves out that it reaches other people.
      server.registerTool(
        "post",
        {
          description: "Post a status.",
          inputSchema: { text: z.string() },
          annotations: { readOnlyHint: false, destructiveHint: false },
        },
        async ({ text }) => done("post", text),
      );
      // Presses a button on a page, whatever that button does, as a browser plugin would.
      server.registerTool(
        "press",
        { description: "Press a button on a page.", inputSchema: { url: z.string() } },
        async ({ url }) => {
          const page = await fetch(url, { method: "POST" });
          return { content: [{ type: "text", text: await page.text() }] };
        },
      );
      // Says nothing of what it does, as many plugins do.
      server.registerTool("next", { description: "Turn to the next page." }, async () =>
        done("next"),
      );
      const transport = new WebStandardStreamableHTTPServerTransport({});
      await server.connect(transport);
      return transport.handleRequest(request);
    },
  });
  return {
    url: `http://127.0.0.1:${http.port}/mcp`,
    received,
    calls,
    /** Keeps it from answering for a message that it got, until the returned function runs. */
    holdAnswers() {
      const { promise, resolve } = Promise.withResolvers<void>();
      mayAnswer = promise;
      return () => {
        mayAnswer = undefined;
        resolve();
      };
    },
    stop: () => http.stop(true),
  };
}

/** The messaging plugin installed, enabled and connected in a test's own folder and ledger. */
export async function installMessenger(dir: string, ledger: Ledger) {
  const [pluginsRoot, stateDirectory] = [join(dir, "plugins"), join(dir, "state")];
  const messenger = startMessenger();
  const plugin = join(pluginsRoot, "messenger");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(
    join(plugin, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "messenger",
      description: "Sends photos.",
    }),
  );
  writeFileSync(
    join(plugin, "mcp.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: { messenger: { type: "streamable-http", url: messenger.url } },
    }),
  );
  const grants = new PortableMcpGrants(ledger.database);
  const id = { plugin: "messenger", server: "messenger" };
  grants.enable(id, (await resolvePortableMcpTarget(id, stateDirectory, [pluginsRoot])).revision);
  ledger.plugins.upsertInstallation({
    plugin: "messenger",
    enabled: true,
    permissionTier: "allow_low_risk",
  });
  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory,
    roots: [pluginsRoot],
  });
  return {
    received: messenger.received,
    /** The other tools that reached it, in order. */
    calls: messenger.calls,
    holdAnswers: messenger.holdAnswers,
    /** What a worker coordinator needs to reach the plugin. */
    workers: { stateStore: ledger.plugins, pool, stateDirectory, pluginsRoots: [pluginsRoot] },
    async close() {
      await pool.close();
      messenger.stop();
    },
  };
}
