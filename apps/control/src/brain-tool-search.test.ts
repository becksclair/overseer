import { expect, test } from "bun:test";
import type { OperatorToolBinding } from "@overseer/operator-contract";
import { z } from "zod";
import { NodeReplWorkerPool } from "./node-repl-worker.ts";
import {
  DEFAULT_CORE_BRAIN_TOOLS,
  DeferredToolRegistry,
  TOOL_SEARCH_TOOL_NAME,
} from "./brain-tool-search.ts";
import { toolNames } from "./phone-runtime-fixture.ts";

type ToolSpec = {
  name: string;
  description: string;
  schema: z.ZodType;
};

const coreSpecs: ToolSpec[] = [
  {
    name: "memory_recall",
    description: "Search long-term memory for relevant facts about the owner and past work.",
    schema: z.strictObject({
      query: z.string().min(1),
      limit: z.number().int().min(1).max(20).optional(),
    }),
  },
  {
    name: "list_plugins",
    description: "List installed plugins and whether they are enabled and connected.",
    schema: z.strictObject({ include_disabled: z.boolean().optional() }),
  },
  {
    name: "spawn_agent",
    description: "Spawn a focused subagent for a bounded task, optionally with plugin tools.",
    schema: z.strictObject({
      task_name: z.string().min(1).max(120),
      message: z.string().min(1).max(16_000),
      agent_type: z.enum(["plugin", "general"]).optional(),
      plugins: z.array(z.string().min(1)).max(6).optional(),
      wait: z.boolean().optional(),
    }),
  },
  {
    name: "send_input",
    description: "Send a follow-up message to an active subagent.",
    schema: z.strictObject({
      target: z.string().min(1),
      message: z.string().min(1),
      interrupt: z.boolean().optional(),
      wait: z.boolean().optional(),
    }),
  },
  {
    name: "wait_agent",
    description: "Wait for one or more active subagents to settle.",
    schema: z.strictObject({
      targets: z.array(z.string().min(1)).min(1).max(6),
      timeout_ms: z.number().int().optional(),
    }),
  },
  {
    name: "list_agents",
    description: "List subagents in the current session with their status.",
    schema: z.strictObject({ include_closed: z.boolean().optional() }),
  },
  {
    name: "read_agent",
    description: "Read a subagent summary, transcript, or recent event log.",
    schema: z.strictObject({
      target: z.string().min(1),
      include_transcript: z.boolean().optional(),
      include_events: z.boolean().optional(),
    }),
  },
  {
    name: "close_agent",
    description: "Close an active subagent and release its resources.",
    schema: z.strictObject({ target: z.string().min(1) }),
  },
  {
    name: "js",
    description: "Run JavaScript in the local Node REPL kernel for computation and data lookup.",
    schema: z.strictObject({ code: z.string().min(1).max(64_000) }),
  },
  {
    name: "end_phone_call",
    description: "End the current phone call immediately.",
    schema: z.strictObject({ reason: z.string().min(1).max(240) }),
  },
  {
    name: "send_dtmf",
    description: "Send DTMF digits to the active phone call.",
    schema: z.strictObject({
      digits: z.string().regex(/^[0-9*#,wW]{1,32}$/),
      pauseMs: z.number().int().min(50).max(2000).optional(),
    }),
  },
  {
    name: "end_voice_call",
    description: "End the active Overseer voice call cleanly after a brief goodbye.",
    schema: z.strictObject({ reason: z.string().trim().min(1).max(240).optional() }),
  },
];

const deferredSpecs: ToolSpec[] = [
  {
    name: "list_watch_rules",
    description:
      "List configured watch rules that monitor topics, threads, and conditions and notify when they change.",
    schema: z.strictObject({ include_paused: z.boolean().optional() }),
  },
  {
    name: "add_watch_rule",
    description:
      "Add a watch rule to monitor a topic, coding thread, or custom query and notify on matching updates.",
    schema: z.strictObject({
      description: z.string().min(1),
      query: z.string().min(1),
      interval_minutes: z.number().int().min(1).optional(),
      notify_channel: z.string().optional(),
    }),
  },
  {
    name: "remove_watch_rule",
    description: "Remove an existing watch rule by its identifier.",
    schema: z.strictObject({ rule_id: z.string().min(1) }),
  },
  {
    name: "create_reminder",
    description:
      "Create a scheduled reminder with a message, due time, timezone, and optional recurrence.",
    schema: z.strictObject({
      message: z.string().min(1),
      due_at: z.string().min(1),
      timezone: z.string().optional(),
      recurrence: z.enum(["none", "daily", "weekly", "monthly"]).optional(),
    }),
  },
  {
    name: "pause_reminder",
    description: "Pause or resume an existing scheduled reminder.",
    schema: z.strictObject({ reminder_id: z.string().min(1), paused: z.boolean() }),
  },
  {
    name: "move_reminder",
    description: "Reschedule an existing reminder to a new due date and time.",
    schema: z.strictObject({ reminder_id: z.string().min(1), due_at: z.string().min(1) }),
  },
  {
    name: "list_routines",
    description: "List scheduled recurring routines and their next occurrence.",
    schema: z.strictObject({ enabled_only: z.boolean().optional() }),
  },
  {
    name: "draft_message",
    description:
      "Draft an email or message for owner review; nothing is sent until the owner approves the draft card.",
    schema: z.strictObject({
      channel: z.enum(["email", "slack", "sms"]),
      recipient: z.string().min(1),
      subject: z.string().optional(),
      body: z.string().min(1),
    }),
  },
  {
    name: "fastmail_search_subjects",
    description: "Search Fastmail inbox message subjects for matching email threads.",
    schema: z.strictObject({
      subject: z.string().min(1),
      limit: z.number().int().max(10).optional(),
    }),
  },
  {
    name: "google_calendar_list_events",
    description: "List upcoming Google Calendar events and meetings in a time window.",
    schema: z.strictObject({
      time_min: z.string().optional(),
      time_max: z.string().optional(),
      calendar_id: z.string().optional(),
    }),
  },
  {
    name: "gmail_list_labels",
    description: "List Gmail labels and unread counts for inbox email triage.",
    schema: z.strictObject({ include_counts: z.boolean().optional() }),
  },
  {
    name: "obsidian_find_notes",
    description: "Search the Obsidian notes vault for notes matching a query.",
    schema: z.strictObject({
      query: z.string().min(1),
      limit: z.number().int().max(20).optional(),
    }),
  },
  {
    name: "obsidian_read_note",
    description: "Read the full content of one Obsidian note by path.",
    schema: z.strictObject({ path: z.string().min(1) }),
  },
  {
    name: "find_procedures",
    description: "Find saved procedures and playbooks that match a task or topic.",
    schema: z.strictObject({ query: z.string().min(1) }),
  },
  {
    name: "get_call_weather",
    description: "Get the current weather conditions and forecast for a location during a call.",
    schema: z.strictObject({
      location: z.string().min(1),
      days: z.number().int().min(1).max(7).optional(),
    }),
  },
  {
    name: "daemon_health",
    description: "Inspect daemon health, uptime, connected transports, and recent error counts.",
    schema: z.strictObject({ verbose: z.boolean().optional() }),
  },
  {
    name: "get_current_model",
    description: "Read the current Brain model selection and reasoning effort settings.",
    schema: z.strictObject({}),
  },
  {
    name: "session_voice_status",
    description: "Read voice session status, microphone state, and active call metadata.",
    schema: z.strictObject({ session_id: z.string().optional() }),
  },
  {
    name: "coding_start_job",
    description: "Start a background coding worker job to edit and test a repository thread.",
    schema: z.strictObject({
      repo_path: z.string().min(1),
      instruction: z.string().min(1),
      thread_id: z.string().optional(),
    }),
  },
  {
    name: "coding_job_status",
    description: "Inspect the status and output of a background coding worker job.",
    schema: z.strictObject({ job_id: z.string().min(1) }),
  },
  {
    name: "js_reset",
    description: "Reset the local Node REPL JavaScript kernel state and clear stored values.",
    schema: z.strictObject({}),
  },
  {
    name: "js_add_node_module_dir",
    description: "Add a trusted node module directory to the local Node REPL kernel.",
    schema: z.strictObject({ path: z.string().min(1) }),
  },
];

function definitions(specs: ToolSpec[]): OperatorToolBinding["tools"] {
  return specs.map((spec) => ({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.schema,
    validateRawArguments: true as const,
  }));
}

const allTools = definitions([...coreSpecs, ...deferredSpecs]);

function makeRegistryBinding() {
  const calls: { name: string; args: unknown }[] = [];
  const binding: OperatorToolBinding = {
    tools: allTools,
    async invoke(name, args) {
      calls.push({ name, args });
      return { kind: "result", tool: name, args };
    },
  };
  return { binding, calls };
}

function estimateTokens(tools: OperatorToolBinding["tools"]): number {
  const serialized = JSON.stringify(
    tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema.toJSONSchema({ io: "input" }),
    })),
  );
  return Math.ceil(serialized.length / 4);
}

test("wrapping a 34-tool registry defers schemas and cuts upfront tokens in half", () => {
  const { binding } = makeRegistryBinding();
  const registry = new DeferredToolRegistry();
  expect(binding.tools).toHaveLength(34);
  expect(DEFAULT_CORE_BRAIN_TOOLS.has("memory_recall")).toBe(true);
  expect(DEFAULT_CORE_BRAIN_TOOLS.has("js")).toBe(true);
  expect(DEFAULT_CORE_BRAIN_TOOLS.has("end_phone_call")).toBe(true);
  expect(DEFAULT_CORE_BRAIN_TOOLS.has("send_dtmf")).toBe(true);
  expect(DEFAULT_CORE_BRAIN_TOOLS.has("end_voice_call")).toBe(true);

  const beforeTokens = estimateTokens(binding.tools);
  const wrapped = registry.wrap(binding, { sessionId: "session-1", threadGeneration: 1 });
  const afterTokens = estimateTokens(wrapped.tools);

  expect(wrapped).not.toBe(binding);
  expect(toolNames(wrapped).toSorted()).toEqual(
    [
      ...binding.tools
        .filter((tool) => DEFAULT_CORE_BRAIN_TOOLS.has(tool.name))
        .map((tool) => tool.name),
      TOOL_SEARCH_TOOL_NAME,
    ].toSorted(),
  );
  expect(toolNames(wrapped)).toContain(TOOL_SEARCH_TOOL_NAME);
  expect(toolNames(wrapped)).toContain("end_phone_call");
  expect(toolNames(wrapped)).toContain("send_dtmf");
  expect(toolNames(wrapped)).toContain("end_voice_call");
  expect(toolNames(wrapped)).not.toContain("get_call_weather");
  expect(toolNames(wrapped)).not.toContain("draft_message");
  expect(afterTokens).toBeLessThan(beforeTokens);
  expect((beforeTokens - afterTokens) / beforeTokens).toBeGreaterThan(0.5);
});

const describeSearch = (wrapped: OperatorToolBinding) =>
  wrapped.tools.find((tool) => tool.name === TOOL_SEARCH_TOOL_NAME)?.description;

/** What `tool_search` says of itself when these tools are bound. */
function searchDescription(names: readonly string[], registry = new DeferredToolRegistry()) {
  const { binding } = makeRegistryBinding();
  const tools = names.map((name) => binding.tools.find((tool) => tool.name === name)!);
  const wrapped = registry.wrap({ ...binding, tools }, { sessionId: "s", threadGeneration: 1 });
  return describeSearch(wrapped);
}

test("tool_search names the tools behind it and nothing that is not there", async () => {
  const phone = searchDescription(["memory_recall", "draft_message", "list_watch_rules"]);
  expect(phone).toContain("Behind it for this request: draft_message, list_watch_rules.");
  for (const absent of ["Fastmail", "Gmail", "Calendar", "Obsidian", "memory_recall"])
    expect(phone).not.toContain(absent);
  expect(searchDescription(["memory_recall"])).toBeUndefined();
});

test("tool_search describes the same tools in the same words, whatever their order or use", async () => {
  const registry = new DeferredToolRegistry();
  const { binding } = makeRegistryBinding();
  const options = { sessionId: "s", threadGeneration: 1 };
  const first = registry.wrap(binding, options);
  const before = describeSearch(first);
  expect(before).toBeString();
  await first.invoke(TOOL_SEARCH_TOOL_NAME, { query: "watch rules" }, { toolCallId: "s1" });
  expect(registry.loadedTools("s", 1)).toContain("list_watch_rules");
  expect(describeSearch(first)).toBe(before!);
  const later = registry.wrap({ ...binding, tools: binding.tools.toReversed() }, options);
  expect(describeSearch(later)).toBe(before!);
});

test("core tools execute with zero tool_search calls while unloaded deferred tools are denied", async () => {
  const { binding, calls } = makeRegistryBinding();
  const registry = new DeferredToolRegistry();
  const wrapped = registry.wrap(binding, { sessionId: "session-1", threadGeneration: 1 });

  const recalled = await wrapped.invoke(
    "memory_recall",
    { query: "deploy checklist" },
    { toolCallId: "call-1" },
  );
  expect(recalled).toMatchObject({ kind: "result", tool: "memory_recall" });

  const spawned = await wrapped.invoke(
    "spawn_agent",
    { task_name: "check", message: "check the build" },
    { toolCallId: "call-2" },
  );
  expect(spawned).toMatchObject({ kind: "result", tool: "spawn_agent" });
  expect(calls.map((call) => call.name)).toEqual(["memory_recall", "spawn_agent"]);
  expect(registry.loadedTools("session-1", 1)).toEqual([]);

  const denied = await wrapped.invoke("get_call_weather", {}, { toolCallId: "call-3" });
  expect(denied).toEqual({
    kind: "denied",
    reason: 'Tool "get_call_weather" is deferred; call tool_search first to load it.',
  });
  expect(calls).toHaveLength(2);
});

test("tool_search discovers deferred tools by natural language queries through BM25", async () => {
  const queries: { query: string; expected: string }[] = [
    { query: "weather", expected: "get_call_weather" },
    { query: "reminder", expected: "create_reminder" },
    { query: "watch rule", expected: "list_watch_rules" },
    { query: "calendar", expected: "google_calendar_list_events" },
    { query: "coding", expected: "coding_start_job" },
    { query: "git branch", expected: "coding_start_job" },
    { query: "shell command", expected: "coding_start_job" },
    { query: "email draft", expected: "draft_message" },
    { query: "obsidian notes", expected: "obsidian_find_notes" },
    { query: "daemon health", expected: "daemon_health" },
    { query: "voice session", expected: "session_voice_status" },
    { query: "current model", expected: "get_current_model" },
  ];

  for (const { query, expected } of queries) {
    const { binding } = makeRegistryBinding();
    const registry = new DeferredToolRegistry();
    const wrapped = registry.wrap(binding, { sessionId: "session-q", threadGeneration: 1 });
    const result = (await wrapped.invoke(
      TOOL_SEARCH_TOOL_NAME,
      { query, limit: 5 },
      { toolCallId: `search-${query}` },
    )) as {
      kind: string;
      loaded: { name: string; description: string; parameters: Record<string, unknown> }[];
      totalDeferredRemaining: number;
    };
    expect(result.kind).toBe("result");
    expect(result.loaded.some((tool) => tool.name === expected)).toBe(true);
    const match = result.loaded.find((tool) => tool.name === expected)!;
    expect(match.description.length).toBeGreaterThan(0);
    expect(match.parameters).toMatchObject({ type: "object" });
    expect(match.parameters).not.toHaveProperty("$schema");
    expect(result.totalDeferredRemaining).toBe(20 - result.loaded.length);
    expect(registry.loadedTools("session-q", 1)).toEqual(result.loaded.map((tool) => tool.name));
  }
});

test("a search for her JavaScript session says that she has it", async () => {
  const pool = new NodeReplWorkerPool({
    binaryPath: "node_repl",
    spawnProcess: () => {
      throw new Error("Nothing runs here");
    },
  });
  const session = pool.bind({ sessionId: "session-js" })!.tools;
  const { binding } = makeRegistryBinding();
  const others = binding.tools.filter(({ name }) => !session.some((tool) => tool.name === name));
  const wrapped = new DeferredToolRegistry().wrap(
    { ...binding, tools: [...others, ...session] },
    { sessionId: "session-js", threadGeneration: 1 },
  );
  expect(toolNames(wrapped)).toEqual(expect.arrayContaining(session.map(({ name }) => name)));

  const search = async (query: string) =>
    (await wrapped.invoke(TOOL_SEARCH_TOOL_NAME, { query }, { toolCallId: query })) as {
      loaded: { name: string }[];
      alreadyYours?: string[];
    };
  for (const query of [
    "node_repl",
    "node repl",
    "js",
    "javascript",
    "JavaScript REPL",
    "persistent javascript session",
    "run code",
    "execute a script",
    "calculate",
    "make a chart",
    "edit an image",
    "read a PDF",
  ])
    expect([query, (await search(query)).alreadyYours]).toEqual([
      query,
      expect.arrayContaining(["js"]),
    ]);

  // What it already has takes no place from what a search is to load.
  const mail = await search("email draft");
  expect(mail.loaded.map(({ name }) => name)).toContain("draft_message");
  expect(mail.alreadyYours ?? []).not.toContain("draft_message");
});

test("loaded deferred tools persist per generation, reset on new generation, and call clear helpers", async () => {
  const first = makeRegistryBinding();
  const registry = new DeferredToolRegistry();
  const loadedCallbacks: string[][] = [];
  const wrapped1 = registry.wrap(first.binding, {
    sessionId: "session-1",
    threadGeneration: 1,
    onToolsLoaded: (names) => loadedCallbacks.push(names),
  });

  const search = (await wrapped1.invoke(
    TOOL_SEARCH_TOOL_NAME,
    { query: "weather" },
    { toolCallId: "call-1" },
  )) as { kind: string; loaded: { name: string }[] };
  expect(search.kind).toBe("result");
  expect(toolNames(wrapped1)).toContain("get_call_weather");
  expect(registry.loadedTools("session-1", 1)).toContain("get_call_weather");
  expect(loadedCallbacks).toHaveLength(1);
  expect(loadedCallbacks[0]).toContain("get_call_weather");

  const loadedNow = await wrapped1.invoke(
    "get_call_weather",
    { location: "Brisbane" },
    { toolCallId: "call-2" },
  );
  expect(loadedNow).toMatchObject({ kind: "result", tool: "get_call_weather" });
  expect(first.calls.map((call) => call.name)).toEqual(["get_call_weather"]);

  const repeat = await wrapped1.invoke(
    TOOL_SEARCH_TOOL_NAME,
    { query: "weather" },
    { toolCallId: "call-3" },
  );
  expect(repeat).toMatchObject({ kind: "result" });
  expect(loadedCallbacks).toHaveLength(1);

  const second = makeRegistryBinding();
  const wrappedSameGeneration = registry.wrap(second.binding, {
    sessionId: "session-1",
    threadGeneration: 1,
  });
  expect(toolNames(wrappedSameGeneration)).toContain("get_call_weather");
  const direct = await wrappedSameGeneration.invoke(
    "get_call_weather",
    { location: "Brisbane" },
    { toolCallId: "call-4" },
  );
  expect(direct).toMatchObject({ kind: "result", tool: "get_call_weather" });

  const third = makeRegistryBinding();
  const wrappedNewGeneration = registry.wrap(third.binding, {
    sessionId: "session-1",
    threadGeneration: 2,
  });
  expect(toolNames(wrappedNewGeneration)).not.toContain("get_call_weather");
  expect(registry.loadedTools("session-1", 2)).toEqual([]);
  const denied = await wrappedNewGeneration.invoke(
    "get_call_weather",
    { location: "Brisbane" },
    { toolCallId: "call-5" },
  );
  expect(denied).toMatchObject({ kind: "denied" });
  expect(third.calls).toEqual([]);

  registry.clearGeneration("session-1", 1);
  expect(registry.loadedTools("session-1", 1)).toEqual([]);
  const wrappedAfterClear = registry.wrap(first.binding, {
    sessionId: "session-1",
    threadGeneration: 1,
  });
  expect(toolNames(wrappedAfterClear)).not.toContain("get_call_weather");
  await wrappedAfterClear.invoke(
    TOOL_SEARCH_TOOL_NAME,
    { query: "weather" },
    { toolCallId: "call-6" },
  );
  registry.wrap(first.binding, { sessionId: "session-2", threadGeneration: 1 });
  expect(registry.loadedTools("session-1", 1)).toContain("get_call_weather");
  expect(registry.loadedTools("session-2", 1)).toEqual([]);

  registry.clearSession("session-1");
  expect(registry.loadedTools("session-1", 1)).toEqual([]);
  expect(registry.loadedTools("session-2", 1)).toEqual([]);
});

test("desktop and window granted bindings pass through unwrapped", () => {
  const desktopBinding: OperatorToolBinding = {
    desktop: { isCurrent: () => true, beforeSend: async () => true },
    tools: allTools,
    async invoke() {
      return { kind: "result" };
    },
  };
  const windowBinding: OperatorToolBinding = {
    verifyObservation: async () => true,
    tools: allTools,
    async invoke() {
      return { kind: "result" };
    },
  };
  const coreOnly: OperatorToolBinding = {
    tools: definitions(coreSpecs),
    async invoke() {
      return { kind: "result" };
    },
  };
  const registry = new DeferredToolRegistry();
  expect(registry.wrap(desktopBinding, { sessionId: "s", threadGeneration: 1 })).toBe(
    desktopBinding,
  );
  expect(registry.wrap(windowBinding, { sessionId: "s", threadGeneration: 1 })).toBe(windowBinding);
  expect(registry.wrap(coreOnly, { sessionId: "s", threadGeneration: 1 })).toBe(coreOnly);
});

test("tool_search respects authorize/abort gates and tags untrustedToolNames as portable-mcp", async () => {
  const { binding } = makeRegistryBinding();
  const registry = new DeferredToolRegistry();
  let allow = false;
  const wrapped = registry.wrap(binding, {
    sessionId: "s-auth",
    threadGeneration: 1,
    untrustedToolNames: new Set(["get_call_weather"]),
    authorize: () => allow,
  });

  // Denied when unauthorized — must not mutate loaded state or active tools.
  const denied = await wrapped.invoke(
    TOOL_SEARCH_TOOL_NAME,
    { query: "weather" },
    { toolCallId: "a-1" },
  );
  expect(denied).toMatchObject({ kind: "denied" });
  expect(registry.loadedTools("s-auth", 1)).toEqual([]);

  // Denied when aborted.
  allow = true;
  const aborted = new AbortController();
  aborted.abort();
  const abortRes = await wrapped.invoke(
    TOOL_SEARCH_TOOL_NAME,
    { query: "weather" },
    { toolCallId: "a-2", signal: aborted.signal },
  );
  expect(abortRes).toMatchObject({ kind: "denied" });
  expect(registry.loadedTools("s-auth", 1)).toEqual([]);

  // Matching an untrusted tool returns source: "portable-mcp".
  const untrustedRes = await wrapped.invoke(
    TOOL_SEARCH_TOOL_NAME,
    { query: "weather" },
    { toolCallId: "a-3" },
  );
  expect(untrustedRes).toMatchObject({ kind: "untrusted", source: "portable-mcp" });

  // Matching only built-in local tools returns kind: "result".
  const localRes = await wrapped.invoke(
    TOOL_SEARCH_TOOL_NAME,
    { query: "watch rules" },
    { toolCallId: "a-4" },
  );
  expect(localRes).toMatchObject({ kind: "result" });
});
