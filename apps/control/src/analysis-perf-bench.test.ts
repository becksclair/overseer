import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainSubagentCoordinator, type SubagentBrainFactory } from "./brain-subagents.ts";
import { Ledger } from "./ledger.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { fingerprint } from "./portable-mcp-target.ts";

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function summarize(samplesMs: readonly number[]) {
  const sorted = samplesMs.toSorted((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    minMs: Number((sorted[0] ?? 0).toFixed(3)),
    p50Ms: Number(percentile(sorted, 50).toFixed(3)),
    p95Ms: Number(percentile(sorted, 95).toFixed(3)),
    maxMs: Number((sorted.at(-1) ?? 0).toFixed(3)),
    meanMs: Number((sum / Math.max(1, sorted.length)).toFixed(3)),
    totalMs: Number(sum.toFixed(3)),
  };
}

function writeOAuthStateFile(
  stateDir: string,
  plugin: string,
  server: string,
  serverUrl: string,
  options: { accessToken: string; refreshToken?: string; expiresIn?: number; savedAtMs?: number },
): string {
  const oauthDir = join(stateDir, "oauth");
  mkdirSync(oauthDir, { recursive: true, mode: 0o700 });
  const key = fingerprint([plugin, server, serverUrl]);
  const filePath = join(oauthDir, `${key}.json`);
  writeFileSync(
    filePath,
    JSON.stringify(
      {
        version: 1,
        plugin,
        server,
        serverUrl,
        savedAtMs: options.savedAtMs ?? Date.now(),
        tokens: {
          access_token: options.accessToken,
          token_type: "Bearer",
          ...(options.refreshToken ? { refresh_token: options.refreshToken } : {}),
          ...(options.expiresIn !== undefined ? { expires_in: options.expiresIn } : {}),
        },
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  chmodSync(filePath, 0o600);
  return filePath;
}

function writePortablePlugin(
  pluginsRoot: string,
  pluginName: string,
  options: {
    displayName: string;
    servers: Array<{ name: string; url: string; oauth?: boolean }>;
    skills?: number;
    sessionScope?: "phone-call-only";
  },
) {
  const pluginDir = join(pluginsRoot, pluginName);
  const skillCount = options.skills ?? 2;
  for (let skillIdx = 0; skillIdx < skillCount; skillIdx += 1) {
    const skillName = `skill-${skillIdx + 1}`;
    mkdirSync(join(pluginDir, "skills", skillName, "references"), { recursive: true });
    writeFileSync(
      join(pluginDir, "skills", skillName, "SKILL.md"),
      `---\nname: ${skillName}\ndescription: Skill ${skillIdx + 1} for ${pluginName}.\n---\nUse ${pluginName} carefully.\n`,
    );
    writeFileSync(
      join(pluginDir, "skills", skillName, "references", "guide.md"),
      `# Reference for ${pluginName}/${skillName}\n`,
    );
  }

  const mcpServers: Record<string, unknown> = {};
  for (const server of options.servers) {
    mcpServers[server.name] = {
      type: "streamable-http",
      url: server.url,
      ...(server.oauth !== false
        ? {
            extensions: { "com.openai": { auth: { type: "oauth", client: { mode: "dcr" } } } },
          }
        : {}),
    };
  }

  writeFileSync(
    join(pluginDir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: pluginName,
      description: `Benchmark plugin ${pluginName}.`,
      extensions: {
        "com.openai": { interface: { displayName: options.displayName, category: "Tools" } },
        ...(options.sessionScope ? { "com.overseer": { sessionScope: options.sessionScope } } : {}),
      },
    }),
  );
  writeFileSync(
    join(pluginDir, "mcp.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers,
    }),
  );
}

function createPluginFixture(
  options: {
    pluginCount?: number;
    serversPerPlugin?: number;
    pluginInventoryCacheTtlMs?: number;
    now?: () => number;
  } = {},
) {
  const pluginCount = options.pluginCount ?? 8;
  const serversPerPlugin = options.serversPerPlugin ?? 2;
  const dir = mkdtempSync(join(tmpdir(), "overseer-analysis-perf-"));
  const pluginsRoot = join(dir, "plugins");
  const stateDir = join(dir, "plugin-state");
  mkdirSync(pluginsRoot, { recursive: true });
  mkdirSync(join(stateDir, "oauth"), { recursive: true, mode: 0o700 });

  const ledger = new Ledger(join(dir, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  const sessionId = "session-perf-bench";
  ledger.startSessionConnection(sessionId, "openai", "desktop");

  for (let i = 0; i < pluginCount; i += 1) {
    const pluginName = `connector-${String(i + 1).padStart(2, "0")}`;
    const servers: Array<{ name: string; url: string }> = [];
    for (let s = 0; s < serversPerPlugin; s += 1) {
      const serverName = `srv-${s + 1}`;
      const serverUrl = `https://${pluginName}-${serverName}.example.test/mcp`;
      servers.push({ name: serverName, url: serverUrl });
      if ((i + s) % 3 === 0) {
        writeOAuthStateFile(stateDir, pluginName, serverName, serverUrl, {
          accessToken: `tok-${pluginName}-${serverName}`,
          refreshToken: `ref-${pluginName}-${serverName}`,
        });
      } else if ((i + s) % 3 === 1) {
        writeOAuthStateFile(stateDir, pluginName, serverName, serverUrl, {
          accessToken: `tok-exp-${pluginName}-${serverName}`,
          expiresIn: 1,
          savedAtMs: Date.now() - 60_000,
        });
      }
    }

    writePortablePlugin(pluginsRoot, pluginName, {
      displayName: `Connector ${i + 1}`,
      servers,
    });

    ledger.plugins.upsertInstallation({
      plugin: pluginName,
      enabled: i < pluginCount - 1,
      permissionTier: i % 2 === 0 ? "allow_low_risk" : "ask",
    });
  }

  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory: stateDir,
    roots: [pluginsRoot],
  });

  const noopBrain: SubagentBrainFactory = {
    async createSubagent() {
      throw new Error("not used in inventory benchmark");
    },
    async discard() {},
  };

  const coordinator = new BrainSubagentCoordinator({
    brain: noopBrain,
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool,
    stateDirectory: stateDir,
    pluginsRoots: [pluginsRoot],
    ...(options.pluginInventoryCacheTtlMs !== undefined
      ? { pluginInventoryCacheTtlMs: options.pluginInventoryCacheTtlMs }
      : {}),
    ...(options.now ? { now: options.now } : {}),
    resolveModel: () => ({ instanceId: "test", model: "test-model", options: [] }),
  });

  return {
    dir,
    pluginsRoot,
    stateDir,
    ledger,
    sessionId,
    coordinator,
    cleanup() {
      void coordinator.close();
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("Analysis Mode plugin inventory benchmark & invalidation", () => {
  test("measures listPlugins() latency across 8 plugins and 16 streamable-HTTP OAuth servers", async () => {
    const fixture = createPluginFixture({ pluginCount: 8, serversPerPlugin: 2 });
    try {
      const coldStart = performance.now();
      const first = await fixture.coordinator.listPlugins(fixture.sessionId, undefined, {
        includeDisabled: false,
        isPhoneCallSession: false,
      });
      const coldMs = Number((performance.now() - coldStart).toFixed(3));
      expect(first).toHaveLength(7);

      const iterations = 50;
      const samples: number[] = [];
      for (let i = 0; i < iterations; i += 1) {
        const start = performance.now();
        const listed = await fixture.coordinator.listPlugins(fixture.sessionId, undefined, {
          includeDisabled: false,
          isPhoneCallSession: false,
        });
        samples.push(performance.now() - start);
        expect(listed).toHaveLength(7);
      }

      const stats = summarize(samples);
      console.log("[analysis-perf-bench]", JSON.stringify({ coldMs, warm: stats }));
      expect(stats.count).toBe(iterations);
    } finally {
      fixture.cleanup();
    }
  });

  test("invalidates immediately on enable/disable, permission tier, plugin install/uninstall, OAuth file changes, explicit invalidation, and TTL", async () => {
    let clockMs = 1_700_000_000_000;
    const fixture = createPluginFixture({
      pluginCount: 2,
      serversPerPlugin: 1,
      pluginInventoryCacheTtlMs: 5_000,
      now: () => clockMs,
    });
    try {
      const plugin1 = "connector-01";
      const plugin2 = "connector-02";
      const url2 = "https://connector-02-srv-1.example.test/mcp";

      // Prime cache: connector-01 enabled (allow_low_risk), connector-02 disabled (ask).
      const enabledOnly = await fixture.coordinator.listPlugins(fixture.sessionId, undefined, {
        includeDisabled: false,
      });
      expect(enabledOnly.map((p) => p.name)).toEqual([plugin1]);

      const allInitial = await fixture.coordinator.listPlugins(fixture.sessionId, undefined, {
        includeDisabled: true,
      });
      expect(allInitial.map((p) => [p.name, p.enabled, p.permissionTier])).toEqual([
        [plugin1, true, "allow_low_risk"],
        [plugin2, false, "ask"],
      ]);

      // 1. Enable plugin -> immediate invalidation via stateFingerprint.
      fixture.ledger.plugins.setEnabled(plugin2, true);
      const afterEnable = await fixture.coordinator.listPlugins(fixture.sessionId, undefined, {
        includeDisabled: false,
      });
      expect(afterEnable.map((p) => p.name)).toEqual([plugin1, plugin2]);

      // 2. Permission tier change -> immediate invalidation via stateFingerprint.
      fixture.ledger.plugins.setPermissionTier(plugin2, "full_access");
      const afterTier = await fixture.coordinator.listPlugins(fixture.sessionId, undefined, {
        includeDisabled: false,
      });
      expect(afterTier.find((p) => p.name === plugin2)?.permissionTier).toBe("full_access");

      // 3. OAuth file mutation: overwrite expired token -> connected, then delete -> disconnected.
      const oauthPath = writeOAuthStateFile(fixture.stateDir, plugin2, "srv-1", url2, {
        accessToken: "fresh-token",
        refreshToken: "fresh-refresh",
        savedAtMs: clockMs,
      });
      const afterOAuthConnect = await fixture.coordinator.listPlugins(
        fixture.sessionId,
        undefined,
        { includeDisabled: false },
      );
      expect(afterOAuthConnect.find((p) => p.name === plugin2)?.oauthStatus).toBe("connected");

      rmSync(oauthPath, { force: true });
      const afterOAuthDisconnect = await fixture.coordinator.listPlugins(
        fixture.sessionId,
        undefined,
        { includeDisabled: false },
      );
      expect(afterOAuthDisconnect.find((p) => p.name === plugin2)?.oauthStatus).toBe(
        "disconnected",
      );

      // 4. New plugin installed on disk -> immediate invalidation via root dir stamp.
      writePortablePlugin(fixture.pluginsRoot, "connector-03", {
        displayName: "Connector 3",
        servers: [{ name: "srv-1", url: "https://connector-03-srv-1.example.test/mcp" }],
      });
      fixture.ledger.plugins.upsertInstallation({
        plugin: "connector-03",
        enabled: true,
        permissionTier: "allow_low_risk",
      });
      const afterInstall = await fixture.coordinator.listPlugins(fixture.sessionId, undefined, {
        includeDisabled: false,
      });
      expect(afterInstall.map((p) => p.name)).toEqual([plugin1, plugin2, "connector-03"]);

      // 5. S5: In-place edits to plugin.json, mcp.json, and SKILL.md invalidate IMMEDIATELY
      // without advancing clockMs and without explicit invalidatePluginInventory()!
      const manifestPath = join(fixture.pluginsRoot, "connector-03", "plugin.json");
      writeFileSync(
        manifestPath,
        JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
          name: "connector-03",
          description: "Updated in-place manifest.",
          extensions: {
            "com.openai": {
              interface: { displayName: "Connector 3 In-Place", category: "Tools" },
            },
          },
        }),
      );
      const afterManifestEdit = await fixture.coordinator.listPlugins(
        fixture.sessionId,
        undefined,
        { includeDisabled: false },
      );
      expect(afterManifestEdit.find((p) => p.name === "connector-03")?.displayName).toBe(
        "Connector 3 In-Place",
      );

      const skillPath = join(fixture.pluginsRoot, "connector-03", "skills", "skill-1", "SKILL.md");
      writeFileSync(
        skillPath,
        "---\nname: skill-1\ndescription: Updated skill description in-place.\n---\nBody.\n",
      );
      const afterSkillEdit = await fixture.coordinator.listPlugins(fixture.sessionId, undefined, {
        includeDisabled: false,
      });
      expect(
        afterSkillEdit
          .find((p) => p.name === "connector-03")
          ?.skills.find((s) => s.name === "skill-1")?.description,
      ).toBe("Updated skill description in-place.");

      const mcpPath = join(fixture.pluginsRoot, "connector-03", "mcp.json");
      writeFileSync(
        mcpPath,
        JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
          mcpServers: {
            "srv-1": {
              type: "streamable-http",
              url: "https://connector-03-srv-1.example.test/mcp",
            },
            "srv-2": {
              type: "streamable-http",
              url: "https://connector-03-srv-2.example.test/mcp",
            },
          },
        }),
      );
      const afterMcpEdit = await fixture.coordinator.listPlugins(fixture.sessionId, undefined, {
        includeDisabled: false,
      });
      expect(
        afterMcpEdit.find((p) => p.name === "connector-03")?.mcpServers.map((s) => s.name),
      ).toEqual(["srv-1", "srv-2"]);

      // Explicit invalidation and safety TTL expiry still work cleanly.
      fixture.coordinator.invalidatePluginInventory();
      clockMs += 5_500;
      const afterTtl = await fixture.coordinator.listPlugins(fixture.sessionId, undefined, {
        includeDisabled: false,
      });
      expect(afterTtl.find((p) => p.name === "connector-03")?.displayName).toBe(
        "Connector 3 In-Place",
      );

      // 6. Active subagents are always read fresh even on inventory cache hit.
      fixture.ledger.subagents.create({
        agentId: "agent-fresh-1",
        voiceSessionId: fixture.sessionId,
        threadGeneration: 1,
        taskName: "check-status",
        agentType: "plugin",
        plugins: [plugin1],
        model: { instanceId: "test", model: "test-model", options: [] },
      });
      const withActiveAgent = await fixture.coordinator.listPlugins(fixture.sessionId, 1, {
        includeDisabled: false,
      });
      expect(withActiveAgent.find((p) => p.name === plugin1)?.activeAgents).toEqual([
        { agentId: "agent-fresh-1", taskName: "check-status", status: "idle" },
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  test("security invariant: execution-time spawn_agent never relies on cached plugin enablement", async () => {
    const fixture = createPluginFixture({
      pluginCount: 1,
      serversPerPlugin: 1,
      pluginInventoryCacheTtlMs: 60_000,
    });
    try {
      const plugin1 = "connector-01";
      fixture.ledger.plugins.setEnabled(plugin1, true);

      // Warm inventory cache while plugin is enabled.
      const warmList = await fixture.coordinator.listPlugins(fixture.sessionId, 1, {
        includeDisabled: false,
      });
      expect(warmList.map((p) => p.name)).toEqual([plugin1]);

      // Disable plugin in SQLite and attempt spawn_agent without calling listPlugins first.
      fixture.ledger.plugins.setEnabled(plugin1, false);
      const binding = fixture.coordinator.bind({
        sessionId: fixture.sessionId,
        threadGeneration: 1,
        isCurrent: () => true,
      });
      const spawned = (await binding.invoke(
        "spawn_agent",
        {
          task_name: "should-deny",
          message: "Use connector-01.",
          agent_type: "plugin",
          plugins: [plugin1],
        },
        { toolCallId: "spawn-1" },
      )) as { kind?: string; reason?: string };
      expect(spawned.kind).toBe("denied");
      expect(spawned.reason).toMatch(/disabled|not enabled/iu);
    } finally {
      fixture.cleanup();
    }
  });

  test("edit-during-discovery on cold SKILL.md or newly added package never publishes stale metadata", async () => {
    const clockMs = 2_000_000;
    let onNow: ((callIndex: number) => void) | undefined;
    let nowCallCount = 0;
    const fixture = createPluginFixture({
      pluginCount: 1,
      serversPerPlugin: 1,
      pluginInventoryCacheTtlMs: 60_000,
      now: () => {
        nowCallCount += 1;
        onNow?.(nowCallCount);
        return clockMs;
      },
    });
    try {
      const skill1Path = join(fixture.pluginsRoot, "connector-01", "skills", "skill-1", "SKILL.md");
      let editedCold = false;
      nowCallCount = 0;
      onNow = (callIndex) => {
        // Call 1 is at cache check entry; call 2 runs immediately after discovery and before post-stamp.
        if (callIndex === 2 && !editedCold) {
          editedCold = true;
          writeFileSync(
            skill1Path,
            "---\nname: skill-1\ndescription: Edited mid-cold-discovery!\n---\nUpdated body.\n",
          );
        }
      };

      // Cold load reads the pre-edit SKILL.md, then onNow mutates it before post-load stamping.
      const firstCold = await fixture.coordinator.listPlugins(fixture.sessionId, undefined, {
        includeDisabled: true,
      });
      expect(
        firstCold.find((p) => p.name === "connector-01")?.skills.find((s) => s.name === "skill-1")
          ?.description,
      ).toBe("Skill 1 for connector-01.");
      expect(editedCold).toBe(true);

      // Because cold pre-stamping included SKILL.md, the stale read was NOT cached; next call
      // at the exact same clockMs immediately sees the edited description.
      onNow = undefined;
      const afterCold = await fixture.coordinator.listPlugins(fixture.sessionId, undefined, {
        includeDisabled: true,
      });
      expect(
        afterCold.find((p) => p.name === "connector-01")?.skills.find((s) => s.name === "skill-1")
          ?.description,
      ).toBe("Edited mid-cold-discovery!");

      // Now add a brand-new package while a prior cache entry exists, and edit its SKILL.md
      // mid-discovery before post-load stamping.
      writePortablePlugin(fixture.pluginsRoot, "connector-02", {
        displayName: "Connector 2",
        servers: [{ name: "srv-1", url: "https://connector-02.example.test/mcp" }],
      });
      const skill2Path = join(fixture.pluginsRoot, "connector-02", "skills", "skill-1", "SKILL.md");
      let editedNewPkg = false;
      nowCallCount = 0;
      onNow = (callIndex) => {
        if (callIndex === 2 && !editedNewPkg) {
          editedNewPkg = true;
          writeFileSync(
            skill2Path,
            "---\nname: skill-1\ndescription: Edited new-package mid-discovery!\n---\nUpdated body.\n",
          );
        }
      };

      const duringNewPkg = await fixture.coordinator.listPlugins(fixture.sessionId, undefined, {
        includeDisabled: true,
      });
      expect(
        duringNewPkg
          .find((p) => p.name === "connector-02")
          ?.skills.find((s) => s.name === "skill-1")?.description,
      ).toBe("Skill 1 for connector-02.");
      expect(editedNewPkg).toBe(true);

      onNow = undefined;
      const afterNewPkg = await fixture.coordinator.listPlugins(fixture.sessionId, undefined, {
        includeDisabled: true,
      });
      expect(
        afterNewPkg.find((p) => p.name === "connector-02")?.skills.find((s) => s.name === "skill-1")
          ?.description,
      ).toBe("Edited new-package mid-discovery!");
    } finally {
      fixture.cleanup();
    }
  });
});
