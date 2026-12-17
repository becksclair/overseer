/**
 * Live Joe voice fixtures validating Overseer's Brain plugin subagents across
 * Sky-Bifröst, Media, and Tidal (strictly read-only lookups) plus Analysis Mode
 * subagent introspection.
 *
 * Usage:
 *   bun run scripts/voice-connectors-selftest.ts --seed-plugins-from <plugin-state-dir> [--no-build] [--only connectors|analysis]
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { placeCall, until, type PartnerScene } from "./voice-selftest.ts";

const projectRoot = resolve(import.meta.dir, "..");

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

type VoiceEvent = {
  type: string;
  at: number;
  transcript?: string;
};

function parseArgs(argv: string[]) {
  let seedPluginsFrom: string | undefined;
  let noBuild = false;
  let only: "connectors" | "analysis" | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--seed-plugins-from") seedPluginsFrom = argv[++i];
    else if (arg === "--no-build") noBuild = true;
    else if (arg === "--only") {
      const val = argv[++i];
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

  const requiredPlugins = ["sky-bifrost-mcp", "media-mcp", "tidal-connector"];
  const calledPlugins = new Set<string>();
  for (const agent of subagents) {
    if (agent.agentType === "plugin") {
      for (const p of agent.plugins) calledPlugins.add(p);
    }
  }
  for (const required of requiredPlugins) {
    if (!calledPlugins.has(required)) {
      errors.push(
        `Expected plugin subagent for "${required}", saw: [${[...calledPlugins].join(", ")}]`,
      );
    }
  }

  const codemodeRuns = events.filter((e) => e.eventType === "codemode_run");
  const skillLoads = events.filter((e) => e.eventType === "skill_loaded");
  const mcpCalls = events.filter((e) => e.eventType === "mcp_call");
  const okMcpCalls = mcpCalls.filter((e) => e.detail.isError !== true);
  const failedMcpCalls = mcpCalls.filter((e) => e.detail.isError === true);

  if (codemodeRuns.length < 3) {
    errors.push(
      `Expected at least 3 codemode_run events across 3 connectors, saw ${codemodeRuns.length}`,
    );
  }
  if (skillLoads.length < 3) {
    errors.push(
      `Expected at least 3 skill_loaded events across 3 connectors, saw ${skillLoads.length}`,
    );
  }
  const okMcpPlugins = new Set(okMcpCalls.map((e) => String(e.detail.plugin ?? "")));
  for (const required of requiredPlugins) {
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
      // Wait briefly for Joe to finish his cue sentence, then click the Analysis Mode button.
      await Bun.sleep(1_500);
      await scene.page.evaluate(`document.querySelector("#analysis-mode-toggle")?.click()`);
      await until("Analysis Mode to activate", 15_000, async () =>
        (await scene.page.evaluate<boolean>(
          `document.querySelector("#analysis-mode-toggle")?.getAttribute("aria-pressed") === "true"`,
        ))
          ? true
          : undefined,
      );
      toggled = true;
      scene.report.analysisModeToggledAt = new Date().toISOString();
    }
    await Bun.sleep(400);
  }
}

function validateAnalysisReport(report: Record<string, unknown>, daemonLogText: string) {
  const errors: string[] = [];
  if (report.error) errors.push(`Call error: ${String(report.error)}`);
  if (!report.analysisModeToggledAt) errors.push("Analysis Mode toggle cue never fired.");
  const subagents = (report.subagents as SubagentSummary[] | undefined) ?? [];
  const events = (report.subagentEvents as SubagentEvent[] | undefined) ?? [];
  const mcpCalls = events.filter((e) => e.eventType === "mcp_call");
  if (!subagents.some((s) => s.plugins.includes("sky-bifrost-mcp"))) {
    errors.push("Expected a sky-bifrost-mcp plugin subagent before Analysis Mode inspection.");
  }
  if (!mcpCalls.some((e) => e.detail.plugin === "sky-bifrost-mcp")) {
    errors.push("Expected a live sky-bifrost-mcp mcp_call before Analysis Mode inspection.");
  }
  const voiceEvents = (report.voiceEvents as VoiceEvent[] | undefined) ?? [];
  const assistantTranscript = voiceEvents
    .filter((e) => e.type === "session.output_transcript.delta")
    .map((e) => e.transcript ?? "")
    .join("");
  const mentionsToolOrPlugin = /now_playing|bifrost|bex-tv|sky-bifrost/i.test(assistantTranscript);
  if (!mentionsToolOrPlugin) {
    errors.push(
      "Kate did not mention the Bifrost plugin, skill, or now_playing tool in transcript.",
    );
  }
  const sawAnalysisInspector = /inspect_subagents|analysis/i.test(daemonLogText);
  return {
    ok: errors.length === 0,
    errors,
    summary: {
      analysisModeToggledAt: report.analysisModeToggledAt ?? null,
      subagents: subagents.map((s) => ({
        agentId: s.agentId,
        plugins: s.plugins,
        status: s.status,
        loadedSkills: s.loadedSkills,
      })),
      mcpCalls: mcpCalls.map((e) => ({ plugin: e.detail.plugin, tool: e.detail.tool })),
      mentionsToolOrPlugin,
      sawAnalysisInspector,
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
    const daemonLogText = await readFile(resolve(evidence, "daemon.log"), "utf8").catch(() => "");
    const verdict = validateAnalysisReport(report, daemonLogText);
    console.log("\n--- Fixture 2 Validation ---");
    console.log(JSON.stringify({ evidence, recording: report.recording, ...verdict }, null, 2));
    if (!verdict.ok) anyFailed = true;
  }

  if (anyFailed) process.exit(1);
}
