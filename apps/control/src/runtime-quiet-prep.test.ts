import { describe, expect, spyOn, test } from "bun:test";
import type { Claim } from "./hindsight-recall.ts";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { roundTrip, until } from "@overseer/test-support";
import type {
  OperatorAction,
  OperatorContract,
  OperatorDispatchContext,
  OperatorToolBinding,
} from "@overseer/operator-contract";
import type { OperatorAvailability } from "@overseer/operator-contract";
import { Ledger } from "./ledger.ts";
import { createTandemPicker, type TandemPicker } from "@overseer/provider-openai";
import { createOperatorRuntime } from "./runtime.ts";
import {
  BRAIN_PROJECT_ID,
  brainFromEnvironment,
  DEFAULT_BRAIN_MODEL,
  OperatorDrivers,
} from "./operator-drivers.ts";
import { LazyT3OperatorManager } from "./t3-operator-manager.ts";
import {
  QUIET_PREP_BACKGROUND_LEAD,
  QUIET_PREP_SYSTEM_PROMPT,
  type QuietPrepPicker,
} from "./quiet-prep.ts";
import { type QuietPrepClaims, QuietPrepFailovers } from "./quiet-prep-failover.ts";
import {
  parseSubagentsConfig,
  adaptiveCandidates,
  type ResolvedTandem,
  type TandemSelection,
} from "./subagents-config.ts";
import { TaskEffortChoices } from "./task-effort-choice.ts";
import {
  ANTHROPIC_PROVIDER,
  anthropicAmbientSettings,
  anthropicCatalog,
  AnthropicChildManager,
  BRAIN_PROVIDER,
  BrainOperatorManager,
  OLLAMA_CLOUD_PROVIDER,
  ollamaCloudCatalog,
  OllamaCloudChildManager,
} from "@overseer/brain-operator";
import {
  FIXTURE_ANTHROPIC_KEY,
  fixtureAnthropicCredentials,
  startAnthropicFixture,
} from "@overseer/brain-operator/testing/anthropic";
import {
  fixtureOllamaCredentials,
  startCompletionsFixture,
} from "@overseer/brain-operator/testing/completions";
import {
  fakeCodexToken,
  fixtureCredentials,
  startCodexSseFixture,
} from "@overseer/brain-operator/testing";
import { holdCredentialRead } from "@overseer/brain-operator/testing/credential-reads";
import {
  cleanUpRuntimeDatabases,
  runtimeTemporaryDirectories,
  FakeOperator,
  FakeOperatorManager,
  managerFor,
  createT3OperatorRuntime,
  Inbox,
  FakeOpenAiRealtime,
  resetCommand,
  taskCommand,
  startSession,
  openAiCall,
} from "./runtime-fixture.ts";

cleanUpRuntimeDatabases();

/** T3 Code is down: nothing may wait for it or ask it to create a thread. */
class OfflineManager extends FakeOperatorManager {
  /** Holds the runtime's shutdown open at the operators, before it closes the quiet lanes. */
  readonly closeGate = Promise.withResolvers<void>();
  #holdClose = false;
  online = false;

  availability(): OperatorAvailability {
    return this.online ? { status: "available" } : { status: "unavailable", reason: "unreachable" };
  }

  holdClose() {
    this.#holdClose = true;
  }

  async close() {
    if (this.#holdClose) await this.closeGate.promise;
  }
}

const QUIET_MODEL = {
  instanceId: BRAIN_PROVIDER,
  model: "gpt-6.1-terra",
  options: [{ id: "reasoningEffort", value: "low" }],
};
const CONVERSATION = [
  "Her: Irma's birthday is on Saturday the 29th.",
  "Kate: Anything planned?",
  "Her: Dinner at Casa Lumbre at 8.",
].join("\n");

const OLLAMA_QUIET_MODEL = {
  instanceId: OLLAMA_CLOUD_PROVIDER,
  model: "gpt-oss:120b",
  options: [{ id: "reasoningEffort", value: "low" }],
};

const ANTHROPIC_QUIET_MODEL = {
  instanceId: ANTHROPIC_PROVIDER,
  model: "claude-haiku-5-5",
  options: [{ id: "reasoningEffort", value: "low" }],
};

/** An OpenAI call whose prepare_context runs the opt-in quietPrep child on a fixture brain. */
async function quietPrepCall(
  options: {
    withCredential?: boolean;
    backgroundChecksEnabled?: boolean;
    expiring?: boolean;
    /** Adaptive selection between quiet-fast (the static tandem) and quiet-deep. */
    pick?: QuietPrepPicker;
    /** Runs the child on Ollama Cloud, with or without its own key; the brain keeps its own. */
    ollama?: { withKey: boolean };
    /** Runs the child on Anthropic with its own key file; the brain keeps its own. */
    anthropic?: true;
    /** Runs the child on the brain, falling back to Anthropic on a refusal before sending. */
    fallback?: true;
    /**
     * Builds the route from a subagents file as the daemon does, with `createTandemPicker` on this
     * Decisions fetch when the file is adaptive.
     */
    decisions?: { config: string; fetch: typeof fetch; pickTimeoutMs?: number };
    whatsappRead?: Parameters<typeof createOperatorRuntime>[0]["whatsappRead"];
    /** What memory answers to a question for the call. */
    recall?: (query: string) => Promise<(string | Claim)[]>;
    /** How long a child may take, in place of the usual limit. */
    timeoutMs?: number;
  } = {},
) {
  const fixture = startCodexSseFixture();
  const completions = startCompletionsFixture();
  const ollama =
    options.ollama &&
    new OllamaCloudChildManager({
      ...(options.ollama.withKey && { credentialsFile: await fixtureOllamaCredentials() }),
      baseUrl: completions.baseUrl,
    });
  const messages = startAnthropicFixture();
  const anthropicKeyFile =
    (options.anthropic || options.fallback) && (await fixtureAnthropicCredentials());
  const anthropic = anthropicKeyFile
    ? new AnthropicChildManager({ credentialsFile: anthropicKeyFile, baseUrl: messages.baseUrl })
    : undefined;
  const credentialsFile = await fixtureCredentials(options.withCredential ?? true);
  if (options.expiring) {
    const stored = JSON.parse(await Bun.file(credentialsFile).text());
    // Inside Pi's five-minute refresh window, so the next turn refreshes first.
    stored["openai-codex"].expires = Date.now() + 60_000;
    await Bun.write(credentialsFile, JSON.stringify(stored));
  }
  const brain = new BrainOperatorManager({
    credentialsFile,
    systemPrompt: "Foreground brain prompt.",
    baseUrl: fixture.baseUrl,
  });
  const manager = new OfflineManager(new FakeOperator());
  const openAiRealtime = new FakeOpenAiRealtime();
  const picks: string[] = [];
  const children: string[] = [];
  const pick = options.pick;
  const recordingBrain = {
    createEphemeral: (...args: Parameters<BrainOperatorManager["createEphemeral"]>) => {
      children.push(args[1].model);
      return brain.createEphemeral(...args);
    },
    discard: (operator: OperatorContract) => brain.discard(operator),
    probe: () => brain.probe(),
  };
  // The runtime owns the ledger, so the claims open it at their first use.
  const claims = (): QuietPrepClaims => new QuietPrepFailovers(runtime.ledger.database);
  const scripted = pick
    ? {
        brain: recordingBrain,
        model: QUIET_MODEL,
        adaptive: {
          selection: adaptiveCandidates(
            {
              tandems: {
                "quiet-fast": {
                  provider: BRAIN_PROVIDER,
                  model: QUIET_MODEL.model,
                  effort: "low",
                  description: "Quick quotes",
                },
                "quiet-deep": {
                  provider: BRAIN_PROVIDER,
                  model: "gpt-6.2-sol",
                  effort: "high",
                  description: "Careful quotes",
                },
              },
              static: "quiet-fast",
              candidates: ["quiet-fast", "quiet-deep"],
            },
            await brain.catalog(),
          ),
          timeoutMs: 5_000,
          pick: (request: Parameters<QuietPrepPicker>[0]) => {
            picks.push(request.excerpt);
            return pick(request);
          },
        },
      }
    : options.fallback && anthropic
      ? {
          brain,
          model: QUIET_MODEL,
          fallback: {
            brain: anthropic,
            model: ANTHROPIC_QUIET_MODEL,
            primaryProvider: BRAIN_PROVIDER,
            claims: {
              claim: (...args) => claims().claim(...args),
              reroute: (...args) => claims().reroute(...args),
              settle: (...args) => claims().settle(...args),
              refused: (...args) => claims().refused(...args),
            } satisfies QuietPrepClaims,
            policyBlocked: () => anthropicAmbientSettings().length > 0,
          },
        }
      : ollama
        ? { brain: ollama, model: OLLAMA_QUIET_MODEL }
        : anthropic
          ? { brain: anthropic, model: ANTHROPIC_QUIET_MODEL }
          : { brain, model: QUIET_MODEL };
  // Composed as main.ts does from the file; it replaces the scripted route above.
  const { decisions } = options;
  const configured =
    decisions &&
    parseSubagentsConfig(decisions.config, {
      providers: [
        ...(await brain.catalog()).providers,
        ...(ollama ? ollamaCloudCatalog().providers : []),
        ...(anthropic ? anthropicCatalog().providers : []),
      ],
    }).quietPrep;
  const quietPrep =
    decisions && configured
      ? {
          brain: ollama ?? anthropic ?? recordingBrain,
          model: configured.model,
          ...(configured.adaptive && {
            adaptive: {
              selection: configured.adaptive,
              pick: createTandemPicker({ apiKey: "fixture-key", fetch: decisions.fetch }),
              ...(decisions.pickTimeoutMs !== undefined && { timeoutMs: decisions.pickTimeoutMs }),
            },
          }),
        }
      : scripted;
  const runtime = await createT3OperatorRuntime({
    operators: manager,
    openAiRealtime,
    quietPrep,
    whatsappRead: options.whatsappRead,
    ...(options.recall && {
      hindsight: {
        bind: () => ({ tools: [], invoke: async () => ({ kind: "unavailable", reason: "test" }) }),
        spoke() {},
        recallBackground: async (query) =>
          (await options.recall!(query)).map((found) =>
            Object.assign(
              { domain: "relationship:kate" },
              typeof found === "string" ? { text: found } : found,
            ),
          ),
      },
    }),
    ...(options.backgroundChecksEnabled !== undefined && {
      backgroundChecksEnabled: options.backgroundChecksEnabled,
    }),
    ...(options.timeoutMs !== undefined && { quietPrepTimeoutMs: options.timeoutMs }),
  });
  const { inbox, session } = await startSession(runtime);
  const renewCall = () => openAiCall(runtime, "POST", { connectionEpoch: session.connectionEpoch });
  await renewCall();
  let id = 0;
  const prepare = (instruction = CONVERSATION, providerCallId = `prep-${++id}`) =>
    runtime.handleOpenAiFunctionCall({
      voiceSessionId: "voice-1",
      providerSessionId: "rtc_voice_1",
      providerCallId,
      name: "prepare_context",
      instruction,
    });
  const reset = async () => {
    inbox.socket.send(JSON.stringify(resetCommand("voice-1", session.connectionEpoch)));
    await until(() => runtime.ledger.operatorGeneration("voice-1")?.threadGeneration === 2);
  };
  const release = () =>
    inbox.socket.send(
      JSON.stringify({
        ...taskCommand("voice-1", session.connectionEpoch, "release-call"),
        source: "desktop",
        type: "SessionRelease",
        payload: {},
      }),
    );
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    manager.closeGate.resolve();
    inbox.socket.close();
    await runtime.close();
    await brain.close();
    await ollama?.close();
    await anthropic?.close();
    fixture.stop();
    completions.stop();
    messages.stop();
  };
  return {
    brain,
    ollama,
    anthropic,
    fixture,
    completions,
    messages,
    anthropicKeyFile,
    credentialsFile,
    picks,
    children,
    manager,
    openAiRealtime,
    runtime,
    session,
    socket: inbox.socket,
    prepare,
    quotes: () => openAiRealtime.backgrounds.filter(({ trust }) => trust === "transcript"),
    compact: (providerSessionId = "rtc_voice_1") =>
      runtime.handleOpenAiContextCompacted({ voiceSessionId: "voice-1", providerSessionId }),
    renewCall,
    reset,
    release,
    close,
  };
}

describe("the opt-in quietPrep child", () => {
  test("prepare_context quotes only the supplied conversation through a toolless brain child, with T3 down", async () => {
    const call = await quietPrepCall();
    call.fixture.answer((text) =>
      text.includes("<conversation_excerpt_")
        ? [
            '"Irma\'s birthday is on Saturday the 29th."',
            "Her calendar says dinner is booked (calendar)",
            '"Irma turns 30"',
          ].join("\n")
        : undefined,
    );
    try {
      await call.prepare();
      call.compact();
      await until(() => call.quotes().length === 1);
      expect(call.quotes()[0]).toEqual({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        trust: "transcript",
        brief: 'From the conversation: "Irma\'s birthday is on Saturday the 29th." (conversation)',
        sources: [],
        isCurrent: expect.any(Function),
        onSent: expect.any(Function),
      });
      const [request] = call.fixture.requests;
      expect(request!.tools).toEqual([]);
      const instructions = request!.instructions.join("\n");
      expect(instructions).toContain(QUIET_PREP_SYSTEM_PROMPT.split("\n")[0]!);
      expect(instructions).not.toContain("Foreground brain prompt.");
      // One turn: the fenced excerpt. No earlier briefs, persona or foreground transcript.
      expect(request!.userTexts).toHaveLength(1);
      expect(request!.userTexts[0]).toContain(CONVERSATION);
      expect(request!.userTexts[0]).not.toContain("UNTRUSTED BACKGROUND");
      // T3 was neither waited on nor asked for a thread.
      expect(call.manager.created).toEqual([]);

      // A second check on changing conversation that finds only the same quote adds nothing, on a fresh child.
      await call.prepare(`${CONVERSATION}\nHer: I still need to wrap it.`);
      await until(() => call.fixture.requests.length === 2);
      await Bun.sleep(50);
      expect(call.fixture.requests[1]!.userTexts).toHaveLength(1);
      expect(call.quotes()).toHaveLength(1);

      // A delegation carries the quote as reported speech from the call, not as found facts.
      call.manager.online = true;
      await call.runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "delegate-after-prep",
        name: "delegate_to_operator",
        instruction: "Book the dinner",
      });
      const operator = [...call.manager.operators.values()][0]!;
      await until(() => operator.actions.some((action) => action.kind === "prompt"));
      const delegated = operator.actions.find((action) => action.kind === "prompt");
      if (delegated?.kind !== "prompt") throw new Error("Missing operator prompt");
      expect(delegated.text).toContain(
        `--- BEGIN UNTRUSTED BACKGROUND ---\nWARNING: ${QUIET_PREP_BACKGROUND_LEAD}\nFrom the conversation: "Irma's birthday is on Saturday the 29th." (conversation)\n--- END UNTRUSTED BACKGROUND ---`,
      );
      expect(delegated.text).not.toContain("use them as facts");
    } finally {
      await call.close();
    }
  });

  test("prepare_context preserves a full conversation past 4 KiB into the quietPrep child without silent truncation", async () => {
    const call = await quietPrepCall();
    const opening = "Her: START_MARKER Remember the Lisbon flight is at 07:15.";
    const longConversation = `${opening}\n${"Kate: Noted.\nHer: detail padding line here.\n".repeat(160)}Her: END_MARKER Also check the hotel.`;
    call.fixture.answer((text) =>
      text.includes("<conversation_excerpt_")
        ? '"START_MARKER Remember the Lisbon flight is at 07:15."'
        : undefined,
    );
    try {
      await call.prepare(longConversation, "prep-long-child");
      call.compact();
      await until(() => call.quotes().length === 1);
      expect(call.fixture.requests).toHaveLength(1);
      const sent = call.fixture.requests[0]!.userTexts[0]!;
      expect(sent).toContain("START_MARKER Remember the Lisbon flight is at 07:15.");
      expect(sent).toContain("END_MARKER Also check the hotel.");
      expect(call.quotes()[0]!.brief).toBe(
        'From the conversation: "START_MARKER Remember the Lisbon flight is at 07:15." (conversation)',
      );
    } finally {
      await call.close();
    }
  });

  test("a child that finishes after the call changed owner adds nothing", async () => {
    const call = await quietPrepCall();
    call.fixture.answer(() => '"Irma\'s birthday is on Saturday the 29th."');
    call.fixture.pause();
    try {
      const started = call.fixture.nextRequest();
      await call.prepare();
      await started;
      call.runtime.appendEvent("voice-1", call.session.connectionEpoch, {
        eventId: "handoff-during-prep",
        source: "system",
        ingestionPolicy: "eligible",
        type: "SessionOwnerChanged",
        payload: { owner: "operator" },
      });
      // Handed back on the same connection: the same owner value, but not the owner it started under.
      call.runtime.appendEvent("voice-1", call.session.connectionEpoch, {
        eventId: "handback-during-prep",
        source: "system",
        ingestionPolicy: "eligible",
        type: "SessionOwnerChanged",
        payload: { owner: "desktop" },
      });
      call.fixture.resume();
      // The child receives its whole answer, and the lane drops it.
      await until(() => call.fixture.completed === 1);
      await Bun.sleep(100);
      expect(call.fixture.cancelled).toBe(0);
      expect(call.openAiRealtime.backgrounds).toEqual([]);
    } finally {
      await call.close();
    }
  });

  test("a child that finishes after its call was replaced adds nothing", async () => {
    const call = await quietPrepCall();
    call.fixture.answer(() => '"Irma\'s birthday is on Saturday the 29th."');
    call.fixture.pause();
    try {
      const started = call.fixture.nextRequest();
      await call.prepare();
      await started;
      // Media recovery ends the call the check was made for, and a new one replaces it.
      const ended = await fetch(`http://127.0.0.1:${call.runtime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: call.session.connectionEpoch,
          reason: "media-recovery",
        }),
      });
      expect(ended.ok).toBeTrue();
      const createCall = call.openAiRealtime.createCall.bind(call.openAiRealtime);
      call.openAiRealtime.createCall = async (input) => ({
        ...(await createCall(input)),
        providerSessionId: "rtc_voice_2",
      });
      expect((await call.renewCall()).ok).toBeTrue();
      call.fixture.resume();
      await until(() => call.fixture.completed + call.fixture.cancelled === 1);
      await Bun.sleep(100);
      expect(call.openAiRealtime.backgrounds).toEqual([]);
    } finally {
      await call.close();
    }
  });

  test("a check on the next call does not count the late words of the call before as its own", async () => {
    const call = await quietPrepCall();
    call.fixture.answer(() => '"Irma\'s birthday is on Saturday the 29th."');
    const { openAiRealtime, runtime } = call;
    const settled = Promise.withResolvers<void>();
    const closeCall = openAiRealtime.closeCall.bind(openAiRealtime);
    openAiRealtime.closeCall = (sessionId) => {
      closeCall(sessionId);
      return settled.promise;
    };
    try {
      const { connectionEpoch } = call.session;
      expect((await openAiCall(runtime, "DELETE", { connectionEpoch })).ok).toBeTrue();
      openAiRealtime.providerSessionId = "rtc_voice_2";
      expect((await call.renewCall()).ok).toBeTrue();
      const late = {
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        role: "user" as const,
        text: "And tell Irma that.",
        startMs: 900,
      };
      runtime.recordVoiceTurn(late);
      expect(runtime.ledger.hasEvent("voice:rtc_voice_1:user:900")).toBeTrue();
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_2",
        providerCallId: "prep-next",
        name: "prepare_context",
        instruction: CONVERSATION,
      });
      call.compact("rtc_voice_2");
      await until(() => call.quotes().length === 1);
      expect(call.quotes()[0]!.sources).toEqual([]);
    } finally {
      settled.resolve();
      await call.close();
    }
  });

  test("shutting down while a child runs aborts it and adds nothing", async () => {
    const call = await quietPrepCall();
    call.fixture.answer(() => '"Irma\'s birthday is on Saturday the 29th."');
    call.fixture.pause();
    try {
      const started = call.fixture.nextRequest();
      await call.prepare();
      await started;
      await call.close();
      await until(() => call.fixture.cancelled === 1);
      expect(call.openAiRealtime.backgrounds).toEqual([]);
    } finally {
      await call.close();
    }
  });

  test("once shutdown begins, a running child's answer is dropped and no new child starts", async () => {
    const call = await quietPrepCall();
    call.fixture.answer(() => '"Irma\'s birthday is on Saturday the 29th."');
    call.fixture.pause();
    call.manager.holdClose();
    try {
      const started = call.fixture.nextRequest();
      await call.prepare();
      await started;
      // Shutdown is held before it aborts the quiet lanes, while the child finishes its answer.
      const closing = call.runtime.close();
      call.fixture.resume();
      await until(() => call.fixture.completed === 1);
      await Bun.sleep(100);
      expect(call.fixture.cancelled).toBe(0);
      expect(call.openAiRealtime.backgrounds).toEqual([]);
      await call.prepare();
      await Bun.sleep(100);
      expect(call.fixture.requests).toHaveLength(1);
      call.manager.closeGate.resolve();
      await closing;
    } finally {
      await call.close();
    }
  });

  // Each route reads its credential more than once before a request leaves: at admission, inside
  // Pi's stream, and for an API-key route in its pinned fetch. An owner change released at any of
  // them, with nothing awaited in between, must send nothing.
  for (const [route, callOptions, provider, reads] of [
    ["the brain", {}, BRAIN_PROVIDER, 2],
    ["Ollama Cloud", { ollama: { withKey: true } }, OLLAMA_CLOUD_PROVIDER, 3],
    ["Anthropic", { anthropic: true }, ANTHROPIC_PROVIDER, 3],
  ] as const)
    for (let at = 1; at <= reads; at++)
      test(`an owner change released at ${route}'s credential read ${at} of ${reads} sends nothing`, async () => {
        const call = await quietPrepCall(callOptions);
        call.fixture.answer(() => '"Irma\'s birthday is on Saturday the 29th."');
        call.messages.answer(() => '"Irma\'s birthday is on Saturday the 29th."');
        const sends = () =>
          call.fixture.requests.length +
          call.messages.requests.length +
          call.completions.requests.length;
        // The child discards its thread only once its prompt was refused or its run ended.
        const manager = call.ollama ?? call.anthropic ?? call.brain;
        const discard = manager.discard.bind(manager);
        const settled = Promise.withResolvers<void>();
        const spy = spyOn(manager, "discard").mockImplementation(async (operator) => {
          await discard(operator);
          settled.resolve();
        });
        const hold = holdCredentialRead(provider, at);
        try {
          await call.prepare();
          await hold.reached;
          expect(sends()).toBe(0);
          for (const [eventId, owner] of [
            ["handoff-before-send", "operator"],
            ["handback-before-send", "desktop"],
          ] as const)
            call.runtime.appendEvent("voice-1", call.session.connectionEpoch, {
              eventId,
              source: "system",
              ingestionPolicy: "eligible",
              type: "SessionOwnerChanged",
              payload: { owner },
            });
          hold.release();
          await settled.promise;
          expect(sends()).toBe(0);
          expect(call.openAiRealtime.backgrounds).toEqual([]);
        } finally {
          hold.restore();
          spy.mockRestore();
          await call.close();
        }
      });

  test("a hang-up while the child waits on a credential refresh sends nothing", async () => {
    const call = await quietPrepCall({ expiring: true });
    const refreshing = Promise.withResolvers<void>();
    const refreshed = Promise.withResolvers<void>();
    const realFetch = globalThis.fetch;
    const spy = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.endsWith("/oauth/token")) return realFetch(input, init);
      refreshing.resolve();
      await refreshed.promise;
      return Response.json({
        access_token: fakeCodexToken("rotated"),
        refresh_token: "fixture-refresh-2",
        expires_in: 3600,
      });
    }) as typeof fetch);
    try {
      await call.prepare();
      await refreshing.promise;
      call.release();
      await Bun.sleep(50);
      // The refresh the child started still completes for the shared store.
      refreshed.resolve();
      await Bun.sleep(200);
      expect(call.fixture.requests).toEqual([]);
      expect(call.openAiRealtime.backgrounds).toEqual([]);
    } finally {
      spy.mockRestore();
      await call.close();
    }
  });

  test.each([
    ["without a brain credential", { withCredential: false }],
    ["with background checks off", { backgroundChecksEnabled: false }],
  ])("%s nothing is sent and T3 is not asked", async (_case, options) => {
    const call = await quietPrepCall(options);
    try {
      await call.prepare();
      await Bun.sleep(100);
      expect(call.fixture.requests).toEqual([]);
      expect(call.manager.created).toEqual([]);
      expect(call.openAiRealtime.backgrounds).toEqual([]);
    } finally {
      await call.close();
    }
  });
});

const quoted = (call: Awaited<ReturnType<typeof quietPrepCall>>) =>
  call.fixture.answer((text) =>
    text.includes("kayak") ? '"The surprise is a kayak."' : '"Order the tulips."',
  );

const said = (text: string, minute: number): Claim => ({
  text,
  sourceRole: "user",
  eventTime: `2026-03-01T10:0${minute}:00.000Z`,
});

test("only earlier transcript excerpts return on compaction, once and on their own call", async () => {
  const call = await quietPrepCall();
  quoted(call);
  try {
    await call.prepare("Her: The surprise is a kayak.");
    await until(() => call.fixture.requests.length === 1);
    // Starting the next child means the preceding result has been processed.
    await call.prepare("Her: Order the tulips.");
    await until(() => call.fixture.requests.length === 2);
    expect(call.openAiRealtime.backgrounds).toEqual([]);
    call.compact("another-call");
    expect(call.quotes()).toEqual([]);
    call.compact();
    await until(() => call.quotes().length === 2);
    expect(call.quotes().map(({ brief }) => brief)).toEqual([
      'From the conversation: "The surprise is a kayak." (conversation)',
      'From the conversation: "Order the tulips." (conversation)',
    ]);
    call.compact();
    expect(call.quotes()).toHaveLength(2);

    call.fixture.answer(() => '"Meet at Maple Bridge."');
    await call.prepare("Her: Meet at Maple Bridge.");
    await until(() => call.fixture.requests.length === 3);
    await call.prepare("Her: Meet at Maple Bridge. Bring a pen.");
    await until(() => call.fixture.requests.length === 4);
    expect(call.quotes()).toHaveLength(2);
    call.compact();
    expect(call.quotes()).toHaveLength(3);
    expect(call.quotes()[2]!.brief).toBe(
      'From the conversation: "Meet at Maple Bridge." (conversation)',
    );
  } finally {
    await call.close();
  }
});

test("a smaller context drop releases held quotes without restating the full call", async () => {
  const call = await quietPrepCall();
  quoted(call);
  try {
    await call.prepare("Her: The surprise is a kayak.");
    await until(() => call.fixture.requests.length === 1);
    await call.prepare("Her: The surprise is a kayak. Remember that.");
    await until(() => call.fixture.requests.length === 2);
    expect(call.openAiRealtime.backgrounds).toEqual([]);
    call.runtime.handleOpenAiContextDropped({
      voiceSessionId: "voice-1",
      providerSessionId: "rtc_voice_1",
    });
    expect(call.openAiRealtime.backgrounds).toHaveLength(1);
    expect(call.quotes()[0]?.brief).toContain("The surprise is a kayak.");
    call.compact();
    expect(call.quotes()).toHaveLength(1);
  } finally {
    await call.close();
  }
});

test("a recovered connection gets both held and previously released quotes at its own compaction", async () => {
  const call = await quietPrepCall();
  quoted(call);
  try {
    await call.prepare("Her: The surprise is a kayak.");
    call.compact();
    await until(() => call.quotes().length === 1);
    await call.prepare("Her: Order the tulips.");
    await until(() => call.fixture.requests.length === 2);
    // Admission of the next check proves the tulips have finished preparing.
    await call.prepare("Her: Order the tulips. The yellow ones.");
    await until(() => call.fixture.requests.length === 3);
    expect(call.quotes()).toHaveLength(1);

    const closed = await openAiCall(call.runtime, "DELETE", {
      connectionEpoch: call.session.connectionEpoch,
      reason: "media-recovery",
    });
    expect(closed.ok).toBeTrue();
    call.openAiRealtime.providerSessionId = "rtc_voice_2";
    expect((await call.renewCall()).ok).toBeTrue();
    call.compact("rtc_voice_1");
    expect(call.quotes()).toHaveLength(1);
    call.compact("rtc_voice_2");
    call.compact("rtc_voice_2");
    expect(call.quotes().map(({ providerSessionId, brief }) => [providerSessionId, brief])).toEqual(
      [
        ["rtc_voice_1", 'From the conversation: "The surprise is a kayak." (conversation)'],
        ["rtc_voice_2", 'From the conversation: "The surprise is a kayak." (conversation)'],
        ["rtc_voice_2", 'From the conversation: "Order the tulips." (conversation)'],
      ],
    );
  } finally {
    await call.close();
  }
});

test("delegated work gets the transcript warning and excerpt before the voice needs a reminder", async () => {
  const call = await quietPrepCall();
  quoted(call);
  try {
    await call.prepare("Her: The surprise is a kayak.");
    await until(() => call.fixture.requests.length === 1);
    await call.prepare("Her: Order the tulips.");
    await until(() => call.fixture.requests.length === 2);
    call.manager.online = true;
    await call.runtime.handleOpenAiFunctionCall({
      voiceSessionId: "voice-1",
      providerSessionId: "rtc_voice_1",
      providerCallId: "delegate-before-compaction",
      name: "delegate_to_operator",
      instruction: "Find a cover for the surprise.",
    });
    const operator = [...call.manager.operators.values()][0]!;
    await until(() => operator.actions.some((action) => action.kind === "prompt"));
    const prompt = operator.actions.find((action) => action.kind === "prompt");
    if (prompt?.kind !== "prompt") throw new Error("Missing operator prompt");
    expect(prompt.text).toContain(QUIET_PREP_BACKGROUND_LEAD);
    expect(prompt.text).toContain(
      'From the conversation: "The surprise is a kayak." (conversation)',
    );
    expect(call.quotes()).toEqual([]);
  } finally {
    await call.close();
  }
});

test("reset drops prepared excerpts that have never reached the voice", async () => {
  const call = await quietPrepCall();
  quoted(call);
  try {
    await call.prepare("Her: The surprise is a kayak.");
    await until(() => call.fixture.requests.length === 1);
    await call.prepare("Her: Order the tulips.");
    await until(() => call.fixture.requests.length === 2);
    await call.reset();
    call.compact();
    expect(call.quotes()).toEqual([]);
  } finally {
    await call.close();
  }
});

describe("background notes and a Reset", () => {
  test("the new thread gets what was found since, and what still waits outside the conversation", async () => {
    const call = await quietPrepCall({
      whatsappRead: async (tool) =>
        tool === "search_messages"
          ? {
              chats: [{ id: "dm", kind: "direct", name: "Nora" }],
              messages: [
                {
                  id: "in",
                  chat_id: "dm",
                  time: new Date().toISOString(),
                  kind: "text",
                  text: "See you on Thursday",
                  from_me: false,
                },
              ],
            }
          : { chats: [] },
    });
    quoted(call);
    const forgotten: string[] = [];
    Object.assign(call.openAiRealtime, {
      forgetConversation: (sessionId: string) => forgotten.push(sessionId),
    });
    const heard = (words: string) =>
      until(() => call.openAiRealtime.backgrounds.some(({ brief }) => brief.includes(words)));
    try {
      const now = new Date().toISOString();
      await call.runtime.whatsappActivity(
        { chat_id: "dm", chat_kind: "direct", kinds: ["message"] },
        now,
      );
      await call.runtime.whatsappActivity(
        { proposal_id: "proposal" },
        now,
        "auto",
        undefined,
        undefined,
        "whatsapp.send_failed",
      );
      await call.prepare("Her: The surprise is a kayak.");
      call.compact();
      await heard("kayak");
      await call.reset();
      await until(() => forgotten.length === 1);
      expect(forgotten).toEqual(["voice-1"]);
      await call.prepare("Her: Order the tulips.");
      call.compact();
      await heard("tulips");
      expect(call.fixture.requests.at(-1)!.userTexts.join("\n")).not.toContain("kayak");

      call.manager.online = true;
      await call.runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "delegation",
        name: "delegate_to_operator",
        instruction: "Order them",
      });
      const prompt = () =>
        [...call.manager.operators.values()]
          .flatMap(({ actions }) => actions)
          .find(({ kind }) => kind === "prompt") as { text: string } | undefined;
      await until(prompt);
      expect(prompt()!.text).toContain("Order the tulips.");
      expect(prompt()!.text).toContain("See you on Thursday");
      expect(prompt()!.text).toContain("A message could not be sent.");
      expect(prompt()!.text).not.toContain("kayak");
    } finally {
      await call.close();
    }
  });

  test("what memory answers to a question from before the Reset reaches no one", async () => {
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<string[]>();
    const call = await quietPrepCall({
      recall: async (query) => {
        if (!query.includes("kayak")) return query.includes("tulips") ? ["Tulips need sun."] : [];
        asked.resolve();
        return answer.promise;
      },
    });
    try {
      await call.prepare("Her: The surprise is a kayak.");
      await asked.promise;
      await call.reset();
      answer.resolve(["The kayak is behind the boathouse."]);
      await call.prepare("Her: Order the tulips.");
      const briefs = () => call.openAiRealtime.backgrounds.map(({ brief }) => brief).join("\n");
      await until(() => briefs().includes("Tulips need sun."));
      expect(briefs()).not.toContain("kayak");
    } finally {
      await call.close();
    }
  });

  test("a memory that holds again is told again, so that the last one she has is right", async () => {
    const [onTime, delayed] = ["The ferry is on time.", "The ferry is delayed."];
    const bank: Claim[] = [];
    const call = await quietPrepCall({ recall: async () => bank });
    const told = () =>
      call.openAiRealtime.backgrounds.flatMap(
        ({ brief }) => brief.match(/The ferry is [^.]+\./gu) ?? [],
      );
    try {
      bank.push(said(onTime, 0));
      await call.prepare("Her: Is the ferry running?");
      await until(() => told().length === 1);
      bank.push(said(delayed, 1));
      await call.prepare("Her: And how is the ferry now?");
      await until(() => told().length === 2);
      bank.push(said(onTime, 2));
      await call.prepare("Her: What about the ferry by now?");
      await until(() => told().length === 3);
      expect(told()).toEqual([onTime, delayed, onTime]);
    } finally {
      await call.close();
    }
  });

  test("a lookup that is under way stops, and one that waits never starts", async () => {
    const call = await quietPrepCall();
    quoted(call);
    call.fixture.pause();
    try {
      const started = call.fixture.nextRequest();
      await call.prepare("Her: The surprise is a kayak.");
      await started;
      await call.prepare("Her: Hide the kayak behind the boathouse.");
      await call.reset();
      await until(() => call.fixture.cancelled === 1);
      call.fixture.resume();
      await call.prepare("Her: Order the tulips.");
      call.compact();
      await until(() => call.quotes().length > 0);
      expect(
        call
          .quotes()
          .map(({ brief }) => brief)
          .join("\n"),
      ).not.toContain("kayak");
      expect(call.fixture.requests).toHaveLength(2);
      expect(call.fixture.requests[1]!.userTexts.join("\n")).not.toContain("kayak");
    } finally {
      await call.close();
    }
  });
});

/** Work for words that were held and then handed over again would tell her the same thing twice. */
test.each([
  ["is running", "look-1", { requests: 2, cancelled: 1 }],
  ["still waits", "look-2", { requests: 1, cancelled: 0 }],
])("work ends the look for its words that %s, and no other", async (_, endsLook, expected) => {
  // It does not stop by running out of time.
  const call = await quietPrepCall({ timeoutMs: 24 * 60 * 60_000 });
  call.fixture.answer(() => '"Irma\'s birthday is on Saturday the 29th."');
  call.fixture.pause();
  try {
    const started = call.fixture.nextRequest();
    await call.prepare(CONVERSATION, "look-1");
    await started;
    // Its words can be quoted too.
    await call.prepare(`${CONVERSATION}\nHer: And book the table.`, "look-2");
    await call.runtime.handleOpenAiFunctionCall({
      voiceSessionId: "voice-1",
      providerSessionId: "rtc_voice_1",
      providerCallId: "again",
      name: "delegate_to_operator",
      instruction: "And book the table.",
      endsLook,
    });
    await until(() => call.fixture.cancelled === expected.cancelled);
    call.fixture.resume();
    call.compact();
    await until(() => call.quotes().length === 1);
    await Bun.sleep(100);
    expect([call.fixture.requests.length, call.fixture.cancelled]).toEqual([
      expected.requests,
      expected.cancelled,
    ]);
    expect(call.quotes()).toHaveLength(1);
  } finally {
    await call.close();
  }
});

describe("a quietPrep child on Ollama Cloud", () => {
  test("prepare_context sends only the fenced excerpt to Ollama Cloud, with its own key and the chosen effort", async () => {
    const call = await quietPrepCall({ ollama: { withKey: true } });
    call.completions.answer((text) =>
      text.includes("<conversation_excerpt_")
        ? '"Irma\'s birthday is on Saturday the 29th."\nHer calendar says dinner (calendar)'
        : undefined,
    );
    try {
      await call.prepare();
      call.compact();
      await until(() => call.quotes().length === 1);
      expect(call.quotes()[0]!.brief).toBe(
        'From the conversation: "Irma\'s birthday is on Saturday the 29th." (conversation)',
      );
      expect(call.completions.requests).toHaveLength(1);
      const [request] = call.completions.requests;
      expect(request).toMatchObject({
        model: "gpt-oss:120b",
        reasoningEffort: "low",
        authorization: "Bearer fixture-ollama-key",
        tools: 0,
        roles: ["system", "user"],
      });
      expect(request!.systemText).toContain(QUIET_PREP_SYSTEM_PROMPT.split("\n")[0]!);
      expect(request!.systemText).not.toContain("Foreground brain prompt.");
      expect(request!.lastUserText).toContain(CONVERSATION);
      // Neither the brain's provider nor T3 was asked.
      expect(call.fixture.requests).toEqual([]);
      expect(call.manager.created).toEqual([]);
    } finally {
      await call.close();
    }
  });

  test("without its own key nothing is sent to any provider, even with the brain's credential", async () => {
    const call = await quietPrepCall({ ollama: { withKey: false } });
    try {
      await call.prepare();
      await Bun.sleep(100);
      expect(call.completions.requests).toEqual([]);
      expect(call.fixture.requests).toEqual([]);
      expect(call.manager.created).toEqual([]);
      expect(call.openAiRealtime.backgrounds).toEqual([]);
    } finally {
      await call.close();
    }
  });

  test("a hang-up while the child streams aborts it and adds nothing", async () => {
    const call = await quietPrepCall({ ollama: { withKey: true } });
    call.completions.answer(() => '"Irma\'s birthday is on Saturday the 29th."');
    call.completions.pause();
    try {
      const started = call.completions.nextRequest();
      await call.prepare();
      await started;
      call.release();
      await until(() => call.completions.cancelled === 1);
      await Bun.sleep(100);
      expect(call.completions.completed).toBe(0);
      expect(call.openAiRealtime.backgrounds).toEqual([]);
    } finally {
      await call.close();
    }
  });
});

describe("a quietPrep child on Anthropic", () => {
  test("prepare_context sends only the fenced excerpt to Anthropic, under the quietPrep prompt, with its own key", async () => {
    const call = await quietPrepCall({ anthropic: true });
    call.messages.answer((text) =>
      text.includes("<conversation_excerpt_")
        ? '"Irma\'s birthday is on Saturday the 29th."\nHer calendar says dinner (calendar)'
        : undefined,
    );
    try {
      await call.prepare();
      call.compact();
      await until(() => call.quotes().length === 1);
      expect(call.quotes()[0]!.brief).toBe(
        'From the conversation: "Irma\'s birthday is on Saturday the 29th." (conversation)',
      );
      expect(call.messages.requests).toHaveLength(1);
      const [request] = call.messages.requests;
      expect(request).toMatchObject({
        model: "claude-haiku-5-5",
        outputConfig: { effort: "low" },
        apiKey: FIXTURE_ANTHROPIC_KEY,
        authorization: null,
        beta: null,
        roles: ["user"],
        fields: [
          "max_tokens",
          "messages",
          "model",
          "output_config",
          "stream",
          "system",
          "thinking",
        ],
      });
      const system = request!.system as Array<{ text: string }>;
      expect(system).toHaveLength(1);
      expect(system[0]!.text.startsWith(QUIET_PREP_SYSTEM_PROMPT)).toBe(true);
      expect(system[0]!.text).not.toContain("Foreground brain prompt.");
      expect(request!.lastUserText).toContain(CONVERSATION);
      // Neither the brain's provider, Ollama Cloud nor T3 was asked.
      expect(call.fixture.requests).toEqual([]);
      expect(call.completions.requests).toEqual([]);
      expect(call.manager.created).toEqual([]);
    } finally {
      await call.close();
    }
  });

  test("once its key file is gone nothing is sent to any provider, even with the brain's credential", async () => {
    const call = await quietPrepCall({ anthropic: true });
    try {
      await rm(call.anthropicKeyFile!);
      await call.prepare();
      await Bun.sleep(100);
      expect(call.messages.requests).toEqual([]);
      expect(call.fixture.requests).toEqual([]);
      expect(call.completions.requests).toEqual([]);
      expect(call.openAiRealtime.backgrounds).toEqual([]);
    } finally {
      await call.close();
    }
  });

  test("a hang-up while the child streams aborts it, once, and adds nothing", async () => {
    const call = await quietPrepCall({ anthropic: true });
    call.messages.answer(() => '"Irma\'s birthday is on Saturday the 29th."');
    call.messages.pause();
    try {
      const started = call.messages.nextRequest();
      await call.prepare();
      await started;
      call.release();
      await until(() => call.messages.cancelled === 1);
      await Bun.sleep(100);
      expect(call.messages.completed).toBe(0);
      expect(call.messages.requests).toHaveLength(1);
      expect(call.openAiRealtime.backgrounds).toEqual([]);
    } finally {
      await call.close();
    }
  });
});

describe("a quietPrep child with a static fallback", () => {
  test("a brain without a credential sends nothing; Anthropic answers once; the redelivered emission runs nowhere", async () => {
    const call = await quietPrepCall({ fallback: true, withCredential: false });
    call.messages.answer(() => '"Irma\'s birthday is on Saturday the 29th."');
    try {
      await call.prepare(CONVERSATION, "overseer_emission-1");
      call.compact();
      await until(() => call.quotes().length === 1);
      expect(call.quotes()[0]!.brief).toBe(
        'From the conversation: "Irma\'s birthday is on Saturday the 29th." (conversation)',
      );
      // The same emission delivered again: already claimed, so neither provider is asked.
      await call.prepare(CONVERSATION, "overseer_emission-1");
      await Bun.sleep(100);
      expect(call.fixture.requests).toEqual([]);
      expect(call.messages.requests).toHaveLength(1);
      expect(call.manager.created).toEqual([]);
      expect(
        call.runtime.ledger.database
          .query(
            `SELECT session_id, provider_session_id, provider_call_id, connection_epoch,
             primary_provider, route, primary_reason, fallback_provider, outcome
             FROM quiet_prep_failovers`,
          )
          .all(),
      ).toEqual([
        {
          session_id: "voice-1",
          provider_session_id: "rtc_voice_1",
          provider_call_id: "overseer_emission-1",
          connection_epoch: call.session.connectionEpoch,
          primary_provider: BRAIN_PROVIDER,
          route: "fallback",
          primary_reason: "credential-missing",
          fallback_provider: ANTHROPIC_PROVIDER,
          outcome: "completed",
        },
      ]);
    } finally {
      await call.close();
    }
  });

  test("redelivered or policy-held requests do not block subsequent distinct checks past five", async () => {
    const call = await quietPrepCall({ fallback: true, withCredential: false });
    call.messages.answer(() => '"Irma\'s birthday is on Saturday the 29th."');
    const claimed = () =>
      call.runtime.ledger.database
        .query<{ id: string; outcome: string | null }, []>(
          "SELECT provider_call_id AS id, outcome FROM quiet_prep_failovers ORDER BY provider_call_id",
        )
        .all();
    // Each child finishes before the next distinct emission so every claim is verified in order.
    const ask = async (id: string) => {
      await call.prepare(`${CONVERSATION}\nHer: request ${id}.`, id);
      await until(() => claimed().some((c) => c.id === id && c.outcome === "completed"));
    };
    try {
      await ask("overseer_e1");
      // Delivered again, and delivered again while a blocked setting holds both providers.
      for (let i = 0; i < 3; i++) {
        await call.prepare(CONVERSATION, "overseer_e1");
        await Bun.sleep(30);
      }
      const ambient = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = "fixture-ambient";
      try {
        for (let i = 0; i < 3; i++) {
          await call.prepare(CONVERSATION, "overseer_e1");
          await Bun.sleep(30);
        }
        // A distinct request held before its claim by policy must not be marked completed.
        await call.prepare(`${CONVERSATION}\nHer: request overseer_e6.`, "overseer_e6");
        await Bun.sleep(50);
      } finally {
        if (ambient === undefined) delete process.env.ANTHROPIC_API_KEY;
        else process.env.ANTHROPIC_API_KEY = ambient;
      }
      for (const id of ["overseer_e2", "overseer_e3", "overseer_e4", "overseer_e5", "overseer_e6"])
        await ask(id);
      expect(claimed()).toEqual(
        [
          "overseer_e1",
          "overseer_e2",
          "overseer_e3",
          "overseer_e4",
          "overseer_e5",
          "overseer_e6",
        ].map((id) => ({
          id,
          outcome: "completed",
        })),
      );
      expect(call.messages.requests).toHaveLength(6);
      expect(call.fixture.requests).toEqual([]);
    } finally {
      await call.close();
    }
  });

  test("an owner change released at the fallback's last key read sends nothing to either provider", async () => {
    const call = await quietPrepCall({ fallback: true, withCredential: false });
    call.messages.answer(() => '"Irma\'s birthday is on Saturday the 29th."');
    const anthropic = call.anthropic!;
    const discard = anthropic.discard.bind(anthropic);
    const settled = Promise.withResolvers<void>();
    const spy = spyOn(anthropic, "discard").mockImplementation(async (operator) => {
      await discard(operator);
      settled.resolve();
    });
    // Anthropic's reads: its admission check, Pi's stream, then the pinned fetch's key.
    const hold = holdCredentialRead(ANTHROPIC_PROVIDER, 3);
    try {
      await call.prepare(CONVERSATION, "overseer_emission-owner");
      await hold.reached;
      for (const [eventId, owner] of [
        ["handoff-before-backup", "operator"],
        ["handback-before-backup", "desktop"],
      ] as const)
        call.runtime.appendEvent("voice-1", call.session.connectionEpoch, {
          eventId,
          source: "system",
          ingestionPolicy: "eligible",
          type: "SessionOwnerChanged",
          payload: { owner },
        });
      hold.release();
      await settled.promise;
      expect(call.fixture.requests).toEqual([]);
      expect(call.messages.requests).toEqual([]);
      expect(call.openAiRealtime.backgrounds).toEqual([]);
      // The claim is settled just after the discard.
      const claims = () =>
        call.runtime.ledger.database.query("SELECT route, outcome FROM quiet_prep_failovers").all();
      await until(() => JSON.stringify(claims()).includes('"failed"'));
      expect(claims()).toEqual([{ route: "fallback", outcome: "failed" }]);
    } finally {
      hold.restore();
      spy.mockRestore();
      await call.close();
    }
  });

  test("a malformed brain credential is invalid, not missing: neither provider is sent anything", async () => {
    const call = await quietPrepCall({ fallback: true });
    call.messages.answer(() => '"Irma\'s birthday is on Saturday the 29th."');
    try {
      await Bun.write(call.credentialsFile, JSON.stringify({ "openai-codex": {} }));
      await call.prepare(CONVERSATION, "overseer_emission-malformed");
      const claims = () =>
        call.runtime.ledger.database
          .query("SELECT route, primary_reason, outcome FROM quiet_prep_failovers")
          .all();
      await until(() => JSON.stringify(claims()).includes('"refused"'));
      await Bun.sleep(100);
      expect(claims()).toEqual([
        { route: "primary", primary_reason: "credential-invalid", outcome: "refused" },
      ]);
      expect(call.fixture.requests).toEqual([]);
      expect(call.messages.requests).toEqual([]);
      expect(call.openAiRealtime.backgrounds).toEqual([]);
    } finally {
      await call.close();
    }
  });

  test("a brain that is accepted and then fails is never retried on Anthropic", async () => {
    const call = await quietPrepCall({ fallback: true });
    call.fixture.fail(500, "upstream down");
    try {
      await call.prepare(CONVERSATION, "overseer_emission-2");
      const failovers = () =>
        call.runtime.ledger.database.query("SELECT route, outcome FROM quiet_prep_failovers").all();
      const failed = [{ route: "primary", outcome: "failed" }];
      await until(() => Bun.deepEquals(failovers(), failed));
      await Bun.sleep(150);
      expect(call.messages.requests).toEqual([]);
      expect(call.openAiRealtime.backgrounds).toEqual([]);
      expect(failovers()).toEqual(failed);
    } finally {
      await call.close();
    }
  });
});

describe("adaptive quietPrep selection on a call", () => {
  const BRIEF = 'From the conversation: "Irma\'s birthday is on Saturday the 29th." (conversation)';

  test("each admitted child is picked once, and its tandem runs it", async () => {
    const answer = Promise.withResolvers<string>();
    const call = await quietPrepCall({ pick: () => answer.promise });
    call.fixture.answer(() => '"Irma\'s birthday is on Saturday the 29th."');
    try {
      await call.prepare();
      // A second check while the first is picking joins it rather than starting another child.
      await call.prepare();
      await until(() => call.picks.length === 1);
      answer.resolve("quiet-deep");
      call.compact();
      await until(() => call.quotes().length === 1);
      expect(call.quotes()[0]!.brief).toBe(BRIEF);
      expect(call.picks).toEqual([CONVERSATION]);
      expect(call.children).toEqual(["gpt-6.2-sol"]);
      expect(call.fixture.requests.map((r) => [r.model, r.reasoningEffort])).toEqual([
        ["gpt-6.2-sol", "high"],
      ]);
    } finally {
      await call.close();
    }
  });

  test("distinct changing checks continue past five while identical and stale inputs skip the picker", async () => {
    const call = await quietPrepCall({ pick: async () => undefined });
    const probe = spyOn(call.brain, "probe");
    try {
      // Wait for each distinct quote to reach the call, continuing past five.
      for (let i = 1; i <= 7; i++) {
        const quote = `The meeting starts at ${i} pm.`;
        call.fixture.answer(() => `"${quote}"`);
        await call.prepare(`Her: ${quote}`);
        call.compact();
        await until(() => call.quotes().length === i);
      }
      // Identical repeat (with whitespace variation) and stale earlier input skip probe and picker.
      await call.prepare("Her:   The meeting starts at 7 pm.\n");
      await call.prepare("Her: The meeting starts at 1 pm.");
      await Bun.sleep(100);
      expect(probe).toHaveBeenCalledTimes(7);
      expect(call.picks).toHaveLength(7);
      expect(call.children).toEqual(Array(7).fill(QUIET_MODEL.model));
      expect(call.fixture.requests).toHaveLength(7);
    } finally {
      probe.mockRestore();
      await call.close();
    }
  });

  test.each([
    ["without a brain credential", { withCredential: false }],
    ["with background checks off", { backgroundChecksEnabled: false }],
  ])("%s the picker is not asked", async (_case, options) => {
    const call = await quietPrepCall({ ...options, pick: async () => "quiet-deep" });
    try {
      await call.prepare();
      await Bun.sleep(100);
      expect(call.picks).toEqual([]);
      expect(call.children).toEqual([]);
      expect(call.fixture.requests).toEqual([]);
    } finally {
      await call.close();
    }
  });

  test("an owner change after the child's request began drops its answer", async () => {
    const call = await quietPrepCall({ pick: async () => "quiet-deep" });
    call.fixture.answer(() => '"Irma\'s birthday is on Saturday the 29th."');
    call.fixture.pause();
    try {
      const started = call.fixture.nextRequest();
      await call.prepare();
      await started;
      call.runtime.appendEvent("voice-1", call.session.connectionEpoch, {
        eventId: "revoked-after-send",
        source: "system",
        ingestionPolicy: "eligible",
        type: "SessionOwnerChanged",
        payload: { owner: "operator" },
      });
      call.fixture.resume();
      await until(() => call.fixture.completed === 1);
      await Bun.sleep(100);
      // Sent before the change, so it was not stopped; its answer reaches no one.
      expect(call.fixture.requests).toHaveLength(1);
      expect(call.children).toEqual(["gpt-6.2-sol"]);
      expect(call.openAiRealtime.backgrounds).toEqual([]);
    } finally {
      await call.close();
    }
  });

  test.each(["hang-up", "replacement", "owner change", "shutdown"] as const)(
    "after %s during the pick no child starts, even when the picker answers",
    async (end) => {
      const answer = Promise.withResolvers<string>();
      const call = await quietPrepCall({ pick: () => answer.promise });
      try {
        await call.prepare();
        await until(() => call.picks.length === 1);
        if (end === "hang-up") {
          call.release();
          await roundTrip(call.socket);
        }
        if (end === "replacement") {
          const ended = await fetch(`http://127.0.0.1:${call.runtime.port}/v1/openai/calls`, {
            method: "DELETE",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              sessionId: "voice-1",
              connectionEpoch: call.session.connectionEpoch,
              reason: "media-recovery",
            }),
          });
          expect(ended.ok).toBeTrue();
        }
        if (end === "owner change")
          call.runtime.appendEvent("voice-1", call.session.connectionEpoch, {
            eventId: "revoked-during-pick",
            source: "system",
            ingestionPolicy: "eligible",
            type: "SessionOwnerChanged",
            payload: { owner: "operator" },
          });
        const closing = end === "shutdown" ? call.runtime.close() : undefined;
        await Bun.sleep(50);
        answer.resolve("quiet-deep");
        await closing;
        await Bun.sleep(150);
        expect(call.children).toEqual([]);
        expect(call.fixture.requests).toEqual([]);
        expect(call.openAiRealtime.backgrounds).toEqual([]);
      } finally {
        await call.close();
      }
    },
  );
});

const ADAPTIVE_SUBAGENTS = `
version = 1

[tandems.quiet-fast]
provider = "openai-codex"
model = "gpt-6.1-terra"
effort = "low"
description = "Quick quotes from a short exchange"

[tandems.quiet-deep]
provider = "openai-codex"
model = "gpt-6.2-sol"
effort = "high"
description = "Careful quotes from a long, tangled exchange"

[subagents.quietPrep]
tandem = "quiet-fast"

[subagents.quietPrep.adaptive]
picker = "decisions"
candidates = ["quiet-fast", "quiet-deep"]
`;
const STATIC_SUBAGENTS = `
version = 1

[tandems.quiet-fast]
provider = "openai-codex"
model = "gpt-6.1-terra"
effort = "low"
description = "Quick quotes from a short exchange"

[subagents.quietPrep]
tandem = "quiet-fast"
`;

/** A stand-in for the Decisions endpoint: records each request and answers with `respond`. */
function fakeDecisions(respond: (signal: AbortSignal) => Promise<Response>) {
  const bodies: any[] = [];
  const signals: AbortSignal[] = [];
  const fetcher = (async (input: unknown, init?: RequestInit) => {
    expect(String(input)).toBe("https://api.openai.com/v1/decisions");
    bodies.push(JSON.parse(String(init?.body)));
    signals.push(init!.signal!);
    return respond(init!.signal!);
  }) as unknown as typeof fetch;
  return { bodies, signals, fetcher };
}
const answered = (choice: string, confidence: number) => async () =>
  Response.json({ answers: [{ choice, confidence }] });
/** Never answers; rejects once the request is cancelled. */
const hanging = (signal: AbortSignal) =>
  new Promise<Response>((_resolve, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
  );

describe("a Decisions-picked quietPrep tandem from the subagents file", () => {
  test.each([
    [OLLAMA_CLOUD_PROVIDER, "gpt-oss:120b", "gpt-oss:120b"],
    [ANTHROPIC_PROVIDER, "claude-haiku-5-5", "claude-sonnet-5-5"],
  ])(
    "picks once on %s using that provider's key without a Codex grant",
    async (provider, fast, deep) => {
      const decisions = fakeDecisions(answered("quiet-deep", 1));
      const config = ADAPTIVE_SUBAGENTS.replaceAll(BRAIN_PROVIDER, provider)
        .replace("gpt-6.1-terra", fast)
        .replace("gpt-6.2-sol", deep);
      const call = await quietPrepCall({
        withCredential: false,
        ...(provider === OLLAMA_CLOUD_PROVIDER
          ? { ollama: { withKey: true } }
          : { anthropic: true }),
        decisions: { config, fetch: decisions.fetcher },
      });
      try {
        const endpoint = provider === OLLAMA_CLOUD_PROVIDER ? call.completions : call.messages;
        endpoint.answer(() => '"Dinner at Casa Lumbre at 8."');
        await call.prepare();
        call.compact();
        await until(() => call.quotes().length === 1);
        expect(decisions.bodies).toHaveLength(1);
        expect(call.fixture.requests).toEqual([]);
        expect(call.manager.created).toEqual([]);
        const requests = [...call.completions.requests, ...call.messages.requests];
        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject(
          provider === OLLAMA_CLOUD_PROVIDER
            ? { model: deep, reasoningEffort: "high", authorization: "Bearer fixture-ollama-key" }
            : { model: deep, outputConfig: { effort: "high" }, apiKey: FIXTURE_ANTHROPIC_KEY },
        );
      } finally {
        await call.close();
      }
    },
  );

  test("a confident pick runs its tandem on the wire, and Decisions sees only the excerpt and candidates", async () => {
    const decisions = fakeDecisions(answered("quiet-deep", 0.9));
    const call = await quietPrepCall({
      decisions: { config: ADAPTIVE_SUBAGENTS, fetch: decisions.fetcher },
    });
    call.fixture.answer(() => '"Irma\'s birthday is on Saturday the 29th."');
    try {
      await call.prepare();
      call.compact();
      await until(() => call.quotes().length === 1);
      expect(call.children).toEqual(["gpt-6.2-sol"]);
      expect(call.fixture.requests.map((r) => [r.model, r.reasoningEffort])).toEqual([
        ["gpt-6.2-sol", "high"],
      ]);
      expect(decisions.bodies).toHaveLength(1);
      const [body] = decisions.bodies;
      expect(body.input).toHaveLength(2);
      expect(body.input[1].content).toEqual([{ type: "input_text", text: CONVERSATION }]);
      expect(body.questions[0].choices).toEqual([
        { value: "quiet-fast", description: "Quick quotes from a short exchange" },
        { value: "quiet-deep", description: "Careful quotes from a long, tangled exchange" },
      ]);
      // Nothing about the call, the owner or the brain beyond the excerpt and the catalog.
      expect(JSON.stringify(body)).not.toContain("voice-1");
      expect(JSON.stringify(body)).not.toContain("Foreground brain prompt");
    } finally {
      await call.close();
    }
  });

  test("a static file never asks Decisions", async () => {
    const decisions = fakeDecisions(answered("quiet-deep", 1));
    const call = await quietPrepCall({
      decisions: { config: STATIC_SUBAGENTS, fetch: decisions.fetcher },
    });
    try {
      await call.prepare();
      await until(() => call.fixture.completed === 1);
      expect(decisions.bodies).toEqual([]);
      expect(call.fixture.requests.map((r) => [r.model, r.reasoningEffort])).toEqual([
        ["gpt-6.1-terra", "low"],
      ]);
    } finally {
      await call.close();
    }
  });

  test.each([
    ["a name outside the candidates", answered("gpt-6.2-sol", 1)],
    ["an unconfident pick", answered("quiet-deep", 0.5)],
    ["a failed request", async () => new Response("down", { status: 500 })],
  ])("%s runs the static tandem", async (_case, respond) => {
    const decisions = fakeDecisions(respond);
    const call = await quietPrepCall({
      decisions: { config: ADAPTIVE_SUBAGENTS, fetch: decisions.fetcher },
    });
    try {
      await call.prepare();
      await until(() => call.fixture.completed === 1);
      expect(decisions.bodies).toHaveLength(1);
      expect(call.children).toEqual(["gpt-6.1-terra"]);
      expect(call.fixture.requests.map((r) => [r.model, r.reasoningEffort])).toEqual([
        ["gpt-6.1-terra", "low"],
      ]);
    } finally {
      await call.close();
    }
  });

  test("a late pick is cancelled at the deadline and the static tandem runs", async () => {
    const decisions = fakeDecisions(hanging);
    const call = await quietPrepCall({
      decisions: { config: ADAPTIVE_SUBAGENTS, fetch: decisions.fetcher, pickTimeoutMs: 20 },
    });
    try {
      await call.prepare();
      await until(() => call.fixture.completed === 1);
      expect(decisions.signals).toHaveLength(1);
      expect(decisions.signals[0]!.aborted).toBeTrue();
      expect(call.children).toEqual(["gpt-6.1-terra"]);
    } finally {
      await call.close();
    }
  });

  test("a hang-up during the pick cancels the request and starts no child", async () => {
    const decisions = fakeDecisions(hanging);
    // A deadline well past the wait below, so only the hang-up can cancel the request.
    const call = await quietPrepCall({
      decisions: { config: ADAPTIVE_SUBAGENTS, fetch: decisions.fetcher, pickTimeoutMs: 10_000 },
    });
    try {
      await call.prepare();
      await until(() => decisions.signals.length === 1);
      call.release();
      await until(() => decisions.signals[0]!.aborted);
      await Bun.sleep(150);
      expect(call.children).toEqual([]);
      expect(call.fixture.requests).toEqual([]);
      expect(call.openAiRealtime.backgrounds).toEqual([]);
    } finally {
      await call.close();
    }
  });

  test("without a usable brain credential Decisions is never asked", async () => {
    const decisions = fakeDecisions(answered("quiet-deep", 1));
    const call = await quietPrepCall({
      withCredential: false,
      decisions: { config: ADAPTIVE_SUBAGENTS, fetch: decisions.fetcher },
    });
    try {
      await call.prepare();
      await Bun.sleep(150);
      expect(decisions.bodies).toEqual([]);
      expect(call.children).toEqual([]);
      expect(call.fixture.requests).toEqual([]);
    } finally {
      await call.close();
    }
  });
});

const brainTandem = (
  name: string,
  effort: string,
  model = DEFAULT_BRAIN_MODEL,
): ResolvedTandem => ({
  name,
  description: `${name} work`,
  model: {
    instanceId: BRAIN_PROVIDER,
    model,
    options: [{ id: "reasoningEffort", value: effort }],
  },
});
const neverAnswers = () => new Promise<never>(() => {});
const ended = (events: { type: string }[]) =>
  events.some((e) => ["TaskCompleted", "TaskFailed", "TaskCancelled"].includes(e.type));

describe("a typed task's effort choice", () => {
  // Sessions start the brain at low effort, so the static tandem matches an untouched setting.
  // As the subagents file resolves it: the static tandem is one of the candidates.
  const STEADY = brainTandem("steady", "low");
  const SELECTION: TandemSelection = {
    static: STEADY,
    candidates: [STEADY, brainTandem("careful", "medium"), brainTandem("deep", "high")],
  };
  const SESSION = "effort-session";

  async function daemon(
    options: {
      ledgerPath?: string;
      pick?: TandemPicker;
      probe?: (signal: AbortSignal) => Promise<void>;
      principal?: "admin" | "device";
      selection?: TandemSelection | null;
      timeoutMs?: number;
      fixture?: ReturnType<typeof startCodexSseFixture>;
    } = {},
  ) {
    const ledger = new Ledger(options.ledgerPath ?? ":memory:");
    ledger.operatorDriver = "brain";
    const fixture = options.fixture ?? startCodexSseFixture();
    const brain = brainFromEnvironment(
      {
        OVERSEER_BRAIN_CREDENTIALS: await fixtureCredentials(),
        OVERSEER_BRAIN_BASE_URL: fixture.baseUrl,
      },
      ledger.brainTranscripts.transcripts,
    );
    const workspaceRoot = mkdtempSync(join(tmpdir(), "task-effort-"));
    runtimeTemporaryDirectories.push(workspaceRoot);
    const t3 = new LazyT3OperatorManager({
      workspaceRoot,
      credentialPath: join(workspaceRoot, "missing.json"),
      staleAfterMs: 0,
    });
    const calls = { probes: 0, picks: [] as Parameters<TandemPicker>[0][] };
    const pick = options.pick ?? (async () => "deep");
    const selection = options.selection === undefined ? SELECTION : options.selection;
    const runtime = await createOperatorRuntime({
      ledger,
      operators: new OperatorDrivers(t3, brain, (id, generation) =>
        ledger.operatorGenerationDriver(id, generation),
      ),
      authenticate: () =>
        options.principal === "device" ? { kind: "device", deviceId: "phone" } : { kind: "admin" },
      ...(selection && {
        taskEffort: {
          selection,
          probe: async (signal) => {
            calls.probes++;
            if (options.probe) await options.probe(signal);
            else await brain.manager.probe(signal);
          },
          pick: (request) => {
            calls.picks.push(request);
            return pick(request);
          },
          ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
        },
      }),
    });
    const url = `ws://127.0.0.1:${runtime.port}/v1/control`;
    let inbox: Inbox | undefined;
    let connectionEpoch = 0;
    const choices = new TaskEffortChoices(ledger.database);
    return {
      ledger,
      fixture,
      calls,
      choices,
      async open(
        owner: "desktop" | "android" = "desktop",
        mode: "start" | "resume" = "start",
        app = "studio",
      ) {
        inbox = await Inbox.open(url, { "x-client-id": app });
        inbox.socket.send(
          JSON.stringify({ type: mode, sessionId: SESSION, provider: "openai", owner }),
        );
        connectionEpoch = (await inbox.type("session")).connectionEpoch;
      },
      async type(
        commandId: string,
        instruction: string,
        type = "TaskSteer",
        extra: { payload?: object; ingestionPolicy?: string; source?: string } = {},
      ) {
        inbox!.socket.send(
          JSON.stringify({
            ...taskCommand(SESSION, connectionEpoch, commandId),
            type,
            ...(extra.ingestionPolicy && { ingestionPolicy: extra.ingestionPolicy }),
            ...(extra.source && { source: extra.source }),
            payload: type === "TaskSteer" ? { instruction, ...extra.payload } : {},
          }),
        );
        return inbox!.type("command");
      },
      events: () => ledger.replay(SESSION, 0).events,
      async close(keepFixture = false) {
        inbox?.socket.close();
        await runtime.close();
        ledger.close();
        if (!keepFixture) fixture.stop();
      },
    };
  }

  test("the desktop owner's typed task runs at the picked effort, chosen once", async () => {
    const d = await daemon();
    try {
      await d.open();
      await d.type("effort-1", "Plan the whole trip");
      await until(() => ended(d.events()));
      expect(d.events().some((e) => e.type === "TaskCompleted")).toBe(true);
      expect(d.fixture.requests.map((r) => r.reasoningEffort)).toEqual(["high"]);
      expect(d.calls.probes).toBe(1);
      // The picker sees her submitted words and the tandems' names and descriptions, nothing else.
      expect(d.calls.picks).toHaveLength(1);
      expect(d.calls.picks[0]!.excerpt).toBe("Plan the whole trip");
      expect(d.calls.picks[0]!.candidates).toEqual([
        { name: "steady", description: "steady work" },
        { name: "careful", description: "careful work" },
        { name: "deep", description: "deep work" },
      ]);
      expect(d.choices.lookup("effort-1")).toEqual({
        state: "chosen",
        name: "deep",
        modelId: DEFAULT_BRAIN_MODEL,
        effort: "high",
      });
    } finally {
      await d.close();
    }
  });

  test("choosing the static tandem passes no effort, so the generation's own stands", async () => {
    const d = await daemon({ pick: async () => "steady" });
    try {
      await d.open();
      await d.type("effort-1", "Say hello");
      await until(() => ended(d.events()));
      expect(d.fixture.requests.map((r) => r.reasoningEffort)).toEqual(["low"]);
      // Stored without an effort, so no later configuration can turn it into one.
      expect(d.choices.lookup("effort-1")).toEqual({
        state: "chosen",
        name: "steady",
        modelId: DEFAULT_BRAIN_MODEL,
      });
    } finally {
      await d.close();
    }
  });

  test("the quiet retry of a failed run keeps the task's effort", async () => {
    const d = await daemon();
    d.fixture.fail(400, '{"error":{"message":"refused"}}');
    try {
      await d.open();
      await d.type("effort-1", "Plan the whole trip");
      await until(() => ended(d.events()));
      expect(d.events().some((e) => e.type === "TaskFailed")).toBe(true);
      expect(d.fixture.requests.length).toBeGreaterThanOrEqual(2);
      const retry = d.fixture.requests.findIndex((r) =>
        r.lastUserText.includes("Your last attempt"),
      );
      expect(retry).toBeGreaterThan(0);
      expect(new Set(d.fixture.requests.map((r) => r.reasoningEffort))).toEqual(new Set(["high"]));
      expect(d.calls.picks).toHaveLength(1);
    } finally {
      await d.close();
    }
  });

  test.each([
    ["the option is absent", { selection: null }],
    [
      "the owner's effort is not the static tandem's",
      {
        selection: {
          ...SELECTION,
          static: brainTandem("steady", "medium"),
          candidates: [brainTandem("steady", "medium"), brainTandem("deep", "high")],
        },
      },
    ],
    [
      "a candidate runs on another model",
      {
        selection: {
          ...SELECTION,
          candidates: [STEADY, brainTandem("deep", "high", "another-model")],
        },
      },
    ],
  ] as const)("nothing is probed or picked when %s", async (_, options) => {
    const d = await daemon(options as Parameters<typeof daemon>[0]);
    try {
      await d.open();
      await d.type("effort-1", "Say hello");
      await until(() => ended(d.events()));
      expect(d.calls.probes).toBe(0);
      expect(d.calls.picks).toHaveLength(0);
      expect(d.fixture.requests.map((r) => r.reasoningEffort)).toEqual(["low"]);
      expect(d.choices.lookup("effort-1")).toBeUndefined();
    } finally {
      await d.close();
    }
  });

  test("a task the Android phone owns is never chosen for", async () => {
    const d = await daemon({ principal: "device" });
    try {
      await d.open("android");
      await d.type("effort-1", "Say hello", "TaskSteer", { source: "android" });
      await until(() => ended(d.events()));
      expect(d.calls.probes + d.calls.picks.length).toBe(0);
      expect(d.choices.lookup("effort-1")).toBeUndefined();
      expect(d.fixture.requests.map((r) => r.reasoningEffort)).toEqual(["low"]);
    } finally {
      await d.close();
    }
  });

  test("a failed probe asks the picker nothing and sends at the default", async () => {
    const d = await daemon({ probe: () => Promise.reject(new Error("no credential")) });
    try {
      await d.open();
      await d.type("effort-1", "Say hello");
      await until(() => ended(d.events()));
      expect(d.calls.picks).toHaveLength(0);
      expect(d.choices.lookup("effort-1")).toEqual({ state: "none", reason: "failed" });
      expect(d.fixture.requests.map((r) => r.reasoningEffort)).toEqual(["low"]);
    } finally {
      await d.close();
    }
  });

  test("a stuck pick times out and the task still goes at the default", async () => {
    const d = await daemon({ pick: () => new Promise<never>(() => {}), timeoutMs: 50 });
    try {
      await d.open();
      await d.type("effort-1", "Say hello");
      await until(() => ended(d.events()));
      expect(d.choices.lookup("effort-1")).toEqual({ state: "none", reason: "timeout" });
      expect(d.fixture.requests.map((r) => r.reasoningEffort)).toEqual(["low"]);
    } finally {
      await d.close();
    }
  });

  test.each([
    ["the same app reconnects", "high", "studio"],
    ["another computer takes over", "low", "laptop"],
  ])("when %s during the probe, the request goes on at %s effort", async (_, effort, app) => {
    const probe = Promise.withResolvers<void>();
    const d = await daemon({ probe: () => probe.promise });
    try {
      await d.open();
      await d.type("effort-1", "Say hello");
      await until(() => d.choices.lookup("effort-1")?.state === "reserved");
      await d.open("desktop", "resume", app);
      probe.resolve();
      await until(() => ended(d.events()));
      const isPicked = effort === "high";
      expect(d.choices.lookup("effort-1")).toMatchObject(
        isPicked ? { state: "chosen", name: "deep" } : { state: "none", reason: "cancelled" },
      );
      expect(d.calls.picks).toHaveLength(isPicked ? 1 : 0);
      expect(d.fixture.requests.map((r) => r.reasoningEffort)).toEqual([effort]);
    } finally {
      await d.close();
    }
  });

  test("a Cancel during the probe stops it, and nothing is picked or sent", async () => {
    const probe = Promise.withResolvers<void>();
    const d = await daemon({ probe: () => probe.promise });
    try {
      await d.open();
      await d.type("effort-1", "Say hello");
      await until(() => d.choices.lookup("effort-1")?.state === "reserved");
      await d.type("cancel-1", "", "TaskCancel");
      await until(() => d.choices.lookup("effort-1")?.state === "none");
      probe.resolve();
      await until(() => ended(d.events()));
      expect(d.events().some((e) => e.type === "TaskCancelled")).toBe(true);
      expect(d.choices.lookup("effort-1")).toEqual({ state: "none", reason: "cancelled" });
      await Bun.sleep(50);
      expect(d.calls.picks).toHaveLength(0);
      expect(d.fixture.requests).toHaveLength(0);
    } finally {
      await d.close();
    }
  });

  test("a choice still open when the daemon stops is abandoned on reopen, never asked again", async () => {
    const directory = mkdtempSync(join(tmpdir(), "task-effort-ledger-"));
    runtimeTemporaryDirectories.push(directory);
    const crashed = join(directory, "crashed.sqlite");
    const first = await daemon({
      ledgerPath: join(directory, "ledger.sqlite"),
      probe: () => new Promise<never>(() => {}),
    });
    try {
      await first.open();
      await first.type("effort-1", "Say hello");
      await until(() => first.choices.lookup("effort-1")?.state === "reserved");
      // The file as a crash would leave it: reserved, nothing picked or sent.
      first.ledger.database.exec(`VACUUM INTO '${crashed}'`);
    } finally {
      await first.close();
    }
    const second = await daemon({ ledgerPath: crashed });
    try {
      expect(second.choices.lookup("effort-1")).toEqual({ state: "none", reason: "abandoned" });
      // Its choice was still open, so it was provably never sent: it ends, not left in doubt.
      expect(second.ledger.taskDispatchForCommand("effort-1")?.state).toBe("failed");
      expect(second.events().find((e) => e.type === "TaskFailed")?.payload).toMatchObject({
        code: "operator_unavailable",
        retryable: true,
      });
      expect(second.calls.probes).toBe(0);
      expect(second.calls.picks).toHaveLength(0);
      expect(second.fixture.requests).toHaveLength(0);
      // The slot is free: her next task is chosen for and sent.
      await second.open("desktop", "resume");
      await second.type("effort-2", "Plan the whole trip");
      await until(() => second.events().some((e) => e.type === "TaskCompleted"));
      expect(second.fixture.requests.map((r) => r.reasoningEffort)).toEqual(["high"]);
      expect(second.calls.picks).toHaveLength(1);
    } finally {
      await second.close();
    }
  });

  test.each([
    ["unchanged", {}],
    // The picked tandem is now the static one: the stored row still says high.
    [
      "changed",
      {
        selection: {
          static: brainTandem("deep", "high"),
          candidates: [brainTandem("deep", "high"), brainTandem("steady", "low")],
        },
      },
    ],
    // The static tandem is renamed to the picked name, at the default effort.
    [
      "renamed",
      {
        selection: {
          static: brainTandem("deep", "low"),
          candidates: [brainTandem("deep", "low"), brainTandem("careful", "medium")],
        },
      },
    ],
    ["removed", { selection: null }],
  ] as const)(
    "after a crash mid-run, the retry runs at the stored effort with configuration %s",
    async (_, reopened) => {
      const directory = mkdtempSync(join(tmpdir(), "task-effort-ledger-"));
      runtimeTemporaryDirectories.push(directory);
      const crashed = join(directory, "crashed.sqlite");
      const first = await daemon({ ledgerPath: join(directory, "ledger.sqlite") });
      first.fixture.holdUntilDisconnect("Plan the whole trip");
      try {
        await first.open();
        await first.type("effort-1", "Plan the whole trip");
        await until(() => first.fixture.requests.length === 1);
        first.ledger.database.exec(`VACUUM INTO '${crashed}'`);
      } finally {
        await first.close();
      }
      const second = await daemon({ ledgerPath: crashed, ...reopened });
      try {
        await second.open("desktop", "resume");
        await until(() => second.events().some((e) => e.type === "TaskCompleted"));
        // The brain closed the interrupted run; the one quiet retry reuses the stored choice.
        expect(second.fixture.requests.map((r) => r.reasoningEffort)).toEqual(["high"]);
        expect(second.fixture.requests[0]!.lastUserText).toContain("Your last attempt");
        expect(second.calls.probes).toBe(0);
        expect(second.calls.picks).toHaveLength(0);
        expect(second.choices.lookup("effort-1")).toMatchObject({
          state: "chosen",
          effort: "high",
        });
      } finally {
        await second.close();
      }
    },
  );

  test.each(["probe", "pick"] as const)(
    "closing during the %s sends nothing, and the next start ends the task as unsent",
    async (stage) => {
      const directory = mkdtempSync(join(tmpdir(), "task-effort-ledger-"));
      runtimeTemporaryDirectories.push(directory);
      const ledgerPath = join(directory, "ledger.sqlite");
      const fixture = startCodexSseFixture();
      const first = await daemon({
        ledgerPath,
        fixture,
        ...(stage === "probe" ? { probe: neverAnswers } : { pick: neverAnswers }),
      });
      try {
        await first.open();
        await first.type("effort-1", "Say hello");
        await until(() =>
          stage === "probe" ? first.calls.probes === 1 : first.calls.picks.length === 1,
        );
      } finally {
        await first.close(true);
      }
      await Bun.sleep(50);
      expect(fixture.requests).toHaveLength(0);
      const second = await daemon({ ledgerPath, fixture });
      try {
        expect(second.ledger.taskDispatchForCommand("effort-1")?.state).toBe("failed");
        expect(second.choices.lookup("effort-1")).toEqual({ state: "none", reason: "abandoned" });
        expect(second.calls.probes + second.calls.picks.length).toBe(0);
        expect(fixture.requests).toHaveLength(0);
      } finally {
        await second.close();
      }
    },
  );

  test("a Cancel during the pick aborts it, and nothing is sent", async () => {
    let pickSignal: AbortSignal | undefined;
    const d = await daemon({
      pick: ({ signal }) => {
        pickSignal = signal;
        return new Promise<never>(() => {});
      },
    });
    try {
      await d.open();
      await d.type("effort-1", "Say hello");
      await until(() => d.calls.picks.length === 1);
      await d.type("cancel-1", "", "TaskCancel");
      await until(() => ended(d.events()));
      expect(d.events().some((e) => e.type === "TaskCancelled")).toBe(true);
      expect(pickSignal?.aborted).toBe(true);
      expect(d.choices.lookup("effort-1")).toEqual({ state: "none", reason: "cancelled" });
      await Bun.sleep(50);
      expect(d.fixture.requests).toHaveLength(0);
    } finally {
      await d.close();
    }
  });

  test("a typed task that brings the words before it is chosen for by its own", async () => {
    const d = await daemon();
    try {
      await d.open();
      const extra = { payload: { includeTranscriptTail: true } };
      await d.type("effort-1", "Say hello", "TaskSteer", extra);
      await until(() => ended(d.events()));
      expect(d.calls.picks.map(({ excerpt }) => excerpt)).toEqual(["Say hello"]);
    } finally {
      await d.close();
    }
  });

  test("a typed task is never chosen for when it is excluded from ingestion", async () => {
    const d = await daemon();
    try {
      await d.open();
      const extra = { ingestionPolicy: "exclude" } as const;
      const receipt = await d.type("effort-1", "Say hello", "TaskSteer", extra);
      expect(receipt.outcome).toMatchObject({ status: "accepted" });
      await until(() => ended(d.events()));
      expect(d.calls.probes + d.calls.picks.length).toBe(0);
      expect(d.choices.lookup("effort-1")).toBeUndefined();
      expect(d.fixture.requests.every((r) => r.reasoningEffort === "low")).toBe(true);
    } finally {
      await d.close();
    }
  });
});

describe("end_voice_call across voice surfaces", () => {
  test("iPad OpenAI voice call exposes end_voice_call to Brain, broadcasts voice_call_ended, and closes the call", async () => {
    let voiceTools: OperatorToolBinding | undefined;
    const operator = new (class extends FakeOperator {
      override async dispatch(action: OperatorAction, context?: OperatorDispatchContext) {
        if (context?.tools) voiceTools = context.tools;
        return super.dispatch(action);
      }
    })();
    const ledger = new Ledger(":memory:");
    ledger.operatorDriver = "brain";
    ledger.database.run(
      `INSERT INTO android_devices (device_id, display_name, credential_hash, status, created_at)
       VALUES (?, ?, ?, 'active', ?)`,
      ["ipad-skadi", "Skadi", "hash-ipad-skadi", new Date().toISOString()],
    );
    operator.target.projectId = BRAIN_PROJECT_ID;
    const gateway = new FakeOpenAiRealtime();
    const runtime = await createOperatorRuntime({
      ledger,
      operators: managerFor(operator),
      openAiRealtime: gateway,
      authenticate: () => ({ kind: "device", deviceId: "ipad-skadi" }),
    });
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
    const callId = crypto.randomUUID();
    try {
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          owner: "android",
          sessionId: "voice-1",
          provider: "openai",
          voiceCallId: callId,
          callDevice: { kind: "ipad", name: "Skadi" },
        }),
      );
      const session = await inbox.type("session");
      const startRes = await openAiCall(runtime, "POST", {
        connectionEpoch: session.connectionEpoch,
        voiceCallId: callId,
      });
      expect(startRes.ok).toBeTrue();

      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "delegation-hangup",
        name: "delegate_to_operator",
        instruction: "Please hang up the voice call.",
      });
      await until(() => voiceTools !== undefined);
      expect(voiceTools!.tools.map((tool) => tool.name)).toContain("end_voice_call");
      expect(voiceTools!.tools.map((tool) => tool.name)).not.toContain("end_phone_call");

      const endResult = await voiceTools!.invoke(
        "end_voice_call",
        { reason: "User asked to hang up on iPad" },
        { toolCallId: "brain-end-voice" },
      );
      expect(endResult).toMatchObject({
        ok: true,
        ending: true,
        reason: "User asked to hang up on iPad",
      });

      const endedMsg = await inbox.type("voice_call_ended");
      expect(endedMsg).toMatchObject({
        type: "voice_call_ended",
        sessionId: "voice-1",
        reason: "User asked to hang up on iPad",
      });
      expect(
        gateway.isCallActive({ voiceSessionId: "voice-1", providerSessionId: "rtc_voice_1" }),
      ).toBe(false);
      const cleanupRes = await openAiCall(runtime, "DELETE", {
        connectionEpoch: session.connectionEpoch,
        voiceCallId: callId,
      });
      expect(cleanupRes.ok).toBeTrue();
      const recoveryRes = await openAiCall(runtime, "DELETE", {
        connectionEpoch: session.connectionEpoch,
        voiceCallId: callId,
        reason: "media-recovery",
      });
      expect(recoveryRes.ok).toBeFalse();
    } finally {
      inbox.socket.close();
      await runtime.close();
      ledger.close();
    }
  });

  test("text-only sessions without an active voice call do not expose end_voice_call", async () => {
    let toolsSeen: OperatorToolBinding | undefined;
    const operator = new (class extends FakeOperator {
      override async dispatch(action: OperatorAction, context?: OperatorDispatchContext) {
        if (context?.tools) toolsSeen = context.tools;
        return super.dispatch(action);
      }
    })();
    const ledger = new Ledger(":memory:");
    ledger.operatorDriver = "brain";
    operator.target.projectId = BRAIN_PROJECT_ID;
    const runtime = await createOperatorRuntime({
      ledger,
      operators: managerFor(operator),
      openAiRealtime: new FakeOpenAiRealtime(),
      authenticate: () => ({ kind: "admin" }),
    });
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
    try {
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          owner: "desktop",
          sessionId: "text-only-no-voice",
          provider: "openai",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(
        JSON.stringify({
          protocolVersion: 1,
          sessionId: "text-only-no-voice",
          provider: "openai",
          connectionEpoch: session.connectionEpoch,
          eventId: crypto.randomUUID(),
          commandId: "cmd-text-1",
          taskId: "task-text-1",
          source: "desktop",
          ingestionPolicy: "eligible",
          createdAt: new Date().toISOString(),
          type: "TaskSteer",
          payload: { instruction: "Check status" },
        }),
      );
      await until(() => toolsSeen !== undefined);
      expect(toolsSeen!.tools.map((tool) => tool.name)).not.toContain("end_voice_call");
    } finally {
      inbox.socket.close();
      await runtime.close();
      ledger.close();
    }
  });

  test("media recovery during a pending OpenAI hangup refuses recovery and closes the call cleanly", async () => {
    let voiceTools: OperatorToolBinding | undefined;
    const operator = new (class extends FakeOperator {
      override async dispatch(action: OperatorAction, context?: OperatorDispatchContext) {
        if (context?.tools) voiceTools = context.tools;
        return super.dispatch(action);
      }
    })();
    const ledger = new Ledger(":memory:");
    ledger.operatorDriver = "brain";
    ledger.database.run(
      `INSERT INTO android_devices (device_id, display_name, credential_hash, status, created_at)
       VALUES (?, ?, ?, 'active', ?)`,
      ["ipad-skadi", "Skadi", "hash-ipad-skadi", new Date().toISOString()],
    );
    operator.target.projectId = BRAIN_PROJECT_ID;
    const gateway = Object.assign(new FakeOpenAiRealtime(), {
      requestCallEnd: () => true,
    });
    const runtime = await createOperatorRuntime({
      ledger,
      operators: managerFor(operator),
      openAiRealtime: gateway,
      authenticate: () => ({ kind: "device", deviceId: "ipad-skadi" }),
    });
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
    const callId = crypto.randomUUID();
    try {
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          owner: "android",
          sessionId: "voice-1",
          provider: "openai",
          voiceCallId: callId,
          callDevice: { kind: "ipad", name: "Skadi" },
        }),
      );
      const session = await inbox.type("session");
      const startRes = await openAiCall(runtime, "POST", {
        connectionEpoch: session.connectionEpoch,
        voiceCallId: callId,
      });
      expect(startRes.ok).toBeTrue();

      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "delegation-hangup-drop",
        name: "delegate_to_operator",
        instruction: "Hang up.",
      });
      await until(() => voiceTools !== undefined);

      expect(
        await voiceTools!.invoke(
          "end_voice_call",
          { reason: "User asked to hang up" },
          { toolCallId: "brain-end-pending" },
        ),
      ).toMatchObject({ ok: true, ending: true });

      const recoveryRes = await openAiCall(runtime, "DELETE", {
        connectionEpoch: session.connectionEpoch,
        voiceCallId: callId,
        reason: "media-recovery",
      });
      expect(recoveryRes.ok).toBeFalse();
      const endedMsg = await inbox.type("voice_call_ended");
      expect(endedMsg).toMatchObject({
        type: "voice_call_ended",
        sessionId: "voice-1",
        reason: "User asked to hang up",
      });
      expect(
        gateway.isCallActive({ voiceSessionId: "voice-1", providerSessionId: "rtc_voice_1" }),
      ).toBe(false);
    } finally {
      inbox.socket.close();
      await runtime.close();
      ledger.close();
    }
  });
});
