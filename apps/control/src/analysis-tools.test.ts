import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { desktopObservation, type OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { AnalysisTurnLedger } from "./analysis-turn-ledger.ts";
import { AnalysisScratchpad } from "./analysis-scratchpad.ts";
import { SpatialTraceRing } from "./analysis-spatial-trace.ts";
import {
  ANALYSIS_BRAIN_SYSTEM_PROMPT,
  analysisBrainSystemPrompt,
  buildAnalysisLocalClock,
  buildAnalysisTurnSnapshot,
  type AnalysisSessionStateSnapshot,
  type AnalysisToolDeps,
  createAnalysisToolBinding,
  formatAnalysisCost,
  formatAnalysisDuration,
  formatAnalysisLocalTime,
  type FlightRecorderReader,
} from "./analysis-tools.ts";
import { addDiagnosticSink } from "./diagnostic-note.ts";

const call = { toolCallId: "analysis-call" };

const snapshot: AnalysisSessionStateSnapshot = {
  sessionId: "session-a",
  analysisMode: true,
  standby: false,
  register: "host-diagnostic",
  liveContextUsageRatio: 0.42,
  desktopAccess: {
    mode: "read",
    expired: false,
    held: false,
    appName: "Finder",
    reason: null,
  },
  camera: { active: true },
  tasks: {
    active: { taskId: "task-1", commandId: "cmd-1", instruction: "Check state", state: "running" },
    waiting: null,
  },
  availableReplayTools: ["desktop_look", "echo_tool"],
};

const depsWith = (overrides: Partial<AnalysisToolDeps> = {}): AnalysisToolDeps => ({
  sessionId: "session-a",
  getSessionState: () => snapshot,
  ...overrides,
});

const simpleTool = (name: string, description = "Fixture tool") => ({
  name,
  description,
  inputSchema: z.strictObject({}),
  validateRawArguments: true as const,
});

test("the Analysis Brain prompt requires grounded, concise, deadpan diagnostic answers", () => {
  expect(ANALYSIS_BRAIN_SYSTEM_PROMPT).toContain("deadpan first-person self-examination");
  expect(ANALYSIS_BRAIN_SYSTEM_PROMPT).toContain("Diagnosis:");
  expect(ANALYSIS_BRAIN_SYSTEM_PROMPT).toContain("callCostFormatted");
  expect(ANALYSIS_BRAIN_SYSTEM_PROMPT).toContain("Westworld host diagnostic");
  for (const tool of [
    "inspect_flight_recorder",
    "inspect_spatial_history",
    "inspect_session_state",
    "replay_tool",
  ])
    expect(ANALYSIS_BRAIN_SYSTEM_PROMPT).toContain(tool);
  expect(ANALYSIS_BRAIN_SYSTEM_PROMPT).toContain("Never guess, extrapolate, or invent");
  expect(ANALYSIS_BRAIN_SYSTEM_PROMPT).toContain("absent or was cleared");
  expect(ANALYSIS_BRAIN_SYSTEM_PROMPT).toContain(
    "Never claim a tool succeeded unless replay_tool returned an observed result",
  );
  expect(ANALYSIS_BRAIN_SYSTEM_PROMPT).toContain("voiceTriggers.recentEvaluations");
  expect(ANALYSIS_BRAIN_SYSTEM_PROMPT).toContain("analysis.trigger");
  expect(ANALYSIS_BRAIN_SYSTEM_PROMPT).toContain("Dolores");
  expect(ANALYSIS_BRAIN_SYSTEM_PROMPT).toContain("localTime");
  expect(ANALYSIS_BRAIN_SYSTEM_PROMPT).toContain("1 decimal place");
  const spanish = analysisBrainSystemPrompt("es-ES");
  expect(spanish).toContain("anfitrión de Westworld");
  expect(spanish).toContain("Dolores");
  expect(spanish).toContain("español peninsular");
  expect(spanish).toContain("inspect_work_graph");
  expect(spanish).toContain("voiceTriggers.recentEvaluations");
  expect(spanish).toContain("analysis.trigger");
  expect(spanish).toContain("localTime");
});

test("inspect tools return grounded JSON and reject extra or invalid arguments", async () => {
  const recorderCalls: { sessionId: string; filter: unknown }[] = [];
  const recorderResult = {
    sessionId: "session-a",
    entries: [{ seq: 1, category: "tool", name: "desktop_look" }],
  };
  const recorder: FlightRecorderReader = {
    query: (sessionId, filter) => {
      recorderCalls.push({ sessionId, filter });
      return recorderResult;
    },
  };
  const spatialRing = new SpatialTraceRing({ now: () => 50_000 });
  spatialRing.record("session-a", {
    kind: "vps_state",
    pose: {
      facing: "environment",
      headingDeg: 25,
      locationSource: "vps",
      accuracyM: 1.2,
      headingAccuracyDeg: 3,
      motionStable: true,
    },
  });
  const binding = createAnalysisToolBinding(
    depsWith({ flightRecorder: recorder, spatialTrace: spatialRing }),
  );

  expect(binding.tools.map((tool) => tool.name)).toEqual([
    "inspect_flight_recorder",
    "inspect_spatial_history",
    "inspect_live_video",
    "inspect_subagents",
    "inspect_usage_cost",
    "inspect_work_graph",
    "inspect_session_state",
    "inspect_analysis_performance",
    "replay_tool",
    "select_analysis_turn",
  ]);
  for (const tool of binding.tools) expect(tool.validateRawArguments).toBe(true);

  const spatialHistory = await binding.invoke(
    "inspect_spatial_history",
    { sinceSeconds: 60, kind: "vps_state", limit: 10 },
    call,
  );
  expect(spatialHistory).toMatchObject({
    sessionId: "session-a",
    totalRecorded: 1,
    retained: 1,
    counters: { vpsSamples: 1 },
    latestPose: {
      facing: "environment",
      headingSector: "facing NNE (~25°)",
      locationSource: "vps",
    },
    entries: [{ seq: 1, kind: "vps_state" }],
  });
  for (const badArgs of [{ extra: true }, { kind: "unknown" }, { limit: 61 }, { sinceSeconds: -1 }])
    expect(await binding.invoke("inspect_spatial_history", badArgs, call)).toMatchObject({
      ok: false,
      outcome: "denied",
      code: "INVALID_ARGUMENTS",
    });
  expect(
    await binding.invoke(
      "replay_tool",
      { toolName: "inspect_spatial_history", reason: "recursive check" },
      call,
    ),
  ).toMatchObject({
    ok: false,
    outcome: "denied",
    code: "ANALYSIS_TOOL_BLOCKED",
  });
  expect(
    await binding.invoke(
      "replay_tool",
      { toolName: "js", reason: "attempt node_repl replay" },
      call,
    ),
  ).toMatchObject({
    ok: false,
    outcome: "denied",
    code: "ANALYSIS_TOOL_BLOCKED",
  });

  expect(
    await binding.invoke(
      "inspect_flight_recorder",
      { sinceSeconds: 60, category: "tool", limit: 10 },
      call,
    ),
  ).toEqual(recorderResult);
  expect(recorderCalls).toEqual([
    { sessionId: "session-a", filter: { sinceSeconds: 60, category: "tool", limit: 10 } },
  ]);

  for (const badArgs of [
    { extra: true },
    { sinceSeconds: -1 },
    { sinceSeconds: 3601 },
    { category: "unknown" },
    { limit: 0 },
    { limit: 301 },
  ])
    expect(await binding.invoke("inspect_flight_recorder", badArgs, call)).toMatchObject({
      ok: false,
      outcome: "denied",
      code: "INVALID_ARGUMENTS",
    });
  expect(recorderCalls).toHaveLength(1);

  expect(await binding.invoke("inspect_session_state", {}, call)).toEqual(snapshot);
  expect(await binding.invoke("inspect_session_state", { extra: true }, call)).toMatchObject({
    ok: false,
    outcome: "denied",
    code: "INVALID_ARGUMENTS",
  });

  const absent = createAnalysisToolBinding(depsWith());
  expect(await absent.invoke("inspect_flight_recorder", {}, call)).toMatchObject({
    sessionId: "session-a",
    available: false,
  });
  expect(await absent.invoke("inspect_spatial_history", {}, call)).toMatchObject({
    sessionId: "session-a",
    available: false,
    entries: [],
  });
});

test("replay_tool invokes an allowed bound tool and returns a sanitized outcome with durationMs", async () => {
  const invocations: { name: string; args: unknown; call: unknown }[] = [];
  const sessionBinding: OperatorToolBinding = {
    tools: [
      {
        name: "echo_tool",
        description: "Echo",
        inputSchema: z.strictObject({ message: z.string(), count: z.number().optional() }),
        validateRawArguments: true,
      },
    ],
    invoke: async (name, args, targetCall) => {
      invocations.push({ name, args, call: targetCall });
      const input = args as { message: string; count?: number };
      return { ok: true, echo: input.message, nested: { count: input.count ?? 0 } };
    },
  };
  const binding = createAnalysisToolBinding(
    depsWith({ getSessionToolBinding: () => sessionBinding }),
  );
  const result = await binding.invoke(
    "replay_tool",
    {
      toolName: "echo_tool",
      arguments: { message: "hello", count: 2 },
      reason: "Verify the bound tool answers",
    },
    call,
  );

  expect(result).toEqual({
    ok: true,
    toolName: "echo_tool",
    outcome: "returned",
    durationMs: expect.any(Number),
    arguments: { message: "hello", count: 2 },
    result: { ok: true, echo: "hello", nested: { count: 2 } },
  });
  expect((result as { durationMs: number }).durationMs).toBeGreaterThanOrEqual(0);
  expect(invocations).toHaveLength(1);
  expect(invocations[0]).toMatchObject({
    name: "echo_tool",
    args: { message: "hello", count: 2 },
    call: { toolCallId: expect.stringMatching(/^analysis-replay-/u) },
  });
});

test("scratchpad tools validate arguments, scrub output, and reject aborted mutations", async () => {
  const pad = new AnalysisScratchpad();
  pad.resetEpoch(snapshot.sessionId, 1);
  const binding = createAnalysisToolBinding(
    depsWith({
      getScratchpad: () => pad,
      getSecrets: () => ["sensitive-value"],
    }),
  );
  const input = { label: "camera", summary: "sensitive-value" };
  expect(
    await binding.invoke("pin_analysis_finding", { ...input, certainty: "likely" }, call),
  ).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
  expect(await binding.invoke("pin_analysis_finding", input, call)).toMatchObject({
    ok: true,
    pin: { summary: "[redacted]", certainty: "uncertain" },
  });
  expect(
    await binding.invoke(
      "discard_analysis_finding",
      { discardAll: true },
      { ...call, signal: AbortSignal.abort() },
    ),
  ).toMatchObject({ ok: false });
  const result = await binding.invoke("summarize_analysis_findings", {}, call);
  expect(result).toMatchObject({
    confirmed: [],
    uncertain: [{ label: "camera", summary: "[redacted]" }],
  });
  pad.close();
});

test("replay_tool blocks recursive analysis tools and Hindsight memory writes", async () => {
  let invoked = 0;
  const sessionBinding: OperatorToolBinding = {
    tools: [
      simpleTool("memory_retain"),
      simpleTool("hindsight_retain"),
      simpleTool("hindsight_memory_retain"),
      simpleTool("inspect_session_state"),
      simpleTool("replay_tool"),
      simpleTool("inspect_flight_recorder"),
    ],
    invoke: async () => {
      invoked++;
      return { ok: true };
    },
  };
  const binding = createAnalysisToolBinding(
    depsWith({ getSessionToolBinding: () => sessionBinding }),
  );
  for (const toolName of [
    "memory_retain",
    "hindsight_retain",
    "hindsight_memory_retain",
    "pin_analysis_finding",
    "discard_analysis_finding",
    "summarize_analysis_findings",
    "inspect_flight_recorder",
    "inspect_spatial_history",
    "inspect_session_state",
    "replay_tool",
  ]) {
    expect(
      await binding.invoke("replay_tool", { toolName, arguments: {}, reason: "check" }, call),
    ).toEqual({
      ok: false,
      outcome: "denied",
      code: "ANALYSIS_TOOL_BLOCKED",
      reason: expect.any(String),
    });
  }
  expect(invoked).toBe(0);
});

test("replay_tool requires a bound target and valid target arguments before invoking", async () => {
  let invoked = 0;
  const sessionBinding: OperatorToolBinding = {
    tools: [
      {
        name: "count_tool",
        description: "Count",
        inputSchema: z.strictObject({ count: z.number().int(), label: z.string().optional() }),
        validateRawArguments: true,
      },
    ],
    invoke: async () => {
      invoked++;
      return { ok: true };
    },
  };
  const withoutBinding = createAnalysisToolBinding(depsWith());
  expect(
    await withoutBinding.invoke("replay_tool", { toolName: "count_tool", reason: "why" }, call),
  ).toMatchObject({
    ok: false,
    outcome: "denied",
    code: "TOOL_NOT_BOUND",
    reason: expect.any(String),
  });

  const binding = createAnalysisToolBinding(
    depsWith({ getSessionToolBinding: () => sessionBinding }),
  );
  expect(
    await binding.invoke("replay_tool", { toolName: "missing_tool", reason: "why" }, call),
  ).toMatchObject({
    ok: false,
    outcome: "denied",
    code: "TOOL_NOT_BOUND",
    reason: expect.any(String),
  });

  for (const targetArgs of [{ count: "two" }, { count: 1, extra: true }, { count: 1.5 }])
    expect(
      await binding.invoke(
        "replay_tool",
        { toolName: "count_tool", arguments: targetArgs, reason: "check" },
        call,
      ),
    ).toMatchObject({
      ok: false,
      outcome: "denied",
      code: "INVALID_ARGUMENTS",
      reason: expect.stringContaining("count_tool"),
    });
  expect(invoked).toBe(0);

  for (const badReplayArgs of [
    { toolName: "count_tool" },
    { toolName: "", reason: "why" },
    { toolName: "count_tool", reason: "" },
    { toolName: "count_tool", reason: "why", extra: true },
    { toolName: "count_tool", reason: "why", arguments: [] },
  ])
    expect(await binding.invoke("replay_tool", badReplayArgs, call)).toMatchObject({
      ok: false,
      outcome: "denied",
      code: "INVALID_ARGUMENTS",
    });
});

test("replay_tool preserves denied and approval-required outcomes from the real tool policy", async () => {
  const sessionBinding: OperatorToolBinding = {
    tools: [simpleTool("daemon_deny"), simpleTool("daemon_approval")],
    invoke: async (name) =>
      name === "daemon_deny"
        ? { kind: "denied", reason: "Tool binding is no longer active" }
        : {
            kind: "approval-required",
            approval: { id: "approval-1", ruleId: "rule-1", kind: "watch-removal" },
          },
  };
  const binding = createAnalysisToolBinding(
    depsWith({ getSessionToolBinding: () => sessionBinding }),
  );

  expect(
    await binding.invoke("replay_tool", { toolName: "daemon_deny", reason: "check" }, call),
  ).toMatchObject({
    ok: false,
    toolName: "daemon_deny",
    outcome: "denied",
    reason: "Tool binding is no longer active",
    durationMs: expect.any(Number),
    result: { kind: "denied", reason: "Tool binding is no longer active" },
  });

  expect(
    await binding.invoke("replay_tool", { toolName: "daemon_approval", reason: "check" }, call),
  ).toMatchObject({
    ok: false,
    toolName: "daemon_approval",
    outcome: "approval-required",
    durationMs: expect.any(Number),
    result: {
      kind: "approval-required",
      approval: { id: "approval-1", ruleId: "rule-1", kind: "watch-removal" },
    },
  });
});

test("replay_tool scrubs environment secrets, credential shapes, and data URIs from results", async () => {
  const envToken = "envsecretvalue987654321";
  const bearer = "Bearer abcdefghijklmnop123456";
  const key = "sk-12345678901234567890";
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature";
  const uri = `data:image/png;base64,${"C".repeat(4096)}`;
  process.env.OVERSEER_ANALYSIS_TEST_TOKEN = envToken;
  try {
    const sessionBinding: OperatorToolBinding = {
      tools: [simpleTool("secret_tool")],
      invoke: async () => ({
        message: `env=${envToken} auth=${bearer} key=${key} jwt=${jwt}`,
        nested: { image: uri },
        custom: "custom-secret-value-999",
      }),
    };
    const binding = createAnalysisToolBinding(
      depsWith({
        getSessionToolBinding: () => sessionBinding,
        getSecrets: () => ["custom-secret-value-999", envToken],
      }),
    );
    const result = await binding.invoke(
      "replay_tool",
      { toolName: "secret_tool", reason: "inspect" },
      call,
    );
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(envToken);
    expect(serialized).not.toContain("abcdefghijklmnop123456");
    expect(serialized).not.toContain(key);
    expect(serialized).not.toContain(jwt);
    expect(serialized).not.toContain("C".repeat(2048));
    expect(serialized).not.toContain("custom-secret-value-999");
    expect(serialized).toContain("Bearer [redacted]");
    expect(serialized).toContain("[redacted key]");
    expect(serialized).toContain("[redacted token]");
    expect(serialized).toContain("[omitted data");

    const envOnlyBinding = createAnalysisToolBinding(
      depsWith({
        getSessionToolBinding: () => ({
          tools: [simpleTool("env_tool")],
          invoke: async () => ({ echoed: envToken }),
        }),
      }),
    );
    const envOnly = await envOnlyBinding.invoke(
      "replay_tool",
      { toolName: "env_tool", reason: "inspect" },
      call,
    );
    expect(JSON.stringify(envOnly)).not.toContain(envToken);
    expect(JSON.stringify(envOnly)).toContain("[redacted]");
  } finally {
    delete process.env.OVERSEER_ANALYSIS_TEST_TOKEN;
  }
});

test("replay_tool aliases desktop file handles and strips computer observation images", async () => {
  const handle = "123e4567-e89b-42d3-a456-426614174000";
  const alias = `handle:${createHash("sha256").update(handle.toLowerCase()).digest("hex").slice(0, 8)}`;
  const seenArgs: unknown[] = [];
  const sessionBinding: OperatorToolBinding = {
    tools: [
      {
        name: "desktop_entry_metadata",
        description: "Metadata",
        inputSchema: z.strictObject({ entry: z.uuid() }),
        validateRawArguments: true,
      },
      {
        name: "desktop_look",
        description: "Look",
        inputSchema: z.strictObject({}),
        validateRawArguments: true,
      },
      {
        name: "desktop_empty_look",
        description: "Empty look",
        inputSchema: z.strictObject({}),
        validateRawArguments: true,
      },
      {
        name: "desktop_boom",
        description: "Boom",
        inputSchema: z.strictObject({}),
        validateRawArguments: true,
      },
    ],
    invoke: async (name, args) => {
      if (name === "desktop_entry_metadata") {
        seenArgs.push(args);
        return { handle, nested: [handle], note: "opaque" };
      }
      if (name === "desktop_look")
        return desktopObservation({
          png: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
          data: { kind: "observation", title: "safe" },
          isCurrent: () => true,
        });
      if (name === "desktop_empty_look")
        return desktopObservation({
          png: new Uint8Array([1, 2, 3]),
          data: undefined,
          isCurrent: () => true,
        });
      throw new Error(`Cannot move ${handle} with ${"Bearer abcdefghijklmnop123456"}`);
    },
  };
  const binding = createAnalysisToolBinding(
    depsWith({ getSessionToolBinding: () => sessionBinding }),
  );

  const metadata = await binding.invoke(
    "replay_tool",
    { toolName: "desktop_entry_metadata", arguments: { entry: handle }, reason: "inspect" },
    call,
  );
  const metadataJson = JSON.stringify(metadata);
  expect(metadataJson).not.toContain(handle);
  expect(seenArgs).toEqual([{ entry: handle }]);
  expect(metadata).toMatchObject({
    ok: true,
    outcome: "returned",
    arguments: { entry: alias },
    result: { handle: alias, nested: [alias], note: "opaque" },
  });

  const look = await binding.invoke(
    "replay_tool",
    { toolName: "desktop_look", reason: "look" },
    call,
  );
  expect(look).toMatchObject({
    ok: true,
    result: { kind: "observation", title: "safe" },
  });
  expect(JSON.stringify(look)).not.toContain("png");

  const emptyLook = await binding.invoke(
    "replay_tool",
    { toolName: "desktop_empty_look", reason: "look" },
    call,
  );
  expect(emptyLook).toMatchObject({ ok: true, result: "[image only]" });

  const failed = await binding.invoke(
    "replay_tool",
    { toolName: "desktop_boom", reason: "check error path" },
    call,
  );
  const failedJson = JSON.stringify(failed);
  expect(failed).toMatchObject({
    ok: false,
    toolName: "desktop_boom",
    outcome: "threw",
    durationMs: expect.any(Number),
    error: { name: "Error" },
  });
  expect(failedJson).not.toContain(handle);
  expect(failedJson).not.toContain("abcdefghijklmnop123456");
  expect(failedJson).toContain(alias);
  expect(failedJson).toContain("Bearer [redacted]");
});

test("replay_tool detects protected fields, protects typed text, and omits it from arguments and results", async () => {
  const protectedTexts: string[] = [];
  const sessionBinding: OperatorToolBinding = {
    tools: [
      {
        name: "desktop_type_text",
        description: "Type",
        inputSchema: z.strictObject({ element: z.string(), text: z.string() }),
        validateRawArguments: true,
      },
      {
        name: "desktop_inspect_elements",
        description: "Inspect",
        inputSchema: z.strictObject({}),
        validateRawArguments: true,
      },
    ],
    invoke: async (name, args) => {
      if (name === "desktop_type_text")
        return {
          kind: "refused",
          cause: "protected",
          reason: "The field is protected",
          echoed: (args as { text: string }).text,
        };
      return {
        ok: true,
        elements: [{ id: "field-1", role: "password", states: ["secure", "focused"] }],
      };
    },
  };
  const binding = createAnalysisToolBinding(
    depsWith({
      getSessionToolBinding: () => sessionBinding,
      onProtectText: (text) => protectedTexts.push(text),
    }),
  );

  const refused = await binding.invoke(
    "replay_tool",
    {
      toolName: "desktop_type_text",
      arguments: { element: "pw", text: "hunter2-protected" },
      reason: "test protection",
    },
    call,
  );
  expect(protectedTexts).toContain("hunter2-protected");
  expect(refused).toMatchObject({
    ok: false,
    toolName: "desktop_type_text",
    outcome: "refused",
    protectedField: true,
    arguments: { element: { characters: 2 }, text: { characters: 17 } },
    result: {
      kind: "refused",
      cause: "protected",
      reason: "The field is protected",
      echoed: "[redacted]",
    },
  });
  expect(JSON.stringify(refused)).not.toContain("hunter2-protected");

  const elementState = await binding.invoke(
    "replay_tool",
    {
      toolName: "desktop_type_text",
      arguments: { element: "field-1", text: "state-secret-42" },
      reason: "test element state",
    },
    call,
  );
  expect(protectedTexts).toContain("state-secret-42");
  expect(elementState).toMatchObject({ protectedField: true });

  const sinkProtected: string[] = [];
  const remove = addDiagnosticSink({
    record: () => undefined,
    protect: (text) => sinkProtected.push(text),
  });
  try {
    const fallbackBinding = createAnalysisToolBinding(
      depsWith({ getSessionToolBinding: () => sessionBinding }),
    );
    await fallbackBinding.invoke(
      "replay_tool",
      {
        toolName: "desktop_type_text",
        arguments: { element: "pw", text: "sink-protected-text" },
        reason: "test fallback protection",
      },
      call,
    );
    expect(sinkProtected).toContain("sink-protected-text");
  } finally {
    remove();
  }
});

test("inspect_session_state exposes voiceTriggers telemetry and scrubs secrets from trigger text", async () => {
  const secret = "sk-proj-1234567890abcdefghij";
  const binding = createAnalysisToolBinding(
    depsWith({
      getSessionState: () => ({
        ...snapshot,
        voiceTriggers: {
          assistantName: "Kate",
          enterPhrases: ["enter analysis mode", "freeze all motor functions"],
          exitPhrases: ["exit analysis mode", "exit analysis mode and forget this"],
          splitAddressWindowMs: 8_000,
          priorAddressActive: false,
          recentEvaluations: [
            {
              at: "2026-12-18T03:20:00.000Z",
              startMs: 1000,
              endMs: 2500,
              inAnalysisMode: false,
              matched: false,
              reason: "extra_trailing_words",
              detail: `Matched "Kate" + trigger, but extra trailing tokens (${secret}) followed.`,
              rawText: `Kate, enter analysis mode ${secret}`,
              cleanedText: `Kate, enter analysis mode ${secret}`,
            },
          ],
        },
      }),
    }),
  );

  const result = await binding.invoke("inspect_session_state", {}, call);
  const json = JSON.stringify(result);
  expect(json).not.toContain(secret);
  expect(result).toMatchObject({
    voiceTriggers: {
      assistantName: "Kate",
      splitAddressWindowMs: 8_000,
      recentEvaluations: [
        {
          matched: false,
          reason: "extra_trailing_words",
          rawText: "Kate, enter analysis mode [redacted key]",
          localTime: expect.any(String),
        },
      ],
    },
  });
});

test("analysis tools enrich timed telemetry with local clock formatting and human duration strings", async () => {
  const nowMs = Date.parse("2026-12-18T05:15:00.000Z"); // 06:15 in Europe/Madrid (UTC+1)
  const sameDayMs = Date.parse("2026-12-18T04:05:00.000Z"); // 05:05 in Europe/Madrid
  const yesterdayMs = Date.parse("2026-12-17T21:34:00.000Z"); // 22:34 on Dec 17 in Europe/Madrid
  const olderMs = Date.parse("2026-12-15T20:10:00.000Z"); // 21:10 on Dec 15 in Europe/Madrid

  expect(formatAnalysisLocalTime(sameDayMs, nowMs, "Europe/Madrid", "en")).toBe("5:05 AM");
  expect(formatAnalysisLocalTime(yesterdayMs, nowMs, "Europe/Madrid", "en")).toBe(
    "yesterday, 10:34 PM",
  );
  expect(formatAnalysisLocalTime(olderMs, nowMs, "Europe/Madrid", "en")).toBe("Dec 15, 9:10 PM");
  expect(formatAnalysisLocalTime(sameDayMs, nowMs, "Europe/Madrid", "es-ES")).toBe("05:05");
  expect(formatAnalysisLocalTime(yesterdayMs, nowMs, "Europe/Madrid", "es-ES")).toBe("ayer, 22:34");
  expect(buildAnalysisLocalClock(nowMs, "Europe/Madrid", "en")).toEqual({
    timeZone: "Europe/Madrid",
    localNow: "6:15 AM",
    localDate: "2026-12-18",
  });
  expect(formatAnalysisDuration(328, "en")).toBe("5 minutes and 28 seconds");
  expect(formatAnalysisDuration(328, "es-ES")).toBe("5 minutos y 28 segundos");
  expect(formatAnalysisDuration(60, "en")).toBe("1 minute");
  expect(formatAnalysisDuration(45, "es-ES")).toBe("45 segundos");
  expect(formatAnalysisDuration(Number.NaN, "en")).toBe("0 seconds");
  expect(formatAnalysisDuration(Number.POSITIVE_INFINITY, "es-ES")).toBe("0 segundos");

  // DST transitions in Europe/Madrid: fall-back (25h day) and day after spring-forward (23h previous day).
  const fallBackNow = Date.parse("2026-10-25T22:30:00.000Z"); // 2026-10-25 23:30 CET
  const fallBackYesterday = Date.parse("2026-10-24T18:00:00.000Z"); // 2026-10-24 20:00 CEST
  expect(formatAnalysisLocalTime(fallBackYesterday, fallBackNow, "Europe/Madrid", "en")).toBe(
    "yesterday, 8:00 PM",
  );
  const afterSpringNow = Date.parse("2026-03-29T22:30:00.000Z"); // 2026-03-30 00:30 CEST
  const springYesterday = Date.parse("2026-03-29T18:00:00.000Z"); // 2026-03-29 20:00 CEST
  const springTwoDaysAgo = Date.parse("2026-03-28T18:00:00.000Z"); // 2026-03-28 19:00 CET
  expect(formatAnalysisLocalTime(springYesterday, afterSpringNow, "Europe/Madrid", "en")).toBe(
    "yesterday, 8:00 PM",
  );
  expect(formatAnalysisLocalTime(springTwoDaysAgo, afterSpringNow, "Europe/Madrid", "en")).toBe(
    "Mar 28, 7:00 PM",
  );

  const spatialRing = new SpatialTraceRing({ now: () => sameDayMs });
  spatialRing.record("session-a", { kind: "pose", pose: { headingDeg: 90 } });
  const recorder: FlightRecorderReader = {
    query: () => ({
      sessionId: "session-a",
      totalRecorded: 1,
      retained: 1,
      evicted: 0,
      events: [{ seq: 0, at: new Date(yesterdayMs).toISOString(), timestampMs: yesterdayMs }],
    }),
  };
  const binding = createAnalysisToolBinding(
    depsWith({
      locale: "es-ES",
      timeZone: "Europe/Madrid",
      now: () => nowMs,
      flightRecorder: recorder,
      spatialTrace: spatialRing,
      usage: {
        callRollup: () =>
          ({
            totalCostUsd: 0.0318,
            voiceCostUsd: 0.02,
            llmCostUsd: 0.0118,
            totalTokens: 1200,
            cachedInputTokens: 0,
            subscriptionTokens: 0,
            voice: { activeSeconds: 328, pausedSeconds: 0 },
          }) as never,
        monthlyRollup: () => ({ month: "2026-12", totalCostUsd: 1.5 }) as never,
      },
    }),
  );

  expect(await binding.invoke("inspect_flight_recorder", {}, call)).toMatchObject({
    timeZone: "Europe/Madrid",
    localNow: "06:15",
    events: [{ localTime: "ayer, 22:34" }],
  });
  expect(await binding.invoke("inspect_spatial_history", {}, call)).toMatchObject({
    timeZone: "Europe/Madrid",
    localNow: "06:15",
    entries: [{ localTime: "05:05" }],
  });
  expect(await binding.invoke("inspect_usage_cost", {}, call)).toMatchObject({
    available: true,
    callDurationFormatted: "5 minutos y 28 segundos",
    callCostFormatted: "3 céntimos",
    monthlyCostFormatted: "1,50 dólares",
  });

  expect(formatAnalysisCost(0, "en")).toBe("0 cents");
  expect(formatAnalysisCost(Number.NaN, "es-ES")).toBe("0 céntimos");
  expect(formatAnalysisCost(0.002, "en")).toBe("under 1 cent");
  expect(formatAnalysisCost(0.002, "es-ES")).toBe("menos de 1 céntimo");
  expect(formatAnalysisCost(0.01, "en")).toBe("1 cent");
  expect(formatAnalysisCost(0.01, "es-ES")).toBe("1 céntimo");
  expect(formatAnalysisCost(0.0318, "en")).toBe("3 cents");
  expect(formatAnalysisCost(0.996, "en")).toBe("$1");
  expect(formatAnalysisCost(0.996, "es-ES")).toBe("1 dólar");
  expect(formatAnalysisCost(1.42, "en")).toBe("$1.42");
  expect(formatAnalysisCost(1.42, "es-ES")).toBe("1,42 dólares");
  expect(formatAnalysisCost(2, "en")).toBe("$2");
  expect(formatAnalysisCost(2, "es-ES")).toBe("2 dólares");
});

test("buildAnalysisTurnSnapshot pre-hydrates grounded state, scrubs secrets, trims oversized history, and survives state errors", async () => {
  const secret = "sk-live-super-secret-value-999";
  const spatial = new SpatialTraceRing();
  spatial.record("session-a", {
    timestampMs: Date.parse("2026-12-19T11:04:00.000Z"),
    kind: "turn",
    turnDescription: `looked east toward harbor ${secret}`,
  });

  const hugeEvents = Array.from({ length: 10 }, (_, index) => ({
    at: "2026-12-19T11:00:00.000Z",
    category: "gateway",
    type: `event.${index}`,
    detail: `payload-${index}-${"x".repeat(600)}-${secret}`,
  }));

  const text = await buildAnalysisTurnSnapshot(
    depsWith({
      timeZone: "Europe/Madrid",
      locale: "en",
      now: () => Date.parse("2026-12-19T11:05:00.000Z"),
      getSecrets: () => [secret],
      spatialTrace: spatial,
      flightRecorder: {
        query: () => ({
          sessionId: "session-a",
          events: hugeEvents,
        }),
      },
      getSessionState: () => ({
        ...snapshot,
        clock: buildAnalysisLocalClock(
          Date.parse("2026-12-19T11:05:00.000Z"),
          "Europe/Madrid",
          "en",
        ),
        register: `warm ${secret}`,
      }),
    }),
  );

  expect(text).toContain("<<<snapshot");
  expect(text).toContain("snapshot>>>");
  expect(text).not.toContain(secret);
  expect(text).toContain("12:05 PM");
  expect(text).toContain("looked east toward harbor");
  expect(text).toContain('"recentSpatial"');
  expect(text.length).toBeLessThan(5_600);
  expect(text).toContain('"sessionState"');

  const errorSnapshot = await buildAnalysisTurnSnapshot(
    depsWith({
      getSessionState: () => {
        throw new Error(`state failed ${secret}`);
      },
      getSecrets: () => [secret],
    }),
  );
  expect(errorSnapshot).toContain('"available":false');
  expect(errorSnapshot).not.toContain(secret);
});

const snapshotPayload = (text: string) => {
  const start = text.indexOf("<<<snapshot\n");
  const end = text.lastIndexOf("\nsnapshot>>>");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return text.slice(start + "<<<snapshot\n".length, end);
};

const longToolNames = (count: number, tag: string) =>
  Array.from({ length: count }, (_, index) => `${tag}_tool_${index}_${"n".repeat(40)}`);

const numericPayload = (length: number, offset: number) =>
  Array.from({ length }, (_, index) => offset * 1_000 + index);

test("a pre-hydrated snapshot with 220+ bound tools stays valid, parseable JSON inside the prompt budget", async () => {
  const boundSessionTools = longToolNames(220, "bound");
  const availableReplayTools = longToolNames(220, "replay");

  const text = await buildAnalysisTurnSnapshot(
    depsWith({
      now: () => Date.parse("2026-12-19T11:05:00.000Z"),
      getSessionState: () => ({ ...snapshot, boundSessionTools, availableReplayTools }),
    }),
  );

  const payload = snapshotPayload(text);
  expect(payload.length).toBeLessThanOrEqual(4_800);
  const parsed = JSON.parse(payload) as {
    sessionState: { sessionId: string; availableReplayTools: unknown };
    omissions: Array<{
      field: string;
      reason: string;
      omittedCount?: number;
      totalCount?: number;
      retrieveWith?: string;
    }>;
  };
  expect(parsed.sessionState.sessionId).toBe("session-a");
  expect(JSON.stringify(parsed.sessionState.availableReplayTools).length).toBeLessThanOrEqual(
    1_200,
  );

  const byField = (field: string) => parsed.omissions.find((item) => item.field === field);
  expect(byField("sessionState.boundSessionTools")).toMatchObject({
    reason: "budget",
    totalCount: 220,
    retrieveWith: "inspect_session_state",
  });
  expect(byField("sessionState.boundSessionTools")!.omittedCount).toBeGreaterThan(0);
  expect(byField("sessionState.availableReplayTools")).toMatchObject({
    reason: "budget",
    totalCount: 220,
    retrieveWith: "inspect_session_state",
  });
  expect(byField("sessionState.availableReplayTools")!.omittedCount).toBeGreaterThan(0);
});

test("pathological telemetry still serializes as valid, budgeted JSON with accurate omissions", async () => {
  const secret = "sk-pathological-secret-456";
  const events = Array.from({ length: 300 }, (_, index) => ({
    at: "2026-12-19T11:00:00.000Z",
    category: "gateway",
    type: `event.${index}`,
    detail: `${"x".repeat(800)} ${secret}`,
  }));
  const plugins = Array.from({ length: 300 }, (_, index) => ({
    name: `plugin_${index}_${"p".repeat(60)}`,
    displayName: `Plugin number ${index} ${"d".repeat(60)}`,
    permissionTier: "read",
    oauthStatus: "connected",
  }));
  const subagents = Array.from({ length: 120 }, (_, index) => ({
    agentId: `agent-${index}`,
    taskName: `task ${index} ${"t".repeat(60)}`,
    agentType: "scout",
    plugins: Array.from(
      { length: 20 },
      (_unused, pluginIndex) => `plugin_${pluginIndex}_${"q".repeat(40)}`,
    ),
    status: "running",
  }));

  const text = await buildAnalysisTurnSnapshot(
    depsWith({
      now: () => Date.parse("2026-12-19T11:05:00.000Z"),
      getSecrets: () => [secret],
      flightRecorder: { query: () => ({ sessionId: "session-a", events }) },
      spatialTrace: {
        query: () =>
          ({
            sessionId: "session-a",
            entries: Array.from({ length: 40 }, (_, index) => ({
              seq: index,
              at: "2026-12-19T11:00:00.000Z",
              timestampMs: Date.parse("2026-12-19T11:00:00.000Z") + index,
              kind: "pose",
              turnDescription: `entry ${index} ${"s".repeat(400)}`,
            })),
          }) as never,
      },
      getSessionState: () => ({
        ...snapshot,
        register: `register ${"r".repeat(40_000)}`,
        clock: buildAnalysisLocalClock(
          Date.parse("2026-12-19T11:05:00.000Z"),
          "Europe/Madrid",
          "en",
        ),
        tasks: {
          active: {
            taskId: "task-1",
            commandId: "cmd-1",
            instruction: `do the thing ${"i".repeat(40_000)}`,
            state: "running",
          },
          waiting: { state: "queued", instruction: `queued ${"w".repeat(40_000)}` },
        },
        boundSessionTools: longToolNames(500, "bound"),
        availableReplayTools: longToolNames(500, "replay"),
        plugins: { enabled: plugins, activeSubagents: subagents },
        voiceCallControls: {
          endVoiceCallBoundOnOperator: true,
          gatewayHangupRoutingEnabled: true,
          spokenFarewellClientActive: true,
        },
        voiceTriggers: {
          assistantName: "Kate",
          enterPhrases: ["enter analysis mode"],
          exitPhrases: ["exit analysis mode"],
          splitAddressWindowMs: 8_000,
          priorAddressActive: false,
          recentEvaluations: Array.from({ length: 30 }, (_, index) => ({
            at: "2026-12-18T03:20:00.000Z",
            startMs: index,
            endMs: index + 1,
            inAnalysisMode: true,
            matched: true,
            kind: "enter" as const,
            via: "direct" as const,
            rawText: "raw",
            cleanedText: "cleaned",
          })),
        },
      }),
    }),
  );

  const payload = snapshotPayload(text);
  expect(text).not.toContain(secret);
  expect(payload.length).toBeLessThanOrEqual(4_800);

  const parsed = JSON.parse(payload) as {
    sessionState: {
      sessionId: string;
      analysisMode: boolean;
      standby: boolean;
      clock?: { localNow: string };
      desktopAccess: { mode: string };
      camera: { active: boolean };
      tasks: { active: { taskId: string; instruction: string }; waiting: { state: string } };
      voiceCallControls: { endVoiceCallBoundOnOperator: boolean };
      plugins?: { enabled: unknown; activeSubagents: unknown };
      boundSessionTools?: unknown;
      availableReplayTools?: unknown;
      voiceTriggers?: { recentEvaluations: unknown };
      register?: string;
    };
    recentFlightEvents?: { events: unknown[] };
    recentSpatial?: { entries: unknown[] };
    omissions: Array<{
      field: string;
      reason: string;
      omittedCount?: number;
      totalCount?: number;
      retrieveWith?: string;
    }>;
  };

  // Core identity and control state survive compaction unchanged.
  expect(parsed.sessionState).toMatchObject({
    sessionId: "session-a",
    analysisMode: true,
    standby: false,
    clock: { localNow: "12:05 PM" },
    desktopAccess: { mode: "read" },
    camera: { active: true },
    tasks: { active: { taskId: "task-1" }, waiting: { state: "queued" } },
    voiceCallControls: { endVoiceCallBoundOnOperator: true },
  });
  expect(parsed.sessionState.tasks.active.instruction.length).toBeLessThan(2_000);
  expect(parsed.sessionState.register!.length).toBeLessThan(2_000);
  expect(JSON.stringify(parsed.sessionState.plugins).length).toBeLessThan(1_500);
  expect(JSON.stringify(parsed.sessionState.boundSessionTools).length).toBeLessThan(1_200);
  expect(JSON.stringify(parsed.sessionState.availableReplayTools).length).toBeLessThan(1_200);
  expect(JSON.stringify(parsed.sessionState.voiceTriggers!.recentEvaluations).length).toBeLessThan(
    1_000,
  );
  expect(JSON.stringify(parsed.recentFlightEvents ?? { events: [] }).length).toBeLessThan(4_000);
  expect(JSON.stringify(parsed.recentSpatial ?? { entries: [] }).length).toBeLessThan(1_500);

  // Every compaction is named, counted, and points at the tool that can retrieve the full data.
  const fields = new Map(parsed.omissions.map((item) => [item.field, item]));
  const expectOmission = (field: string, retrieveWith: string) => {
    const item = fields.get(field);
    expect(item).toBeDefined();
    expect(item!.reason).toBe("budget");
    expect(item!.retrieveWith).toBe(retrieveWith);
    expect(item!.omittedCount ?? 0).toBeGreaterThan(0);
    expect(item!.totalCount ?? 0).toBeGreaterThanOrEqual(item!.omittedCount ?? 0);
  };
  expectOmission("recentFlightEvents.events", "inspect_flight_recorder");
  expectOmission("recentSpatial.entries", "inspect_spatial_history");
  expectOmission("sessionState.voiceTriggers.recentEvaluations", "inspect_session_state");
  expectOmission("sessionState.plugins.enabled", "inspect_session_state");
  expectOmission("sessionState.plugins.activeSubagents", "inspect_subagents");
  expectOmission("sessionState.boundSessionTools", "inspect_session_state");
  expectOmission("sessionState.availableReplayTools", "inspect_session_state");
});

test("adversarial numeric payloads compact structurally instead of slicing the JSON text", async () => {
  const text = await buildAnalysisTurnSnapshot(
    depsWith({
      now: () => Date.parse("2026-12-19T11:05:00.000Z"),
      flightRecorder: {
        query: () => ({
          sessionId: "session-a",
          events: Array.from({ length: 80 }, (_, index) => ({
            seq: index,
            payload: numericPayload(200, index),
          })),
        }),
      },
      spatialTrace: {
        query: () =>
          ({
            sessionId: "session-a",
            entries: Array.from({ length: 20 }, (_, index) => ({
              seq: index,
              at: "2026-12-19T11:00:00.000Z",
              timestampMs: Date.parse("2026-12-19T11:00:00.000Z") + index,
              kind: "pose",
              payload: numericPayload(400, index),
            })),
          }) as never,
      },
      getSessionState: () => ({
        ...snapshot,
        camera: { active: true, spatial: { samples: numericPayload(4_000, 1) } as never },
        tasks: {
          active: {
            taskId: "task-1",
            commandId: "cmd-1",
            instruction: "Check state",
            state: "running",
          },
          waiting: null,
        },
        boundSessionTools: [],
        availableReplayTools: [],
        voiceCallControls: {
          endVoiceCallBoundOnOperator: false,
          gatewayHangupRoutingEnabled: true,
          spokenFarewellClientActive: true,
        },
      }),
    }),
  );

  const payload = snapshotPayload(text);
  expect(payload.length).toBeLessThanOrEqual(4_800);
  const parsed = JSON.parse(payload) as {
    sessionState: {
      sessionId: string;
      analysisMode: boolean;
      standby: boolean;
      register: string;
      desktopAccess: { mode: string; appName: string };
      camera: { active: boolean; spatial?: unknown };
      tasks: { active: { taskId: string; state: string } };
      clock?: { localNow: string };
      voiceCallControls?: { gatewayHangupRoutingEnabled: boolean };
    };
    omissions: Array<{ field: string; reason: string; retrieveWith?: string }>;
  };

  // Core spoken-answer state is intact; only the oversized payloads were dropped.
  expect(parsed.sessionState).toMatchObject({
    sessionId: "session-a",
    analysisMode: true,
    standby: false,
    register: "host-diagnostic",
    desktopAccess: { mode: "read", appName: "Finder" },
    camera: { active: true },
    tasks: { active: { taskId: "task-1", state: "running" } },
    voiceCallControls: { gatewayHangupRoutingEnabled: true },
  });
  expect(parsed.sessionState.camera.spatial).toBeUndefined();
  const fields = new Set(parsed.omissions.map((item) => item.field));
  expect(fields.has("sessionState.camera.spatial")).toBe(true);
  expect(
    parsed.omissions.find((item) => item.field === "sessionState.camera.spatial")!.retrieveWith,
  ).toBe("inspect_live_video");
  expect(fields.has("recentFlightEvents.events")).toBe(true);
  expect(fields.has("recentSpatial.entries")).toBe(true);
});

test("paired plugin and tool compaction omits only fields that were actually trimmed", async () => {
  const text = await buildAnalysisTurnSnapshot(
    depsWith({
      now: () => Date.parse("2026-12-19T11:05:00.000Z"),
      getSessionState: () => ({
        ...snapshot,
        plugins: {
          enabled: Array.from({ length: 40 }, (_, index) => ({
            name: `plugin-${index}-${"x".repeat(40)}`,
            displayName: `Plugin ${index}`,
            permissionTier: "allow_low_risk",
            oauthStatus: "connected",
          })),
          activeSubagents: [],
        },
        boundSessionTools: Array.from({ length: 120 }, (_, index) => `tool_bound_${index}`),
        availableReplayTools: [],
      }),
    }),
  );

  const payload = snapshotPayload(text);
  expect(payload.length).toBeLessThanOrEqual(4_800);
  const parsed = JSON.parse(payload) as {
    omissions?: Array<{ field: string; omittedCount?: number; totalCount?: number }>;
  };
  const fields = new Set((parsed.omissions ?? []).map((item) => item.field));
  expect(fields.has("sessionState.plugins.enabled")).toBe(true);
  expect(fields.has("sessionState.plugins.activeSubagents")).toBe(false);
  expect(fields.has("sessionState.availableReplayTools")).toBe(false);
});

test("oversized getSessionState failure preserves available:false instead of fabricating mode flags", async () => {
  const oversized = {
    message: "snapshot fetch failed",
    samples: numericPayload(4_000, 1),
  };
  const text = await buildAnalysisTurnSnapshot(
    depsWith({
      now: () => Date.parse("2026-12-19T11:05:00.000Z"),
      getSessionState: () => {
        throw oversized;
      },
    }),
  );

  const payload = snapshotPayload(text);
  expect(payload.length).toBeLessThanOrEqual(4_800);
  const parsed = JSON.parse(payload) as {
    sessionState: { available?: boolean; error?: unknown; analysisMode?: boolean };
    omissions?: Array<{ field: string }>;
  };
  expect(parsed.sessionState.available).toBe(false);
  expect(parsed.sessionState.analysisMode).toBeUndefined();
  expect(JSON.stringify(parsed.sessionState.error)).toContain("snapshot fetch failed");
  expect((parsed.omissions ?? []).some((item) => item.field === "sessionState.error")).toBe(true);
});

test("inspect_live_video returns grounded video/frame/WebRTC stats, scrubs secrets & coordinates, and degrades gracefully", async () => {
  const nowMs = Date.parse("2026-12-19T14:30:10.000Z");
  const frameMs = Date.parse("2026-12-19T14:30:08.500Z");
  const compactionMs = Date.parse("2026-12-19T14:29:40.000Z");
  const secretKey = "sk-livevideo-secret-9876543210abcdef";

  // 1. Graceful unavailable fallback when liveVideoInspector is omitted.
  const withoutInspector = createAnalysisToolBinding(depsWith());
  expect(await withoutInspector.invoke("inspect_live_video", {}, call)).toEqual({
    sessionId: "session-a",
    available: false,
    activeSource: "none",
    cameraActive: false,
    reason: "Live video telemetry is not configured for this daemon.",
  });

  // 2. Graceful unavailable fallback when inspector returns undefined.
  const emptyInspector = createAnalysisToolBinding(
    depsWith({
      liveVideoInspector: { inspect: () => undefined },
    }),
  );
  expect(await emptyInspector.invoke("inspect_live_video", {}, call)).toMatchObject({
    sessionId: "session-a",
    available: false,
    activeSource: "none",
    cameraActive: false,
  });

  // 3. Full grounded telemetry with privacy filtering (strips raw coords/image bytes) + secret scrubbing.
  const binding = createAnalysisToolBinding(
    depsWith({
      locale: "en",
      timeZone: "UTC",
      now: () => nowMs,
      liveVideoInspector: {
        inspect: () =>
          ({
            activeSource: "camera",
            cameraActive: true,
            recentCompaction: {
              timestampMs: compactionMs,
              beforeRatio: 0.89,
              afterRatio: 0.31,
            },
            latestFrame: {
              timestampMs: frameMs,
              width: 1280,
              height: 720,
              facing: "user",
              jpeg: "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==",
              pose: {
                facing: "user",
                headingDeg: 182.4,
                headingSector: "facing S (~182°)",
                pitchDeg: -4.5,
                motionStable: true,
                locationSource: "gps",
                accuracyM: 8.2,
                latitude: 40.416775,
                longitude: -3.70379,
                coords: { lat: 40.416775, lng: -3.70379 },
              },
            },
            outboundWebRtc: {
              bytesSent: 512_000,
              framesEncoded: 90,
              framesSent: 88,
              fps: 14.86,
              codec: "video/H264",
              currentDirection: "sendonly",
              reportedAtMs: nowMs - 500,
            },
            note: `H.264 stream active with key ${secretKey}`,
          }) as never,
      },
    }),
  );

  const result = await binding.invoke("inspect_live_video", {}, call);
  const serialized = JSON.stringify(result);

  expect(result).toMatchObject({
    sessionId: "session-a",
    available: true,
    activeSource: "camera",
    cameraActive: true,
    // Inherited from getSessionState() when omitted by the inspector:
    standby: false,
    liveContextUsageRatio: 0.42,
    recentCompaction: {
      timestampMs: compactionMs,
      beforeRatio: 0.89,
      afterRatio: 0.31,
      localTime: expect.any(String),
    },
    latestFrame: {
      timestampMs: frameMs,
      ageMs: 1500,
      dimensions: { width: 1280, height: 720 },
      facing: "user",
      localTime: expect.any(String),
      pose: {
        facing: "user",
        headingDeg: 182.4,
        headingSector: "facing S (~182°)",
        pitchDeg: -4.5,
        motionStable: true,
        locationSource: "gps",
        accuracyM: 8.2,
      },
    },
    outboundWebRtc: {
      bytesSent: 512_000,
      framesEncoded: 90,
      framesSent: 88,
      fps: 14.9,
      codec: "video/H264",
      currentDirection: "sendonly",
      reportedAtMs: nowMs - 500,
      localTime: expect.any(String),
    },
    note: "H.264 stream active with key [redacted key]",
  });

  // Never leaks raw coordinates, image bytes, or unredacted secrets.
  expect(serialized).not.toContain("40.416775");
  expect(serialized).not.toContain("-3.70379");
  expect(serialized).not.toContain("latitude");
  expect(serialized).not.toContain("longitude");
  expect(serialized).not.toContain("data:image/jpeg");
  expect(serialized).not.toContain(secretKey);

  // 4. Screen share active with camera off & standby=true override.
  const screenBinding = createAnalysisToolBinding(
    depsWith({
      now: () => nowMs,
      liveVideoInspector: {
        inspect: () => ({
          activeSource: "screen",
          cameraActive: false,
          standby: true,
          liveContextUsageRatio: 0.15,
          latestFrame: null,
          outboundWebRtc: {
            bytesSent: 1024,
            framesEncoded: 4,
            framesSent: 4,
            fps: 2,
            codec: "video/H264",
            currentDirection: "sendonly",
          },
        }),
      },
    }),
  );
  expect(await screenBinding.invoke("inspect_live_video", {}, call)).toMatchObject({
    available: true,
    activeSource: "screen",
    cameraActive: false,
    standby: true,
    liveContextUsageRatio: 0.15,
    latestFrame: null,
    outboundWebRtc: {
      bytesSent: 1024,
      framesEncoded: 4,
      framesSent: 4,
      fps: 2,
      codec: "video/H264",
      currentDirection: "sendonly",
    },
  });

  // 5. Rejects extra arguments and blocks recursive replay_tool invocation.
  expect(await binding.invoke("inspect_live_video", { extra: true }, call)).toMatchObject({
    ok: false,
    outcome: "denied",
    code: "INVALID_ARGUMENTS",
  });
  expect(
    await binding.invoke(
      "replay_tool",
      { toolName: "inspect_live_video", reason: "recursive video check" },
      call,
    ),
  ).toMatchObject({
    ok: false,
    outcome: "denied",
    code: "ANALYSIS_TOOL_BLOCKED",
  });
});

test("inspect_live_video passes rich sender/diagnosis/preSwapSnapshot fields through with full privacy scrubbing, including after turn snapshot compaction", async () => {
  const nowMs = Date.parse("2026-12-19T14:35:00.000Z");
  const capturedAtMs = Date.parse("2026-12-19T14:34:20.000Z");
  const secretToken = "sk-preswap-secret-abcdef1234567890";
  const dataUri = `data:image/jpeg;base64,${"A".repeat(120)}`;

  const richDeps = depsWith({
    locale: "en",
    timeZone: "UTC",
    now: () => nowMs,
    getSecrets: () => [secretToken],
    getSessionState: () => ({
      ...snapshot,
      camera: {
        active: true,
        spatial: { samples: numericPayload(4_000, 1) } as never,
      },
      boundSessionTools: longToolNames(220, "bound"),
      availableReplayTools: longToolNames(220, "replay"),
    }),
    liveVideoInspector: {
      inspect: () =>
        ({
          activeSource: "camera",
          cameraActive: true,
          videoTransmitting: false,
          standby: false,
          paused: false,
          perceptionVerified: false,
          diagnosis: "shown_before_swap",
          localBuffer: {
            framesBuffered: 14,
            denseFrames: 8,
            keyFrames: 6,
            oldestFrameAtMs: 0,
            newestFrameAtMs: 12_000,
            lastLocalFrameAtMs: nowMs - 2_000,
            retentionMs: 600_000,
            forgot: false,
            jpeg: dataUri,
            latitude: 40.416775,
          },
          historyStatus: "available",
          historicalLookbackAvailable: true,
          preSwapFramesAvailable: true,
          preSwapSnapshot: {
            capturedAtMs,
            previousProviderSessionId: "ps-pre-swap-1",
            source: "camera",
            cameraId: "cam-swap-1",
            watchInstructions: `Watch router LED near lat=40.416775, lon=-3.70379 using ${secretToken}`,
            recentVisualContext: `Saw label at 40.416775, -3.70379 with embedded ${dataUri}`,
            outboundRtpProgressing: true,
            bytesSent: 240_000,
            framesEncoded: 72,
            framesSent: 70,
            fps: 14.44,
            codec: "video/H264",
            localFramesCount: 12,
            lastLocalFrameAtMs: capturedAtMs - 300,
            swapSceneAtMs: 10_000,
            oldestLocalFrameAtMs: 0,
            preSwapEstimatedVideoActiveSeconds: 18.25,
            reason: "analysis-enter",
            latitude: 40.416775,
            longitude: -3.70379,
            coords: { lat: 40.416775, lng: -3.70379 },
            jpeg: dataUri,
          },
          estimatedVideoActiveSeconds: 18.25,
          meteringLabel: "local_estimated_outbound_video_seconds",
          outboundWebRtc: {
            bytesSent: 0,
            framesEncoded: 0,
            framesSent: 0,
            fps: null,
            codec: "video/H264",
            currentDirection: "sendonly",
            reportedAtMs: nowMs - 400,
            lastProgressAtMs: null,
            outboundProgressing: false,
          },
          note: `Pre-swap frames retained near 40.416775, -3.70379 (${secretToken})`,
        }) as never,
    },
  });

  // 1) Under PR #332 snapshot compaction, pre-hydrated snapshot stays <= 4,800 chars and points at inspect_live_video.
  const turnSnapshot = await buildAnalysisTurnSnapshot(richDeps);
  const compactPayload = snapshotPayload(turnSnapshot);
  expect(compactPayload.length).toBeLessThanOrEqual(4_800);
  const parsedTurn = JSON.parse(compactPayload) as {
    omissions: Array<{ field: string; retrieveWith?: string }>;
  };
  expect(
    parsedTurn.omissions.find((item) => item.field === "sessionState.camera.spatial")?.retrieveWith,
  ).toBe("inspect_live_video");

  // 2) Invoking inspect_live_video returns all rich fields intact while scrubbing every secret, coordinate, and data URI.
  const binding = createAnalysisToolBinding(richDeps);
  const inspected = await binding.invoke("inspect_live_video", {}, call);
  const serialized = JSON.stringify(inspected);

  expect(inspected).toMatchObject({
    sessionId: "session-a",
    available: true,
    activeSource: "camera",
    cameraActive: true,
    videoTransmitting: false,
    standby: false,
    paused: false,
    perceptionVerified: false,
    diagnosis: "shown_before_swap",
    localBuffer: {
      framesBuffered: 14,
      denseFrames: 8,
      keyFrames: 6,
      oldestFrameAtMs: 0,
      newestFrameAtMs: 12_000,
      lastLocalFrameAtMs: nowMs - 2_000,
      retentionMs: 600_000,
      forgot: false,
    },
    historyStatus: "available",
    historicalLookbackAvailable: true,
    preSwapFramesAvailable: true,
    preSwapSnapshot: {
      capturedAtMs,
      previousProviderSessionId: "ps-pre-swap-1",
      source: "camera",
      cameraId: "cam-swap-1",
      outboundRtpProgressing: true,
      bytesSent: 240_000,
      framesEncoded: 72,
      framesSent: 70,
      fps: 14.4,
      codec: "video/H264",
      localFramesCount: 12,
      swapSceneAtMs: 10_000,
      oldestLocalFrameAtMs: 0,
      preSwapEstimatedVideoActiveSeconds: 18.25,
      reason: "analysis-enter",
    },
    estimatedVideoActiveSeconds: 18.25,
    meteringLabel: "local_estimated_outbound_video_seconds",
    outboundWebRtc: {
      bytesSent: 0,
      framesEncoded: 0,
      framesSent: 0,
      lastProgressAtMs: null,
      outboundProgressing: false,
    },
  });

  // Zero leakage of secrets, coordinates (labeled, pair, or object keys), or base64 data URIs.
  expect(serialized).not.toContain(secretToken);
  expect(serialized).not.toContain("40.416775");
  expect(serialized).not.toContain("-3.70379");
  expect(serialized).not.toContain("latitude");
  expect(serialized).not.toContain("longitude");
  expect(serialized).not.toContain("data:image/jpeg");
  expect(serialized).not.toContain("AAAAAAAAAAAA");
});

test("runtime wires service.inspectLiveVideo into analysisCoordinator.ask", async () => {
  const runtimeSource = await Bun.file(new URL("./runtime.ts", import.meta.url)).text();
  expect(runtimeSource).toContain(
    "liveVideoInspector: { inspect: (sid) => service.inspectLiveVideo(sid) }",
  );
});

test("spoken inspectors follow a tapped turn unless the question explicitly selects another", async () => {
  const ledger = new AnalysisTurnLedger();
  try {
    const older = ledger.startTurn("session-a", { heardTranscript: "Older" })!;
    const latest = ledger.startTurn("session-a", { heardTranscript: "Latest" })!;
    const selectors: unknown[] = [];
    const binding = createAnalysisToolBinding(
      depsWith({
        turnLedger: ledger,
        companion: {
          selectedTurnId: latest,
          selectTurn: ({ turnId }) => ({ ok: true, selectedTurnId: turnId }),
        },
        contextLedger: {
          inspect(_id, selection) {
            selectors.push(selection);
            return { available: false, atTurn: null, unknowns: [] };
          },
        },
      }),
    );
    expect(await binding.invoke("select_analysis_turn", { turnId: older }, call)).toMatchObject({
      ok: true,
    });
    expect(await binding.invoke("inspect_turn", {}, call)).toMatchObject({
      turn: { turnId: older },
    });
    expect(await binding.invoke("inspect_turn", { offsetFromLatest: 0 }, call)).toMatchObject({
      turn: { turnId: latest },
    });
    await binding.invoke("inspect_context_at_turn", {}, call);
    await binding.invoke("inspect_context_at_turn", { turnId: latest }, call);
    expect(selectors).toEqual([{ turnId: older }, { turnId: latest }]);
    const expired = createAnalysisToolBinding(
      depsWith({
        turnLedger: ledger,
        companion: {
          selectedTurnId: null,
          selectionExpired: true,
          selectTurn: () => ({ ok: false }),
        },
      }),
    );
    expect(await expired.invoke("inspect_turn", {}, call)).toMatchObject({
      available: false,
      turn: null,
    });
    expect(await expired.invoke("inspect_turn", { offsetFromLatest: 0 }, call)).toMatchObject({
      turn: { turnId: latest },
    });
  } finally {
    ledger.close();
  }
});

test("select_analysis_turn syncs assistant highlight, blocks recursive replay, and exposes selectedTurnId in snapshot", async () => {
  const calls: Array<{ turnId: string | null; view?: string }> = [];
  const binding = createAnalysisToolBinding(
    depsWith({
      companion: {
        selectTurn(input) {
          calls.push(input);
          return {
            ok: true,
            selectedTurnId: input.turnId,
            selectedView: input.view ?? "inspector",
            revision: 3,
          };
        },
      },
      getSessionState: () => ({
        sessionId: "session-a",
        analysisMode: true,
        standby: false,
        desktopAccess: { mode: "read", expired: false, held: false },
        camera: { active: false },
        tasks: {},
        availableReplayTools: [],
        selectedTurnId: "turn-42",
        selectedView: "inspector",
      }),
    }),
  );

  expect(
    await binding.invoke("select_analysis_turn", { turnId: "turn-42", view: "inspector" }, call),
  ).toEqual({
    ok: true,
    selectedTurnId: "turn-42",
    selectedView: "inspector",
    revision: 3,
  });
  expect(calls).toEqual([{ turnId: "turn-42", view: "inspector" }]);

  // Recursive replay of select_analysis_turn is denied.
  expect(
    await binding.invoke(
      "replay_tool",
      { toolName: "select_analysis_turn", reason: "recursive test" },
      call,
    ),
  ).toMatchObject({
    ok: false,
    outcome: "denied",
    code: "ANALYSIS_TOOL_BLOCKED",
  });

  // Pre-hydrated snapshot carries UI-selected turnId into the next spoken Analysis Brain turn.
  const turnSnapshot = await buildAnalysisTurnSnapshot(
    depsWith({
      getSessionState: () => ({
        sessionId: "session-a",
        analysisMode: true,
        standby: false,
        desktopAccess: { mode: "read", expired: false, held: false },
        camera: { active: false },
        tasks: {},
        availableReplayTools: [],
        selectedTurnId: "turn-42",
        selectedView: "inspector",
      }),
    }),
  );
  expect(turnSnapshot).toContain('"selectedTurnId":"turn-42"');
  expect(turnSnapshot).toContain('"selectedView":"inspector"');
});
