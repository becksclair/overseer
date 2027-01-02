import { expect, test } from "bun:test";
import type {
  OperatorAction,
  OperatorContract,
  OperatorDispatchContext,
  OperatorEvent,
  OperatorModelSelection,
  OperatorResult,
} from "@overseer/operator-contract";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrainSubagentCoordinator, type SubagentBrainFactory } from "./brain-subagents.ts";
import { Ledger } from "./ledger.ts";
import { PluginManager } from "./plugin-manager.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { createPluginSubagentRuntime } from "./plugin-subagent-runtime.ts";
import {
  bundledPortablePluginRoots,
  discoverPortablePluginPackages,
  readPortablePluginSkillContent,
} from "./portable-plugins.ts";
import { SKYPHONE_SKILLS as SKILLS } from "./phone-runtime-fixture.ts";

const MODEL: OperatorModelSelection = {
  instanceId: "fireworks",
  model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
  options: [{ id: "reasoningEffort", value: "high" }],
};

test("bundled skyphone plugin validates its manifest and all five phone-call skills", async () => {
  const roots = bundledPortablePluginRoots();
  const phoneCall = await discoverPortablePluginPackages(roots, {
    session: { sessionChannel: "phone_call" },
  });
  expect(phoneCall.diagnostics).toEqual([]);
  const skyphone = phoneCall.plugins.find((plugin) => plugin.name === "skyphone");
  expect(skyphone).toBeDefined();
  expect(skyphone).toMatchObject({
    name: "skyphone",
    sessionScope: "phone-call-only",
    bundled: true,
    interface: { displayName: "SkyPhone" },
  });
  expect(skyphone!.components.skills.map(({ name }) => name)).toEqual([...SKILLS]);
  for (const skill of skyphone!.components.skills) {
    expect(skill.description.length).toBeGreaterThan(20);
    const content = await readPortablePluginSkillContent(skyphone!.root, skill.path);
    expect(content.name).toBe(skill.name);
    expect(content.description).toBe(skill.description);
    expect(content.body.length).toBeGreaterThan(100);
  }

  // Normal session discovery omits the phone-call-only plugin entirely.
  const normal = await discoverPortablePluginPackages(roots, {
    session: { sessionChannel: "standard" },
  });
  expect(normal.plugins.map(({ name }) => name)).not.toContain("skyphone");
});

test("overseer extension unknowns do not widen scope and invalid scopes fail closed", async () => {
  const directory = mkdtempSync(join(tmpdir(), "overseer-extension-scope-"));
  try {
    const put = (name: string, extensions: Record<string, unknown>) => {
      const plugin = join(directory, name);
      mkdirSync(plugin, { recursive: true });
      writeFileSync(
        join(plugin, "plugin.json"),
        JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
          name,
          extensions,
        }),
      );
    };
    put("scoped", {
      overseer: { sessionScope: "phone-call-only", futureTrack: "ignored" },
    });
    put("bad-scope", { overseer: { sessionScope: "sometimes" } });

    const normal = await discoverPortablePluginPackages([directory], {
      session: { sessionChannel: "standard" },
    });
    expect(normal.plugins.map(({ name }) => name)).not.toContain("scoped");
    expect(normal.plugins.map(({ name }) => name)).not.toContain("bad-scope");

    const phoneCall = await discoverPortablePluginPackages([directory], {
      session: { sessionChannel: "phone_call" },
    });
    expect(phoneCall.plugins).toEqual([
      expect.objectContaining({ name: "scoped", sessionScope: "phone-call-only" }),
    ]);
    expect(phoneCall.diagnostics.map(({ message }) => message)).toContain(
      'Ignored plugin with invalid "overseer.sessionScope" extension.',
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("plugin subagent runtime hides skyphone in normal sessions and loads all five skills in phone-call sessions", async () => {
  const found = await discoverPortablePluginPackages(bundledPortablePluginRoots(), {
    includePhoneCallOnly: true,
  });
  const skyphone = found.plugins.find((plugin) => plugin.name === "skyphone")!;
  const directory = mkdtempSync(join(tmpdir(), "overseer-skyphone-runtime-"));
  const ledger = new Ledger(":memory:");
  const stateDirectory = join(directory, "plugin-state");
  const pool = new PortableMcpPool({
    grants: new PortableMcpGrants(ledger.database),
    stateStore: ledger.plugins,
    stateDirectory,
    roots: bundledPortablePluginRoots(),
  });
  try {
    ledger.startSessionConnection("session-normal", "openai", "desktop");
    ledger.startSessionConnection("session-phone-call", "openai", "desktop");
    const createRecord = (agentId: string, voiceSessionId: string) =>
      ledger.subagents.create({
        agentId,
        voiceSessionId,
        threadGeneration: 1,
        agentType: "plugin",
        taskName: "skyphone test",
        plugins: ["skyphone"],
        model: MODEL,
      });
    createRecord("ag_normal", "session-normal");
    createRecord("ag_phone_call", "session-phone-call");
    const normal = await createPluginSubagentRuntime({
      agentId: "ag_normal",
      voiceSessionId: "session-normal",
      plugins: [skyphone],
      pool,
      store: ledger.subagents,
    });
    try {
      expect(normal.systemPrompt).not.toContain("skyphone");
      expect(normal.systemPrompt).not.toContain("booking-etiquette");
      const denied = await normal.binding.invoke(
        "load_plugin_skill",
        { plugin: "skyphone", skill: "booking-etiquette" },
        { toolCallId: "normal-skyphone" },
      );
      expect(denied).toMatchObject({ kind: "denied" });
    } finally {
      await normal.close();
    }

    const phoneCall = await createPluginSubagentRuntime({
      agentId: "ag_phone_call",
      voiceSessionId: "session-phone-call",
      plugins: [skyphone],
      session: { sessionChannel: "phone_call" },
      pool,
      store: ledger.subagents,
    });
    try {
      expect(phoneCall.systemPrompt).toContain("skyphone");
      for (const skill of SKILLS) {
        expect(phoneCall.systemPrompt).toContain(`skyphone/${skill}`);
        const loaded = (await phoneCall.binding.invoke(
          "load_plugin_skill",
          { plugin: "skyphone", skill },
          { toolCallId: `load-${skill}` },
        )) as { kind: string; data: { plugin: string; skill: string; body: string } };
        expect(loaded.kind).toBe("untrusted");
        expect(loaded.data.plugin).toBe("skyphone");
        expect(loaded.data.skill).toBe(skill);
        expect(loaded.data.body.length).toBeGreaterThan(100);
      }
      expect(new Set(phoneCall.loadedSkills())).toEqual(
        new Set(SKILLS.map((skill) => `skyphone/${skill}`)),
      );
    } finally {
      await phoneCall.close();
    }
  } finally {
    await pool.close();
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Compact fake Brain factory that records tool invocations made by a plugin subagent turn. */
function fakeBrainFactory(
  handler: (prompt: string, tools: OperatorDispatchContext["tools"]) => Promise<string> | string,
): SubagentBrainFactory {
  return {
    async createSubagent(agentId, model): Promise<OperatorContract> {
      const threadId = `subagent:${agentId}`;
      const events: OperatorEvent[] = [];
      let wake: (() => void) | undefined;
      let seq = 0;
      const emit = (event: OperatorEvent) => {
        events.push(event);
        wake?.();
        wake = undefined;
      };
      void handler;
      return {
        target: { projectId: "overseer:brain", threadId, model },
        async reconcile() {
          return undefined;
        },
        async dispatch(
          action: OperatorAction,
          context?: OperatorDispatchContext,
        ): Promise<OperatorResult> {
          if (action.kind === "abort") {
            queueMicrotask(() => emit({ kind: "cancelled", eventId: `ev-${++seq}`, threadId }));
            return { kind: "accepted", commandId: action.commandId };
          }
          if (action.kind !== "prompt")
            return { kind: "rejected", commandId: action.commandId, reason: "unsupported" };
          queueMicrotask(async () => {
            try {
              const reply = await handler(action.text, context?.tools);
              emit({
                kind: "assistant-text",
                eventId: `ev-${++seq}`,
                threadId,
                messageID: `msg-${seq}`,
                text: reply,
                finalized: true,
              });
              emit({ kind: "completed", eventId: `ev-${++seq}`, threadId });
            } catch (error) {
              emit({
                kind: "failed",
                eventId: `ev-${++seq}`,
                threadId,
                message: error instanceof Error ? error.message : String(error),
              });
            }
          });
          return { kind: "accepted", commandId: action.commandId };
        },
        async events(signal?: AbortSignal) {
          return (async function* () {
            for (;;) {
              if (signal?.aborted) return;
              const event = events.shift();
              if (event) {
                yield event;
                continue;
              }
              await new Promise<void>((resolve) => {
                wake = resolve;
                signal?.addEventListener("abort", () => resolve(), { once: true });
              });
            }
          })();
        },
      };
    },
    async discard() {},
  };
}

test("list_plugins and spawn_agent hide skyphone on normal sessions and load all skills on phone-call sessions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "overseer-skyphone-coordinator-"));
  const ledger = new Ledger(":memory:");
  const stateDirectory = join(directory, "plugin-state");
  const pool = new PortableMcpPool({
    grants: new PortableMcpGrants(ledger.database),
    stateStore: ledger.plugins,
    stateDirectory,
    roots: bundledPortablePluginRoots(),
  });
  const loadedBySpawn: string[] = [];
  const coordinator = new BrainSubagentCoordinator({
    brain: fakeBrainFactory(async (_prompt, tools) => {
      for (const skill of SKILLS) {
        const result = (await tools?.invoke(
          "load_plugin_skill",
          { plugin: "skyphone", skill },
          { toolCallId: `load-${skill}` },
        )) as { kind: string; data?: unknown } | undefined;
        if (result?.kind === "untrusted") loadedBySpawn.push(skill);
      }
      return `loaded ${loadedBySpawn.length} skills`;
    }),
    store: ledger.subagents,
    stateStore: ledger.plugins,
    pool,
    stateDirectory,
    pluginsRoots: bundledPortablePluginRoots(),
    resolveModel: () => MODEL,
  });
  try {
    ledger.startSessionConnection("session-normal", "openai", "desktop");
    ledger.startSessionConnection("session-phone-call", "openai", "desktop");
    const normalBinding = coordinator.bind({
      sessionId: "session-normal",
      threadGeneration: 1,
      isCurrent: () => true,
    });
    const normalListed = (await normalBinding.invoke(
      "list_plugins",
      {},
      { toolCallId: "normal-list" },
    )) as { data: { plugins: Array<{ name: string }> } };
    expect(normalListed.data.plugins.map(({ name }) => name)).not.toContain("skyphone");

    const normalSpawn = (await normalBinding.invoke(
      "spawn_agent",
      { task_name: "No phone plugin", message: "Try skyphone", plugins: ["skyphone"] },
      { toolCallId: "normal-spawn" },
    )) as { kind: string; reason?: string };
    expect(normalSpawn.kind).toBe("denied");
    expect(normalSpawn.reason).toContain("phone-call sessions");
    expect(loadedBySpawn).toEqual([]);

    const phoneCallBinding = coordinator.bind({
      sessionId: "session-phone-call",
      threadGeneration: 1,
      isCurrent: () => true,
      sessionChannel: "phone_call",
    });
    const phoneListed = (await phoneCallBinding.invoke(
      "list_plugins",
      {},
      { toolCallId: "call-list" },
    )) as {
      data: {
        plugins: Array<{
          name: string;
          enabled?: boolean;
          skills: Record<string, string>;
        }>;
      };
    };
    const skyphone = phoneListed.data.plugins.find(({ name }) => name === "skyphone");
    expect(skyphone).toBeDefined();
    // It is on, and only what is off is said.
    expect(skyphone!.enabled).toBeUndefined();
    expect(Object.keys(skyphone!.skills)).toEqual([...SKILLS]);
    const detailed = (await phoneCallBinding.invoke(
      "list_plugins",
      { details_of: ["skyphone"] },
      { toolCallId: "call-details" },
    )) as { data: { plugins: { name: string; skills: Record<string, string> }[] } };
    const { skills } = detailed.data.plugins.find(({ name }) => name === "skyphone")!;
    expect(Object.keys(skills)).toEqual([...SKILLS]);
    for (const [skill, opening] of Object.entries(skyphone!.skills))
      expect(skills[skill]).toStartWith(opening.replace(/…$/u, ""));

    const phoneSpawn = (await phoneCallBinding.invoke(
      "spawn_agent",
      {
        task_name: "Handle phone call",
        message: "Load the relevant skills",
        plugins: ["skyphone"],
      },
      { toolCallId: "call-spawn" },
    )) as {
      kind: string;
      data?: { agentId: string; status: string; summary: string; loadedSkills: string[] };
    };
    expect(phoneSpawn.kind).toBe("untrusted");
    expect(phoneSpawn.data?.status).toBe("completed");
    expect(phoneSpawn.data?.summary).toBe("loaded 5 skills");
    expect(loadedBySpawn).toEqual([...SKILLS]);
    expect(new Set(phoneSpawn.data?.loadedSkills)).toEqual(
      new Set(SKILLS.map((skill) => `skyphone/${skill}`)),
    );
    // A warm skyphone subagent must not be visible, waitable, readable, closable, or accept
    // follow-ups from the same session once its channel is not a phone-call channel.
    const phoneCallAgents = (await phoneCallBinding.invoke(
      "list_agents",
      {},
      { toolCallId: "call-agents" },
    )) as { data: { agents: Array<{ agentId: string }> } };
    expect(phoneCallAgents.data.agents.map(({ agentId }) => agentId)).toContain(
      phoneSpawn.data!.agentId,
    );

    const normalSameSessionBinding = coordinator.bind({
      sessionId: "session-phone-call",
      threadGeneration: 1,
      isCurrent: () => true,
    });
    const normalAgents = (await normalSameSessionBinding.invoke(
      "list_agents",
      {},
      { toolCallId: "normal-agents" },
    )) as { data: { agents: Array<{ agentId: string }> } };
    expect(normalAgents.data.agents.map(({ agentId }) => agentId)).not.toContain(
      phoneSpawn.data!.agentId,
    );
    for (const [name, args] of [
      ["read_agent", { target: phoneSpawn.data!.agentId }],
      ["wait_agent", { targets: [phoneSpawn.data!.agentId] }],
      ["close_agent", { target: phoneSpawn.data!.agentId }],
      ["send_input", { target: phoneSpawn.data!.agentId, message: "Continue in a normal session" }],
    ] as const) {
      const denied = (await normalSameSessionBinding.invoke(name, args, {
        toolCallId: `normal-${name}`,
      })) as { kind: string; reason?: string };
      expect(denied).toMatchObject({ kind: "denied" });
      expect(denied.reason).toContain("phone-call sessions");
    }
  } finally {
    await coordinator.close();
    await pool.close();
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("plugin manager snapshot and voice brief include skyphone only for phone-call sessions", async () => {
  const directory = mkdtempSync(join(tmpdir(), "overseer-skyphone-manager-"));
  const ledger = new Ledger(":memory:");
  const stateDirectory = join(directory, "plugin-state");
  const grants = new PortableMcpGrants(ledger.database);
  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory,
    roots: bundledPortablePluginRoots(),
  });
  const manager = new PluginManager({
    stateStore: ledger.plugins,
    grants,
    pool,
    stateDirectory,
    discoveryRoots: bundledPortablePluginRoots(),
  });
  try {
    const normal = await manager.snapshot();
    expect(normal.plugins.map(({ name }) => name)).not.toContain("skyphone");
    expect((await manager.enabledVoiceBrief()).brief).not.toContain("SkyPhone");

    const phoneCall = await manager.snapshot({ session: { sessionChannel: "phone_call" } });
    expect(phoneCall.plugins).toEqual([
      expect.objectContaining({ name: "picture-studio", enabled: true }),
      expect.objectContaining({ name: "skyphone", enabled: true }),
    ]);
    const brief = await manager.enabledVoiceBrief({ session: { isPhoneCallSession: true } });
    expect(brief.hasEnabled).toBe(true);
    expect(brief.brief).toContain("SkyPhone");
  } finally {
    manager.close();
    await pool.close();
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
