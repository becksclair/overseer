/**
 * Live Joe voice fixtures validating Overseer's Brain plugin subagents across
 * Sky-Bifröst, Media, and Tidal (strictly read-only lookups) plus Analysis Mode
 * subagent introspection.
 *
 * Usage:
 *   bun run scripts/voice-connectors-selftest.ts --seed-plugins-from <plugin-state-dir> [--no-build] [--only connectors|analysis]
 */
import { resolve } from "node:path";
import { placeCall, until, type PartnerScene } from "./voice-selftest.ts";

const projectRoot = resolve(import.meta.dir, "..");
const CONNECTOR_PLUGINS = ["sky-bifrost-mcp", "media-mcp", "tidal-connector"] as const;

type SubagentSummary = {
  agentId: string;
  agentType: string;
  taskName: string;
  plugins: string[];
  status: string;
  summary: string | null;
  lastError: string | null;
  loadedSkills: string[];
};

type SubagentEvent = {
  seq: number;
  agentId: string;
  eventType: string;
  detail: Record<string, unknown>;
};

type SessionEvent = {
  sequence: number;
  type: string;
  payload: Record<string, unknown> | null;
};

type VoiceEvent = {
  type: string;
  at: number;
  transcript?: string;
};

function requireArgValue(argv: string[], index: number, flag: string): string {
  const val = argv[index];
  if (!val || val.startsWith("--")) {
    throw new Error(`Flag ${flag} requires a value.`);
  }
  return val;
}

function parseArgs(argv: string[]) {
  let seedPluginsFrom: string | undefined;
  let noBuild = false;
  let only: "connectors" | "analysis" | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--seed-plugins-from") {
      seedPluginsFrom = requireArgValue(argv, ++i, "--seed-plugins-from");
    } else if (arg === "--no-build") {
      noBuild = true;
    } else if (arg === "--only") {
      const val = requireArgValue(argv, ++i, "--only");
      if (val !== "connectors" && val !== "analysis") {
        throw new Error(`Invalid --only value "${val}" (expected connectors or analysis)`);
      }
      only = val;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  if (!seedPluginsFrom) {
    throw new Error(
      "Pass --seed-plugins-from <plugin-state-dir> containing OAuth tokens for Bifrost, Media, and Tidal.",
    );
  }
  return { seedPluginsFrom: resolve(seedPluginsFrom), noBuild, only };
}

function validateConnectorsReport(report: Record<string, unknown>) {
  const errors: string[] = [];
  if (report.error) errors.push(`Call error: ${String(report.error)}`);
  const pageErrors = (report.pageErrors as string[] | undefined) ?? [];
  if (pageErrors.length > 0) errors.push(`Page errors: ${pageErrors.join("; ")}`);

  const subagents = (report.subagents as SubagentSummary[] | undefined) ?? [];
  const events = (report.subagentEvents as SubagentEvent[] | undefined) ?? [];

  const calledPlugins = new Set<string>();
  const agentPlugins = new Map<string, string[]>();
  for (const agent of subagents) {
    if (agent.agentType === "plugin") {
      agentPlugins.set(agent.agentId, agent.plugins);
      for (const p of agent.plugins) calledPlugins.add(p);
    }
  }
  for (const required of CONNECTOR_PLUGINS) {
    if (!calledPlugins.has(required)) {
      errors.push(
        `Expected plugin subagent for "${required}", saw: [${[...calledPlugins].join(", ")}]`,
      );
    }
  }

  const codemodeRuns = events.filter((e) => e.eventType === "codemode_run");
  const okCodemodeRuns = codemodeRuns.filter((e) => e.detail.ok === true);
  const skillLoads = events.filter((e) => e.eventType === "skill_loaded");
  const mcpCalls = events.filter((e) => e.eventType === "mcp_call");
  const okMcpCalls = mcpCalls.filter((e) => e.detail.isError !== true);
  const failedMcpCalls = mcpCalls.filter((e) => e.detail.isError === true);

  const codemodePlugins = new Set<string>();
  for (const run of okCodemodeRuns) {
    for (const p of agentPlugins.get(run.agentId) ?? []) codemodePlugins.add(p);
  }
  const skillPlugins = new Set(skillLoads.map((e) => String(e.detail.plugin ?? "")));
  const okMcpPlugins = new Set(okMcpCalls.map((e) => String(e.detail.plugin ?? "")));

  for (const required of CONNECTOR_PLUGINS) {
    if (!codemodePlugins.has(required)) {
      errors.push(
        `Expected successful codemode_run for "${required}", saw: [${[...codemodePlugins].join(", ")}]`,
      );
    }
    if (!skillPlugins.has(required)) {
      errors.push(
        `Expected skill_loaded event for "${required}", saw: [${[...skillPlugins].join(", ")}]`,
      );
    }
    if (!okMcpPlugins.has(required)) {
      errors.push(
        `Expected successful live mcp_call for "${required}", saw ok calls for: [${[...okMcpPlugins].join(", ")}]`,
      );
    }
  }
  for (const agent of subagents) {
    if (agent.agentType === "plugin" && (agent.status !== "completed" || agent.lastError)) {
      errors.push(
        `Plugin subagent ${agent.agentId} (${agent.plugins.join(",")}) ended with status=${agent.status} lastError=${String(agent.lastError)}`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      subagents: subagents.map((s) => ({
        agentId: s.agentId,
        plugins: s.plugins,
        status: s.status,
        loadedSkills: s.loadedSkills,
      })),
      codemodeRuns: codemodeRuns.length,
      skillLoads: skillLoads.length,
      transientMcpErrors: failedMcpCalls.map((e) => `${e.detail.plugin}/${e.detail.tool}`),
      mcpCalls: mcpCalls.map((e) => ({
        plugin: e.detail.plugin,
        server: e.detail.server,
        tool: e.detail.tool,
        isError: e.detail.isError ?? false,
      })),
    },
  };
}

async function directAnalysisModeScene(scene: PartnerScene) {
  const deadline = Date.now() + 210_000;
  let toggled = false;
  while (Date.now() < deadline) {
    const state = await scene.page.evaluate<{
      farewellEnded: boolean;
      partnerText: string;
      analysisActive: boolean;
    }>(`(() => {
      const mic = window.overseerSyntheticMic;
      const partnerText = (mic?.trace ?? [])
        .filter((e) => e.type === "partner.session.output_transcript.delta")
        .map((e) => e.transcript ?? "")
        .join("");
      const toggle = document.querySelector("#analysis-mode-toggle");
      return {
        farewellEnded: Boolean(
          window.overseerSyntheticMic?.trace.some(
            (event) => event.type === "overseer.farewell.ended",
          ),
        ),
        partnerText,
        analysisActive: toggle?.getAttribute("aria-pressed") === "true",
      };
    })()`);

    if (state.farewellEnded) break;
    if (!toggled && /switching you into analysis mode/i.test(state.partnerText)) {
      // Wait briefly for Joe to finish his cue sentence, then click only if still inactive.
      await Bun.sleep(1_500);
      await scene.page.evaluate(`(() => {
        const toggle = document.querySelector("#analysis-mode-toggle");
        if (toggle && toggle.getAttribute("aria-pressed") !== "true") toggle.click();
      })()`);
      await until("Analysis Mode to activate", 15_000, async () =>
        (await scene.page.evaluate<boolean>(
          `document.querySelector("#analysis-mode-toggle")?.getAttribute("aria-pressed") === "true"`,
        ))
          ? true
          : undefined,
      );
      toggled = true;
      scene.report.analysisModeToggledAt = new Date().toISOString();
      scene.report.analysisModeToggledOffsetMs = await scene.page.evaluate<number>(
        `(() => {
          const trace = window.overseerSyntheticMic?.trace ?? [];
          return trace.length > 0 ? Math.max(0, Date.now() - trace[0].at) : 0;
        })()`,
      );
    }
    await Bun.sleep(400);
  }
}

function validateAnalysisReport(report: Record<string, unknown>) {
  const errors: string[] = [];
  if (report.error) errors.push(`Call error: ${String(report.error)}`);
  const pageErrors = (report.pageErrors as string[] | undefined) ?? [];
  if (pageErrors.length > 0) errors.push(`Page errors: ${pageErrors.join("; ")}`);
  if (!report.analysisModeToggledAt) errors.push("Analysis Mode toggle cue never fired.");

  const subagents = (report.subagents as SubagentSummary[] | undefined) ?? [];
  const events = (report.subagentEvents as SubagentEvent[] | undefined) ?? [];
  const sessionEvents = (report.events as SessionEvent[] | undefined) ?? [];
  const mcpCalls = events.filter((e) => e.eventType === "mcp_call");
  const bifrostAgents = subagents.filter(
    (s) => s.agentType === "plugin" && s.plugins.includes("sky-bifrost-mcp"),
  );
  if (bifrostAgents.length === 0) {
    errors.push("Expected a sky-bifrost-mcp plugin subagent before Analysis Mode inspection.");
  }
  for (const agent of bifrostAgents) {
    if (agent.status !== "completed" || agent.lastError) {
      errors.push(
        `Bifrost subagent ${agent.agentId} ended with status=${agent.status} lastError=${String(agent.lastError)}`,
      );
    }
  }
  const okBifrostCalls = mcpCalls.filter(
    (e) => e.detail.plugin === "sky-bifrost-mcp" && e.detail.isError !== true,
  );
  if (okBifrostCalls.length === 0) {
    errors.push(
      "Expected a successful live sky-bifrost-mcp mcp_call before Analysis Mode inspection.",
    );
  }

  // Verify Analysis Mode actually activated in the ledger and Kate's post-toggle answer cites trace details.
  const analysisActivatedEvent = sessionEvents.find(
    (e) => e.type === "VoiceAnalysisModeChanged" && e.payload?.active === true,
  );
  if (!analysisActivatedEvent) {
    errors.push("Ledger never recorded VoiceAnalysisModeChanged(active=true).");
  }

  const postToggleSessionText = analysisActivatedEvent
    ? sessionEvents
        .filter(
          (e) =>
            e.sequence > analysisActivatedEvent.sequence &&
            e.type === "AssistantTurnFinal" &&
            typeof e.payload?.text === "string",
        )
        .map((e) => String(e.payload!.text))
        .join(" ")
    : "";

  const toggleOffsetMs =
    typeof report.analysisModeToggledOffsetMs === "number"
      ? report.analysisModeToggledOffsetMs
      : Number.POSITIVE_INFINITY;
  const voiceEvents = (report.voiceEvents as VoiceEvent[] | undefined) ?? [];
  const postToggleVoiceText = voiceEvents
    .filter((e) => e.type === "session.output_transcript.delta" && e.at >= toggleOffsetMs)
    .map((e) => e.transcript ?? "")
    .join("");
  const postToggleText = `${postToggleSessionText} ${postToggleVoiceText}`;

  const mentionsAgentId = bifrostAgents.some((a) => postToggleText.includes(a.agentId));
  const mentionsTraceDetails =
    mentionsAgentId ||
    /sky-bifrost-mcp|bex-tv|now_playing|radio_programming|plugin trace|sub-?agent/i.test(
      postToggleText,
    );
  if (!mentionsTraceDetails) {
    errors.push(
      "Kate did not cite plugin subagent trace details (agentId, plugin, skill, or tool) after Analysis Mode turned on.",
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      analysisModeToggledAt: report.analysisModeToggledAt ?? null,
      analysisModeLedgerRecorded: Boolean(analysisActivatedEvent),
      subagents: subagents.map((s) => ({
        agentId: s.agentId,
        plugins: s.plugins,
        status: s.status,
        loadedSkills: s.loadedSkills,
      })),
      mcpCalls: mcpCalls.map((e) => ({
        plugin: e.detail.plugin,
        tool: e.detail.tool,
        isError: e.detail.isError ?? false,
      })),
      mentionsAgentId,
      mentionsTraceDetails,
    },
  };
}

if (import.meta.main) {
  const opts = parseArgs(process.argv.slice(2));
  if (!process.env.OVERSEER_OPERATOR_DRIVER) {
    process.env.OVERSEER_OPERATOR_DRIVER = "brain";
  }
  // Connector selftests must stay strictly on Brain and never spawn legacy T3 background look-ups.
  delete process.env.OVERSEER_BACKGROUND_INSTANCE;
  process.env.OVERSEER_BACKGROUND_CHECKS = "0";

  let anyFailed = false;
  let builtOnce = opts.noBuild;

  if (!opts.only || opts.only === "connectors") {
    console.log("\n=== Fixture 1: Joe live read-only check across Bifrost, Media, and Tidal ===");
    const args = [
      ...(builtOnce ? ["--no-build"] : []),
      "--seed-plugins-from",
      opts.seedPluginsFrom,
      ...CONNECTOR_PLUGINS.flatMap((plugin) => ["--seed-plugin", plugin]),
      "--partner",
      resolve(projectRoot, ".agents/skills/verify-overseer-voice/scenes/connectors-joe.md"),
      "--partner-voice",
      "vesper",
      "--partner-name",
      "Joe",
      "--partner-s",
      "210",
    ];
    const { evidence, report } = await placeCall(args);
    builtOnce = true;
    const verdict = validateConnectorsReport(report);
    console.log("\n--- Fixture 1 Validation ---");
    console.log(JSON.stringify({ evidence, recording: report.recording, ...verdict }, null, 2));
    if (!verdict.ok) anyFailed = true;
  }

  if (!opts.only || opts.only === "analysis") {
    console.log("\n=== Fixture 2: Joe live Bifrost lookup + Analysis Mode subagent inspection ===");
    const args = [
      ...(builtOnce ? ["--no-build"] : []),
      "--seed-plugins-from",
      opts.seedPluginsFrom,
      "--seed-plugin",
      "sky-bifrost-mcp",
      "--partner",
      resolve(
        projectRoot,
        ".agents/skills/verify-overseer-voice/scenes/connectors-analysis-joe.md",
      ),
      "--partner-voice",
      "vesper",
      "--partner-name",
      "Joe",
      "--partner-s",
      "210",
    ];
    const { evidence, report } = await placeCall(args, directAnalysisModeScene);
    const verdict = validateAnalysisReport(report);
    console.log("\n--- Fixture 2 Validation ---");
    console.log(JSON.stringify({ evidence, recording: report.recording, ...verdict }, null, 2));
    if (!verdict.ok) anyFailed = true;
  }

  if (anyFailed) process.exit(1);
}
