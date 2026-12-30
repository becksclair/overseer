import { expect, test } from "bun:test";
import { BRAIN_PROVIDER } from "@overseer/brain-operator";
import { OwnersManager } from "@overseer/brain-operator/testing/owners-manager";
import { fixtureCredentials } from "@overseer/brain-operator/testing";
import type { OperatorDispatchContext, OperatorModelSelection } from "@overseer/operator-contract";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { createAnalysisToolBinding } from "./analysis-tools.ts";
import { makeFakeBrainFactory } from "./brain-subagents-fixture.ts";
import {
  BrainSubagentCoordinator,
  pluginListing,
  type PluginCatalogSummary,
  type SubagentBrainFactory,
} from "./brain-subagents.ts";
import { refreshScopedPointers } from "./context-pointer-sources.ts";
import type { DaemonToolScope } from "./daemon-tool-approvals.ts";
import { Ledger } from "./ledger.ts";
import { append, excludeTask, startSession } from "./main-conversation-fixture.ts";
import { recordSources } from "./source-labels.ts";
import { pluginDiscoveryPrompt } from "./operator-drivers.ts";
import { PluginApprovals } from "./plugin-approvals.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { resolvePortableMcpTarget } from "./portable-mcp-target.ts";
import { reviewProvider } from "./learning-executor-fixture.ts";
import { createControlService } from "./service.ts";
import { effectiveRequestEffort } from "./brain-driver-fixture.ts";

test("the plugin list says what is out of the ordinary, and the rest on request", () => {
  const plain: PluginCatalogSummary = {
    name: "mail",
    displayName: "Mail",
    description: "Read and send mail",
    enabled: true,
    permissionTier: "ask",
    oauthStatus: "connected",
    skills: [
      { name: "triage", description: "Sort the inbox." },
      { name: "send", description: `Send a mail, ${"or many ".repeat(20)}` },
    ],
    mcpServers: [{ name: "mail", transport: "streamable-http", oauthStatus: "connected" }],
    activeAgents: [],
  };
  const short = {
    name: "mail",
    displayName: "Mail",
    description: "Read and send mail",
    permissionTier: "ask",
    skills: {
      triage: "Sort the inbox.",
      send: "Send a mail, or many or many or many or many or many or many or many or many or many or…",
    },
  };
  expect<unknown>(pluginListing([plain, { ...plain, name: "notes", oauthStatus: "none" }])).toEqual(
    [short, { ...short, name: "notes" }],
  );
  const [, send] = plain.skills;
  expect<unknown>(pluginListing([{ ...plain, skills: [send!] }])[0]!.skills).toEqual({
    send: send!.description,
  });
  expect<unknown>(pluginListing([plain], ["MAIL"])).toEqual([
    {
      ...short,
      skills: Object.fromEntries(plain.skills.map((skill) => [skill.name, skill.description])),
    },
  ]);

  const second = { name: "calendar", transport: "stdio", oauthStatus: "expired" } as const;
  const activeAgents = [{ agentId: "a", taskName: "Sort mail", status: "running" }];
  const unusual: PluginCatalogSummary = {
    ...plain,
    enabled: false,
    oauthStatus: "expired",
    skills: [],
    mcpServers: [...plain.mcpServers, second],
    activeAgents,
  };
  const { skills: _, ...rest } = short;
  expect<unknown>(pluginListing([unusual])).toEqual([
    {
      ...rest,
      enabled: false,
      oauthStatus: "expired",
      mcpServers: [{ name: "mail" }, { name: "calendar", oauthStatus: "expired" }],
      activeAgents,
    },
  ]);
});

test("BrainSubagentCoordinator handles list_plugins, delta cues, warm follow-up send_input, session isolation, and Analysis Mode inspect_subagents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-subagents-"));
  const pluginsRoot = join(dir, "plugins");
  const stateDir = join(dir, "plugin-state");
  const ledger = new Ledger(join(dir, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  const sessionA = "session-a";
  const sessionB = "session-b";
  ledger.startSessionConnection(sessionA, "openai", "desktop");
  ledger.startSessionConnection(sessionB, "openai", "desktop");

  const pluginDir = join(pluginsRoot, "media-mcp");
  mkdirSync(join(pluginDir, "skills/watch-tonight"), { recursive: true });
  writeFileSync(
    join(pluginDir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "media-mcp",
      description: "Watchlist and library search.",
      extensions: { "com.openai": { interface: { displayName: "Media", category: "Media" } } },
    }),
  );
  writeFileSync(
    join(pluginDir, "mcp.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        media: {
          type: "streamable-http",
          url: "https://media-mcp.heliasar.com/mcp",
          extensions: { "com.openai": { auth: { type: "oauth", client: { mode: "dcr" } } } },
        },
      },
    }),
  );
  writeFileSync(
    join(pluginDir, "skills/watch-tonight/SKILL.md"),
    "---\nname: watch-tonight\ndescription: Pick a movie from the Watchlist.\n---\nFilter by runtime first.\n",
  );

  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory: stateDir,
    roots: [pluginsRoot],
  });

  const seenModels: OperatorModelSelection[] = [];
  const fakeBrain = makeFakeBrainFactory(
    (_id, prompt, turn) => `turn ${turn}: handled "${prompt}"`,
  );
  const coordinator = new BrainSubagentCoordinator({
    brain: fakeBrain,
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool,
    stateDirectory: stateDir,
    pluginsRoots: [pluginsRoot],
    resolveModel: (agentType) => {
      const m: OperatorModelSelection =
        agentType === "plugin"
          ? {
              instanceId: "fireworks",
              model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
              options: [{ id: "reasoningEffort", value: "high" }],
            }
          : { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] };
      seenModels.push(m);
      return m;
    },
  });

  try {
    // Initial fingerprint check returns undefined; enabling a plugin mid-session triggers 1-line delta cue!
    expect(coordinator.consumePluginDeltaCue(`${sessionA}/1`)).toBeUndefined();
    expect(coordinator.consumePluginDeltaCue(`${sessionA}/1`)).toBeUndefined();

    const bindingA = coordinator.bind({
      sessionId: sessionA,
      threadGeneration: 1,
      isCurrent: () => true,
    });

    // Before enabling, list_plugins reports enabled: false and spawn_agent refuses cleanly.
    const listedBefore = (await bindingA.invoke("list_plugins", {}, { toolCallId: "t1" })) as {
      data: { plugins: { name: string; enabled: boolean; oauthStatus: string }[] };
    };
    expect(listedBefore.data.plugins[0]).toMatchObject({
      name: "media-mcp",
      enabled: false,
      oauthStatus: "disconnected",
    });
    // A name that is not there is said, rather than left out. Either name of a plugin will do.
    expect(
      await bindingA.invoke(
        "list_plugins",
        { details_of: ["films", "films", "MEDIA"] },
        { toolCallId: "t1b" },
      ),
    ).toMatchObject({ data: { notListed: ["films"] } });
    const deniedSpawn = (await bindingA.invoke(
      "spawn_agent",
      { task_name: "Pick movie", message: "Find a sci-fi movie", plugins: ["media-mcp"] },
      { toolCallId: "t2" },
    )) as { kind: string; reason: string };
    expect(deniedSpawn.kind).toBe("denied");
    expect(deniedSpawn.reason).toContain("currently disabled");
    // People know its app by another name than the coordinator does.
    expect(["media-mcp", "notes"].map((plugin) => coordinator.appName(plugin))).toEqual([
      "Media",
      undefined,
    ]);

    // Enable plugin mid-session: delta cue fires ONCE on next turn!
    const resolved = await resolvePortableMcpTarget(
      { plugin: "media-mcp", server: "media" },
      stateDir,
      [pluginsRoot],
    );
    grants.enable({ plugin: "media-mcp", server: "media" }, resolved.revision);
    ledger.plugins.upsertInstallation({ plugin: "media-mcp", enabled: true });
    expect(coordinator.consumePluginDeltaCue(`${sessionA}/1`)).toContain("list_plugins");
    expect(coordinator.consumePluginDeltaCue(`${sessionA}/1`)).toBeUndefined();

    // Spawn plugin subagent (defaults to fast fireworks model + wait=true)
    const spawned = (await bindingA.invoke(
      "spawn_agent",
      { task_name: "Pick movie", message: "Under 2 hours", plugins: ["media-mcp"] },
      { toolCallId: "t3" },
    )) as {
      kind: string;
      data: { agentId: string; status: string; summary: string; loadedSkills: string[] };
    };
    expect(spawned.kind).toBe("untrusted");
    expect(spawned.data.status).toBe("completed");
    expect(spawned.data.summary).toBe('turn 1: handled "Under 2 hours"');
    expect(spawned.data.loadedSkills).toEqual(["media-mcp/watch-tonight"]);
    expect(seenModels[0]?.instanceId).toBe("fireworks");

    // Follow-up send_input continues the same warm subagent thread!
    const agentId = spawned.data.agentId;
    const followup = (await bindingA.invoke(
      "send_input",
      { target: agentId, message: "Actually pick the 4K one" },
      { toolCallId: "t4" },
    )) as { kind: string; data: { status: string; summary: string } };
    expect(followup.data.summary).toBe('turn 2: handled "Actually pick the 4K one"');

    // Main Brain can introspect its own subagent via read_agent
    const inspected = (await bindingA.invoke(
      "read_agent",
      { target: agentId },
      { toolCallId: "t5" },
    )) as {
      kind: string;
      data: { transcript: { text: string }[]; events: { eventType: string }[] };
    };
    expect(inspected.data.transcript.map((t) => t.text)).toContain("Actually pick the 4K one");
    expect(inspected.data.events.map((e) => e.eventType)).toContain("spawn");
    expect(inspected.data.events.map((e) => e.eventType)).toContain("input");

    // Cross-session AND cross-generation isolation: sessionB and generation 2 cannot read/wait/close
    const bindingB = coordinator.bind({
      sessionId: sessionB,
      threadGeneration: 1,
      isCurrent: () => true,
    });
    const crossRead = (await bindingB.invoke(
      "read_agent",
      { target: agentId },
      { toolCallId: "t6" },
    )) as { kind: string };
    expect(crossRead.kind).toBe("denied");

    const bindingGen2 = coordinator.bind({
      sessionId: sessionA,
      threadGeneration: 2,
      isCurrent: () => true,
    });
    expect(
      (
        (await bindingGen2.invoke("read_agent", { target: agentId }, { toolCallId: "t6b" })) as {
          kind: string;
        }
      ).kind,
    ).toBe("denied");
    expect(
      (
        (await bindingGen2.invoke("wait_agent", { targets: [agentId] }, { toolCallId: "t6c" })) as {
          kind: string;
        }
      ).kind,
    ).toBe("denied");
    expect(
      (
        (await bindingGen2.invoke("close_agent", { target: agentId }, { toolCallId: "t6d" })) as {
          kind: string;
        }
      ).kind,
    ).toBe("denied");

    // Analysis Mode can introspect subagents cleanly AND blocks mutating replay_tool calls
    const analysisBinding = createAnalysisToolBinding({
      sessionId: sessionA,
      subagents: {
        list: (sid, opts) => coordinator.listSubagents(sid, opts),
        inspect: (sid, aid, opts) => coordinator.inspectSubagent(sid, aid, opts),
      },
      getSessionState: async () => ({
        sessionId: sessionA,
        analysisMode: true,
        standby: false,
        desktopAccess: { mode: "off", expired: false, held: false },
        camera: { active: false },
        tasks: {},
        availableReplayTools: ["list_plugins", "list_agents", "read_agent"],
      }),
      getSessionToolBinding: () =>
        coordinator.bind({
          sessionId: sessionA,
          threadGeneration: 1,
          isCurrent: () => true,
          ephemeralReplay: true,
        }),
    });

    const analysisList = (await analysisBinding.invoke(
      "inspect_subagents",
      {},
      { toolCallId: "a1" },
    )) as { agents: { agentId: string }[] };
    expect(analysisList.agents.map((a) => a.agentId)).toEqual([agentId]);

    const analysisDetail = (await analysisBinding.invoke(
      "inspect_subagents",
      { agentId },
      { toolCallId: "a2" },
    )) as { agent: { loadedSkills: string[] }; transcript: unknown[] };
    expect(analysisDetail.agent.loadedSkills).toEqual(["media-mcp/watch-tonight"]);
    expect(analysisDetail.transcript.length).toBeGreaterThanOrEqual(4);

    for (const blockedTool of ["spawn_agent", "send_input", "wait_agent", "close_agent"]) {
      const blockedReplay = (await analysisBinding.invoke(
        "replay_tool",
        { toolName: blockedTool, arguments: {}, reason: "test" },
        { toolCallId: `a3-${blockedTool}` },
      )) as { ok: boolean; code: string };
      expect(blockedReplay.ok).toBe(false);
      expect(blockedReplay.code).toBe("ANALYSIS_TOOL_BLOCKED");
    }

    const allowedReplay = (await analysisBinding.invoke(
      "replay_tool",
      { toolName: "list_plugins", arguments: {}, reason: "check plugins" },
      { toolCallId: "a4" },
    )) as { ok: boolean };
    expect(allowedReplay.ok).toBe(true);

    // Close agent cleans up live operator & sandbox
    const closed = (await bindingA.invoke(
      "close_agent",
      { target: agentId },
      { toolCallId: "t7" },
    )) as { data: { status: string } };
    expect(closed.data.status).toBe("closed");
    expect(fakeBrain.discarded).toContain(`subagent:${agentId}`);

    // A spawn and a follow-up that arrive while the plugin is being replaced wait for the new version.
    const finishReplacement = pool.beginReplacement("media-mcp")!;
    let started = 0;
    const waiting = [
      bindingA.invoke(
        "spawn_agent",
        { task_name: "Pick again", message: "Under 1 hour", plugins: ["media-mcp"] },
        { toolCallId: "t3b" },
      ),
      bindingA.invoke(
        "send_input",
        { target: agentId, message: "And a comedy" },
        { toolCallId: "t3c" },
      ),
    ].map((call) => call.finally(() => started++));
    await Bun.sleep(20);
    expect(started).toBe(0);
    expect(coordinator.isPluginBusy("media-mcp")).toBe(false);
    await coordinator.closeForPlugin("media-mcp");
    finishReplacement();
    const [respawned, reopened] = (await Promise.all(waiting)) as {
      kind: string;
      data?: { agentId: string; status: string };
    }[];
    expect(respawned!.data?.status).toBe("completed");
    // Replacing a plugin closes its idle subagents, so the old one says to start another.
    expect(reopened!.kind).toBe("denied");

    // A session that closes meanwhile starts nothing.
    const finishAnother = pool.beginReplacement("media-mcp")!;
    const abandoned = bindingA.invoke(
      "spawn_agent",
      { task_name: "Too late", message: "Under 3 hours", plugins: ["media-mcp"] },
      { toolCallId: "t3d" },
    );
    const before = ledger.subagents.listForSession(sessionA).length;
    await coordinator.closeForSession(sessionA);
    finishAnother();
    expect(((await abandoned) as { kind: string }).kind).toBe("denied");
    expect(ledger.subagents.listForSession(sessionA).length).toBe(before);
  } finally {
    await coordinator.close();
    await pool.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PluginApprovals bubbles require_approval calls to native ActionApproval card and resolves on owner response", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-plugin-approvals-"));
  const ledger = new Ledger(join(dir, "ledger.sqlite"));
  const sessionId = "session-appr-1";
  ledger.startSessionConnection(sessionId, "openai", "desktop");
  const approvals = new PluginApprovals(ledger);
  const scope = {
    sessionId,
    connectionEpoch: 1,
    ownerId: "desktop",
    taskId: "task-1",
    dispatchId: "cmd-1",
    threadGeneration: 1,
    contextEpoch: 1,
  };
  let refreshes = 0;

  try {
    const authorize = approvals.bind(
      scope,
      () => true,
      () => "ready",
      () => {
        refreshes += 1;
      },
    );

    // Allowed calls resolve immediately with zero approval cards
    expect(
      await authorize({
        plugin: "sky-bifrost-mcp",
        server: "sky-bifrost",
        tool: {
          name: "now_playing",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true },
        },
        arguments: {},
        permissionTier: "allow_low_risk",
        decision: "allow",
      }),
    ).toBe(true);
    expect(refreshes).toBe(0);

    // Destructive call bubbles a daemon:plugin:* pending card
    const pendingDecision = authorize({
      plugin: "tidal-connector",
      server: "tidal",
      tool: {
        name: "delete_playlist",
        inputSchema: { type: "object" },
        annotations: { destructiveHint: true },
      },
      arguments: { id: "pl-9" },
      permissionTier: "allow_low_risk",
      decision: "require_approval",
    });

    const card = approvals.currentCard(scope);
    expect(card).toBeDefined();
    expect(card?.tool).toBe("plugin_mcp_call");
    expect(card?.args.mcpTool).toBe("delete_playlist");
    expect(card?.args.destructive).toBe(true);
    expect(refreshes).toBe(1);

    // Owner approves the exact card
    const receipt = approvals.respond(
      {
        protocolVersion: 1,
        eventId: "ev-approve-1",
        commandId: "cmd-approve-1",
        type: "ApprovalRespond",
        sessionId,
        provider: "openai",
        connectionEpoch: 1,
        taskId: "task-1",
        source: "desktop",
        ingestionPolicy: "exclude",
        createdAt: new Date().toISOString(),
        payload: { approvalId: card!.approvalId, decision: "approve" },
      },
      scope,
      false,
    );
    expect(receipt.outcome.status).toBe("succeeded");
    expect(await pendingDecision).toBe(true);
    expect(approvals.currentCard(scope)).toBeUndefined();

    // Unannotated non-read-only tool is treated as destructive per MCP default semantics.
    const unannotatedCall = authorize({
      plugin: "media-mcp",
      server: "media",
      tool: {
        name: "add_transfer",
        inputSchema: { type: "object" },
      },
      arguments: { url: "magnet:?xt=urn:btih:123" },
      permissionTier: "allow_low_risk",
      decision: "require_approval",
    });
    expect(approvals.currentCard(scope)?.args.destructive).toBe(true);
    approvals.respond(
      {
        protocolVersion: 1,
        eventId: "ev-deny-unannotated",
        commandId: "cmd-deny-unannotated",
        type: "ApprovalRespond",
        sessionId,
        provider: "openai",
        connectionEpoch: 1,
        taskId: "task-1",
        source: "desktop",
        ingestionPolicy: "exclude",
        createdAt: new Date().toISOString(),
        payload: { approvalId: approvals.currentCard(scope)!.approvalId, decision: "deny" },
      },
      scope,
      false,
    );
    expect(await unannotatedCall).toBe(false);

    // Even decision="allow" must be denied once the parent dispatch is no longer current.
    let active = false;
    const staleAuthorize = approvals.bind(
      scope,
      () => active,
      () => "ready",
      () => {},
    );
    expect(
      await staleAuthorize({
        plugin: "sky-bifrost-mcp",
        server: "sky-bifrost",
        tool: {
          name: "now_playing",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true },
        },
        arguments: {},
        permissionTier: "allow_low_risk",
        decision: "allow",
      }),
    ).toBe(false);

    // Subagent AbortSignal clears the approval card immediately. What a reader cannot see is written out.
    const abortCtrl = new AbortController();
    const abortedCall = authorize({
      plugin: "tidal-connector\u200B",
      server: "tidal",
      tool: {
        name: "delete_playlist",
        inputSchema: { type: "object" },
        annotations: { destructiveHint: true },
      },
      arguments: { note: "bad\u0000text\u202E" },
      permissionTier: "allow_low_risk",
      decision: "require_approval",
      signal: abortCtrl.signal,
    });
    expect(approvals.currentCard(scope)?.args).toMatchObject({
      plugin: "tidal-connector\\u200b",
      summary: '{"note":"bad\\u0000text\\u202e"}',
    });
    abortCtrl.abort();
    expect(await abortedCall).toBe(false);
    expect(approvals.currentCard(scope)).toBeUndefined();

    // An argument that is hidden is named as hidden. An uploaded file is only counted.
    const upload = new AbortController();
    const uploading = authorize({
      plugin: "tracker",
      server: "tracker",
      tool: { name: "attach", inputSchema: { type: "object" } },
      arguments: {
        ticket: "OPS-12",
        file: "QUJD".repeat(600),
        url: "https://a.example/?code=made",
      },
      permissionTier: "ask",
      decision: "require_approval",
      signal: upload.signal,
    });
    expect(approvals.currentCard(scope)?.args.summary?.split("\n")).toEqual([
      '{"ticket":"[redacted]","file":"[omitted data, 2400 characters]","url":"https://a.example/?code=[redacted]"}',
      "ticket: hidden, because its name looks like that of a password or sign-in code",
      "url: partly hidden, because that part looks like a password or sign-in code",
    ]);
    upload.abort();
    await uploading;
  } finally {
    approvals.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ControlService binds plugin subagent tools on read-only voice turns while keeping Analysis Mode replay read-only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-service-subagents-"));
  const ledger = new Ledger(join(dir, "ledger.sqlite"));
  ledger.operatorDriver = "brain";
  const pool = new PortableMcpPool({
    grants: new PortableMcpGrants(ledger.database),
    stateStore: ledger.plugins,
    stateDirectory: join(dir, "plugin-state"),
  });
  const coordinator = new BrainSubagentCoordinator({
    brain: makeFakeBrainFactory(async () => "ok"),
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool,
    stateDirectory: join(dir, "plugin-state"),
    resolveModel: () => ({ instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] }),
  });
  let activeScope: DaemonToolScope | undefined;
  const service = createControlService({
    ledger,
    authenticate: () => ({ kind: "admin" }),
    prepareSession: async () => ({ commit() {}, rollback() {} }),
    activeToolDispatches: () => (activeScope ? [activeScope] : []),
    brainSubagents: coordinator,
  });
  const sessionId = "voice-plugin-session";
  const socket = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
    headers: { "x-client-id": "desktop-test" },
  } as unknown as string[]);
  const frames: Array<{ type: string; connectionEpoch?: number }> = [];
  socket.addEventListener("message", ({ data }) => frames.push(JSON.parse(String(data))));
  socket.addEventListener("open", () =>
    socket.send(
      JSON.stringify({
        type: "start",
        sessionId,
        provider: "openai",
        owner: "desktop",
        actionApprovalCards: 1,
        pluginApprovalCards: 1,
      }),
    ),
  );

  try {
    const epoch = await until(
      () => frames.find((frame) => frame.type === "session")?.connectionEpoch,
      "the session",
    );
    const generation = ledger.operatorGeneration(sessionId)!;
    activeScope = {
      sessionId,
      connectionEpoch: epoch,
      ownerId: "desktop-test",
      taskId: "task-voice-1",
      dispatchId: "dispatch-voice-1",
      threadGeneration: generation.threadGeneration,
      contextEpoch: generation.contextEpoch,
    };

    // Generic read-only turns (e.g., wakes or attachment-downgraded turns) do NOT get subagents.
    const genericReadOnly = service.bindOperatorTools(
      activeScope,
      "read-only",
      Promise.resolve(true),
      () => true,
    );
    expect(genericReadOnly).toBeDefined();
    const genericNames = genericReadOnly!.tools.map((t) => t.name);
    expect(genericNames).not.toContain("list_plugins");
    expect(genericNames).not.toContain("spawn_agent");
    expect(genericNames).not.toContain("send_input");

    // Live voice delegations opt in via allowVoicePlugins=true and expose list_plugins + spawn_agent.
    const voiceTools = service.bindOperatorTools(
      activeScope,
      "read-only",
      Promise.resolve(true),
      () => true,
      undefined,
      undefined,
      false,
      true,
    );
    expect(voiceTools).toBeDefined();
    const voiceNames = voiceTools!.tools.map((t) => t.name);
    expect(voiceNames).toContain("list_plugins");
    expect(voiceNames).toContain("spawn_agent");
    expect(voiceNames).toContain("send_input");
    const listing = (await voiceTools!.invoke("list_plugins", {}, { toolCallId: "list" })) as {
      data: { showingAMessageToTheOwner: string };
    };
    // The one thing to know before a worker is briefed. spawn_agent says the rest.
    expect(listing.data.showingAMessageToTheOwner).toContain("Only the worker's send call");
    const [spawn, sendInput] = ["spawn_agent", "send_input"].map(
      (name) => voiceTools!.tools.find((tool) => tool.name === name)!.description,
    );
    expect(spawn).toContain("Only the send call can open the message card");
    expect(spawn).toContain("Each request covers one send");
    expect(spawn).toContain("ask again knowing that");
    expect(spawn).not.toContain("a fresh approval card");
    // Said once, and the other tool points to it.
    expect(sendInput).toContain("What spawn_agent says of drafts");

    // Analysis Mode replay keeps strictly read-only inspection tools.
    const replayTools = service.bindOperatorTools(
      activeScope,
      "read-only",
      Promise.resolve(true),
      () => true,
      undefined,
      undefined,
      true,
    );
    const replayNames = replayTools!.tools.map((t) => t.name);
    expect(replayNames).toContain("list_plugins");
    expect(replayNames).toContain("list_agents");
    expect(replayNames).toContain("read_agent");
    expect(replayNames).not.toContain("spawn_agent");
    expect(replayNames).not.toContain("send_input");
    expect(replayNames).not.toContain("close_agent");
  } finally {
    socket.close();
    await service.close();
    await coordinator.close();
    await pool.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Each fixture reply shows what the subagent remembered: its codemode store and turn number.
const restartFixtureReply = async (
  _id: string,
  prompt: string,
  turn: number,
  tools?: OperatorDispatchContext["tools"],
) => {
  if (prompt === "slow") await Bun.sleep(50);
  if (!tools) return `turn ${turn}: ${prompt}`;
  const result = (await tools.invoke(
    "codemode",
    {
      code: `const before = load("cursor") ?? "none"; store("cursor", ${JSON.stringify(prompt)}); return before;`,
    },
    { toolCallId: crypto.randomUUID() },
  )) as { data: { value: string } };
  return `turn ${turn}: ${prompt} (cursor was ${result.data.value})`;
};

test("idle, completed and interrupted subagents survive a daemon restart and resume on send_input", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-subagent-restart-"));
  const pluginsRoot = join(dir, "plugins");
  const stateDir = join(dir, "plugin-state");
  const path = join(dir, "ledger.sqlite");
  const sessionId = "session-restart";
  for (const name of ["notes-plugin", "spare-plugin"]) {
    const pluginDir = join(pluginsRoot, name);
    mkdirSync(join(pluginDir, "skills/guide"), { recursive: true });
    writeFileSync(
      join(pluginDir, "plugin.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name,
        description: `${name} fixture`,
      }),
    );
    writeFileSync(
      join(pluginDir, "skills/guide/SKILL.md"),
      `---\nname: guide\ndescription: ${name} guide.\n---\nFollow the ${name} guide.\n`,
    );
  }

  const model: OperatorModelSelection = {
    instanceId: "openai-codex",
    model: "gpt-6.1-terra",
    options: [],
  };
  const start = (ledger: Ledger, brain: SubagentBrainFactory) => {
    const pool = new PortableMcpPool({
      grants: new PortableMcpGrants(ledger.database),
      stateStore: ledger.plugins,
      stateDirectory: stateDir,
      roots: [pluginsRoot],
    });
    const coordinator = new BrainSubagentCoordinator({
      brain,
      store: ledger.subagents,
      stateStore: ledger.plugins,
      pool,
      stateDirectory: stateDir,
      pluginsRoots: [pluginsRoot],
      resolveModel: () => model,
    });
    const binding = coordinator.bind({ sessionId, threadGeneration: 1, isCurrent: () => true });
    let calls = 0;
    const call = (name: string, args: Record<string, unknown>) =>
      binding.invoke(name, args, { toolCallId: `call-${++calls}` }) as Promise<{
        kind: string;
        reason?: string;
        data?: { agentId: string; status: string; summary: string; loadedSkills: string[] };
      }>;
    return { coordinator, pool, call };
  };

  const firstLedger = new Ledger(path);
  firstLedger.startSessionConnection(sessionId, "openai", "desktop");
  for (const plugin of ["notes-plugin", "spare-plugin"])
    firstLedger.plugins.upsertInstallation({ plugin, enabled: true });
  const firstBrain = makeFakeBrainFactory(restartFixtureReply);
  const first = start(firstLedger, firstBrain);
  let second: ReturnType<typeof start> | undefined;
  let secondLedger: Ledger | undefined;
  try {
    const spawn = async (task: string, plugins?: string[]) => {
      const spawned = await first.call("spawn_agent", {
        task_name: task,
        message: `${task} start`,
        ...(plugins && { plugins }),
      });
      expect(spawned.data?.status).toBe("completed");
      return spawned.data!.agentId;
    };
    const completed = await spawn("Plugin worker", ["notes-plugin"]);
    const idle = await spawn("Idle helper");
    const interrupted = await spawn("Crashed helper");
    const closed = await spawn("Closed helper");
    const disabled = await spawn("Spare worker", ["spare-plugin"]);
    expect(firstLedger.subagents.getScratchpad(completed)).toEqual({
      cursor: "Plugin worker start",
    });
    expect(await first.call("close_agent", { target: closed })).toMatchObject({
      data: { status: "closed" },
    });
    // What a stopped daemon leaves behind: one subagent idle, one mid-turn.
    firstLedger.subagents.updateStatus(idle, "idle");
    firstLedger.subagents.updateStatus(interrupted, "running");

    // Restart: a new ledger connection, the startup sweep, and a fresh coordinator and brain.
    secondLedger = new Ledger(path);
    expect(secondLedger.subagents.abandonUnsettled()).toBe(1);
    secondLedger.plugins.upsertInstallation({ plugin: "spare-plugin", enabled: false });
    expect(secondLedger.subagents.get(interrupted)?.status).toBe("interrupted");
    expect(secondLedger.subagents.get(idle)?.status).toBe("idle");
    const secondBrain = makeFakeBrainFactory(restartFixtureReply);
    second = start(secondLedger, secondBrain);

    // A plugin worker comes back with its transcript, loaded skills and codemode store.
    const resumed = await second.call("send_input", { target: completed, message: "next page" });
    expect(resumed).toMatchObject({
      kind: "untrusted",
      data: {
        status: "completed",
        summary: "turn 1: next page (cursor was Plugin worker start)",
        loadedSkills: ["notes-plugin/guide"],
      },
    });
    expect(secondBrain.restored.get(completed)).toBe(2);
    expect(secondLedger.subagents.getScratchpad(completed)).toEqual({ cursor: "next page" });
    const events = secondLedger.subagents.listEvents(completed).map((e) => e.eventType);
    expect(events.filter((type) => type === "skill_loaded")).toHaveLength(1);
    expect(events).toContain("rehydrated");

    // Concurrent calls to one cold subagent open its thread once.
    const racing = await Promise.all([
      second.call("send_input", { target: interrupted, message: "slow" }),
      second.call("send_input", { target: interrupted, message: "resume", wait: false }),
    ]);
    expect(racing[0]).toMatchObject({ data: { status: "completed", summary: "turn 1: slow" } });
    expect(racing[1]).toMatchObject({ kind: "denied", reason: expect.stringContaining("running") });
    expect(secondBrain.created.filter((id) => id === interrupted)).toHaveLength(1);

    expect(await second.call("send_input", { target: idle, message: "wake" })).toMatchObject({
      data: { status: "completed", summary: "turn 1: wake" },
    });

    // A closed subagent stays closed, and a resumed plugin worker needs its plugin enabled.
    expect(await second.call("send_input", { target: closed, message: "again" })).toMatchObject({
      kind: "denied",
      reason: expect.stringContaining("is closed and cannot be resumed"),
    });
    expect(await second.call("send_input", { target: disabled, message: "again" })).toMatchObject({
      kind: "denied",
      reason: expect.stringContaining('plugin "spare-plugin" is disabled'),
    });
    expect(secondBrain.created).not.toContain(closed);
    expect(secondBrain.created).not.toContain(disabled);

    // No command ID repeats across daemons, so the restored thread never skips a new prompt.
    const allCommandIds = [...firstBrain.commandIds, ...secondBrain.commandIds];
    expect(new Set(allCommandIds).size).toBe(allCommandIds.length);
    expect(secondBrain.replayed).toEqual([]);
  } finally {
    await second?.coordinator.close();
    await second?.pool.close();
    await first.coordinator.close();
    await first.pool.close();
    secondLedger?.close();
    firstLedger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plugin subagent applies single-skill and mid-turn load_plugin_skill model/effort overrides and restores defaults on turn end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-subagent-skill-override-"));
  const pluginsRoot = join(dir, "plugins");
  const stateDir = join(dir, "state");
  const ledger = new Ledger(join(dir, "ledger.sqlite"));
  const singleDir = join(pluginsRoot, "fast-single");
  const multiDir = join(pluginsRoot, "multi-skill");
  mkdirSync(join(singleDir, "skills/quick"), { recursive: true });
  mkdirSync(join(multiDir, "skills/light"), { recursive: true });
  mkdirSync(join(multiDir, "skills/deep"), { recursive: true });
  writeFileSync(
    join(singleDir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "fast-single",
      description: "Single skill with model/effort override",
    }),
  );
  writeFileSync(
    join(singleDir, "skills/quick/SKILL.md"),
    "---\nname: quick\ndescription: Quick lookup.\nmodel: gpt-6.2-sol\neffort: low\n---\nAnswer briskly.\n",
  );
  writeFileSync(
    join(multiDir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "multi-skill",
      description: "Multi skill plugin",
    }),
  );
  writeFileSync(
    join(multiDir, "skills/light/SKILL.md"),
    "---\nname: light\ndescription: Light triage.\nmodel: nonexistent-model-xyz\neffort: off\n---\nLight step.\n",
  );
  writeFileSync(
    join(multiDir, "skills/deep/SKILL.md"),
    "---\nname: deep\ndescription: Deep reasoning.\nmodel: gpt-6.3-astra\neffort: max\n---\nThink deeply.\n",
  );

  const provider = reviewProvider([
    // Single-skill turn 1 (auto-loaded quick: gpt-6.2-sol + low)
    { text: "Quick answer." },
    // Single-skill turn 2 (restored to subagent default: gpt-6.1-terra + medium)
    { text: "Default follow-up." },
    // Multi-skill turn 1 step 1 (default) -> calls load_plugin_skill(multi-skill, deep)
    { calls: [{ name: "load_plugin_skill", args: { plugin: "multi-skill", skill: "deep" } }] },
    // Multi-skill turn 1 step 2 (active deep: gpt-6.3-astra + xhigh)
    { text: "Deep answer." },
    // Multi-skill turn 2 (restored to default: gpt-6.1-terra + medium)
    { text: "Restored default." },
    // Multi-skill turn 3 step 1 (default) -> calls load_plugin_skill(multi-skill, light) with unknown model + off effort
    { calls: [{ name: "load_plugin_skill", args: { plugin: "multi-skill", skill: "light" } }] },
    // Multi-skill turn 3 step 2 (unknown model ignored -> keeps gpt-6.1-terra, applies off -> none effort)
    { text: "Light answer." },
  ]);

  const manager = new OwnersManager({
    credentialsFile: await fixtureCredentials(),
    systemPrompt: "Main test brain.",
    baseUrl: provider.baseUrl.replace(/\/codex$/, ""),
  });
  const pool = new PortableMcpPool({
    grants: new PortableMcpGrants(ledger.database),
    stateStore: ledger.plugins,
    stateDirectory: stateDir,
  });
  const coordinator = new BrainSubagentCoordinator({
    brain: manager,
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool,
    stateDirectory: stateDir,
    pluginsRoots: [pluginsRoot],
    resolveModel: () => ({
      instanceId: BRAIN_PROVIDER,
      model: "gpt-6.1-terra",
      options: [{ id: "reasoningEffort", value: "medium" }],
    }),
  });

  const sessionId = "session-skill-override";
  ledger.startSessionConnection(sessionId, "openai", "desktop");
  ledger.plugins.upsertInstallation({ plugin: "fast-single", enabled: true });
  ledger.plugins.upsertInstallation({ plugin: "multi-skill", enabled: true });
  const tools = coordinator.bind({ sessionId, threadGeneration: 1, isCurrent: () => true });
  const call = (name: string, args: unknown) =>
    tools.invoke(name, args, { toolCallId: `${name}-${crypto.randomUUID()}` }) as Promise<{
      kind: string;
      data?: { agentId: string; status: string };
    }>;

  try {
    const singleSpawn = await call("spawn_agent", {
      task_name: "Quick worker",
      plugins: ["fast-single"],
      message: "Do quick check",
    });
    expect(singleSpawn.kind).toBe("untrusted");
    const singleId = singleSpawn.data!.agentId;
    await call("send_input", { target: singleId, message: "Follow up without skill reload" });

    const multiSpawn = await call("spawn_agent", {
      task_name: "Multi worker",
      plugins: ["multi-skill"],
      message: "Run deep analysis",
    });
    expect(multiSpawn.kind).toBe("untrusted");
    const multiId = multiSpawn.data!.agentId;
    await call("send_input", { target: multiId, message: "Normal follow-up" });
    await call("send_input", { target: multiId, message: "Run light triage" });

    const observed = provider.requests.map((req) => ({
      model: req.model,
      effort: effectiveRequestEffort(req as Record<string, unknown>),
    }));
    expect(observed).toEqual([
      { model: "gpt-6.2-sol", effort: "low" },
      { model: "gpt-6.1-terra", effort: "medium" },
      { model: "gpt-6.1-terra", effort: "medium" },
      { model: "gpt-6.3-astra", effort: "xhigh" },
      { model: "gpt-6.1-terra", effort: "medium" },
      { model: "gpt-6.1-terra", effort: "medium" },
      { model: "gpt-6.1-terra", effort: "none" },
    ]);
  } finally {
    await coordinator.close();
    await pool.close();
    await manager.close();
    await provider.stop();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("skill override respects model thinkingLevelMap when effort: off is unsupported on target model", async () => {
  const provider = reviewProvider([
    // Turn 1: gpt-6.2-sol does not support effort: off (thinkingLevelMap.off === null), so keep thread's medium
    { text: "Sol turn 1." },
    // Turn 2: thread default is off on gpt-6.1-terra, skill overrides model only to gpt-6.2-sol -> clamp inherited off to supported effort
    { text: "Sol turn 2." },
  ]);
  const manager = new OwnersManager({
    credentialsFile: await fixtureCredentials(),
    systemPrompt: "Test brain.",
    baseUrl: provider.baseUrl.replace(/\/codex$/, ""),
  });
  const controller = new AbortController();
  try {
    const mediumOp = await manager.create(
      "voice-sol-off",
      1,
      {
        instanceId: BRAIN_PROVIDER,
        model: "gpt-6.1-terra",
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
      "full-access",
    );
    const mediumEvents = (await mediumOp.events(controller.signal))[Symbol.asyncIterator]();
    await mediumOp.dispatch(
      { kind: "prompt", text: "Check sol with off", commandId: "sol-1" },
      { skillOverride: { model: "gpt-6.2-sol", effort: "off" } },
    );
    for (;;) {
      const next = await mediumEvents.next();
      if (next.done || ["completed", "failed", "cancelled"].includes(next.value.kind)) break;
    }

    const offOp = await manager.create(
      "voice-terra-off",
      1,
      {
        instanceId: BRAIN_PROVIDER,
        model: "gpt-6.1-terra",
        options: [{ id: "reasoningEffort", value: "off" }],
      },
      "full-access",
    );
    const offEvents = (await offOp.events(controller.signal))[Symbol.asyncIterator]();
    await offOp.dispatch(
      { kind: "prompt", text: "Check sol from off default", commandId: "sol-2" },
      { skillOverride: { model: "gpt-6.2-sol" } },
    );
    for (;;) {
      const next = await offEvents.next();
      if (next.done || ["completed", "failed", "cancelled"].includes(next.value.kind)) break;
    }

    const observed = provider.requests.map((req) => ({
      model: req.model,
      effort: effectiveRequestEffort(req as Record<string, unknown>),
    }));
    expect(observed).toEqual([
      { model: "gpt-6.2-sol", effort: "medium" },
      { model: "gpt-6.2-sol", effort: "medium" },
    ]);
  } finally {
    controller.abort();
    await manager.close();
    await provider.stop();
  }
});

test("skill override restores defaults after failed turn and evaluates compaction against the overridden model window", async () => {
  let turnIndex = 0;
  const provider = reviewProvider(() => {
    turnIndex += 1;
    // Turn 1: HTTP 400 failure on overridden gpt-6.3-astra
    if (turnIndex === 1) return undefined;
    // Turn 2: next turn must be back on default gpt-6.1-terra + medium (reports 260k usage — below terra's 400k threshold)
    if (turnIndex === 2) {
      return {
        text: "Recovered at default.",
        usage: { input_tokens: 260_000, output_tokens: 500, total_tokens: 260_500 },
      };
    }
    // Turn 3: still on terra (400k threshold), so 260k usage must NOT trigger compaction
    if (turnIndex === 3) {
      return {
        text: "Still under terra threshold.",
        usage: { input_tokens: 265_000, output_tokens: 500, total_tokens: 265_500 },
      };
    }
    // Turn 4: overridden to astra (272k window -> ~217k threshold) -> triggers compaction before sending
    return { text: "Compacted for astra." };
  });
  const compactions: number[] = [];
  const manager = new OwnersManager({
    credentialsFile: await fixtureCredentials(),
    systemPrompt: "Test brain.",
    baseUrl: provider.baseUrl.replace(/\/codex$/, ""),
    compaction: {
      enabled: true,
      keepRecentTokens: 20,
      summarize: async ({ messages }) => {
        compactions.push(messages.length);
        return "Summary of earlier turns.";
      },
    },
  });
  const controller = new AbortController();
  try {
    const op = await manager.create(
      "voice-recover-compact",
      1,
      {
        instanceId: BRAIN_PROVIDER,
        model: "gpt-6.1-terra",
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
      "full-access",
    );
    const iter = (await op.events(controller.signal))[Symbol.asyncIterator]();
    const run = async (
      text: string,
      commandId: string,
      context?: OperatorDispatchContext,
    ): Promise<string> => {
      const res = await op.dispatch({ kind: "prompt", text, commandId }, context);
      expect(res.kind).toBe("accepted");
      for (;;) {
        const next = await iter.next();
        if (next.done) throw new Error("stream ended early");
        if (["completed", "failed", "cancelled"].includes(next.value.kind)) {
          return next.value.kind;
        }
      }
    };

    const failedOutcome = await run("Fail on astra", "c-fail", {
      skillOverride: { model: "gpt-6.3-astra", effort: "xhigh" },
    });
    expect(failedOutcome).toBe("failed");

    // Turns 2 & 3 on default gpt-6.1-terra (500k window / 400k threshold): 260k-265k usage stays
    // below terra's threshold, so neither turn compacts.
    expect(await run("First large turn on terra", "c-default-1")).toBe("completed");
    expect(await run("Second turn on terra", "c-default-2")).toBe("completed");
    expect(compactions).toHaveLength(0);

    // Turn 4 overrides model to gpt-6.3-astra (272k contextWindow -> compactAtTokens ~217k):
    // prepareRequest must evaluate thresholds against astra and compact BEFORE sending.
    expect(
      await run("Now audit on astra", "c-compact", {
        skillOverride: { model: "gpt-6.3-astra", effort: "high" },
      }),
    ).toBe("completed");
    expect(compactions.length).toBeGreaterThanOrEqual(1);

    const observed = provider.requests.map((req) => ({
      model: req.model,
      effort: effectiveRequestEffort(req as Record<string, unknown>),
    }));
    expect(observed).toEqual([
      { model: "gpt-6.3-astra", effort: "xhigh" },
      { model: "gpt-6.1-terra", effort: "medium" },
      { model: "gpt-6.1-terra", effort: "medium" },
      { model: "gpt-6.3-astra", effort: "high" },
    ]);
  } finally {
    controller.abort();
    await manager.close();
    await provider.stop();
  }
});

test("spawn_agent skills[] preloads matching multi-skill plugin skills on turn 0 and rejects invalid hints", async () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-subagents-skills-"));
  const pluginsRoot = join(root, "plugins");
  const stateDir = join(root, "plugin-state");
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  const sessionId = "session-skills-1";
  ledger.startSessionConnection(sessionId, "openai", "desktop");

  // Two multi-skill plugins sharing one overlapping skill name ("shared") and unique skills.
  for (const [pluginName, skills] of [
    ["devspace", ["t3-orchestration", "shared"]],
    ["other-plugin", ["other-skill", "shared"]],
  ] as const) {
    const dir = join(pluginsRoot, pluginName);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "plugin.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: pluginName,
        description: `Plugin ${pluginName}`,
      }),
    );
    for (const skill of skills) {
      mkdirSync(join(dir, `skills/${skill}`), { recursive: true });
      writeFileSync(
        join(dir, `skills/${skill}/SKILL.md`),
        `---\nname: ${skill}\ndescription: Guide for ${pluginName}/${skill}\n---\nBODY:${pluginName}/${skill}\n`,
      );
    }
    ledger.plugins.upsertInstallation({ plugin: pluginName, enabled: true });
  }

  const capturedPrompts = new Map<string, string>();
  const baseFakeBrain = makeFakeBrainFactory((_agentId, prompt) => `handled: ${prompt}`);
  const fakeBrain: SubagentBrainFactory = {
    async createSubagent(agentId, model, systemPrompt, options) {
      capturedPrompts.set(agentId, systemPrompt);
      return baseFakeBrain.createSubagent(agentId, model, systemPrompt, options);
    },
    discard: (op) => baseFakeBrain.discard(op),
  };

  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory: stateDir,
    roots: [pluginsRoot],
  });
  const coordinator = new BrainSubagentCoordinator({
    brain: fakeBrain,
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool,
    stateDirectory: stateDir,
    pluginsRoots: [pluginsRoot],
    resolveModel: () => ({ instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] }),
  });

  try {
    const binding = coordinator.bind({
      sessionId,
      threadGeneration: 1,
      isCurrent: () => true,
    });

    // Rejects skills on general subagents.
    const generalDenied = (await binding.invoke(
      "spawn_agent",
      {
        task_name: "General with skill",
        message: "hi",
        agent_type: "general",
        skills: ["t3-orchestration"],
      },
      { toolCallId: "s-1" },
    )) as { kind: string; reason: string };
    expect(generalDenied.kind).toBe("denied");
    expect(generalDenied.reason).toContain('agent_type="plugin"');

    // Rejects unknown skill and lists available skills.
    const unknownDenied = (await binding.invoke(
      "spawn_agent",
      {
        task_name: "Bad skill",
        message: "hi",
        plugins: ["devspace"],
        skills: ["nonexistent"],
      },
      { toolCallId: "s-2" },
    )) as { kind: string; reason: string };
    expect(unknownDenied.kind).toBe("denied");
    expect(unknownDenied.reason).toContain("devspace/t3-orchestration");

    // Rejects ambiguous bare skill across multiple scoped plugins.
    const ambiguousDenied = (await binding.invoke(
      "spawn_agent",
      {
        task_name: "Ambiguous",
        message: "hi",
        plugins: ["devspace", "other-plugin"],
        skills: ["shared"],
      },
      { toolCallId: "s-3" },
    )) as { kind: string; reason: string };
    expect(ambiguousDenied.kind).toBe("denied");
    expect(ambiguousDenied.reason).toContain('specify "plugin/shared"');

    // Accepts bare unique skill name AND qualified plugin/skill hint, preloading on turn 0.
    const spawned = (await binding.invoke(
      "spawn_agent",
      {
        task_name: "Check T3 threads",
        message: "List active threads",
        plugins: ["devspace", "other-plugin"],
        skills: ["t3-orchestration", "other-plugin/shared"],
      },
      { toolCallId: "s-4" },
    )) as {
      kind: string;
      data: { agentId: string; status: string; loadedSkills: string[] };
    };
    expect(spawned.kind).toBe("untrusted");
    expect(spawned.data.status).toBe("completed");
    expect(spawned.data.loadedSkills).toEqual(["devspace/t3-orchestration", "other-plugin/shared"]);

    const sysPrompt = capturedPrompts.get(spawned.data.agentId) ?? "";
    expect(sysPrompt).toContain("BODY:devspace/t3-orchestration");
    expect(sysPrompt).toContain("BODY:other-plugin/shared");
    expect(sysPrompt).not.toContain("BODY:devspace/shared");

    const spawnEvent = ledger.subagents
      .listEvents(spawned.data.agentId)
      .find((e) => e.eventType === "spawn");
    expect(spawnEvent?.detail.preloadSkills).toEqual([
      "devspace/t3-orchestration",
      "other-plugin/shared",
    ]);

    expect(pluginDiscoveryPrompt(true)).toContain("coding threads/projects");
    expect(pluginDiscoveryPrompt(true)).toContain("skills: [...]");
    expect(pluginDiscoveryPrompt(true)).toContain("ambient intelligence");
  } finally {
    await coordinator.close();
    await pool.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a helper is hidden from other sessions once any task that used it is kept out of memory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-subagent-tasks-"));
  const ledger = new Ledger(":memory:");
  startSession(ledger, "monday");
  startSession(ledger, "friday");
  const pool = new PortableMcpPool({
    grants: new PortableMcpGrants(ledger.database),
    stateStore: ledger.plugins,
    stateDirectory: dir,
    roots: [],
  });
  const coordinator = new BrainSubagentCoordinator({
    brain: makeFakeBrainFactory((_id, prompt) => `handled: ${prompt}`),
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool,
    stateDirectory: dir,
    pluginsRoots: [],
    resolveModel: () => ({ instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] }),
  });
  try {
    const during = (taskId: string) => {
      append(ledger, "monday", { type: "TaskAccepted", payload: { title: taskId }, taskId });
      return coordinator.bind({
        sessionId: "monday",
        threadGeneration: 1,
        taskId,
        isCurrent: () => true,
      });
    };
    const spawn = async (taskId: string, name: string) => {
      const { data } = (await during(taskId).invoke(
        "spawn_agent",
        { task_name: name, message: name },
        { toolCallId: name },
      )) as { data: { agentId: string } };
      return data.agentId;
    };
    const kept = await spawn("first", "Compare suits");
    const reused = await spawn("second", "Compare gloves");
    const fresh = await spawn("private", "Read the diary");
    await during("private-too").invoke(
      "send_input",
      { target: reused, message: "Now the diary" },
      { toolCallId: "reuse" },
    );
    refreshScopedPointers(ledger, "monday");
    const lent = () =>
      ledger.contextPointers
        .listPointers("friday")
        .map((pointer) => pointer.refId)
        .toSorted();
    expect(lent()).toEqual([kept, reused, fresh].toSorted());

    excludeTask(ledger, "monday", "private");
    expect(lent()).toEqual([kept, reused].toSorted());
    excludeTask(ledger, "monday", "private-too");
    expect(lent()).toEqual([kept]);
  } finally {
    await coordinator.close();
    await pool.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("what a helper found reaches the Brain and its pointer with what the helper read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-subagent-sources-"));
  const ledger = new Ledger(":memory:");
  startSession(ledger, "monday");
  const pool = new PortableMcpPool({
    grants: new PortableMcpGrants(ledger.database),
    stateStore: ledger.plugins,
    stateDirectory: dir,
    roots: [],
  });
  const reads = (agentId: string, source: string, details?: object) =>
    ledger.subagents.transcripts.commit(`subagent:${agentId}`, {
      kind: "message",
      payload: JSON.stringify({
        message: {
          role: "toolResult",
          content: [
            { type: "text", text: `<untrusted_data_${"a".repeat(32)} source="${source}">"Found"` },
          ],
          ...details,
        },
      }),
    });
  const club = { kind: "whatsapp", ref: "whatsapp-mcp" } as const;
  const coordinator = new BrainSubagentCoordinator({
    brain: makeFakeBrainFactory((agentId, prompt) => {
      if (prompt === "club") reads(agentId, "portable-mcp", { details: { sourceLabels: [club] } });
      if (prompt === "script") reads(agentId, "node-repl");
      if (prompt === "screen") reads(agentId, "sky-cua");
      return "They meet on Tuesday";
    }),
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool,
    stateDirectory: dir,
    pluginsRoots: [],
    resolveModel: () => ({ instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] }),
  });
  try {
    append(ledger, "monday", { type: "TaskAccepted", payload: { title: "Ask" }, taskId: "ask" });
    recordSources(ledger.database, "monday", "ask", [{ kind: "calendar" }]);
    const tools = coordinator.bind({
      sessionId: "monday",
      threadGeneration: 1,
      taskId: "ask",
      isCurrent: () => true,
    });
    const invoke = (name: string, args: object) => tools.invoke(name, args, { toolCallId: name });
    const spawn = async (message: string) =>
      (await invoke("spawn_agent", { task_name: message, message })) as {
        data: { agentId: string };
      };
    const pointerOf = (agentId: string) => {
      refreshScopedPointers(ledger, "monday");
      return ledger.contextPointers.getByRef("monday", "subagent", agentId);
    };

    const plain = await spawn("sums");
    expect(plain).toMatchObject({ sourceLabels: [] });
    expect(pointerOf(plain.data.agentId)?.sources).toEqual([{ kind: "calendar" }]);

    const asked = await spawn("club");
    expect(asked).toMatchObject({ sourceLabels: [club] });
    expect(pointerOf(asked.data.agentId)?.sources).toEqual([{ kind: "calendar" }, club]);
    expect(await invoke("list_agents", {})).toMatchObject({ sourceLabels: [club] });

    // What a script printed keeps its label and leaves the memory of this conversation on.
    expect(await spawn("script")).toMatchObject({ sourceLabels: [{ kind: "script" }] });

    const saw = await spawn("screen");
    expect(saw).toMatchObject({ sourceLabels: "kept-out" });
    expect(pointerOf(saw.data.agentId)?.sources).toBe("kept-out");
    expect(await invoke("list_agents", {})).toMatchObject({ sourceLabels: "kept-out" });
    expect(await invoke("close_agent", { target: saw.data.agentId })).toMatchObject({
      sourceLabels: [],
    });
  } finally {
    await coordinator.close();
    await pool.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a request that a helper refused does not make it private", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-subagent-refusal-"));
  const ledger = new Ledger(":memory:");
  startSession(ledger, "monday");
  startSession(ledger, "friday");
  const pool = new PortableMcpPool({
    grants: new PortableMcpGrants(ledger.database),
    stateStore: ledger.plugins,
    stateDirectory: dir,
    roots: [],
  });
  const works = makeFakeBrainFactory((_id, prompt) => `handled: ${prompt}`);
  let refuses = false;
  const brain: SubagentBrainFactory = {
    ...works,
    async createSubagent(...args) {
      const operator = await works.createSubagent(...args);
      const dispatch = operator.dispatch.bind(operator);
      operator.dispatch = async (command, options) =>
        refuses && command.kind === "prompt"
          ? { kind: "rejected", commandId: command.commandId, reason: "no usable brain credential" }
          : dispatch(command, options);
      return operator;
    },
  };
  const coordinator = new BrainSubagentCoordinator({
    brain,
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool,
    stateDirectory: dir,
    pluginsRoots: [],
    resolveModel: () => ({ instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] }),
  });
  try {
    const during = (taskId: string) => {
      append(ledger, "monday", { type: "TaskAccepted", payload: { title: taskId }, taskId });
      return coordinator.bind({
        sessionId: "monday",
        threadGeneration: 1,
        taskId,
        isCurrent: () => true,
      });
    };
    const { data } = (await during("first").invoke(
      "spawn_agent",
      { task_name: "Compare suits", message: "Compare suits" },
      { toolCallId: "spawn" },
    )) as { data: { agentId: string } };
    const instruct = (taskId: string) =>
      during(taskId).invoke(
        "send_input",
        { target: data.agentId, message: "Now the diary" },
        { toolCallId: taskId },
      );
    const isLent = () => {
      refreshScopedPointers(ledger, "monday");
      return ledger.contextPointers.listPointers("friday").length === 1;
    };

    refuses = true;
    expect(await instruct("refused")).toMatchObject({ data: { status: "failed" } });
    excludeTask(ledger, "monday", "refused");
    expect(isLent()).toBe(true);

    refuses = false;
    expect(await instruct("accepted")).toMatchObject({ data: { status: "completed" } });
    excludeTask(ledger, "monday", "accepted");
    expect(isLent()).toBe(false);
  } finally {
    await coordinator.close();
    await pool.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a wait for a worker ends when the owner adds something, so that it gets read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-subagent-wait-"));
  const ledger = new Ledger(join(dir, "ledger.sqlite"));
  const stateDirectory = join(dir, "plugin-state");
  const work = Promise.withResolvers<string>();
  const coordinator = new BrainSubagentCoordinator({
    brain: makeFakeBrainFactory(() => work.promise),
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool: new PortableMcpPool({
      grants: new PortableMcpGrants(ledger.database),
      stateStore: ledger.plugins,
      stateDirectory,
    }),
    stateDirectory,
    resolveModel: () => ({ instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] }),
  });
  try {
    ledger.startSessionConnection("voice-1", "openai", "desktop");
    using timers = stoppedClock();
    let added = false;
    let returned = false;
    const waiting = Promise.resolve(
      coordinator
        .bind({ sessionId: "voice-1", threadGeneration: 1, isCurrent: () => true })
        .invoke(
          "spawn_agent",
          { task_name: "Look", message: "Find the note", timeout_ms: 60_000 },
          { toolCallId: "spawn", ownerAdded: () => added },
        ),
    ).finally(() => (returned = true));
    await timers.pass(1_000);
    expect(returned).toBe(false);

    added = true;
    await timers.pass(400);
    expect(returned).toBe(true);
    expect(await waiting).toMatchObject({ data: { status: "running" } });
  } finally {
    work.resolve("done");
    await coordinator.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a worker that only reads starts past an unread addition, and closing it on that addition ends it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-subagent-reads-"));
  const ledger = new Ledger(join(dir, "ledger.sqlite"));
  const stateDirectory = join(dir, "plugin-state");
  const work = Promise.withResolvers<string>();
  const coordinator = new BrainSubagentCoordinator({
    brain: makeFakeBrainFactory(() => work.promise),
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool: new PortableMcpPool({
      grants: new PortableMcpGrants(ledger.database),
      stateStore: ledger.plugins,
      stateDirectory,
    }),
    stateDirectory,
    resolveModel: () => ({ instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] }),
  });
  try {
    ledger.startSessionConnection("voice-1", "openai", "desktop");
    using timers = stoppedClock();
    const binding = coordinator.bind({
      sessionId: "voice-1",
      threadGeneration: 1,
      isCurrent: () => true,
    });
    const spawnTool = binding.tools.find((tool) => tool.name === "spawn_agent")!;
    expect(spawnTool.readsOnly!({ reads_only: true })).toBe(true);
    for (const args of [{}, { reads_only: false }, { reads_only: "true" }, undefined])
      expect(spawnTool.readsOnly!(args)).toBe(false);
    expect(binding.tools.filter((tool) => tool.readsOnly)).toEqual([spawnTool]);

    const job = { task_name: "Look", message: "Find the note", reads_only: true };
    expect(
      await binding.invoke(
        "spawn_agent",
        { ...job, purchase_approval: "approval-1" },
        { toolCallId: "click" },
      ),
    ).toMatchObject({ kind: "denied", reason: expect.stringContaining("makes no click") });

    const spawning = Promise.resolve(
      binding.invoke("spawn_agent", job, { toolCallId: "spawn", ownerAdded: () => true }),
    );
    await timers.pass(400);
    const spawned = (await spawning) as { data: { agentId: string } };
    expect(spawned).toMatchObject({ data: { status: "running", readsOnly: true } });
    const { agentId } = spawned.data;
    expect(
      await binding.invoke(
        "send_input",
        { target: agentId, message: "Click it", interrupt: true, purchase_approval: "approval-1" },
        { toolCallId: "click-later" },
      ),
    ).toMatchObject({ kind: "denied", reason: expect.stringContaining("makes no click") });

    // The addition took the lookup back.
    expect(
      await binding.invoke("close_agent", { target: agentId }, { toolCallId: "close" }),
    ).toMatchObject({ data: { status: "closed" } });
    work.resolve("found it");
    await timers.pass(1_000);
    expect(ledger.subagents.get(agentId)?.status).toBe("closed");
    expect(ledger.subagents.listEvents(agentId).map((e) => e.eventType)).not.toContain("completed");
  } finally {
    work.resolve("done");
    await coordinator.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a worker that only reads is one after a restart too, until the owner has more for it to do", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-subagent-reads-restart-"));
  const pluginsRoot = join(dir, "plugins");
  const stateDirectory = join(dir, "plugin-state");
  const pluginDir = join(pluginsRoot, "notes-plugin");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "notes-plugin",
      description: "Notes fixture",
    }),
  );
  const ledgers: Ledger[] = [];
  const coordinators: BrainSubagentCoordinator[] = [];
  // Holds a worker where its row is recorded and the rest of it is still being set up.
  let held: (() => Promise<void>) | undefined;
  const setUp = Promise.withResolvers<void>();
  const cut: Promise<unknown>[] = [];
  // A look at a purchase, as far as starting one goes.
  const look = Object.assign(async () => true, {
    taskId: "task-1",
    mayOpen: () => [],
    begin: () => () => {},
    joins: () => {},
  });
  const start = () => {
    const ledger = new Ledger(join(dir, "ledger.sqlite"));
    // Answers with the tools it was given.
    const brain = makeFakeBrainFactory(
      (_id, _prompt, _turn, tools) => tools?.tools.map(({ name }) => name).join(" ") ?? "",
    );
    const coordinator = new BrainSubagentCoordinator({
      brain: {
        ...brain,
        async createSubagent(...args) {
          await held?.();
          return brain.createSubagent(...args);
        },
      },
      store: ledger.subagents,
      stateStore: ledger.plugins,
      pool: new PortableMcpPool({
        grants: new PortableMcpGrants(ledger.database),
        stateStore: ledger.plugins,
        stateDirectory,
        roots: [pluginsRoot],
      }),
      stateDirectory,
      pluginsRoots: [pluginsRoot],
      // A look reports to the owner, who is the one in this session.
      allowResults: () => true,
      isOwnerIn: () => true,
      resolveModel: () => ({ instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] }),
    });
    ledgers.push(ledger);
    coordinators.push(coordinator);
    const binding = coordinator.bind({
      sessionId: "voice-1",
      threadGeneration: 1,
      isCurrent: () => true,
      authorizePluginCall: Object.assign(async () => true, { lookAfter: () => look }),
    });
    let calls = 0;
    const call = (name: string, args: Record<string, unknown>) =>
      binding.invoke(name, args, { toolCallId: `call-${++calls}` }) as Promise<{
        data: { agentId: string; summary: string; readsOnly?: boolean };
      }>;
    return { ledger, call, binding };
  };
  try {
    const first = start();
    first.ledger.startSessionConnection("voice-1", "openai", "desktop");
    first.ledger.plugins.upsertInstallation({ plugin: "notes-plugin", enabled: true });
    const spawn = (more: Record<string, unknown>) =>
      first.call("spawn_agent", {
        task_name: "Look",
        message: "Find the note",
        plugins: ["notes-plugin"],
        ...more,
      });
    const reader = (await spawn({ reads_only: true })).data;
    const writer = (await spawn({})).data;
    expect(reader.summary).not.toContain("ask_to_buy");
    expect(writer.summary).toContain("ask_to_buy");

    // The restart cuts off two more: one that only reads, and a look at a purchase.
    const bothHeld = Promise.withResolvers<void>();
    let waiting = 0;
    held = () => {
      if (++waiting === 2) bothHeld.resolve();
      return setUp.promise;
    };
    cut.push(spawn({ task_name: "Cut off", reads_only: true }));
    cut.push(spawn({ task_name: "Cut off look", look_after_purchase: "approval-1" }));
    // Either both get that far, or one of them says why it did not.
    expect(await Promise.race([bothHeld.promise.then(() => "held"), ...cut])).toBe("held");
    held = undefined;
    const idOf = (name: string) =>
      first.ledger.subagents.listForSession("voice-1").find(({ taskName }) => taskName === name)!
        .agentId;
    const [cutReader, cutLook] = [idOf("Cut off"), idOf("Cut off look")];

    const second = start();
    const listed = (await second.binding.invoke("list_agents", {}, { toolCallId: "list" })) as {
      data: { agents: { agentId: string; readsOnly?: boolean }[] };
    };
    const onlyReads = listed.data.agents.filter(({ readsOnly }) => readsOnly);
    expect(onlyReads.map(({ agentId }) => agentId).toSorted()).toEqual(
      [reader.agentId, cutReader].toSorted(),
    );
    expect(
      await second.binding.invoke("read_agent", { target: reader.agentId }, { toolCallId: "read" }),
    ).toMatchObject({ data: { readsOnly: true } });
    expect(
      await second.binding.invoke(
        "send_input",
        { target: cutLook, message: "And the next one" },
        { toolCallId: "look-again" },
      ),
    ).toMatchObject({ kind: "denied", reason: expect.stringContaining("looked at what became") });

    for (const target of [reader.agentId, writer.agentId, cutReader]) {
      const { data } = await second.call("send_input", { target, message: "And the next one" });
      expect(data.readsOnly).toBeUndefined();
      expect(data.summary).toContain("ask_to_buy");
    }
    // What it was given last is what counts from then on.
    const third = start();
    const target = reader.agentId;
    const { data } = await third.call("read_agent", { target });
    expect(data.readsOnly).toBeUndefined();
  } finally {
    setUp.resolve();
    await Promise.allSettled(cut);
    for (const coordinator of coordinators) await coordinator.close();
    for (const ledger of ledgers) ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
