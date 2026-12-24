import { expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import { BrainSubagentCoordinator } from "./brain-subagents.ts";
import { Ledger } from "./ledger.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool, type PortableMcpCallAuthorization } from "./portable-mcp-pool.ts";
import { resolvePortableMcpTarget } from "./portable-mcp-target.ts";

/** A messaging plugin that takes a photo as base64, like the WhatsApp connector's drafts. */
function startMessenger() {
  const received: string[] = [];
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
            media: z.object({ mime_type: z.string(), data_base64: z.string().max(2_000_000) }),
            caption: z.string(),
          },
          annotations: { readOnlyHint: false, destructiveHint: true },
        },
        async ({ media, caption }) => {
          received.push(media.data_base64);
          // Like a draft tool that answers with the draft it saved.
          return { content: [{ type: "text", text: JSON.stringify({ media, caption }) }] };
        },
      );
      const transport = new WebStandardStreamableHTTPServerTransport({});
      await server.connect(transport);
      return transport.handleRequest(request);
    },
  });
  return { url: `http://127.0.0.1:${http.port}/mcp`, received, stop: () => http.stop(true) };
}

test("a plugin worker passes on a file it was handed, and only the plugin gets the bytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-handed-files-"));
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
  const photo = Buffer.from(Array.from({ length: 40_000 }, (_, index) => index % 251));
  const path = join(dir, "red lighthouse.jpg");
  writeFileSync(path, photo);

  const ledger = new Ledger(join(dir, "ledger.sqlite"));
  ledger.operatorDriver = "brain";
  const session = "session-files";
  ledger.startSessionConnection(session, "openai", "desktop");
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

  const ref = "overseer-file:1";
  const prompts: string[] = [];
  const brain = makeFakeBrainFactory(async (_agentId, given, _turn, tools) => {
    const run = (await (tools as OperatorToolBinding).invoke(
      "codemode",
      {
        code: `return await tools.messenger.attach(${JSON.stringify({
          media: { mime_type: "image/jpeg", data_base64: given },
          caption: `About ${ref}`,
        })});`,
      },
      { toolCallId: "attach" },
    )) as { data: unknown };
    return JSON.stringify(run.data).replaceAll("\\", "");
  });
  const { createSubagent } = brain;
  brain.createSubagent = (agentId, model, systemPrompt, options) => {
    prompts.push(systemPrompt);
    return createSubagent(agentId, model, systemPrompt, options);
  };
  let allowed = true;
  const coordinator = new BrainSubagentCoordinator({
    brain,
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool,
    stateDirectory,
    pluginsRoots: [pluginsRoot],
    resolveModel: () => ({ instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] }),
    allowResults: () => allowed,
  });
  const cards: unknown[] = [];
  const authorizePluginCall: PortableMcpCallAuthorization = (call) => {
    cards.push(call.arguments);
    return true;
  };
  const spawn = (args: Record<string, unknown>) =>
    coordinator
      .bind({
        sessionId: session,
        threadGeneration: 1,
        isCurrent: () => true,
        authorizePluginCall,
      })
      .invoke(
        "spawn_agent",
        { task_name: "Send a photo", message: ref, ...args },
        { toolCallId: crypto.randomUUID() },
      ) as Promise<{ kind: string; reason?: string; data: { agentId: string } }>;

  try {
    const sent = await spawn({ plugins: ["messenger"], files: [path] });
    expect(messenger.received).toEqual([photo.toString("base64")]);
    expect(prompts[0]).toContain(`- ${ref} is "red lighthouse.jpg" (image/jpeg, 40000 bytes)`);
    // The owner reads the path. The worker's prompt, its answer and its history have the reference.
    expect(cards).toEqual([
      { media: { mime_type: "image/jpeg", data_base64: path }, caption: `About ${ref}` },
    ]);
    const seen = JSON.stringify([
      cards,
      prompts,
      sent,
      ledger.subagents.listEvents(sent.data.agentId),
    ]);
    expect(JSON.stringify(sent)).toContain(ref);
    expect(seen).not.toContain(photo.toString("base64").slice(0, 64));

    const uri = await spawn({
      plugins: ["messenger"],
      files: [path],
      message: `data:image/jpeg;base64,${ref}`,
    });
    expect(uri.kind).toBe("untrusted");
    expect(messenger.received[1]).toBe(`data:image/jpeg;base64,${photo.toString("base64")}`);
    // The card would leave out the content of a data URI, and the path with it.
    expect(cards[1]).toMatchObject({ media: { data_base64: path } });

    // A reference to nothing never goes out as if it were the file, with files or without.
    const wrong = await spawn({
      plugins: ["messenger"],
      files: [path],
      message: "overseer-file:1/red lighthouse.jpg",
    });
    const none = await spawn({ plugins: ["messenger"] });
    for (const reply of [wrong, none])
      expect(JSON.stringify(reply)).toContain("is not a file you hold");
    expect(messenger.received).toHaveLength(2);
    expect(cards).toHaveLength(2);

    const missing = await spawn({ plugins: ["messenger"], files: [path, join(dir, "none.jpg")] });
    expect(missing).toMatchObject({ kind: "denied" });
    expect(missing.reason).toContain("Nothing exists at this path.");
    expect(await spawn({ agent_type: "general", files: [path] })).toMatchObject({ kind: "denied" });
    allowed = false;
    expect(await spawn({ plugins: ["messenger"], files: [path] })).toMatchObject({
      kind: "denied",
    });
    expect(messenger.received).toHaveLength(2);
  } finally {
    await coordinator.close();
    await pool.close();
    messenger.stop();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
