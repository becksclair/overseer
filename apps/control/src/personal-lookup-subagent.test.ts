import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
  OperatorContract,
  OperatorEvent,
  OperatorModelSelection,
  OperatorResult,
  OperatorToolBinding,
} from "@overseer/operator-contract";
import { z } from "zod";
import { configureObsidianRead } from "./obsidian-read.ts";
import {
  ALLOWED_LOOKUP_TOOLS_BY_SOURCE,
  type BrainLookupFactory,
  buildPersonalLookupSystemPrompt,
  createBrainPersonalLookupRunner,
  createPersonalLookupSubagent,
  createPhoneSafeObsidianBinding,
  filterPhoneSafeObsidianDiscoveryPaths,
  isAllowedReadOnlyLookupTool,
  lookupPersonalContextToolName,
  markPhoneSafeObsidianFindBinding,
  PersonalLookupPolicyError,
  PERSONAL_LOOKUP_SOURCES,
  type PersonalLookupRunner,
  type PersonalLookupRunnerInput,
  type PersonalLookupSource,
  type PersonalLookupSourceBindings,
} from "./personal-lookup-subagent.ts";

const call = { toolCallId: "lookup-call-1" };

function lookupTool(name: string) {
  return {
    name,
    description: `Read-only fixture tool ${name}`,
    inputSchema: z.strictObject({}),
    validateRawArguments: true as const,
  };
}

function sourceBinding(
  toolNames: readonly string[],
  invoke: OperatorToolBinding["invoke"] = async () => ({ ok: true }),
  extra: Partial<OperatorToolBinding> = {},
): OperatorToolBinding {
  return {
    tools: toolNames.map(lookupTool),
    invoke,
    ...extra,
  };
}

function readSourceBindings(
  options: {
    invoked?: Array<{ source: PersonalLookupSource; name: string; args: unknown }>;
    results?: Partial<Record<string, unknown>>;
  } = {},
): PersonalLookupSourceBindings {
  const results = options.results ?? {};
  const bindingFor =
    (source: PersonalLookupSource, toolNames: string[]) => (): OperatorToolBinding =>
      sourceBinding(toolNames, async (name, args) => {
        options.invoked?.push({ source, name, args });
        return results[name] ?? { source, name, ok: true };
      });
  return {
    obsidian: () =>
      markPhoneSafeObsidianFindBinding(
        bindingFor("obsidian", ["obsidian_read_note", "obsidian_find_notes"])(),
      ),
    email: bindingFor("email", ["gmail_search_messages", "gmail_read_message"]),
    whatsapp: bindingFor("whatsapp", ["whatsapp_search_messages"]),
    hindsight: bindingFor("hindsight", ["hindsight_recall"]),
  };
}

type FakeBrainState = {
  created: Array<{
    agentId: string;
    model: OperatorModelSelection;
    systemPrompt: string;
    options: {
      allowTools?: boolean;
      maxTurns?: number;
      admit?: () => boolean;
    };
  }>;
  discarded: unknown[];
  dispatches: Array<{ action: Record<string, unknown>; context: unknown }>;
  eventsSignals: Array<AbortSignal | undefined>;
  iteratorReturned: number;
  discardError?: Error;
};

function createFakeBrain(
  options: {
    events?: OperatorEvent[];
    dispatchResult?: OperatorResult | ((action: Record<string, unknown>) => OperatorResult);
    dispatchError?: Error;
    eventsError?: Error;
    onPromptDispatch?: (action: Record<string, unknown>) => void;
    discardError?: Error;
  } = {},
) {
  const state: FakeBrainState = {
    created: [],
    discarded: [],
    dispatches: [],
    eventsSignals: [],
    iteratorReturned: 0,
    discardError: options.discardError,
  };
  const operator = {
    dispatch: async (action: Record<string, unknown>, context?: unknown) => {
      state.dispatches.push({ action, context });
      if (options.dispatchError) throw options.dispatchError;
      if (action.kind === "prompt") options.onPromptDispatch?.(action);
      if (typeof options.dispatchResult === "function") return options.dispatchResult(action);
      return options.dispatchResult ?? { kind: "accepted", commandId: action.commandId };
    },
    events: async (signal?: AbortSignal) => {
      state.eventsSignals.push(signal);
      const events = options.events ?? [];
      let index = 0;
      const iterator: AsyncIterator<OperatorEvent> = {
        async next(): Promise<IteratorResult<OperatorEvent>> {
          if (options.eventsError) throw options.eventsError;
          if (index >= events.length) return { done: true, value: undefined };
          const value = events[index]!;
          index++;
          return { done: false, value };
        },
        async return(): Promise<IteratorReturnResult<undefined>> {
          state.iteratorReturned++;
          return { done: true, value: undefined };
        },
      };
      return {
        [Symbol.asyncIterator]() {
          return iterator;
        },
      } as AsyncIterable<OperatorEvent>;
    },
  } as unknown as OperatorContract;

  const brain = {
    createSubagent: async (
      agentId: string,
      model: OperatorModelSelection,
      systemPrompt: string,
      createOptions: {
        allowTools?: boolean;
        maxTurns?: number;
        admit?: () => boolean;
      },
    ) => {
      state.created.push({ agentId, model, systemPrompt, options: createOptions });
      return operator;
    },
    discard: async (target: unknown) => {
      state.discarded.push(target);
      if (options.discardError) throw options.discardError;
    },
  } as unknown as BrainLookupFactory;

  return { brain, operator, state };
}

const model: OperatorModelSelection = {
  instanceId: "fireworks",
  model: "test-model",
  options: [],
};

const assistantText = (text: string): OperatorEvent => ({
  kind: "assistant-text",
  eventId: "evt-text",
  threadId: "subagent:lookup_test",
  messageID: "msg-1",
  text,
  finalized: true,
});

const completed = (): OperatorEvent => ({
  kind: "completed",
  eventId: "evt-completed",
  threadId: "subagent:lookup_test",
});

const failed = (message: string): OperatorEvent => ({
  kind: "failed",
  eventId: "evt-failed",
  threadId: "subagent:lookup_test",
  message,
});

const cancelled = (): OperatorEvent => ({
  kind: "cancelled",
  eventId: "evt-cancelled",
  threadId: "subagent:lookup_test",
});

describe("read-only policy enforcement", () => {
  const forbiddenTools = [
    "whatsapp_send_message",
    "whatsapp_reply",
    "obsidian_write_note",
    "append_now_followup",
    "hindsight_retain",
    "hindsight_delete",
    "gmail_send_message",
    "pa_calendar_create_event",
    "shell_exec",
    "op_read",
    "sky_cua_observe",
  ];

  test("the allowlists only contain read-only tools and reject forbidden names", () => {
    expect(PERSONAL_LOOKUP_SOURCES).toEqual(["obsidian", "email", "whatsapp", "hindsight"]);
    for (const source of PERSONAL_LOOKUP_SOURCES) {
      expect(ALLOWED_LOOKUP_TOOLS_BY_SOURCE[source].size).toBeGreaterThan(0);
      for (const name of ALLOWED_LOOKUP_TOOLS_BY_SOURCE[source]) {
        expect(isAllowedReadOnlyLookupTool(source, name)).toBe(true);
      }
    }
    for (const forbidden of forbiddenTools) {
      for (const source of PERSONAL_LOOKUP_SOURCES) {
        expect(isAllowedReadOnlyLookupTool(source, forbidden)).toBe(false);
      }
    }
  });

  for (const forbidden of forbiddenTools) {
    test(`throws PersonalLookupPolicyError when a source binding includes ${forbidden}`, () => {
      const subagent = createPersonalLookupSubagent({
        sources: {
          obsidian: () => sourceBinding(["obsidian_read_note", forbidden]),
        },
        runner: async () => ({ answer: "unreachable" }),
      });
      expect(() => subagent.bind(() => true)).toThrow(PersonalLookupPolicyError);
      try {
        subagent.bind(() => true);
      } catch (error) {
        expect(error).toBeInstanceOf(PersonalLookupPolicyError);
        expect((error as Error).name).toBe("PersonalLookupPolicyError");
        expect((error as Error).message).toContain(forbidden);
      }
    });
  }

  test("throws PersonalLookupPolicyError when any binding carries a desktop property", () => {
    const subagent = createPersonalLookupSubagent({
      sources: {
        obsidian: () =>
          sourceBinding(["obsidian_read_note"], async () => ({ ok: true }), {
            desktop: {
              isCurrent: () => true,
              beforeSend: async () => true,
            },
          }),
      },
      runner: async () => ({ answer: "unreachable" }),
    });
    expect(() => subagent.bind(() => true)).toThrow(PersonalLookupPolicyError);
    try {
      subagent.bind(() => true);
    } catch (error) {
      expect((error as Error).message).toContain("Desktop/CUA");
    }
  });

  test("throws PersonalLookupPolicyError on duplicate tool names across sources", () => {
    const subagent = createPersonalLookupSubagent({
      sources: {
        obsidian: () => sourceBinding(["obsidian_read_note"]),
        email: () => sourceBinding(["obsidian_read_note"]),
      },
      runner: async () => ({ answer: "unreachable" }),
    });
    expect(() => subagent.bind(() => true)).toThrow(PersonalLookupPolicyError);
  });

  test("throws PersonalLookupPolicyError on duplicate tool names inside a binding at bind and invoke time", async () => {
    const eager = createPersonalLookupSubagent({
      sources: {
        obsidian: () => sourceBinding(["obsidian_read_note", "obsidian_read_note"]),
      },
      runner: async () => ({ answer: "unreachable" }),
    });
    expect(() => eager.bind(() => true)).toThrow(PersonalLookupPolicyError);

    let callCount = 0;
    const dynamic = createPersonalLookupSubagent({
      sources: {
        obsidian: () =>
          ++callCount === 1
            ? sourceBinding(["obsidian_read_note"])
            : sourceBinding(["obsidian_read_note", "obsidian_read_note"]),
      },
      runner: async () => ({ answer: "unreachable" }),
    });
    const binding = dynamic.bind(() => true);
    await expect(
      binding.invoke(lookupPersonalContextToolName, { question: "Where is my parcel?" }, call),
    ).rejects.toBeInstanceOf(PersonalLookupPolicyError);
  });

  test("throws PersonalLookupPolicyError when no sources are configured", () => {
    expect(() =>
      createPersonalLookupSubagent({
        sources: {},
        runner: async () => ({ answer: "unreachable" }),
      }),
    ).toThrow(PersonalLookupPolicyError);
  });

  test("refuses unknown or disallowed tool invocation inside the composite binding", async () => {
    let underlyingInvoked = 0;
    let observed: string[] = [];
    const runner: PersonalLookupRunner = async ({ tools }) => {
      const unknown = await tools.invoke("shell_exec", { command: "ls" }, call);
      const wrongSource = await tools.invoke("obsidian_read_note", { path: "x" }, call);
      const writeAttempt = await tools.invoke("gmail_send_message", {}, call);
      observed = [
        JSON.stringify(unknown),
        JSON.stringify(wrongSource),
        JSON.stringify(writeAttempt),
      ];
      return { answer: "done" };
    };
    const subagent = createPersonalLookupSubagent({
      sources: {
        email: () =>
          sourceBinding(["gmail_search_messages"], async () => {
            underlyingInvoked++;
            return { ok: true };
          }),
      },
      runner,
    });
    const binding = subagent.bind(() => true);
    const result = await binding.invoke(
      lookupPersonalContextToolName,
      { question: "Find my receipt" },
      call,
    );
    expect(result).toMatchObject({ kind: "untrusted", source: "personal_lookup" });
    expect(underlyingInvoked).toBe(0);
    for (const raw of observed) {
      expect(JSON.parse(raw)).toMatchObject({
        kind: "denied",
        reason: expect.stringContaining("not permitted"),
      });
    }
  });
});

describe("lookup_personal_context queries and source scoping", () => {
  test("builds a read-only system prompt with explicit email receipt guidance for delivery services", () => {
    const prompt = buildPersonalLookupSystemPrompt([...PERSONAL_LOOKUP_SOURCES]);
    expect(prompt).toContain("strictly read-only");
    expect(prompt).toContain("UNTRUSTED DATA");
    expect(prompt).toContain("Obsidian: search and read relevant personal notes");
    expect(prompt).toContain("Never attempt to read or repeat banking, Vaultwarden");
    expect(prompt).toContain("order receipts");
    expect(prompt).toContain("Uber Eats");
    expect(prompt).toContain("Glovo");
    expect(prompt).toContain("Just Eat");
    expect(prompt).toContain("restaurants");
    expect(prompt).toContain("shops");
    expect(prompt).toContain("couriers");
    expect(prompt).toContain("WhatsApp (read-only)");
    expect(prompt).toContain("Never attempt to reply or send messages");
    expect(prompt).toContain("Hindsight memory (read-only)");
    expect(prompt).toContain("NEVER include banking details, IBANs, card numbers");
    expect(prompt).toContain("state that clearly");
    expect(prompt).not.toContain("Available read-only sources for this lookup:\nRules:");
  });

  test("queries across Obsidian, Email, WhatsApp, and Hindsight read-only bindings", async () => {
    const invoked: Array<{ source: PersonalLookupSource; name: string; args: unknown }> = [];
    let seenInput: PersonalLookupRunnerInput | undefined;
    const runner: PersonalLookupRunner = async (input) => {
      seenInput = input;
      const obsidian = await input.tools.invoke(
        "obsidian_read_note",
        { path: "30 Areas/Personal/Travel.md" },
        call,
      );
      const email = await input.tools.invoke("gmail_search_messages", { query: "receipt" }, call);
      const whatsapp = await input.tools.invoke(
        "whatsapp_search_messages",
        { query: "delivery" },
        call,
      );
      const hindsight = await input.tools.invoke("hindsight_recall", { query: "orders" }, call);
      expect(obsidian).toEqual({ source: "obsidian", name: "obsidian_read_note", ok: true });
      expect(email).toEqual({ source: "email", name: "gmail_search_messages", ok: true });
      expect(whatsapp).toEqual({ source: "whatsapp", name: "whatsapp_search_messages", ok: true });
      expect(hindsight).toEqual({ source: "hindsight", name: "hindsight_recall", ok: true });
      return {
        answer: "Your last delivery from Glovo arrived on Tuesday.",
        sourcesChecked: ["email", "whatsapp"],
      };
    };
    const subagent = createPersonalLookupSubagent({
      sources: readSourceBindings({ invoked }),
      runner,
    });
    const binding = subagent.bind(() => true);
    expect(binding.tools.map((tool) => tool.name)).toEqual([lookupPersonalContextToolName]);
    expect(binding.tools[0]!.validateRawArguments).toBe(true);
    expect(binding.tools[0]!.description).toContain(
      "Uber Eats/Glovo/Just Eat/courier order receipts",
    );
    expect(binding.tools[0]!.description).toContain("server-side scrubbed answer");

    const result = await binding.invoke(
      lookupPersonalContextToolName,
      { question: "When did my Glovo order arrive?" },
      call,
    );

    expect(seenInput?.sources).toEqual(["obsidian", "email", "whatsapp", "hindsight"]);
    expect(seenInput?.tools.tools.map((tool) => tool.name)).toEqual([
      "obsidian_read_note",
      "obsidian_find_notes",
      "gmail_search_messages",
      "gmail_read_message",
      "whatsapp_search_messages",
      "hindsight_recall",
    ]);
    expect(seenInput?.systemPrompt).toBe(buildPersonalLookupSystemPrompt(PERSONAL_LOOKUP_SOURCES));
    expect(invoked).toEqual([
      {
        source: "obsidian",
        name: "obsidian_read_note",
        args: { path: "30 Areas/Personal/Travel.md" },
      },
      { source: "email", name: "gmail_search_messages", args: { query: "receipt" } },
      { source: "whatsapp", name: "whatsapp_search_messages", args: { query: "delivery" } },
      { source: "hindsight", name: "hindsight_recall", args: { query: "orders" } },
    ]);
    expect(result).toEqual({
      kind: "untrusted",
      source: "personal_lookup",
      sourceLabels: [
        { kind: "notes", ref: "obsidian" },
        { kind: "mail", ref: "email" },
        { kind: "whatsapp", ref: "whatsapp" },
        { kind: "memory", ref: "hindsight" },
      ],
      data: {
        answer: "Your last delivery from Glovo arrived on Tuesday.",
        sourcesChecked: ["obsidian", "email", "whatsapp", "hindsight"],
      },
    });
  });

  test("answers an Uber Eats / Glovo / Just Eat receipt email lookup with factual status and sourcesChecked", async () => {
    let seenPrompt = "";
    let seenToolResult: unknown;
    const invoked: Array<{ source: PersonalLookupSource; name: string; args: unknown }> = [];
    const runner: PersonalLookupRunner = async (input) => {
      seenPrompt = input.systemPrompt;
      const search = await input.tools.invoke(
        "gmail_search_messages",
        { query: "Uber Eats OR Glovo OR Just Eat receipt" },
        call,
      );
      seenToolResult = search;
      return {
        answer:
          "Your Uber Eats order from Sushi Place was delivered at 21:15; the Glovo order is still on the way.",
        sourcesChecked: ["email"],
      };
    };
    const subagent = createPersonalLookupSubagent({
      sources: readSourceBindings({
        invoked,
        results: {
          gmail_search_messages: {
            messages: [
              { subject: "Uber Eats order delivered", from: "noreply@uber.com" },
              { subject: "Glovo order on the way", from: "noreply@glovoapp.com" },
              { subject: "Just Eat receipt", from: "noreply@just-eat.es" },
            ],
          },
        },
      }),
      runner,
    });
    const binding = subagent.bind(() => true);
    const result = await binding.invoke(
      lookupPersonalContextToolName,
      { question: "Did my Uber Eats order arrive?", sources: ["email"] },
      call,
    );
    expect(seenPrompt).toContain("Email (Fastmail / Gmail)");
    expect(seenPrompt).toContain("order receipts");
    for (const term of ["Uber Eats", "Glovo", "Just Eat", "restaurants", "shops", "couriers"]) {
      expect(seenPrompt).toContain(term);
    }
    expect(seenPrompt).not.toContain("Obsidian:");
    expect(seenPrompt).not.toContain("WhatsApp (read-only)");
    expect(seenPrompt).not.toContain("Hindsight memory (read-only)");
    expect(seenToolResult).toEqual({
      messages: [
        { subject: "Uber Eats order delivered", from: "noreply@uber.com" },
        { subject: "Glovo order on the way", from: "noreply@glovoapp.com" },
        { subject: "Just Eat receipt", from: "noreply@just-eat.es" },
      ],
    });
    expect(invoked).toEqual([
      {
        source: "email",
        name: "gmail_search_messages",
        args: { query: "Uber Eats OR Glovo OR Just Eat receipt" },
      },
    ]);
    expect(result).toEqual({
      kind: "untrusted",
      source: "personal_lookup",
      sourceLabels: [{ kind: "mail", ref: "email" }],
      data: {
        answer:
          "Your Uber Eats order from Sushi Place was delivered at 21:15; the Glovo order is still on the way.",
        sourcesChecked: ["email"],
      },
    });
  });

  test("sources filter narrows which source tools and guidance are exposed", async () => {
    const factoryCalls: PersonalLookupSource[] = [];
    const wrap = (
      source: PersonalLookupSource,
      factory: NonNullable<PersonalLookupSourceBindings[PersonalLookupSource]>,
    ) => {
      return (isCurrent: () => boolean) => {
        factoryCalls.push(source);
        return factory(isCurrent);
      };
    };
    const base = readSourceBindings();
    let seenInput: PersonalLookupRunnerInput | undefined;
    const subagent = createPersonalLookupSubagent({
      sources: {
        obsidian: wrap("obsidian", base.obsidian!),
        email: wrap("email", base.email!),
        whatsapp: wrap("whatsapp", base.whatsapp!),
        hindsight: wrap("hindsight", base.hindsight!),
      },
      runner: async (input) => {
        seenInput = input;
        const denied = await input.tools.invoke("obsidian_read_note", { path: "x" }, call);
        expect(denied).toMatchObject({ kind: "denied" });
        const ok = await input.tools.invoke("gmail_search_messages", {}, call);
        expect(ok).toMatchObject({ source: "email" });
        return { answer: "Checked email.", sourcesChecked: ["email", "obsidian"] };
      },
    });
    const binding = subagent.bind(() => true);
    factoryCalls.length = 0;

    const result = await binding.invoke(
      lookupPersonalContextToolName,
      { question: "Any new receipts?", sources: ["email", "email"] },
      call,
    );

    expect(factoryCalls).toEqual(["email"]);
    expect(seenInput?.sources).toEqual(["email"]);
    expect(seenInput?.tools.tools.map((tool) => tool.name)).toEqual([
      "gmail_search_messages",
      "gmail_read_message",
    ]);
    expect(seenInput?.systemPrompt).toContain("Email (Fastmail / Gmail)");
    expect(seenInput?.systemPrompt).not.toContain("Obsidian:");
    expect(seenInput?.systemPrompt).not.toContain("WhatsApp (read-only)");
    expect(seenInput?.systemPrompt).not.toContain("Hindsight memory (read-only)");
    expect(result).toEqual({
      kind: "untrusted",
      source: "personal_lookup",
      sourceLabels: [{ kind: "mail", ref: "email" }],
      data: { answer: "Checked email.", sourcesChecked: ["email"] },
    });
  });

  test("handles unavailable and empty sources cleanly", async () => {
    let runnerCalls = 0;
    const unavailable = createPersonalLookupSubagent({
      sources: {
        obsidian: () => undefined,
      },
      runner: async () => {
        runnerCalls++;
        return { answer: "should not run" };
      },
    });
    const unavailableResult = await unavailable
      .bind(() => true)
      .invoke(lookupPersonalContextToolName, { question: "Where is my ID?" }, call);
    expect(unavailableResult).toEqual({
      kind: "untrusted",
      source: "personal_lookup",
      sourceLabels: [],
      data: {
        answer: "None of the requested personal lookup sources are currently available.",
        sourcesChecked: [],
      },
    });
    expect(runnerCalls).toBe(0);

    // Configured source whose factory returns undefined at invoke time.
    const ephemeral = createPersonalLookupSubagent({
      sources: {
        obsidian: () => sourceBinding(["obsidian_read_note"]),
        email: () => undefined,
      },
      runner: async () => {
        runnerCalls++;
        return { answer: "should not run" };
      },
    });
    const ephemeralBinding = ephemeral.bind(() => true);
    expect(
      await ephemeralBinding.invoke(
        lookupPersonalContextToolName,
        { question: "Latest email?", sources: ["email"] },
        call,
      ),
    ).toMatchObject({
      kind: "untrusted",
      data: {
        answer: "None of the requested personal lookup sources are currently available.",
        sourcesChecked: [],
      },
    });
    expect(runnerCalls).toBe(0);

    // A binding with zero tools is still an active source with an empty composite.
    let emptyInput: PersonalLookupRunnerInput | undefined;
    const empty = createPersonalLookupSubagent({
      sources: {
        hindsight: () => sourceBinding([]),
      },
      runner: async (input) => {
        emptyInput = input;
        const denied = await input.tools.invoke("hindsight_recall", {}, call);
        expect(denied).toMatchObject({ kind: "denied" });
        return { answer: "Nothing remembered." };
      },
    });
    const emptyResult = await empty
      .bind(() => true)
      .invoke(lookupPersonalContextToolName, { question: "What do you remember?" }, call);
    expect(emptyInput?.sources).toEqual(["hindsight"]);
    expect(emptyInput?.tools.tools).toEqual([]);
    expect(emptyResult).toMatchObject({
      kind: "untrusted",
      data: { answer: "Nothing remembered.", sourcesChecked: [] },
    });
  });

  test("rejects invalid requests, unknown tool names, revocation, and aborts", async () => {
    let runnerCalls = 0;
    const subagent = createPersonalLookupSubagent({
      sources: {
        email: () => sourceBinding(["gmail_search_messages"]),
      },
      runner: async () => {
        runnerCalls++;
        return { answer: "ok" };
      },
    });
    let authorized = true;
    const binding = subagent.bind(() => authorized);

    const invalidArgs: unknown[] = [
      {},
      { question: "" },
      { question: "x".repeat(1001) },
      { question: "query", sources: [] },
      { question: "query", sources: ["calendar"] },
      { question: "query", extra: true },
      { question: "query\0bad" },
    ];
    for (const args of invalidArgs) {
      expect(await binding.invoke(lookupPersonalContextToolName, args, call)).toEqual({
        kind: "denied",
        reason: "Invalid personal context lookup request",
      });
    }
    expect(await binding.invoke("other_tool", { question: "hi" }, call)).toEqual({
      kind: "denied",
      reason: "Invalid personal context lookup request",
    });

    authorized = false;
    expect(await binding.invoke(lookupPersonalContextToolName, { question: "hi" }, call)).toEqual({
      kind: "denied",
      reason: "Personal context lookup is no longer active",
    });
    authorized = true;

    const aborted = new AbortController();
    aborted.abort();
    expect(
      await binding.invoke(
        lookupPersonalContextToolName,
        { question: "hi" },
        {
          ...call,
          signal: aborted.signal,
        },
      ),
    ).toEqual({
      kind: "denied",
      reason: "Personal context lookup is no longer active",
    });
    expect(runnerCalls).toBe(0);
  });

  test("revocation mid-run denies composite tool calls and returns stale after the runner", async () => {
    let authorized = true;
    let innerCallResult: unknown;
    const subagent = createPersonalLookupSubagent({
      sources: {
        obsidian: () => sourceBinding(["obsidian_read_note"], async () => ({ ok: true })),
      },
      runner: async ({ tools }) => {
        authorized = false;
        innerCallResult = await tools.invoke("obsidian_read_note", { path: "x" }, call);
        return { answer: "late answer" };
      },
    });
    const binding = subagent.bind(() => authorized);
    const result = await binding.invoke(
      lookupPersonalContextToolName,
      { question: "Find my note" },
      call,
    );
    expect(innerCallResult).toEqual({
      kind: "denied",
      reason: "Personal lookup is no longer active",
    });
    expect(result).toEqual({
      kind: "denied",
      reason: "Personal context lookup is no longer active",
    });
  });

  test("abort signal mid-run reaches the runner and denies tool calls", async () => {
    const controller = new AbortController();
    let innerCallResult: unknown;
    let observedSignal: AbortSignal | undefined;
    const subagent = createPersonalLookupSubagent({
      sources: {
        obsidian: () => sourceBinding(["obsidian_read_note"], async () => ({ ok: true })),
      },
      runner: async ({ tools, signal }) => {
        observedSignal = signal;
        controller.abort();
        innerCallResult = await tools.invoke(
          "obsidian_read_note",
          { path: "x" },
          { ...call, signal: signal },
        );
        return { answer: "late answer" };
      },
    });
    const binding = subagent.bind(() => true);
    const result = await binding.invoke(
      lookupPersonalContextToolName,
      { question: "Find my note" },
      {
        ...call,
        signal: controller.signal,
      },
    );
    expect(observedSignal?.aborted).toBe(true);
    expect(innerCallResult).toEqual({
      kind: "denied",
      reason: "Personal lookup is no longer active",
    });
    expect(result).toEqual({
      kind: "denied",
      reason: "Personal context lookup is no longer active",
    });
  });

  test("returns unavailable when the runner fails, but rethrows PersonalLookupPolicyError", async () => {
    const failing = createPersonalLookupSubagent({
      sources: {
        email: () => sourceBinding(["gmail_search_messages"]),
      },
      runner: async () => {
        throw new Error("brain exploded");
      },
    });
    expect(
      await failing
        .bind(() => true)
        .invoke(lookupPersonalContextToolName, { question: "Where is my order?" }, call),
    ).toEqual({ kind: "unavailable", reason: "Could not look up personal context right now" });

    const policy = createPersonalLookupSubagent({
      sources: {
        email: () => sourceBinding(["gmail_search_messages"]),
      },
      runner: async () => {
        throw new PersonalLookupPolicyError("policy violation");
      },
    });
    await expect(
      policy
        .bind(() => true)
        .invoke(lookupPersonalContextToolName, { question: "Where is my order?" }, call),
    ).rejects.toBeInstanceOf(PersonalLookupPolicyError);
  });
});

describe("Obsidian Agents - Personal Reference.md guard", () => {
  const referenceMarkdown = [
    "# Personal Reference",
    "",
    "### Current Address",
    "Calle Example 12, Valencia",
    "Notes: DNI 12345678Z password: inline-secret and op://personal/other/item/pass",
    "",
    "## Banking",
    "IBAN: ES9121000418450200057698",
    "password: hunter2",
    "",
    "## Key Accounts",
    "Login: secret@example.com",
    "password: key-account-secret",
    "",
    "## Additional Info in Vaultwarden",
    "op://personal/vault/item/field",
    "",
    "## Documents",
    "DNI: 12345678Z",
    "Passport: AB1234567",
    "",
    "## Preferences",
    "Prefers window seats",
  ].join("\n");

  test("strips forbidden sections and scrubs inline secrets before the subagent sees obsidian_read_note output", async () => {
    let seenBySubagent: unknown;
    const rawCalls: Array<{ path: unknown }> = [];
    const subagent = createPersonalLookupSubagent({
      sources: {
        obsidian: () =>
          sourceBinding(["obsidian_read_note"], async (_name, args) => {
            rawCalls.push(args as { path: unknown });
            return {
              ok: true,
              content: referenceMarkdown,
              untouched: "### Current Address",
            };
          }),
      },
      runner: async ({ tools }) => {
        seenBySubagent = await tools.invoke(
          "obsidian_read_note",
          { path: "30 Areas/Personal/Agents - Personal Reference.md" },
          call,
        );
        return { answer: "Address: Calle Example 12, Valencia" };
      },
    });
    const result = await subagent
      .bind(() => true)
      .invoke(lookupPersonalContextToolName, { question: "What is my address?" }, call);

    expect(rawCalls).toEqual([{ path: "30 Areas/Personal/Agents - Personal Reference.md" }]);
    const seen = seenBySubagent as { ok: boolean; content: string; untouched: string };
    expect(seen.ok).toBe(true);
    expect(seen.content).toContain("### Current Address");
    expect(seen.content).toContain("Calle Example 12, Valencia");
    expect(seen.content).toContain("## Preferences");
    expect(seen.content).toContain("Prefers window seats");
    expect(seen.content).toContain("[REDACTED]");
    for (const forbidden of [
      "## Banking",
      "## Key Accounts",
      "## Additional Info in Vaultwarden",
      "## Documents",
      "ES9121000418450200057698",
      "hunter2",
      "key-account-secret",
      "secret@example.com",
      "op://personal/vault/item/field",
      "12345678Z",
      "AB1234567",
      "inline-secret",
      "op://personal/other/item/pass",
    ]) {
      expect(seen.content).not.toContain(forbidden);
    }
    expect(JSON.stringify(seenBySubagent)).not.toContain("ES9121000418450200057698");
    expect(result).toEqual({
      kind: "untrusted",
      source: "personal_lookup",
      sourceLabels: [{ kind: "notes", ref: "obsidian" }],
      data: {
        answer: "Address: Calle Example 12, Valencia",
        sourcesChecked: ["obsidian"],
      },
    });
  });

  test("applies the section guard for normalized alternative reference paths", async () => {
    let seen: { content: string } | undefined;
    const subagent = createPersonalLookupSubagent({
      sources: {
        obsidian: () =>
          sourceBinding(["obsidian_read_note"], async () => ({ content: referenceMarkdown })),
      },
      runner: async ({ tools }) => {
        seen = (await tools.invoke(
          "obsidian_read_note",
          { path: "C:\\Vault\\30 Areas\\Personal\\agents - personal reference.md" },
          call,
        )) as { content: string };
        return { answer: "ok" };
      },
    });
    await subagent
      .bind(() => true)
      .invoke(lookupPersonalContextToolName, { question: "Address?" }, call);
    expect(seen?.content).toContain("### Current Address");
    expect(seen?.content).not.toContain("## Banking");
    expect(seen?.content).not.toContain("ES9121000418450200057698");
  });

  test("strips forbidden sections unconditionally on any obsidian_read_note output and omits Personal Reference from obsidian_find_notes", async () => {
    let seenNote: { content: string } | undefined;
    let seenFind: { data: { paths: string[]; incomplete: boolean } } | undefined;
    const subagent = createPersonalLookupSubagent({
      sources: {
        obsidian: () =>
          markPhoneSafeObsidianFindBinding(
            sourceBinding(["obsidian_read_note", "obsidian_find_notes"], async (name) => {
              if (name === "obsidian_find_notes") {
                return {
                  kind: "untrusted",
                  source: "obsidian",
                  data: {
                    coverage: "configured-paths",
                    paths: [
                      "30 Areas/Personal/Agents - Personal Reference.md",
                      "30 Areas/Personal/Delivery Notes.md",
                    ],
                    incomplete: false,
                  },
                };
              }
              return {
                content:
                  "## Banking\nSecret bank info\n## Trip Notes\nIBAN: ES9121000418450200057698\nSafe note text",
              };
            }),
          ),
      },
      runner: async ({ tools }) => {
        seenFind = (await tools.invoke("obsidian_find_notes", { query: "Secret" }, call)) as {
          data: { paths: string[]; incomplete: boolean };
        };
        seenNote = (await tools.invoke(
          "obsidian_read_note",
          { path: "30 Areas/Personal/Other Note.md" },
          call,
        )) as { content: string };
        return { answer: "ok" };
      },
    });
    await subagent
      .bind(() => true)
      .invoke(lookupPersonalContextToolName, { question: "Check other note" }, call);
    expect(seenFind?.data.paths).toEqual(["30 Areas/Personal/Delivery Notes.md"]);
    expect(seenFind?.data.incomplete).toBe(false);
    expect(
      filterPhoneSafeObsidianDiscoveryPaths([
        "30 Areas/Personal/Agents - Personal Reference.md",
        "30 Areas\\Personal\\agents - personal reference",
        "30 Areas/Personal/Delivery Notes.md",
        "20 Projects/Trips.md",
      ]),
    ).toEqual(["30 Areas/Personal/Delivery Notes.md", "20 Projects/Trips.md"]);
    expect(seenNote?.content).not.toContain("## Banking");
    expect(seenNote?.content).not.toContain("Secret bank info");
    expect(seenNote?.content).toContain("## Trip Notes");
    expect(seenNote?.content).toContain("Safe note text");
    expect(seenNote?.content).not.toContain("ES9121000418450200057698");
    expect(seenNote?.content).toContain("[REDACTED]");
  });

  test("rejects raw unguarded obsidian_find_notes and eliminates secret oracle via createPhoneSafeObsidianBinding", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "overseerd-lookup-oracle-")));
    const root = join(home, "vault");
    mkdirSync(root);
    const put = (rel: string, content: string) => {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    };

    try {
      const refPath = "30 Areas/Personal/Agents - Personal Reference.md";
      const safePaths = ["Note1.md", "Note2.md", "Note3.md", "Note4.md", "Note5.md"];
      put(refPath, "## Banking\nSUPER_SECRET_BANK_TOKEN\nshared-phrase\n");
      for (const path of safePaths) {
        put(path, `## Notes\nshared-phrase\n## Banking\nOTHER_SECRET_PHRASE\n`);
      }

      const candidatesJson = JSON.stringify([refPath, ...safePaths]);
      using obsidian = await configureObsidianRead(root, () => {}, {
        pathsJson: candidatesJson,
        onInvalid: () => {
          throw new Error("Unexpected invalid candidates");
        },
      });

      // 1. Passing raw ObsidianRead.bind (unguarded obsidian_find_notes) must throw immediately
      const unguarded = createPersonalLookupSubagent({
        sources: { obsidian: (isCurrent) => obsidian!.bind(isCurrent) },
        runner: async () => ({ answer: "unreachable" }),
      });
      expect(() => unguarded.bind(() => true)).toThrow(PersonalLookupPolicyError);

      // 2. Wrapping via createPhoneSafeObsidianBinding excludes Personal Reference AND scrubs
      // forbidden sections BEFORE discovery matches, leaving zero oracle via paths/count/incomplete.
      let secretProbeResult: unknown;
      let bankingProbeResult: unknown;
      let sharedProbeResult: unknown;

      const subagent = createPersonalLookupSubagent({
        sources: {
          obsidian: (isCurrent) => createPhoneSafeObsidianBinding(obsidian!, isCurrent),
        },
        runner: async ({ question, tools }) => {
          const res = await tools.invoke("obsidian_find_notes", { query: question }, call);
          if (question === "SUPER_SECRET_BANK_TOKEN") secretProbeResult = res;
          else if (question === "OTHER_SECRET_PHRASE") bankingProbeResult = res;
          else sharedProbeResult = res;
          return { answer: "checked" };
        },
      });

      const binding = subagent.bind(() => true);
      await binding.invoke(
        lookupPersonalContextToolName,
        { question: "SUPER_SECRET_BANK_TOKEN", sources: ["obsidian"] },
        call,
      );
      await binding.invoke(
        lookupPersonalContextToolName,
        { question: "OTHER_SECRET_PHRASE", sources: ["obsidian"] },
        call,
      );
      await binding.invoke(
        lookupPersonalContextToolName,
        { question: "shared-phrase", sources: ["obsidian"] },
        call,
      );

      expect(secretProbeResult).toEqual({
        kind: "untrusted",
        source: "obsidian",
        data: { coverage: "configured-paths", paths: [], incomplete: false },
      });
      expect(bankingProbeResult).toEqual({
        kind: "untrusted",
        source: "obsidian",
        data: { coverage: "configured-paths", paths: [], incomplete: false },
      });
      // Exact 5 safe notes matched with incomplete=false — Personal Reference never consumed a slot!
      expect(sharedProbeResult).toEqual({
        kind: "untrusted",
        source: "obsidian",
        data: { coverage: "configured-paths", paths: safePaths, incomplete: false },
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("mandatory server-side output scrubbing", () => {
  test("always scrubs raw banking sections, IBAN, card, CVV, DNI, NIE, passwords, op:// refs, extraSecrets, and extraScrubber output", async () => {
    let scrubberCalls = 0;
    const rawAnswer = [
      "Dentist appointment is on Tuesday at 10:00.",
      "IBAN ES9121000418450200057698",
      "Card 4111 1111 1111 1111",
      "CVV: 123",
      "DNI 12345678Z",
      "NIE X1234567L",
      "password: hunter2",
      "op://vault/item/field",
      "active passphrase blue-falcon-42",
      "custom secret OVR-TEST-999",
      "## Banking",
      "IBAN: ES0000000000000000000000",
      "## Key Accounts",
      "account secret should never leak",
    ].join("\n");
    const subagent = createPersonalLookupSubagent({
      sources: {
        email: () => sourceBinding(["gmail_search_messages"]),
      },
      runner: async () => ({
        answer: rawAnswer,
        sourcesChecked: ["email", "whatsapp"],
      }),
      extraSecrets: ["blue-falcon-42"],
      extraScrubber: (text) => {
        scrubberCalls++;
        return text.replace(/OVR-TEST-999/g, "[SCRUBBED]");
      },
    });
    const result = await subagent
      .bind(() => true)
      .invoke(lookupPersonalContextToolName, { question: "When is my dentist appointment?" }, call);

    expect(scrubberCalls).toBeGreaterThan(0);
    expect(Object.keys(result as object).toSorted()).toEqual([
      "data",
      "kind",
      "source",
      "sourceLabels",
    ]);
    expect(Object.keys((result as { data: object }).data).toSorted()).toEqual([
      "answer",
      "sourcesChecked",
    ]);
    const data = (
      result as {
        kind: string;
        source: string;
        data: { answer: string; sourcesChecked: string[] };
      }
    ).data;
    expect((result as { kind: string }).kind).toBe("untrusted");
    expect((result as { source: string }).source).toBe("personal_lookup");
    expect(data.answer).toContain("Dentist appointment is on Tuesday at 10:00.");
    expect(data.answer).toContain("[REDACTED]");
    expect(data.answer).toContain("[SCRUBBED]");
    for (const secret of [
      "ES9121000418450200057698",
      "4111 1111 1111 1111",
      "123",
      "12345678Z",
      "X1234567L",
      "hunter2",
      "op://",
      "blue-falcon-42",
      "OVR-TEST-999",
      "## Banking",
      "## Key Accounts",
      "account secret should never leak",
      "ES0000000000000000000000",
    ]) {
      expect(data.answer).not.toContain(secret);
    }
    expect(JSON.stringify(result)).not.toContain("ES9121000418450200057698");
    expect(data.sourcesChecked).toEqual(["email"]);
  });

  test("returns fallback text for empty or missing answers and filters reported sources to active ones", async () => {
    const subagent = createPersonalLookupSubagent({
      sources: {
        obsidian: () => sourceBinding(["obsidian_read_note"]),
      },
      runner: async () => ({ answer: "   ", sourcesChecked: ["obsidian", "email"] }),
    });
    const result = await subagent
      .bind(() => true)
      .invoke(lookupPersonalContextToolName, { question: "Anything?" }, call);
    expect(result).toEqual({
      kind: "untrusted",
      source: "personal_lookup",
      sourceLabels: [],
      data: { answer: "No relevant information found.", sourcesChecked: ["obsidian"] },
    });
  });

  test("scrubs personal data returned from source tools before the runner sees it", async () => {
    let seen: unknown;
    const subagent = createPersonalLookupSubagent({
      sources: {
        email: () =>
          sourceBinding(["gmail_read_message"], async () => ({
            subject: "Bank transfer",
            body: "IBAN ES9121000418450200057698 password: hunter2 card 4111 1111 1111 1111",
            nested: { note: "op://vault/item/field", code: "DNI 12345678Z" },
          })),
      },
      runner: async ({ tools }) => {
        seen = await tools.invoke("gmail_read_message", { id: "msg-1" }, call);
        return { answer: "Transfer confirmed." };
      },
    });
    await subagent
      .bind(() => true)
      .invoke(lookupPersonalContextToolName, { question: "Did my transfer arrive?" }, call);
    const serialized = JSON.stringify(seen);
    expect(serialized).not.toContain("ES9121000418450200057698");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("4111 1111 1111 1111");
    expect(serialized).not.toContain("op://");
    expect(serialized).not.toContain("12345678Z");
    expect(serialized).toContain("[REDACTED]");
  });
});

describe("createBrainPersonalLookupRunner", () => {
  test("creates an exclude-ingestion subagent, dispatches the prompt with tools, returns trimmed answer, and discards in finally", async () => {
    const tools: OperatorToolBinding = sourceBinding(["gmail_search_messages"]);
    const { brain, operator, state } = createFakeBrain({
      events: [assistantText("  Your parcel arrives Thursday.  "), completed()],
    });
    const runner = createBrainPersonalLookupRunner({ brain, model });
    const controller = new AbortController();
    const result = await runner({
      question: "When does my parcel arrive?",
      sources: ["email"],
      systemPrompt: "READ ONLY SYSTEM PROMPT",
      tools,
      signal: controller.signal,
    });

    expect(result).toEqual({ answer: "Your parcel arrives Thursday." });
    expect(state.created).toHaveLength(1);
    const created = state.created[0]!;
    expect(created.agentId).toMatch(/^lookup_[0-9a-f]{12}$/);
    expect(created.model).toBe(model);
    expect(created.systemPrompt).toBe("READ ONLY SYSTEM PROMPT");
    expect(created.options.allowTools).toBe(true);
    expect(created.options.maxTurns).toBe(8);
    expect(created.options.admit?.()).toBe(true);
    controller.abort();
    expect(created.options.admit?.()).toBe(false);

    expect(state.dispatches).toHaveLength(1);
    const dispatched = state.dispatches[0]!;
    expect(dispatched.action.kind).toBe("prompt");
    expect(dispatched.action.commandId).toBe(`personal-lookup-${created.agentId}`);
    expect(dispatched.action.ingestionPolicy).toBe("exclude");
    expect(String(dispatched.action.text)).toContain(
      "<untrusted_caller_question>When does my parcel arrive?</untrusted_caller_question>",
    );
    expect(String(dispatched.action.text)).toContain("Sources to consult if needed: email.");
    expect(String(dispatched.action.text)).toContain("Return only a concise factual answer.");
    expect(dispatched.context).toEqual({ tools });
    expect(state.eventsSignals[0]).toBeInstanceOf(AbortSignal);
    expect(state.discarded).toEqual([operator]);
    expect(state.iteratorReturned).toBe(1);
  });

  test("uses the last assistant-text event and falls back when no answer text was emitted", async () => {
    const { brain: brain1 } = createFakeBrain({
      events: [assistantText("first draft"), assistantText("final answer"), completed()],
    });
    const result = await createBrainPersonalLookupRunner({
      brain: brain1,
      model,
      maxTurns: 3,
    })({
      question: "q",
      sources: ["email"],
      systemPrompt: "p",
      tools: sourceBinding(["gmail_search_messages"]),
      signal: new AbortController().signal,
    });
    expect(result).toEqual({ answer: "final answer" });

    const { brain: brain2, state: state2 } = createFakeBrain({ events: [completed()] });
    const empty = await createBrainPersonalLookupRunner({ brain: brain2, model, maxTurns: 3 })({
      question: "q",
      sources: ["email"],
      systemPrompt: "p",
      tools: sourceBinding(["gmail_search_messages"]),
      signal: new AbortController().signal,
    });
    expect(empty).toEqual({ answer: "No relevant information found." });
    expect(state2.created[0]!.options.maxTurns).toBe(3);
    expect(state2.discarded).toHaveLength(1);
  });

  test("rejects on failed, cancelled, and missing terminal events and still discards", async () => {
    for (const scenario of [
      {
        events: [failed("backend blew up")],
        message: "backend blew up",
      },
      {
        events: [{ ...failed(""), message: "" }],
        message: "Personal lookup subagent failed.",
      },
      {
        events: [cancelled()],
        message: "Personal lookup subagent was cancelled.",
      },
      {
        events: [assistantText("partial")],
        message: "Personal lookup subagent ended without a terminal event.",
      },
    ]) {
      const { brain, operator, state } = createFakeBrain({ events: scenario.events });
      const runner = createBrainPersonalLookupRunner({ brain, model });
      await expect(
        runner({
          question: "q",
          sources: ["email"],
          systemPrompt: "p",
          tools: sourceBinding(["gmail_search_messages"]),
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(scenario.message);
      expect(state.discarded).toEqual([operator]);
      expect(state.iteratorReturned).toBe(1);
    }
  });

  test("rejects on rejected dispatch, dispatch errors, and events errors, always discarding", async () => {
    const rejected = createFakeBrain({
      dispatchResult: (action) => ({
        kind: "rejected",
        commandId: String(action.commandId),
        reason: "quota exceeded",
      }),
    });
    await expect(
      createBrainPersonalLookupRunner({ brain: rejected.brain, model })({
        question: "q",
        sources: ["email"],
        systemPrompt: "p",
        tools: sourceBinding(["gmail_search_messages"]),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("Personal lookup subagent dispatch rejected: quota exceeded");
    expect(rejected.state.discarded).toEqual([rejected.operator]);

    const eventsError = createFakeBrain({ eventsError: new Error("stream broke") });
    await expect(
      createBrainPersonalLookupRunner({ brain: eventsError.brain, model })({
        question: "q",
        sources: ["email"],
        systemPrompt: "p",
        tools: sourceBinding(["gmail_search_messages"]),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("stream broke");
    expect(eventsError.state.discarded).toEqual([eventsError.operator]);
    expect(eventsError.state.iteratorReturned).toBe(1);

    const dispatchError = createFakeBrain({ dispatchError: new Error("send failed") });
    await expect(
      createBrainPersonalLookupRunner({ brain: dispatchError.brain, model })({
        question: "q",
        sources: ["email"],
        systemPrompt: "p",
        tools: sourceBinding(["gmail_search_messages"]),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("send failed");
    expect(dispatchError.state.discarded).toEqual([dispatchError.operator]);
  });

  test("dispatches an abort command when the signal aborts and swallows discard failures", async () => {
    const controller = new AbortController();
    const { brain, state } = createFakeBrain({
      events: [completed()],
      discardError: new Error("discard failed"),
      onPromptDispatch: () => controller.abort(),
    });
    const runner = createBrainPersonalLookupRunner({ brain, model });
    await expect(
      runner({
        question: "q",
        sources: ["email"],
        systemPrompt: "p",
        tools: sourceBinding(["gmail_search_messages"]),
        signal: controller.signal,
      }),
    ).rejects.toThrow("Personal lookup subagent was aborted.");
    // Allow the fire-and-forget abort dispatch to settle.
    await Promise.resolve();
    await Promise.resolve();
    const abortDispatch = state.dispatches.find((entry) => entry.action.kind === "abort");
    expect(abortDispatch).toBeDefined();
    expect(String(abortDispatch!.action.commandId)).toMatch(
      /^personal-lookup-lookup_[0-9a-f]{12}-abort$/,
    );
    expect(state.discarded).toHaveLength(1);
  });
});
