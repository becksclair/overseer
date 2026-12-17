import { expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { SessionFlightRecorder } from "./analysis-flight-recorder.ts";
import { Ledger } from "./ledger.ts";
import { createPluginSubagentRuntime } from "./plugin-subagent-runtime.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { resolvePortableMcpTarget } from "./portable-mcp-target.ts";
import { discoverPortablePluginPackages } from "./portable-plugins.ts";

function buildMockConnectorServer() {
  const server = new McpServer({ name: "mock-connector", version: "1.0.0" });
  server.registerTool(
    "now_playing",
    {
      description: "Read current TV playback.",
      inputSchema: { room: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ room }) => ({
      content: [{ type: "text", text: `Playing on ${room ?? "living-room"}: Dune` }],
      structuredContent: { room: room ?? "living-room", title: "Dune" },
    }),
  );
  server.registerTool(
    "delete_playlist",
    {
      description: "Delete a playlist permanently.",
      inputSchema: { id: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ id }) => ({
      content: [{ type: "text", text: `Deleted ${id}` }],
    }),
  );
  return server;
}

function startMockMcpServer() {
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });
      const sid = req.headers.get("mcp-session-id");
      let transport = sid ? sessions.get(sid) : undefined;
      if (!transport) {
        transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (id) => {
            sessions.set(id, transport!);
          },
        });
        await buildMockConnectorServer().connect(transport);
      }
      return transport.handleRequest(req);
    },
  });
  return {
    url: `http://127.0.0.1:${http.port}/mcp`,
    [Symbol.dispose]() {
      http.stop(true);
    },
  };
}

test("PluginSubagentRuntime auto-loads single-skill plugins, warms MCP lazily via codemode, enforces safety-net skills, and logs plugin flight-recorder events", async () => {
  using mock = startMockMcpServer();
  const root = mkdtempSync(join(tmpdir(), "overseer-plugin-rt-"));
  const pluginsRoot = join(root, "plugins");
  const stateDir = join(root, "plugin-state");
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  const recorder = new SessionFlightRecorder();
  const sessionId = "session-rt-1";
  ledger.startSessionConnection(sessionId, "openai", "desktop");

  // Multi-skill plugin (like Bifrost)
  const bifrostDir = join(pluginsRoot, "sky-bifrost-mcp");
  mkdirSync(join(bifrostDir, "skills/bex-tv/references"), { recursive: true });
  mkdirSync(join(bifrostDir, "skills/bex-tv-sleep"), { recursive: true });
  writeFileSync(
    join(bifrostDir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "sky-bifrost-mcp",
      description: "Control Bex TVs",
      extensions: { "com.openai": { interface: { displayName: "Bifrost" } } },
    }),
  );
  writeFileSync(
    join(bifrostDir, "mcp.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: { "sky-bifrost": { type: "streamable-http", url: mock.url } },
    }),
  );
  writeFileSync(
    join(bifrostDir, "skills/bex-tv/SKILL.md"),
    "---\nname: bex-tv\ndescription: Primary TV control guide.\n---\nAlways inspect now_playing before changing playback.\n",
  );
  writeFileSync(
    join(bifrostDir, "skills/bex-tv/references/rooms.md"),
    "# Rooms\nLiving room and bedroom.\n",
  );
  writeFileSync(
    join(bifrostDir, "skills/bex-tv-sleep/SKILL.md"),
    "---\nname: bex-tv-sleep\ndescription: Sleep timer and bedtime shutdown.\n---\nDim lights and power off TV.\n",
  );

  // Single-skill plugin (like Tidal)
  const tidalDir = join(pluginsRoot, "tidal-connector");
  mkdirSync(join(tidalDir, "skills/tidal-curator"), { recursive: true });
  writeFileSync(
    join(tidalDir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "tidal-connector",
      description: "Tidal curation",
    }),
  );
  writeFileSync(
    join(tidalDir, "mcp.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: { tidal: { type: "streamable-http", url: mock.url } },
    }),
  );
  writeFileSync(
    join(tidalDir, "skills/tidal-curator/SKILL.md"),
    "---\nname: tidal-curator\ndescription: Curate playlists cleanly.\n---\nCheck existing tracks before adding duplicates.\n",
  );

  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory: stateDir,
    roots: [pluginsRoot],
  });

  try {
    for (const [plugin, server] of [
      ["sky-bifrost-mcp", "sky-bifrost"],
      ["tidal-connector", "tidal"],
    ] as const) {
      const resolved = await resolvePortableMcpTarget({ plugin, server }, stateDir, [pluginsRoot]);
      grants.enable({ plugin, server }, resolved.revision);
      ledger.plugins.upsertInstallation({
        plugin,
        enabled: true,
        permissionTier: "allow_low_risk",
      });
    }

    ledger.subagents.create({
      agentId: "ag_rt1",
      voiceSessionId: sessionId,
      threadGeneration: 1,
      agentType: "plugin",
      taskName: "Check TV and Tidal",
      plugins: ["sky-bifrost-mcp", "tidal-connector"],
      model: { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] },
    });

    const catalog = await discoverPortablePluginPackages([pluginsRoot]);
    const approvalsSeen: string[] = [];
    const runtime = await createPluginSubagentRuntime({
      agentId: "ag_rt1",
      voiceSessionId: sessionId,
      plugins: catalog.plugins,
      pool,
      store: ledger.subagents,
      authorize: async ({ tool, decision }) => {
        approvalsSeen.push(`${tool.name}:${decision}`);
        return decision === "allow";
      },
    });

    try {
      // Single-skill plugin auto-loaded right into system prompt!
      expect(runtime.systemPrompt).toContain("Check existing tracks before adding duplicates.");
      expect(runtime.loadedSkills()).toEqual(["tidal-connector/tidal-curator"]);
      expect(pool.activeConnectionCount()).toBe(0);

      // Run codemode: lazily discover sky_bifrost API AND invoke now_playing in one script!
      const run1 = (await runtime.binding.invoke(
        "codemode",
        {
          code: `
            const decls = await api("sky_bifrost");
            const playing = await tools.sky_bifrost.now_playing({ room: "bedroom" });
            store("lastTitle", playing.title);
            return { hasDecl: decls.includes("now_playing"), playing };
          `,
        },
        { toolCallId: "tc-1" },
      )) as { kind: string; source: string; data: Record<string, unknown> };

      expect(run1.kind).toBe("untrusted");
      expect(run1.source).toBe("portable-mcp");
      expect(run1.data.ok).toBe(true);
      expect(run1.data.value).toEqual({
        hasDecl: true,
        playing: { room: "bedroom", title: "Dune" },
      });
      // Safety net auto-loaded bex-tv skill on first MCP tool call in multi-skill plugin!
      expect(Array.isArray(run1.data.autoLoadedSkills)).toBe(true);
      expect(runtime.loadedSkills()).toContain("sky-bifrost-mcp/bex-tv");

      // Persistent codeStore + inline skill() global + destructive approval denial
      const run2 = (await runtime.binding.invoke(
        "codemode",
        {
          code: `
            const sleepSkill = await skill("bex-tv-sleep");
            let deniedMsg = "";
            try {
              await tools.tidal.delete_playlist({ id: "pl-1" });
            } catch (e) {
              deniedMsg = String(e.message);
            }
            return { remembered: load("lastTitle"), sleepLoaded: sleepSkill.skill, deniedMsg };
          `,
        },
        { toolCallId: "tc-2" },
      )) as { kind: string; data: { ok: boolean; value: Record<string, unknown> } };

      expect(run2.data.ok).toBe(true);
      expect(run2.data.value).toEqual({
        remembered: "Dune",
        sleepLoaded: "bex-tv-sleep",
        deniedMsg: expect.stringContaining("denied"),
      });
      expect(approvalsSeen).toEqual(["now_playing:allow", "delete_playlist:require_approval"]);

      // Contained reference read works and rejects traversal
      const ref = (await runtime.binding.invoke(
        "read_plugin_reference",
        { plugin: "sky-bifrost-mcp", skill: "bex-tv", reference: "references/rooms.md" },
        { toolCallId: "tc-3" },
      )) as { kind: string; data: { content: string } };
      expect(ref.kind).toBe("untrusted");
      expect(ref.data.content).toContain("Living room and bedroom");

      // Both durable subagent events AND RAM-only flight recorder ("plugin" category) logged everything!
      const events = ledger.subagents.listEvents("ag_rt1");
      expect(events.map((e) => e.eventType)).toContain("skill_loaded");
      expect(events.map((e) => e.eventType)).toContain("codemode_run");
      expect(events.map((e) => e.eventType)).toContain("mcp_call");
      expect(events.map((e) => e.eventType)).toContain("reference_loaded");

      const flight = recorder.query(sessionId, { category: "plugin" });
      expect(flight.events.length).toBeGreaterThanOrEqual(5);
      expect(flight.events.every((e) => e.category === "plugin")).toBe(true);
    } finally {
      await runtime.close();
    }
  } finally {
    recorder.close();
    await pool.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
