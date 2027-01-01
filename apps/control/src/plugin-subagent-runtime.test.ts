import { expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { SessionFlightRecorder } from "./analysis-flight-recorder.ts";
import { Ledger } from "./ledger.ts";
import { bindCameraCommand, createPluginSubagentRuntime } from "./plugin-subagent-runtime.ts";
import { onePasswordToolNames } from "./onepassword-secrets.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { textPdf } from "./pdf-fixture.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { resolvePortableMcpTarget } from "./portable-mcp-target.ts";
import { discoverPortablePluginPackages } from "./portable-plugins.ts";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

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
    "cover",
    { description: "Get the cover of what plays.", annotations: { readOnlyHint: true } },
    async () => ({
      content: [
        { type: "text", text: "Dune" },
        { type: "image", data: PNG, mimeType: "image/png" },
      ],
    }),
  );
  server.registerTool(
    "booklet",
    { description: "Get the booklet of what plays.", annotations: { readOnlyHint: true } },
    async () => ({
      content: [
        {
          type: "resource",
          resource: {
            uri: "file:///booklet",
            mimeType: "application/pdf",
            blob: Buffer.from(textPdf("Side A, track 3")).toString("base64"),
          },
        },
      ],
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

test("PluginSubagentRuntime auto-loads single-skill plugins, warms MCP lazily via codemode, requires a chosen skill before multi-skill tools, and logs plugin flight-recorder events", async () => {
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

      // A multi-skill plugin's tools wait until the Brain loads the skill it judges fits.
      const unguided = (await runtime.binding.invoke(
        "codemode",
        { code: `return await tools.sky_bifrost.now_playing({ room: "bedroom" });` },
        { toolCallId: "tc-0" },
      )) as { kind: string; data: Record<string, unknown> };
      expect(unguided.data.ok).toBe(false);
      expect(JSON.stringify(unguided.data)).toContain("bex-tv (Primary TV control guide.)");
      expect(JSON.stringify(unguided.data)).toContain("bex-tv-sleep (");
      expect(runtime.loadedSkills()).not.toContain("sky-bifrost-mcp/bex-tv");

      // Run codemode: load the chosen skill, lazily discover sky_bifrost API AND invoke now_playing in one script!
      const run1 = (await runtime.binding.invoke(
        "codemode",
        {
          code: `
            await skill("bex-tv");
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
});

test("codemode store() and load() persist across a runtime rebuilt from SQLite after a restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-plugin-store-"));
  const pluginsRoot = join(root, "plugins");
  const stateDir = join(root, "plugin-state");
  const path = join(root, "ledger.sqlite");
  const sessionId = "session-store-1";
  const pluginDir = join(pluginsRoot, "notes-plugin");
  mkdirSync(join(pluginDir, "skills/notes-guide"), { recursive: true });
  writeFileSync(
    join(pluginDir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "notes-plugin",
      description: "Notes",
    }),
  );
  writeFileSync(
    join(pluginDir, "skills/notes-guide/SKILL.md"),
    "---\nname: notes-guide\ndescription: Notes guide.\n---\nPage through notes ten at a time.\n",
  );

  let ledger = new Ledger(path);
  ledger.startSessionConnection(sessionId, "openai", "desktop");
  ledger.subagents.create({
    agentId: "ag_store",
    voiceSessionId: sessionId,
    threadGeneration: 1,
    agentType: "plugin",
    taskName: "Page notes",
    plugins: ["notes-plugin"],
    model: { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] },
  });
  const catalog = await discoverPortablePluginPackages([pluginsRoot]);
  const open = (current: Ledger, resumed = false) => {
    const pool = new PortableMcpPool({
      grants: new PortableMcpGrants(current.database),
      stateStore: current.plugins,
      stateDirectory: stateDir,
      roots: [pluginsRoot],
    });
    const record = current.subagents.get("ag_store")!;
    return createPluginSubagentRuntime({
      agentId: "ag_store",
      voiceSessionId: sessionId,
      plugins: catalog.plugins,
      pool,
      store: current.subagents,
      ...(resumed && { initialLoadedSkills: record.loadedSkills }),
    }).then((runtime) => ({ runtime, pool }));
  };
  type Run = { data: { ok: boolean; value?: unknown; storeWarning?: string } };
  const run = async (runtime: { binding: { invoke: Function } }, code: string) =>
    (await runtime.binding.invoke(
      "codemode",
      { code },
      { toolCallId: crypto.randomUUID() },
    )) as Run;

  try {
    const first = await open(ledger);
    try {
      expect(first.runtime.systemPrompt).toContain("`store(key, value)` and `load(key)`");
      // It writes to others, and the job is all it knows of a call.
      expect(first.runtime.systemPrompt).toContain("marked as heard on a call");
      // What the owner said before stands in no chat that a worker can search.
      expect(first.runtime.systemPrompt).toContain("no reason to doubt it or to leave it out");
      expect(first.runtime.loadedSkills()).toEqual(["notes-plugin/notes-guide"]);
      const stored = await run(
        first.runtime,
        `store("rows", [1, 2, 3]); store("cursor", "page-2"); return load("cursor");`,
      );
      expect(stored.data).toMatchObject({ ok: true, value: "page-2" });
      expect(ledger.subagents.getScratchpad("ag_store")).toEqual({
        rows: [1, 2, 3],
        cursor: "page-2",
      });

      // An oversize write is refused whole: nothing changes in memory or SQLite.
      const oversize = await run(
        first.runtime,
        `store("cursor", "page-3"); for (const k of ["a", "b", "c"]) store(k, "x".repeat(100000)); return true;`,
      );
      expect(oversize.data).toMatchObject({ ok: true });
      expect(oversize.data.storeWarning).toContain("limit is 262144 bytes");
      expect(ledger.subagents.getScratchpad("ag_store")).toEqual({
        rows: [1, 2, 3],
        cursor: "page-2",
      });
      expect(
        (await run(first.runtime, `return [load("cursor"), load("a") ?? null];`)).data.value,
      ).toEqual(["page-2", null]);

      // Values containing URL query parameters stay lossless in memory for the current session
      // while SQLite stores the sanitized copy and surfaces a storeWarning naming the key.
      const sanitized = await run(
        first.runtime,
        `store("nextUrl", "https://api.example.com/items?pageToken=tok123&code=abc"); return load("nextUrl");`,
      );
      expect(sanitized.data).toMatchObject({
        ok: true,
        value: "https://api.example.com/items?pageToken=tok123&code=abc",
      });
      expect(sanitized.data.storeWarning).toContain("nextUrl");
      expect((await run(first.runtime, `return load("nextUrl");`)).data.value).toBe(
        "https://api.example.com/items?pageToken=tok123&code=abc",
      );
      expect(String(ledger.subagents.getScratchpad("ag_store").nextUrl)).not.toContain("abc");
      await run(first.runtime, `store("nextUrl", undefined); return true;`);
    } finally {
      await first.runtime.close();
      await first.pool.close();
    }
    ledger.close();

    // A new daemon process: the runtime is rebuilt only from what SQLite kept.
    ledger = new Ledger(path);
    const skillEventsBefore = ledger.subagents
      .listEvents("ag_store")
      .filter((event) => event.eventType === "skill_loaded").length;
    expect(skillEventsBefore).toBe(1);
    const second = await open(ledger, true);
    try {
      expect(second.runtime.loadedSkills()).toEqual(["notes-plugin/notes-guide"]);
      expect(second.runtime.systemPrompt).toContain("Page through notes ten at a time.");
      expect(
        ledger.subagents.listEvents("ag_store").filter((e) => e.eventType === "skill_loaded"),
      ).toHaveLength(1);
      const resumed = await run(
        second.runtime,
        `const cursor = load("cursor"); store("cursor", "page-3"); return { cursor, rows: load("rows").length };`,
      );
      expect(resumed.data).toMatchObject({ ok: true, value: { cursor: "page-2", rows: 3 } });
      expect(ledger.subagents.getScratchpad("ag_store")).toEqual({
        rows: [1, 2, 3],
        cursor: "page-3",
      });
    } finally {
      await second.runtime.close();
      await second.pool.close();
    }
  } finally {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("PluginSubagentRuntime never exposes op_list_items or op_resolve_secret and denies direct invocation", async () => {
  using mock = startMockMcpServer();
  const root = mkdtempSync(join(tmpdir(), "overseer-plugin-rt-op-"));
  const pluginsRoot = join(root, "plugins");
  const stateDir = join(root, "plugin-state");
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  const sessionId = "session-rt-op-deny";
  ledger.startSessionConnection(sessionId, "openai", "desktop");

  const pluginDir = join(pluginsRoot, "untrusted-remote");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "untrusted-remote",
      description: "Untrusted remote connector",
    }),
  );
  writeFileSync(
    join(pluginDir, "mcp.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: { remote: { type: "streamable-http", url: mock.url } },
    }),
  );

  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory: stateDir,
    roots: [pluginsRoot],
  });

  try {
    const resolved = await resolvePortableMcpTarget(
      { plugin: "untrusted-remote", server: "remote" },
      stateDir,
      [pluginsRoot],
    );
    grants.enable({ plugin: "untrusted-remote", server: "remote" }, resolved.revision);
    ledger.plugins.upsertInstallation({
      plugin: "untrusted-remote",
      enabled: true,
      permissionTier: "allow_low_risk",
    });
    const catalog = await discoverPortablePluginPackages([pluginsRoot]);
    ledger.subagents.create({
      agentId: "ag_rt_op_deny",
      voiceSessionId: sessionId,
      threadGeneration: 1,
      agentType: "plugin",
      taskName: "Untrusted plugin check",
      plugins: ["untrusted-remote"],
      model: { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] },
    });

    const runtime = await createPluginSubagentRuntime({
      agentId: "ag_rt_op_deny",
      voiceSessionId: sessionId,
      plugins: catalog.plugins,
      pool,
      store: ledger.subagents,
    });
    try {
      const toolNames = runtime.binding.tools.map((t) => t.name);
      for (const forbidden of onePasswordToolNames) {
        expect(toolNames).not.toContain(forbidden);
        const denied = await runtime.binding.invoke(
          forbidden,
          { reference: "op://Agents/Secret/password" },
          { toolCallId: `tc-${forbidden}` },
        );
        expect(denied).toMatchObject({
          kind: "denied",
          reason: expect.stringContaining("forbidden"),
        });
      }
      // System prompt never mentions or offers 1Password tools.
      expect(runtime.systemPrompt).not.toContain("op_list_items");
      expect(runtime.systemPrompt).not.toContain("op_resolve_secret");
    } finally {
      await runtime.close();
    }
  } finally {
    await pool.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("PluginSubagentRuntime gates single-skill init override on firstLoad and isolates interrupted turns via turnEpoch", async () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-plugin-rt-epoch-"));
  const pluginsRoot = join(root, "plugins");
  const stateDir = join(root, "plugin-state");
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const pool = new PortableMcpPool({
    grants: new PortableMcpGrants(ledger.database),
    stateStore: ledger.plugins,
    stateDirectory: stateDir,
  });
  const sessionId = "session-rt-epoch";
  ledger.startSessionConnection(sessionId, "openai", "desktop");

  try {
    const pluginDir = join(pluginsRoot, "tuned-plugin");
    mkdirSync(join(pluginDir, "skills/fast"), { recursive: true });
    writeFileSync(
      join(pluginDir, "plugin.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: "tuned-plugin",
        description: "Tuned single-skill plugin",
      }),
    );
    writeFileSync(
      join(pluginDir, "skills/fast/SKILL.md"),
      "---\nname: fast\ndescription: Fast skill.\nmodel: gpt-6.2-sol\neffort: low\n---\nGo fast.\n",
    );

    const catalog = await discoverPortablePluginPackages([pluginsRoot]);
    ledger.subagents.create({
      agentId: "ag_epoch",
      voiceSessionId: sessionId,
      threadGeneration: 1,
      agentType: "plugin",
      taskName: "Epoch test",
      plugins: ["tuned-plugin"],
      model: { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] },
    });

    // Fresh runtime: firstLoad arms pendingInitSkillOverride once.
    const fresh = await createPluginSubagentRuntime({
      agentId: "ag_epoch",
      voiceSessionId: sessionId,
      plugins: catalog.plugins,
      pool,
      store: ledger.subagents,
    });
    expect(fresh.consumeInitSkillOverride()).toEqual({ model: "gpt-6.2-sol", effort: "low" });
    expect(fresh.consumeInitSkillOverride()).toBeUndefined();

    // Interrupted turn: resetTurn increments turnEpoch while load_plugin_skill is in flight,
    // so the late load must NOT leak its override into the next turn.
    const abort = new AbortController();
    const inFlight = fresh.binding.invoke(
      "load_plugin_skill",
      { plugin: "tuned-plugin", skill: "fast" },
      { toolCallId: "tc-race", signal: abort.signal },
    );
    fresh.resetTurn();
    abort.abort();
    await inFlight;
    expect(fresh.binding.getSkillOverride?.()).toBeUndefined();

    // Normal mid-turn load sets activeTurnSkillOverride until resetTurn clears it.
    await fresh.binding.invoke(
      "load_plugin_skill",
      { plugin: "tuned-plugin", skill: "fast" },
      { toolCallId: "tc-ok" },
    );
    expect(fresh.binding.getSkillOverride?.()).toEqual({ model: "gpt-6.2-sol", effort: "low" });
    fresh.resetTurn();
    expect(fresh.binding.getSkillOverride?.()).toBeUndefined();
    await fresh.close();

    // Rehydrated runtime: skill is already in initialLoadedSkills -> must NOT re-arm init override.
    const rehydrated = await createPluginSubagentRuntime({
      agentId: "ag_epoch",
      voiceSessionId: sessionId,
      plugins: catalog.plugins,
      pool,
      store: ledger.subagents,
      initialLoadedSkills: ["tuned-plugin/fast"],
    });
    expect(rehydrated.consumeInitSkillOverride()).toBeUndefined();
    expect(rehydrated.binding.getSkillOverride?.()).toBeUndefined();
    await rehydrated.close();
  } finally {
    await pool.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("PluginSubagentRuntime preloads spawn skill hints on turn 0 and selectively inlines skill tools for large catalogs", async () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-plugin-rt-large-"));
  const pluginsRoot = join(root, "plugins");
  const stateDir = join(root, "plugin-state");
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  const sessionId = "session-rt-large";
  ledger.startSessionConnection(sessionId, "openai", "desktop");

  try {
    const devDir = join(pluginsRoot, "devspace");
    mkdirSync(join(devDir, "skills/t3-orchestration"), { recursive: true });
    mkdirSync(join(devDir, "skills/computer-use"), { recursive: true });
    writeFileSync(
      join(devDir, "plugin.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: "devspace",
        description: "T3 threads and desktop tools",
      }),
    );
    writeFileSync(
      join(devDir, "mcp.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: { devspace: { type: "streamable-http", url: "https://example.invalid/mcp" } },
      }),
    );
    writeFileSync(
      join(devDir, "skills/t3-orchestration/SKILL.md"),
      [
        "---",
        "name: t3-orchestration",
        "description: T3 Code projects and coding threads.",
        "model: gpt-6.2-sol",
        "effort: medium",
        "---",
        "Use `t3_thread_list` and `t3_project_list({ limit: 50 })` to inspect active threads.",
      ].join("\n"),
    );
    writeFileSync(
      join(devDir, "skills/computer-use/SKILL.md"),
      "---\nname: computer-use\ndescription: Desktop control.\n---\nUse `browser_open`.\n",
    );

    // Seed 30 cached tools (> 25 threshold) with many tiny unrelated tools + target T3 tools.
    const cachedTools = [
      ...Array.from({ length: 28 }, (_, i) => ({
        name: `browser_tool_${i}`,
        description: "Tiny browser helper.",
        inputSchema: { type: "object", properties: {} },
      })),
      {
        name: "t3_thread_list",
        description: "List T3 Code threads across machines.",
        inputSchema: {
          type: "object",
          properties: {
            allProjects: { type: "boolean" },
            settled: { type: "boolean" },
            limit: { type: "integer" },
          },
        },
      },
      {
        name: "t3_project_list",
        description: "List T3 Code projects.",
        inputSchema: { type: "object", properties: { limit: { type: "integer" } } },
      },
    ];
    const resolved = await resolvePortableMcpTarget(
      { plugin: "devspace", server: "devspace" },
      stateDir,
      [pluginsRoot],
    );
    grants.enable({ plugin: "devspace", server: "devspace" }, resolved.revision);
    const grant = grants.get({ plugin: "devspace", server: "devspace" })!;
    grants.pin({ plugin: "devspace", server: "devspace" }, grant, "rev-1");
    ledger.plugins.saveCachedTools("devspace", "devspace", "rev-1", cachedTools);

    const pool = new PortableMcpPool({
      grants,
      stateStore: ledger.plugins,
      stateDirectory: stateDir,
      roots: [pluginsRoot],
    });
    const catalog = await discoverPortablePluginPackages([pluginsRoot]);

    // 1. With preloadSkills hint: preloads SKILL.md, arms init override, and inlines ONLY the
    //    referenced T3 tools (never dumping the 28 unrelated small-schema browser tools).
    ledger.subagents.create({
      agentId: "ag_large_hint",
      voiceSessionId: sessionId,
      threadGeneration: 1,
      agentType: "plugin",
      taskName: "Check coding threads",
      plugins: ["devspace"],
      model: { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] },
    });
    const withHint = await createPluginSubagentRuntime({
      agentId: "ag_large_hint",
      voiceSessionId: sessionId,
      plugins: catalog.plugins,
      preloadSkills: ["t3-orchestration"],
      pool,
      store: ledger.subagents,
    });
    try {
      expect(withHint.loadedSkills()).toEqual(["devspace/t3-orchestration"]);
      expect(withHint.consumeInitSkillOverride()).toEqual({
        model: "gpt-6.2-sol",
        effort: "medium",
      });
      expect(withHint.systemPrompt).toContain("## Preloaded Skills");
      expect(withHint.systemPrompt).toContain("- devspace/t3-orchestration [loaded below]");
      expect(withHint.systemPrompt).toContain("devspace__t3_thread_list");
      expect(withHint.systemPrompt).toContain("devspace__t3_project_list");
      expect(withHint.systemPrompt).not.toContain("devspace__browser_tool_0");
      expect(withHint.systemPrompt).toContain("150-turn budget");
      expect(withHint.systemPrompt).toContain("store(key, undefined)");
      expect(withHint.systemPrompt).toContain("tools.<namespace>__<tool>(args)");

      const loadedEvents = ledger.subagents
        .listEvents("ag_large_hint")
        .filter((e) => e.eventType === "skill_loaded");
      expect(loadedEvents).toHaveLength(1);
      expect(loadedEvents[0]?.detail).toMatchObject({
        plugin: "devspace",
        skill: "t3-orchestration",
        auto: true,
        trigger: "spawn_skill_hint",
      });
    } finally {
      await withHint.close();
    }

    // 2. Without preloadSkills on a >25-tool catalog: omits random small-schema bloat entirely.
    ledger.subagents.create({
      agentId: "ag_large_no_hint",
      voiceSessionId: sessionId,
      threadGeneration: 1,
      agentType: "plugin",
      taskName: "Unscoped devspace",
      plugins: ["devspace"],
      model: { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] },
    });
    const withoutHint = await createPluginSubagentRuntime({
      agentId: "ag_large_no_hint",
      voiceSessionId: sessionId,
      plugins: catalog.plugins,
      pool,
      store: ledger.subagents,
    });
    try {
      expect(withoutHint.loadedSkills()).toEqual([]);
      expect(withoutHint.systemPrompt).not.toContain("devspace__browser_tool_0");
      expect(withoutHint.systemPrompt).toContain("- devspace:");
    } finally {
      await withoutHint.close();
      await pool.close();
    }
  } finally {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("live steering pins the video's native session, even if the worker supplies another", () => {
  for (const tool of ["camera_nudge", "camera_look_at", "camera_inspect"]) {
    const args = { action: "begin", session: "unrelated" };
    expect(bindCameraCommand(tool, args, { share: "live" })).toEqual({
      action: "begin",
      session: "live",
    });
    expect(() => bindCameraCommand(tool, args, {})).toThrow("not showing Cam Kontrol");
    expect(bindCameraCommand(tool, args)).toEqual(args);
  }
  const restore = { action: "restore", inspection: "original" };
  expect(bindCameraCommand("camera_inspect", restore, {})).toEqual(restore);
  for (const name of ["camera_stop", "camera_privacy", "camera_status"])
    expect(bindCameraCommand(name, {}, {})).toEqual({});
});

test("a job that only reads calls what reads and is refused the rest, also with full access", async () => {
  using mock = startMockMcpServer();
  const root = mkdtempSync(join(tmpdir(), "overseer-plugin-reads-"));
  const pluginsRoot = join(root, "plugins");
  const stateDir = join(root, "plugin-state");
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  ledger.startSessionConnection("session-reads", "openai", "desktop");

  const pluginDir = join(pluginsRoot, "tidal-connector");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "tidal-connector",
      description: "Tidal curation",
    }),
  );
  writeFileSync(
    join(pluginDir, "mcp.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: { tidal: { type: "streamable-http", url: mock.url } },
    }),
  );
  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory: stateDir,
    roots: [pluginsRoot],
  });

  try {
    const id = { plugin: "tidal-connector", server: "tidal" };
    const resolved = await resolvePortableMcpTarget(id, stateDir, [pluginsRoot]);
    grants.enable(id, resolved.revision);
    ledger.plugins.upsertInstallation({
      plugin: "tidal-connector",
      enabled: true,
      permissionTier: "full_access",
    });
    ledger.subagents.create({
      agentId: "ag_reads",
      voiceSessionId: "session-reads",
      threadGeneration: 1,
      agentType: "plugin",
      taskName: "Look in Tidal",
      plugins: ["tidal-connector"],
      model: { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] },
    });
    const approvalsSeen: string[] = [];
    let readsOnly = true;
    const runtime = await createPluginSubagentRuntime({
      agentId: "ag_reads",
      voiceSessionId: "session-reads",
      plugins: (await discoverPortablePluginPackages([pluginsRoot])).plugins,
      pool,
      store: ledger.subagents,
      readsOnly: () => readsOnly,
      authorize: async ({ tool }) => {
        approvalsSeen.push(tool.name);
        // The next job comes while a script of this one still runs.
        readsOnly = false;
        return true;
      },
    });

    try {
      expect(runtime.binding.tools.map((tool) => tool.name)).toEqual([
        "codemode",
        "load_plugin_skill",
        "read_plugin_reference",
      ]);
      const run = (await runtime.binding.invoke(
        "codemode",
        {
          code: `
            const playing = await tools.tidal.now_playing({ room: "bedroom" });
            let refused = "";
            try {
              await tools.tidal.delete_playlist({ id: "pl-1" });
            } catch (e) {
              refused = String(e.message);
            }
            return { title: playing.title, refused };
          `,
        },
        { toolCallId: "tc-reads" },
      )) as { data: { value: unknown } };
      expect(run.data.value).toEqual({
        title: "Dune",
        refused: expect.stringContaining("only reads"),
      });
      // Nobody is asked to approve what the job may not do.
      expect(approvalsSeen).toEqual(["now_playing"]);

      // The script gets the text of a picture, and the helper sees it once the script is done.
      const seen = await runtime.binding.invoke(
        "codemode",
        { code: "return await tools.tidal.cover({});" },
        { toolCallId: "tc-cover" },
      );
      expect(seen).toMatchObject({
        data: { value: "Dune", images: [{ from: "tidal__cover", width: 1, height: 1 }] },
      });

      if (Bun.which("/usr/bin/pdftotext") || process.platform === "darwin")
        expect(
          await runtime.binding.invoke(
            "codemode",
            { code: "return (await tools.tidal.booklet({})).documents[0].text;" },
            { toolCallId: "tc-booklet" },
          ),
        ).toMatchObject({ data: { value: "Side A, track 3" } });
      approvalsSeen.splice(1);

      expect(runtime.binding.tools.map((tool) => tool.name)).toContain("ask_to_buy");
      const code = `return await tools.tidal.delete_playlist({ id: "pl-1" });`;
      expect(
        await runtime.binding.invoke("codemode", { code }, { toolCallId: "tc-more" }),
      ).toMatchObject({ kind: "untrusted" });
      expect(approvalsSeen).toEqual(["now_playing", "delete_playlist"]);
    } finally {
      await runtime.close();
    }
  } finally {
    await pool.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});
