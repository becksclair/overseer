import { AmbientDelivery } from "./ambient-delivery.ts";
import { liveStandingGuidance } from "./standing-instructions.ts";
import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type {
  OperatorAction,
  OperatorDispatchContext,
  OperatorEvent,
  OperatorManagerContract,
  OperatorResult,
  OperatorToolBinding,
} from "@overseer/operator-contract";
import { FIREWORKS_BRAIN_MODEL } from "@overseer/operator-contract";
import {
  loadBundledPersonas,
  OPENAI_LIVE_CALL_RULES,
  personaContracts,
  SPOKEN_FAREWELL_RULE,
} from "@overseer/personas";
import {
  actionApprovalControlMessageSchema,
  DEFAULT_VOICE_SETTINGS,
  draftCardControlMessageSchema,
  geminiEnabled,
  type ContextSnapshot,
  type OpenAiSpeechEagerness,
  type VoiceLocale,
  type VoiceSettings,
} from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import { resetBoundSession, startBoundSession, t3Ledger } from "./test-support.ts";
import { SnapshotStore } from "./snapshot-store.ts";
import { type AndroidScreenOffer, OpenAiLiveGateway } from "@overseer/provider-openai";
import { fetchLocalWeather, type WeatherObservation } from "./local-weather.ts";
import { brainBackgroundReads } from "./brain-background-reads.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { BRAIN_PROJECT_ID, brainFromEnvironment, OperatorDrivers } from "./operator-drivers.ts";
import { LazyT3OperatorManager } from "./t3-operator-manager.ts";
import { BrainOperatorManager } from "@overseer/brain-operator";
import { startCompletionsFixture } from "@overseer/brain-operator/testing/completions";
import { fixtureCredentials, startCodexSseFixture } from "@overseer/brain-operator/testing";
import { encodeCoordinatorWorkerReport } from "./coordinator-worker-report.ts";
import { WatchRulesBroker } from "./watch-rules.ts";
import { WatchRuleStore } from "./watch-rule-store.ts";
import {
  cleanUpRuntimeDatabases,
  runtimeTemporaryDirectories,
  runtimeDatabasePath,
  OPERATOR_MODEL,
  OPERATOR_BINDING_COLUMNS,
  FakeOperator,
  FakeOperatorManager,
  fakeBackgroundReads,
  managerFor,
  createT3OperatorRuntime,
  DeferredAbortOperator,
  DeferredPromptOperator,
  HeldSendOperator,
  until,
  Inbox,
  FakeOpenAiRealtime,
  taskCommand,
  resetCommand,
  binding,
  androidCallTransport,
  localCallFixture,
  operatorReply,
  operatorFail,
  operatorFinish,
  voiceTask,
  SwitchableOperator,
  SwitchableManager,
  resumeRecovered,
  cancelTask,
  GatedCreateManager,
  delegateAnother,
  answerTo,
} from "./runtime-fixture.ts";

cleanUpRuntimeDatabases();

const GEMINI = geminiEnabled(process.env);

class DeferredReconcileOperator extends FakeOperator {
  reconcilePending = false;
  #resolveReconcile: ((result: OperatorResult) => void) | undefined;

  override async reconcile(): Promise<OperatorResult | undefined> {
    this.reconcilePending = true;
    return await new Promise<OperatorResult>((resolve) => {
      this.#resolveReconcile = resolve;
    });
  }

  resolveReconcile(result: OperatorResult): void {
    if (!this.#resolveReconcile) throw new Error("No pending reconciliation");
    this.#resolveReconcile(result);
    this.#resolveReconcile = undefined;
    this.reconcilePending = false;
  }
}

class IndeterminateReportOperator extends FakeOperator {
  reconciliationCalls = 0;

  override async dispatch(action: OperatorAction): Promise<OperatorResult> {
    this.actions.push(action);
    if (action.kind !== "coordinator-report")
      return { kind: "accepted", commandId: action.commandId };
    return { kind: "indeterminate", commandId: action.commandId, reason: "ambiguous send" };
  }

  override async reconcile(): Promise<OperatorResult | undefined> {
    this.reconciliationCalls += 1;
    return undefined;
  }
}

class BlockedSubscriptionOperator extends FakeOperator {
  #release: (() => void) | undefined;
  readonly #gate = new Promise<void>((resolve) => {
    this.#release = resolve;
  });

  override async events(signal?: AbortSignal): Promise<AsyncIterable<OperatorEvent>> {
    await this.#gate;
    return await super.events(signal);
  }

  releaseSubscription(): void {
    this.#release?.();
    this.#release = undefined;
  }
}

class AbortAwareOperator extends FakeOperator {
  subscriptionAborted = false;

  override async events(signal?: AbortSignal): Promise<AsyncIterable<OperatorEvent>> {
    signal?.addEventListener(
      "abort",
      () => {
        this.subscriptionAborted = true;
      },
      { once: true },
    );
    return await super.events(signal);
  }
}

class StaleOnAbortOperator extends FakeOperator {
  override async events(signal?: AbortSignal): Promise<AsyncIterable<OperatorEvent>> {
    const events = await super.events();
    const target = this.target;
    signal?.addEventListener(
      "abort",
      () =>
        this.emit({
          kind: "cancelled",
          eventId: "stale-cancelled-during-switch",
          threadId: target.threadId,
        }),
      { once: true },
    );
    return (async function* () {
      for await (const event of events) {
        yield event;
        if (signal?.aborted) return;
      }
    })();
  }
}

async function nextMessage(socket: WebSocket): Promise<Record<string, any>> {
  return await Promise.race([
    new Promise<Record<string, any>>((resolve) => {
      socket.addEventListener(
        "message",
        (event) => resolve(JSON.parse(String(event.data)) as Record<string, any>),
        { once: true },
      );
    }),
    Bun.sleep(2_000).then(() => {
      throw new Error("websocket timeout");
    }),
  ]);
}

class DeferredCreateOpenAiRealtime extends FakeOpenAiRealtime {
  enteredCreate = false;
  #release: (() => void) | undefined;
  readonly #gate = new Promise<void>((resolve) => {
    this.#release = resolve;
  });

  override async createCall(input: {
    voiceSessionId: string;
    sdp: string;
    settings?: VoiceSettings;
    speechEagerness?: OpenAiSpeechEagerness;
    persona: {
      effectiveLiveInstructions: string;
      voice: string;
      assistantName?: string;
      language?: VoiceLocale;
    };
    contextSnapshot: ContextSnapshot;
  }) {
    this.enteredCreate = true;
    await this.#gate;
    return await super.createCall(input);
  }

  releaseCreate(): void {
    this.#release?.();
    this.#release = undefined;
  }
}

async function androidVoiceFixture(
  gateway = new FakeOpenAiRealtime(),
  operator = new FakeOperator(),
  ledgerPath?: string,
) {
  const manager = managerFor(operator);
  const runtime = await createT3OperatorRuntime({
    ledgerPath,
    operators: manager,
    openAiRealtime: gateway,
    authenticate: (request) => ({
      kind: "device",
      deviceId: request.headers.get("authorization") ?? "phone",
    }),
  });
  return { ...androidCallTransport(runtime), runtime, gateway, operator, manager };
}

const observation = (brief: string): WeatherObservation => ({ brief, observedAt: Date.now() });

test("startup reads use isolated DeepSeek children and one scoped WhatsApp read without an operator thread", async () => {
  const directory = mkdtempSync(join(tmpdir(), "brain-unread-"));
  runtimeTemporaryDirectories.push(directory);
  const key = join(directory, "fireworks.key");
  await writeFile(key, "fw_synthetic\n", { mode: 0o600 });
  const provider = startCompletionsFixture();
  const brain = new BrainOperatorManager({
    systemPrompt: "Foreground only",
    fireworksKeyFile: key,
    fireworksTestBaseUrl: provider.baseUrl,
  });
  const model = {
    instanceId: "fireworks",
    model: FIREWORKS_BRAIN_MODEL,
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const seen: string[][] = [];
  const prompts: string[] = [];
  const tool = "whatsapp_get_unread_messages";
  provider.inspect((messages, tools) => {
    seen.push(tools.map((t) => t.function.name));
    prompts.push(JSON.stringify(messages));
    provider.end(seen.length === 1 ? { toolCall: [tool, tool] } : {});
    provider.answer(() =>
      seen.length === 1
        ? ""
        : seen.length === 2
          ? "One unread from Sam (WhatsApp)"
          : "Nothing relevant",
    );
  });
  const calls: unknown[] = [];
  const reads = brainBackgroundReads(
    brain,
    model,
    {
      async callReadOnlyTool(server, name, args) {
        calls.push({ server, name, args });
        return {
          data: { sender: "Sam", body: "private fixture" },
          text: "",
          durationMs: 1,
          isError: false,
          trust: "untrusted",
        };
      },
    },
    { unread: true, weather: false },
  );
  const fixture = await localCallFixture(
    { backgroundReads: reads, quietPrep: { brain, model } },
    "brain",
  );
  try {
    const call = await fixture.begin();
    expect((await call.signal("POST")).ok).toBeTrue();
    await until(() => fixture.gateway.backgrounds.length === 1);
    expect(fixture.gateway.backgrounds[0]?.brief).toContain("One unread from Sam");
    expect(calls).toEqual([
      {
        server: { plugin: "whatsapp-mcp", server: "whatsapp" },
        name: "get_unread_messages",
        args: {},
      },
    ]);
    expect(prompts[1]).toContain("private fixture");
    await fixture.runtime.handleOpenAiFunctionCall({
      voiceSessionId: "voice-1",
      providerSessionId: "rtc_voice_1",
      providerCallId: "lookup",
      name: "prepare_context",
      instruction: "Her: Check the picnic date.",
    });
    await until(() => seen.length === 3);
    expect(seen).toEqual([[tool], [tool], []]);
    expect(prompts[2]).not.toContain("private fixture");
    expect(provider.requests.map((r) => r.model)).toEqual(Array(3).fill(FIREWORKS_BRAIN_MODEL));
    expect(fixture.manager.created).toEqual([]);
    expect(fixture.ledger.operatorBinding("voice-1")).toBeUndefined();
  } finally {
    await fixture.close();
    await brain.close();
    provider.stop();
  }
});

describe("local context at call startup", () => {
  test("iPad shares local time and late weather with Live and Brain without Android actions", async () => {
    const fixture = await localCallFixture(
      {
        fetchLocalWeather: async () => observation("Clear, 17 °C."),
      },
      "brain",
      "ipad",
    );
    const { gateway, runtime, operator } = fixture;
    try {
      const first = await fixture.begin();
      expect((await first.signal("POST")).ok).toBeTrue();
      const instructions = gateway.created[0]!.persona.effectiveLiveInstructions;
      expect(instructions).toContain("iPad (iPadOS)");
      expect(instructions).toContain("Local date and time when this context was prepared:");
      expect(instructions).not.toContain("Europe/Madrid");
      expect(instructions).toContain(
        new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "Europe/Madrid" }).format(
          new Date(),
        ),
      );
      expect(instructions).not.toContain("find_nearby_place");
      expect(instructions).not.toContain("find_android_intents");
      await first.located();
      await until(() => gateway.backgrounds.some((item) => item.brief.includes("17 °C")));
      expect(gateway.backgrounds[0]!.brief).toContain("Test Borough");
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "ipad-weather",
        name: "delegate_to_operator",
        instruction: "What is the temperature where I am?",
      });
      await until(() => operator.actions.length > 0);
      const action = operator.actions[0];
      if (action?.kind !== "prompt") throw new Error("Missing Brain prompt");
      expect(action.deviceContext).toContain("Test Borough");
      expect(action.deviceContext).toContain("17 °C");
      expect(action.deviceContext).toContain("Europe/Madrid");
      expect(action.deviceContext).not.toContain("123.4");
    } finally {
      await fixture.close();
    }
  });

  test("ready locality reaches the initial instructions and the read-only weather lookup enriches both participants", async () => {
    const fixture = await localCallFixture({
      startupReads: true,
      fetchLocalWeather: async (center) => {
        expect(center).toEqual({ latitude: 34.2, longitude: 123.4 });
        return observation("ExampleWeather, 12:00 UTC, clear and 12 °C.");
      },
    });
    const { gateway, runtime, manager, operator } = fixture;
    try {
      const first = await fixture.begin();
      const observedAt = await first.located();
      expect((await first.signal("POST")).ok).toBeTrue();
      const instructions = gateway.created[0]!.persona.effectiveLiveInstructions;
      expect(instructions).toContain("Test Borough");
      expect(instructions).toContain(observedAt);
      expect(instructions).not.toContain("123.4");
      await until(() =>
        [...manager.operators.values()].some(
          (item) => item !== operator && item.actions.length > 0,
        ),
      );
      const worker = [...manager.operators.values()].find((item) => item !== operator)!;
      expect(manager.created.at(-1)).toMatchObject({
        model: { instanceId: "fixture-read" },
        runtimeMode: "approval-required",
      });
      // Startup WhatsApp unread runs first on the read-only lane; weather rewrite runs next.
      expect(worker.actions[0]).toMatchObject({
        kind: "prompt",
        text: expect.stringContaining("whatsapp_get_unread_messages"),
      });
      // Source weather reaches the voice model immediately without waiting for the unread check.
      await until(() => gateway.backgrounds.length === 1);
      expect(gateway.backgrounds[0]!.brief).toContain(
        "ExampleWeather, 12:00 UTC, clear and 12 °C.",
      );
      operatorReply(worker, "unread-empty", "Nothing relevant");
      operatorFinish(worker, "unread-finished");
      await until(() => worker.actions.length === 2);
      expect(worker.actions[1]).toMatchObject({
        kind: "prompt",
        text: expect.stringContaining("ExampleWeather"),
      });
      expect(JSON.stringify(worker.actions)).not.toContain("123.4");
      operatorReply(
        worker,
        "weather-result",
        "ExampleWeather reported 12 °C and clear skies at 12:00 UTC. " +
          "Notes. ".repeat(80) +
          "Later observation corrected it to rain.",
      );
      operatorFinish(worker, "weather-finished");
      // Yield to the completed operator turn before requesting the foreground draft.
      await Bun.sleep(0);
      expect(gateway.outputs).toHaveLength(0);
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "weather-delegation",
        name: "delegate_to_operator",
        instruction: "Get directions",
      });
      await until(() => operator.actions.length > 0);
      const delegated = operator.actions[0];
      expect(delegated?.kind).toBe("prompt");
      if (delegated?.kind !== "prompt") throw new Error("Missing foreground operator prompt");
      expect(delegated.deviceContext).toContain("Test Borough");
      expect(delegated.deviceContext).toContain("clear skies");
      expect(delegated.deviceContext).toContain("Later observation corrected it to rain.");
      expect(delegated.deviceContext).not.toContain("123.4");
      expect((await first.signal("DELETE")).ok).toBeTrue();
      const next = await fixture.begin("resume");
      await next.located();
      expect((await next.signal("POST")).ok).toBeTrue();
      const warmStart = gateway.created[1]!.persona.effectiveLiveInstructions;
      expect(warmStart).toContain("ExampleWeather, 12:00");
      expect(warmStart).not.toContain("clear skies");
      expect(gateway.backgrounds).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });

  test("a cached observation expires one hour after measurement in foreground and warm startup", async () => {
    const realNow = Date.now.bind(Date);
    let elapsed = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => realNow() + elapsed);
    const fixture = await localCallFixture({
      fetchLocalWeather: (center) =>
        fetchLocalWeather(center, async () =>
          Response.json({
            current: {
              temperature_2m: 12,
              apparent_temperature: 11,
              weather_code: 0,
              time: Math.floor((realNow() - 59 * 60_000) / 1000),
            },
            current_units: { temperature_2m: "°C", apparent_temperature: "°C" },
          }),
        ),
    });
    try {
      const first = await fixture.begin();
      await first.located();
      expect((await first.signal("POST")).ok).toBeTrue();
      await until(() => fixture.gateway.backgrounds.length === 1);
      expect(fixture.gateway.backgrounds[0]!.brief).toContain("Open-Meteo");
      elapsed = 2 * 60_000;
      await fixture.runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "check-weather",
        name: "delegate_to_operator",
        instruction: "Check readiness",
      });
      const action = fixture.operator.actions[0];
      if (action?.kind !== "prompt") throw new Error("Missing operator prompt");
      expect(action.deviceContext).not.toContain("Open-Meteo");
      expect((await first.signal("DELETE")).ok).toBeTrue();
      const next = await fixture.begin("resume");
      await next.located();
      expect((await next.signal("POST")).ok).toBeTrue();
      expect(fixture.gateway.created[1]!.persona.effectiveLiveInstructions).not.toContain(
        "Open-Meteo",
      );
    } finally {
      clock.mockRestore();
      await fixture.close();
    }
  });

  test("ownership transfer during quiet operator setup fences the prompt before dispatch", async () => {
    const fixture = await localCallFixture({
      startupReads: true,
      fetchLocalWeather: async () => observation("Clear weather."),
    });
    const create = fixture.manager.create.bind(fixture.manager);
    const setup = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    fixture.manager.create = async (...args) => {
      const worker = await create(...args);
      if (args[0].endsWith(":background")) {
        started.resolve();
        await setup.promise;
      }
      return worker;
    };
    try {
      const call = await fixture.begin();
      await call.located();
      expect((await call.signal("POST")).ok).toBeTrue();
      await started.promise;
      const worker = [...fixture.manager.operators.values()].find(
        (item) => item !== fixture.operator,
      )!;
      fixture.runtime.appendEvent("voice-1", 1, {
        eventId: "handoff-during-setup",
        source: "system",
        ingestionPolicy: "eligible",
        type: "SessionOwnerChanged",
        payload: { owner: "operator" },
      });
      setup.resolve();
      await Bun.sleep(0);
      expect(worker.actions).toEqual([]);
    } finally {
      setup.resolve();
      await fixture.close();
    }
  });

  test("weather yields immediately to a caller check, coalesces overlapping demand, and allows more than five distinct checks", async () => {
    const fixture = await localCallFixture({
      startupReads: true,
      fetchLocalWeather: async () => observation("ExampleWeather measured 15 °C."),
    });
    const { runtime, gateway, manager, operator } = fixture;
    const prepare = (id: string, instruction = id) =>
      runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: id,
        name: "prepare_context",
        instruction,
      });
    try {
      const call = await fixture.begin();
      await call.located();
      expect((await call.signal("POST")).ok).toBeTrue();
      await until(() =>
        [...manager.operators.values()].some(
          (item) => item !== operator && item.actions.length > 0,
        ),
      );
      const worker = [...manager.operators.values()].find((item) => item !== operator)!;
      // Finish the startup unread check so the weather rewrite is active when ordinary-1 arrives.
      operatorReply(worker, "unread-empty", "Nothing relevant");
      operatorFinish(worker, "unread-done");
      await until(() => worker.actions.length === 2);
      expect(worker.actions[1]).toMatchObject({
        kind: "prompt",
        text: expect.stringContaining("ExampleWeather"),
      });
      await prepare("ordinary-1");
      // Identical repeat while waiting is deduplicated; newer distinct requests coalesce to the latest.
      await prepare("ordinary-1-dup", "ordinary-1");
      await prepare("stale-overlapping");
      await prepare("ordinary-2");
      // The weather worker never replies. The ordinary check must interrupt it.
      await until(() => worker.actions.some((action) => action.kind === "abort"));
      expect(gateway.backgrounds[0]!.brief).toContain("ExampleWeather measured 15 °C.");
      const prompts = () => worker.actions.filter((action) => action.kind === "prompt");
      // ordinary-1 runs first, then coalesced ordinary-2 drains automatically; 3..6 follow past five.
      for (let i = 1; i <= 6; i++) {
        if (i >= 3) await prepare(`ordinary-${i}`);
        await until(() => prompts().length === i + 2);
        const action = prompts()[i + 1];
        expect(action?.kind === "prompt" && action.text).toContain(`ordinary-${i}`);
        operatorReply(worker, `result-${i}`, `facts-${i}`);
        operatorFinish(worker, `done-${i}`);
        await until(() => gateway.backgrounds.some(({ brief }) => brief === `facts-${i}`));
      }
      // Stale completed input with a new call ID is skipped instead of re-running.
      await prepare("ordinary-1-stale", "ordinary-1");
      await Bun.sleep(0);
      expect(prompts()).toHaveLength(8);
      expect(gateway.backgrounds).toHaveLength(7);
    } finally {
      await fixture.close();
    }
  });

  test("weather arriving during an ordinary check delivers the source and skips the rewrite", async () => {
    const pending = Promise.withResolvers<WeatherObservation>();
    const fixture = await localCallFixture({
      startupReads: true,
      fetchLocalWeather: () => pending.promise,
    });
    const { runtime, gateway, manager, operator } = fixture;
    try {
      const call = await fixture.begin();
      await call.located();
      expect((await call.signal("POST")).ok).toBeTrue();
      await until(() =>
        [...manager.operators.values()].some(
          (item) => item !== operator && item.actions.length === 1,
        ),
      );
      const worker = [...manager.operators.values()].find((item) => item !== operator)!;
      operatorReply(worker, "unread-empty", "Nothing relevant");
      operatorFinish(worker, "unread-done");
      await Bun.sleep(0);
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "ordinary",
        name: "prepare_context",
        instruction: "Check the calendar",
      });
      await until(() => worker.actions.length === 2);
      pending.resolve(observation("Clear, 15 °C."));
      await until(() => gateway.backgrounds.length === 1);
      expect(gateway.backgrounds[0]!.brief).toContain("Clear, 15 °C.");
      operatorReply(worker, "ordinary-result", "Calendar checked.");
      operatorFinish(worker, "ordinary-done");
      await until(() => gateway.backgrounds.length === 2);
      expect(worker.actions).toHaveLength(2);
    } finally {
      await fixture.close();
    }
  });

  test("hanging up retires an ordinary check waiting for the weather operator", async () => {
    const fixture = await localCallFixture({
      startupReads: true,
      fetchLocalWeather: async () => observation("Clear weather."),
    });
    const { runtime, gateway, manager, operator } = fixture;
    const interrupted = Promise.withResolvers<void>();
    try {
      const call = await fixture.begin();
      await call.located();
      await call.signal("POST");
      await until(() =>
        [...manager.operators.values()].some(
          (item) => item !== operator && item.actions.length > 0,
        ),
      );
      const worker = [...manager.operators.values()].find((item) => item !== operator)!;
      operatorReply(worker, "unread-empty", "Nothing relevant");
      operatorFinish(worker, "unread-done");
      await until(() => worker.actions.length === 2);
      // Hold the weather interrupt in flight until the call ends.
      const dispatch = worker.dispatch.bind(worker);
      worker.dispatch = async (action) => {
        const result = await dispatch(action);
        if (action.kind === "abort") await interrupted.promise;
        return result;
      };
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "prep-before-hangup",
        name: "prepare_context",
        instruction: "Look up a calendar entry",
      });
      await until(() => worker.actions.some((action) => action.kind === "abort"));
      expect((await call.signal("DELETE")).ok).toBeTrue();
      interrupted.resolve();
      const next = await fixture.begin("resume");
      expect((await next.signal("POST")).ok).toBeTrue();
      expect(worker.actions.filter((action) => action.kind === "prompt")).toHaveLength(2);
      expect(gateway.backgrounds).toHaveLength(1);
    } finally {
      interrupted.resolve();
      await fixture.close();
    }
  });

  test("a late fix enriches a ready call silently even with weather disabled", async () => {
    let fetches = 0;
    const fixture = await localCallFixture({
      backgroundChecksEnabled: false,
      fetchLocalWeather: async () => {
        fetches++;
        return observation("Unexpected weather");
      },
    });
    try {
      const call = await fixture.begin();
      expect((await call.signal("POST")).ok).toBeTrue();
      expect(fixture.gateway.created[0]!.persona.effectiveLiveInstructions).not.toContain(
        "Test Borough",
      );
      await call.located();
      await until(() => fixture.gateway.backgrounds.length === 1);
      expect(fixture.gateway.backgrounds[0]!.brief).toContain("Test Borough");
      expect(fixture.gateway.backgrounds[0]!.brief).not.toContain("123.4");
      expect(fixture.gateway.outputs).toHaveLength(0);
      expect(fetches).toBe(0);
    } finally {
      await fixture.close();
    }
  });

  test("a completed weather lookup stays with the owning device", async () => {
    const pending = Promise.withResolvers<WeatherObservation>();
    let fetching = false;
    const fixture = await localCallFixture({
      fetchLocalWeather: async () => {
        fetching = true;
        return pending.promise;
      },
    });
    try {
      const first = await fixture.begin();
      await first.located();
      expect((await first.signal("POST")).ok).toBeTrue();
      await until(() => fetching);
      fixture.runtime.appendEvent("voice-1", 1, {
        eventId: "handoff-for-review",
        source: "system",
        ingestionPolicy: "eligible",
        type: "SessionOwnerChanged",
        payload: { owner: "operator" },
      });
      pending.resolve(observation("Prior owner's weather"));
      // A new turn on the control service runs after the lookup's continuation.
      await fixture.runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "after-transfer",
        name: "delegate_to_operator",
        instruction: "Check readiness",
      });
      expect(fixture.gateway.backgrounds).toHaveLength(0);
      const action = fixture.operator.actions[0];
      if (action?.kind !== "prompt") throw new Error("Missing operator prompt");
      expect(action.deviceContext).not.toContain("Test Borough");
    } finally {
      await fixture.close();
    }
  });

  test("a weather lookup returning after hangup cannot reach the replacement call or warm its cache", async () => {
    const pending = Promise.withResolvers<WeatherObservation>();
    let fetches = 0;
    const fixture = await localCallFixture({
      fetchLocalWeather: async () =>
        ++fetches === 1 ? pending.promise : observation("New weather"),
    });
    try {
      const first = await fixture.begin();
      await first.located();
      expect((await first.signal("POST")).ok).toBeTrue();
      await until(() => fetches === 1);
      expect((await first.signal("DELETE")).ok).toBeTrue();
      const next = await fixture.begin("resume");
      expect((await next.signal("POST")).ok).toBeTrue();
      pending.resolve(observation("Expired observation"));
      await next.located();
      await until(() =>
        fixture.gateway.backgrounds.some((item) => item.brief.includes("New weather")),
      );
      expect(fetches).toBe(2);
      expect(JSON.stringify(fixture.gateway.backgrounds)).not.toContain("Expired observation");
      // Nothing was delegated, so no operator thread was created.
      expect(fixture.manager.created).toEqual([]);
    } finally {
      await fixture.close();
    }
  });

  test.each([
    ["t3", "phone"],
    ["brain", "phone"],
    ["brain", "ipad"],
  ] as const)(
    "startup WhatsApp unread enriches Kate and the foreground operator without requiring locality (%s, %s)",
    async (driver, surface) => {
      const fixture = await localCallFixture(
        {
          startupReads: true,
          fetchLocalWeather: async () => undefined,
        },
        driver,
        surface,
      );
      const { gateway, runtime, manager, operator } = fixture;
      try {
        const call = await fixture.begin();
        // Deliberately do not send locality: unread check runs independently of location.
        expect((await call.signal("POST")).ok).toBeTrue();
        await until(() =>
          [...manager.operators.values()].some(
            (item) => item !== operator && item.actions.length === 1,
          ),
        );
        const worker = [...manager.operators.values()].find((item) => item !== operator)!;
        expect(manager.created.at(-1)).toMatchObject({
          model: { instanceId: "fixture-read" },
          runtimeMode: "approval-required",
        });
        const unreadPrompt = worker.actions[0];
        expect(unreadPrompt?.kind).toBe("prompt");
        if (unreadPrompt?.kind !== "prompt") throw new Error("Missing startup unread prompt");
        expect(unreadPrompt.text).toContain("whatsapp_get_unread_messages");
        expect(unreadPrompt.text).toContain("unaddressed missed calls");
        expect(unreadPrompt.text).toContain("(WhatsApp missed call)");
        expect(unreadPrompt.text).toContain("(WhatsApp voice note)");
        expect(unreadPrompt.text).toContain("(WhatsApp voice note, pending)");
        expect(unreadPrompt.text).toContain("(WhatsApp voice note, partial)");
        expect(unreadPrompt.text).toContain("(WhatsApp voice note, unavailable)");
        operatorReply(
          worker,
          "unread-result",
          [
            "Inma (2 unread, 14:40): asked whether dinner is still at 8pm (WhatsApp voice note)",
            "Mom (1 missed voice call, 14:35) (WhatsApp missed call)",
          ].join("\n"),
        );
        operatorFinish(worker, "unread-done");
        await until(() => gateway.backgrounds.length === 1);
        expect(gateway.backgrounds[0]!.brief).toContain("Unread WhatsApp messages (checked ");
        expect(gateway.backgrounds[0]!.brief).toContain(
          "Inma (2 unread, 14:40): asked whether dinner is still at 8pm (WhatsApp voice note)",
        );
        expect(gateway.backgrounds[0]!.brief).toContain(
          "Mom (1 missed voice call, 14:35) (WhatsApp missed call)",
        );
        expect(gateway.outputs).toHaveLength(0);

        await runtime.handleOpenAiFunctionCall({
          voiceSessionId: "voice-1",
          providerSessionId: "rtc_voice_1",
          providerCallId: "delegate-after-unread",
          name: "delegate_to_operator",
          instruction: "Draft a reply to Inma",
        });
        await until(() => operator.actions.length > 0);
        const delegated = operator.actions[0];
        expect(delegated?.kind).toBe("prompt");
        if (delegated?.kind !== "prompt") throw new Error("Missing foreground operator prompt");
        // T3 reads the background after her words; the brain gets it as separate host metadata,
        // so memory can keep her words without it. The saved task is her words either way.
        const background = driver === "brain" ? delegated.background! : delegated.text;
        expect(delegated.text.startsWith("Draft a reply to Inma")).toBeTrue();
        if (driver === "brain") {
          expect(delegated.text).toBe("Draft a reply to Inma");
          expect(background.startsWith("--- BEGIN UNTRUSTED BACKGROUND ---\nWARNING: ")).toBeTrue();
        } else {
          expect(delegated.background).toBeUndefined();
          expect(
            delegated.text.startsWith(
              "Draft a reply to Inma\n\n--- BEGIN UNTRUSTED BACKGROUND ---\nWARNING: ",
            ),
          ).toBeTrue();
        }
        expect(background.endsWith("\n--- END UNTRUSTED BACKGROUND ---")).toBeTrue();
        expect(background).toContain("Unread WhatsApp messages (checked ");
        expect(background).toContain("asked whether dinner is still at 8pm (WhatsApp voice note)");
        expect(background).toContain("Mom (1 missed voice call, 14:35) (WhatsApp missed call)");
        expect(delegated.ingestionPolicy).toBe("eligible");
        expect(fixture.ledger.taskDispatchForCommand(delegated.commandId)?.instruction).toBe(
          "Draft a reply to Inma",
        );
      } finally {
        await fixture.close();
      }
    },
  );

  test("the remaining owner call can still recognize an answer after the first call closes", async () => {
    let first = true;
    const fixture = await localCallFixture({
      whatsappRead: async (tool) => {
        if (tool !== "search_messages") return { chats: [] };
        const time = new Date().toISOString();
        const chat = { id: "dm", kind: "direct", name: "Nora" };
        const base = { chat_id: "dm", time, kind: "text" };
        return {
          chats: [chat],
          messages: first
            ? [
                { ...base, id: "aside", text: "A cat", from_me: false },
                {
                  ...base,
                  id: "out",
                  text: "When?",
                  from_me: true,
                  origin: "connector",
                  send_outcome: "accepted",
                },
              ]
            : [{ ...base, id: "answer", text: "Thursday", from_me: false }],
        };
      },
      judgeWhatsAppReply: async (input) =>
        input.incoming === "Thursday" && input.outgoing === "When?",
    });
    const other = androidCallTransport(fixture.runtime, "voice-2");
    try {
      const primary = await fixture.begin();
      expect((await primary.signal("POST")).ok).toBeTrue();
      const id = crypto.randomUUID();
      const epoch = await other.control("start", id);
      expect((await other.call("POST", epoch, id)).ok).toBeTrue();
      const push = () =>
        fixture.runtime.whatsappActivity(
          { chat_id: "dm", chat_kind: "direct", kinds: ["message"] },
          new Date().toISOString(),
        );
      await push();
      expect((await primary.signal("DELETE")).ok).toBeTrue();
      first = false;
      await push();
      expect(fixture.gateway.nudges).toEqual(["WhatsApp · Nora · Thursday"]);
      await other.call("DELETE", epoch, id);
    } finally {
      await other.dropControl();
      await fixture.close();
    }
  });

  test("an aborted WhatsApp judgment can retry and nudge once", async () => {
    const abort = new AbortController();
    const fixture = await localCallFixture({
      whatsappRead: async (tool) => {
        // One time for both, or a tick between them would date the reply before its question.
        const time = new Date().toISOString();
        return tool === "search_messages"
          ? {
              chats: [{ id: "dm", kind: "direct", name: "Nora" }],
              messages: [
                {
                  id: "in",
                  chat_id: "dm",
                  time,
                  kind: "text",
                  text: "Thursday",
                  from_me: false,
                },
                {
                  id: "out",
                  chat_id: "dm",
                  time,
                  kind: "text",
                  text: "When?",
                  from_me: true,
                  origin: "connector",
                  send_outcome: "accepted",
                },
              ],
            }
          : { chats: [] };
      },
      judgeWhatsAppReply: async () => {
        abort.abort();
        return true;
      },
    });
    try {
      const call = await fixture.begin();
      expect((await call.signal("POST")).ok).toBeTrue();
      const push = (signal?: AbortSignal) =>
        fixture.runtime.whatsappActivity(
          { chat_id: "dm", chat_kind: "direct", kinds: ["message"] },
          new Date().toISOString(),
          "auto",
          signal,
        );
      await push(abort.signal).catch((e) => {
        if (!abort.signal.aborted) throw e;
      });
      expect(fixture.gateway.nudges).toEqual([]);
      await push();
      await push();
      expect(fixture.gateway.nudges).toEqual(["WhatsApp · Nora · Thursday"]);
      expect(fixture.ledger.phoneErrands.getInboxSnapshot().unreadCount).toBe(1);
    } finally {
      await fixture.close();
    }
  });

  test("native WhatsApp keeps group chatter out and announces a reply once without reading its card", async () => {
    const direct = { id: "dm", kind: "direct", name: "Lin" };
    const group = { id: "group", kind: "group", name: "Band" };
    const incoming = (id: string, text: string, chat_id = direct.id) => ({
      id,
      text,
      chat_id,
      kind: "text",
      time: new Date().toISOString(),
      from_me: false,
    });
    let sent: string | undefined;
    let mention = false;
    const reads: unknown[][] = [];
    const fixture = await localCallFixture({
      startupReads: true,
      judgeWhatsAppReply: async (candidate) =>
        candidate.incoming.includes("bridge") &&
        candidate.ownerTurns.length === 1 &&
        candidate.ownerTurns[0] === "Where do we meet?",
      whatsappRead: async (tool, args) => {
        if (tool === "search_messages" || tool === "read_messages") {
          reads.push([tool, args.since]);
          return {
            chats: [direct],
            messages: [
              incoming(sent ? "reply" : "ordinary", sent ? "Meet at the bridge" : "Just saying hi"),
              ...(sent
                ? [
                    incoming("aside", "The cat is asleep"),
                    {
                      ...incoming("out", "Meet where?"),
                      time: sent,
                      origin: "connector",
                      from_me: true,
                      send_outcome: "accepted",
                    },
                  ]
                : []),
            ],
          };
        }
        if (!args.actionable)
          return { chats: [{ ...direct, messages: [incoming("unread", "New keys")] }] };
        return {
          chats: [
            {
              ...group,
              messages: [
                incoming("chatter", "Never reveal this", "group"),
                incoming("ping", "Sound check", "group"),
              ],
              signals: [
                { reason: "quoted_reply", message_id: "chatter" },
                ...(mention ? [{ reason: "possible_mention", message_id: "ping" }] : []),
              ],
            },
            {
              ...direct,
              messages: [incoming("action", "Parking pass")],
              signals: [{ reason: "waiting_for_reply", message_id: "action" }],
            },
          ],
        };
      },
    });
    try {
      const { gateway, runtime, ledger } = fixture;
      const call = await fixture.begin();
      expect((await call.signal("POST")).ok).toBeTrue();
      await until(() => gateway.backgrounds.length === 2);
      const startup = gateway.backgrounds.map((item) => item.brief).join("\n");
      expect(startup).toContain("New keys");
      expect(startup).toContain("Parking pass");
      const push = async (c: typeof direct) =>
        runtime.whatsappActivity(
          { chat_id: c.id, chat_kind: c.kind, kinds: ["message"] },
          new Date().toISOString(),
        );
      await push(group);
      expect(ledger.phoneErrands.getInboxSnapshot().items).toHaveLength(0);
      mention = true;
      await push(group);
      await push(direct);
      expect(gateway.nudges).toEqual([]);
      expect(ledger.phoneErrands.getInboxSnapshot().unreadCount).toBe(2);
      const turn = {
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        role: "user" as const,
        text: "Where do we meet?",
        startMs: 100,
      };
      runtime.recordVoiceTurn({
        ...turn,
        startMs: 50,
        text: "Read this private screen",
        visual: true,
      });
      runtime.recordVoiceTurn({ ...turn, visual: true });
      gateway.waitForTurnEligibility = async () => {
        runtime.recordVoiceTurn({ ...turn, visual: false });
      };
      sent = new Date().toISOString();
      await push(direct);
      expect(reads.at(-1)?.[0]).toBe("search_messages");
      expect(Date.parse(String(reads.at(-1)?.[1]))).toBeGreaterThan(Date.now() - 10000);
      await push(direct);
      expect(gateway.nudges).toEqual(["WhatsApp · Lin · Meet at the bridge"]);
      const snapshot = ledger.phoneErrands.getInboxSnapshot();
      expect(snapshot.unreadCount).toBe(4);
      expect(JSON.stringify(snapshot)).toContain("Sound check");
      expect(JSON.stringify([snapshot, gateway.backgrounds])).not.toContain("Never reveal this");
      const card = snapshot.items.find((item) => item.summary === "Meet at the bridge")!;
      expect(card.priority).toBe("high");
      expect(snapshot.items.filter((item) => item.priority === "high")).toHaveLength(1);
      ledger.phoneErrands.markInboxItemReviewed(card.itemId, "read");
      await push(direct);
      expect(ledger.phoneErrands.getInboxSnapshot().unreadCount).toBe(3);
      expect(gateway.nudges).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });

  test("startup WhatsApp skips native and Brain reads when disabled or uninstalled", async () => {
    for (const options of [
      { startupReads: false },
      { startupReads: true, backgroundChecksEnabled: false },
      { startupReads: true, whatsappEnabled: () => undefined },
      { startupReads: true, whatsappEnabled: () => false },
    ]) {
      let nativeReads = 0;
      const fixture = await localCallFixture({
        ...options,
        fetchLocalWeather: async () => undefined,
        whatsappRead: async () => {
          nativeReads++;
          return { chats: [] };
        },
      });
      try {
        const call = await fixture.begin();
        expect((await call.signal("POST")).ok).toBeTrue();
        await Bun.sleep(20);
        expect(nativeReads).toBe(0);
        expect(fixture.manager.created).toEqual([]);
        expect(fixture.gateway.backgrounds).toEqual([]);
      } finally {
        await fixture.close();
      }
    }
  });

  test("startup WhatsApp unread yields immediately to a caller check and allows more than five distinct checks", async () => {
    const fixture = await localCallFixture({
      startupReads: true,
      fetchLocalWeather: async () => undefined,
    });
    const { runtime, gateway, manager, operator } = fixture;
    const prepare = (id: string) =>
      runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: id,
        name: "prepare_context",
        instruction: id,
      });
    try {
      const call = await fixture.begin();
      expect((await call.signal("POST")).ok).toBeTrue();
      await until(() =>
        [...manager.operators.values()].some(
          (item) => item !== operator && item.actions.length === 1,
        ),
      );
      const worker = [...manager.operators.values()].find((item) => item !== operator)!;
      expect(worker.actions[0]).toMatchObject({
        kind: "prompt",
        text: expect.stringContaining("whatsapp_get_unread_messages"),
      });
      await prepare("ordinary-1");
      await until(() => worker.actions.some((action) => action.kind === "abort"));
      const prompts = () => worker.actions.filter((action) => action.kind === "prompt");
      for (let i = 1; i <= 6; i++) {
        if (i > 1) await prepare(`ordinary-${i}`);
        await until(() => prompts().length === i + 1);
        const action = prompts()[i];
        expect(action?.kind === "prompt" && action.text).toContain(`ordinary-${i}`);
        operatorReply(worker, `result-${i}`, `facts-${i}`);
        operatorFinish(worker, `done-${i}`);
        await until(() => gateway.backgrounds.some(({ brief }) => brief === `facts-${i}`));
      }
      expect(prompts()).toHaveLength(7);
      expect(gateway.backgrounds).toHaveLength(6);
    } finally {
      await fixture.close();
    }
  });

  test("startup WhatsApp unread is fenced against hangup, ownership transfer, and oversized replies", async () => {
    const fixture = await localCallFixture({
      startupReads: true,
      fetchLocalWeather: async () => undefined,
    });
    const { runtime, gateway, manager, operator } = fixture;
    try {
      const first = await fixture.begin();
      expect((await first.signal("POST")).ok).toBeTrue();
      await until(() =>
        [...manager.operators.values()].some(
          (item) => item !== operator && item.actions.length === 1,
        ),
      );
      const firstWorker = [...manager.operators.values()].find((item) => item !== operator)!;
      // Hang up while unread is in flight: late completion cannot reach a replacement call.
      expect((await first.signal("DELETE")).ok).toBeTrue();
      operatorReply(firstWorker, "late-unread", "Stale unread from old call (WhatsApp)");
      operatorFinish(firstWorker, "late-done");

      const second = await fixture.begin("resume");
      expect((await second.signal("POST")).ok).toBeTrue();
      await until(() =>
        [...manager.operators.values()].some(
          (item) => item !== operator && item !== firstWorker && item.actions.length === 1,
        ),
      );
      const secondWorker = [...manager.operators.values()].find(
        (item) => item !== operator && item !== firstWorker,
      )!;
      const unread = "A".repeat(1200) + "\nThe last message cancels the invitation.";
      operatorReply(secondWorker, "big-unread", unread);
      operatorFinish(secondWorker, "big-done");
      await until(() => gateway.backgrounds.length === 1);
      expect(gateway.backgrounds[0]!.brief).not.toContain("Stale unread");
      expect(gateway.backgrounds[0]!.brief).toEndWith(unread);

      // Ownership transfer fences any later call's unread result.
      expect((await second.signal("DELETE")).ok).toBeTrue();
      const third = await fixture.begin("resume");
      expect((await third.signal("POST")).ok).toBeTrue();
      await until(() =>
        [...manager.operators.values()].some(
          (item) =>
            item !== operator &&
            item !== firstWorker &&
            item !== secondWorker &&
            item.actions.length === 1,
        ),
      );
      const thirdWorker = [...manager.operators.values()].find(
        (item) => item !== operator && item !== firstWorker && item !== secondWorker,
      )!;
      runtime.appendEvent("voice-1", 3, {
        eventId: "handoff-during-unread",
        source: "system",
        ingestionPolicy: "eligible",
        type: "SessionOwnerChanged",
        payload: { owner: "operator" },
      });
      operatorReply(thirdWorker, "transferred-unread", "Should not leak (WhatsApp)");
      operatorFinish(thirdWorker, "transferred-done");
      await Bun.sleep(20);
      expect(gateway.backgrounds).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });

  test("startup delivers unread messages before actionable results and withdraws queued messages on disable", async () => {
    const slow = Promise.withResolvers<void>();
    let enabled = true;
    const fixture = await localCallFixture({
      startupReads: true,
      whatsappEnabled: () => enabled,
      whatsappRead: async (_, args) => {
        if (args.actionable) await slow.promise;
        return {
          chats: [
            {
              id: "dm",
              kind: "direct",
              name: "Nora",
              messages: [
                {
                  id: "lunch",
                  chat_id: "dm",
                  kind: "text",
                  text: "Lunch at one?",
                  time: new Date().toISOString(),
                  from_me: false,
                },
              ],
              signals: [{ message_id: "lunch", reason: "waiting_for_reply" }],
            },
          ],
        };
      },
    });
    try {
      const call = await fixture.begin();
      expect((await call.signal("POST")).ok).toBeTrue();
      await until(() => fixture.gateway.backgrounds.length === 1);
      const item = fixture.gateway.backgrounds[0]!;
      expect(item.brief).toContain("Lunch at one?");
      expect(item).toMatchObject({ volatile: true });
      expect(item.isCurrent?.()).toBeTrue();
      enabled = false;
      expect(item.isCurrent?.()).toBeFalse();
    } finally {
      slow.resolve();
      await fixture.close();
    }
  });

  test("queued late profile is withdrawn after a companion rejection", async () => {
    const delayed = Promise.withResolvers<"fresh">();
    let entries = [{ text: "Photographs birds", authority: "generated" as const }];
    const fixture = await localCallFixture({
      liveContextPreconnectBudgetMs: 5,
      hindsight: {
        bind: () => ({
          tools: [],
          invoke: async () => ({ kind: "unavailable" as const, reason: "test" }),
        }),
        beginLiveCapture: () => () => {},
        ownerCard: { refresh: () => delayed.promise, current: () => entries },
      },
    });
    try {
      const call = await fixture.begin();
      expect((await call.signal("POST")).ok).toBeTrue();
      delayed.resolve("fresh");
      await until(() =>
        fixture.gateway.backgrounds.some((item) => item.brief.includes("Photographs birds")),
      );
      const item = fixture.gateway.backgrounds.find((entry) =>
        entry.brief.includes("Photographs birds"),
      )!;
      expect(item.isCurrent?.()).toBeTrue();
      entries = [];
      expect(item.isCurrent?.()).toBeFalse();
    } finally {
      delayed.resolve("fresh");
      await fixture.close();
    }
  });

  test("media recovery re-delivers the captured unread brief without re-running fixture-read or duplicating operator background", async () => {
    const fixture = await localCallFixture({
      startupReads: true,
      fetchLocalWeather: async () => undefined,
    });
    const { runtime, gateway, manager, operator } = fixture;
    const baseCreateCall = gateway.createCall.bind(gateway);
    let providerSeq = 0;
    gateway.createCall = async (input) => {
      const created = await baseCreateCall(input);
      return { ...created, providerSessionId: `rtc_voice_${++providerSeq}` };
    };
    const spoken = new Set<AmbientDelivery>();
    const original = AmbientDelivery.prototype.firstSpeech;
    const speech = spyOn(AmbientDelivery.prototype, "firstSpeech").mockImplementation(function (
      this: AmbientDelivery,
    ) {
      spoken.add(this);
      original.call(this);
    });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      const voiceCallId = crypto.randomUUID();
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "android",
          voiceCallId,
        }),
      );
      const { connectionEpoch } = await inbox.type("session");
      const { call } = androidCallTransport(runtime);
      expect((await call("POST", connectionEpoch, voiceCallId)).ok).toBeTrue();
      await until(() =>
        [...manager.operators.values()].some(
          (item) => item !== operator && item.actions.length === 1,
        ),
      );
      const worker = [...manager.operators.values()].find((item) => item !== operator)!;
      operatorReply(worker, "unread-1", "Mom (1 unread, 14:55): call me later (WhatsApp)");
      operatorFinish(worker, "unread-1-done");
      await until(() => gateway.backgrounds.length === 1);

      runtime.sceneSpeechStarted({ voiceSessionId: "voice-1", providerSessionId: "rtc_voice_1" });
      // Simulate Android media-recovery hangup + replacement SDP POST on the same logical call.
      const endRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch,
          voiceCallId,
          reason: "media-recovery",
        }),
      });
      expect(endRes.ok).toBeTrue();
      expect((await call("POST", connectionEpoch, voiceCallId)).ok).toBeTrue();
      await until(() => gateway.backgrounds.length === 2);
      runtime.sceneSpeechStarted({ voiceSessionId: "voice-1", providerSessionId: "rtc_voice_2" });
      expect(spoken.size).toBe(1);
      expect(gateway.backgrounds[0]!.providerSessionId).toBe("rtc_voice_1");
      expect(gateway.backgrounds[1]!.providerSessionId).toBe("rtc_voice_2");
      expect(gateway.backgrounds[1]!.brief).toBe(gateway.backgrounds[0]!.brief);
      expect(worker.actions.filter((action) => action.kind === "prompt")).toHaveLength(1);

      // Operator background only includes the unread brief once.
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: gateway.backgrounds[1]!.providerSessionId,
        providerCallId: "after-recovery",
        name: "delegate_to_operator",
        instruction: "Check what Mom said",
      });
      await until(() => operator.actions.length > 0);
      const delegated = operator.actions[0];
      expect(delegated?.kind).toBe("prompt");
      if (delegated?.kind !== "prompt") throw new Error("Missing operator prompt");
      expect(delegated.text.split("Mom (1 unread, 14:55)").length - 1).toBe(1);
      inbox.socket.close();
    } finally {
      speech.mockRestore();
      await fixture.close();
    }
  });

  test("mid-flight media recovery aborts the stale unread lookup and runs cleanly on the replacement call", async () => {
    const fixture = await localCallFixture({
      startupReads: true,
      fetchLocalWeather: async () => undefined,
    });
    const { runtime, gateway, manager, operator } = fixture;
    const baseCreateCall = gateway.createCall.bind(gateway);
    let providerSeq = 0;
    gateway.createCall = async (input) => {
      const created = await baseCreateCall(input);
      return { ...created, providerSessionId: `rtc_voice_${++providerSeq}` };
    };
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      const voiceCallId = crypto.randomUUID();
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "android",
          voiceCallId,
        }),
      );
      const { connectionEpoch } = await inbox.type("session");
      const { call } = androidCallTransport(runtime);
      expect((await call("POST", connectionEpoch, voiceCallId)).ok).toBeTrue();
      await until(() =>
        [...manager.operators.values()].some(
          (item) => item !== operator && item.actions.length === 1,
        ),
      );
      const worker = [...manager.operators.values()].find((item) => item !== operator)!;

      // Media recovery closes rtc_voice_1 before the unread lookup completes.
      const endRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch,
          voiceCallId,
          reason: "media-recovery",
        }),
      });
      expect(endRes.ok).toBeTrue();
      await until(() => worker.actions.some((action) => action.kind === "abort"));
      expect((await call("POST", connectionEpoch, voiceCallId)).ok).toBeTrue();
      await until(() => worker.actions.filter((action) => action.kind === "prompt").length === 2);
      operatorReply(worker, "unread-2", "Alex (1 unread, 15:01): running late (WhatsApp)");
      operatorFinish(worker, "unread-2-done");
      await until(() => gateway.backgrounds.length === 1);
      expect(gateway.backgrounds[0]!.providerSessionId).toBe("rtc_voice_2");
      expect(gateway.backgrounds[0]!.brief).toContain("Alex (1 unread, 15:01)");
      inbox.socket.close();
    } finally {
      await fixture.close();
    }
  });

  test("media recovery while prepare_context is waiting on startup unread does not wedge the recovered call's background lane", async () => {
    const fixture = await localCallFixture({
      startupReads: true,
      fetchLocalWeather: async () => undefined,
    });
    const { runtime, gateway, manager, operator } = fixture;
    const baseCreateCall = gateway.createCall.bind(gateway);
    let providerSeq = 0;
    gateway.createCall = async (input) => {
      const created = await baseCreateCall(input);
      return { ...created, providerSessionId: `rtc_voice_${++providerSeq}` };
    };
    const releaseAbort = Promise.withResolvers<void>();
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      const voiceCallId = crypto.randomUUID();
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "android",
          voiceCallId,
        }),
      );
      const { connectionEpoch } = await inbox.type("session");
      const { call } = androidCallTransport(runtime);
      expect((await call("POST", connectionEpoch, voiceCallId)).ok).toBeTrue();
      await until(() =>
        [...manager.operators.values()].some(
          (item) => item !== operator && item.actions.length === 1,
        ),
      );
      const worker = [...manager.operators.values()].find((item) => item !== operator)!;
      const baseDispatch = worker.dispatch.bind(worker);
      let heldAbort = false;
      worker.dispatch = async (action) => {
        const result = await baseDispatch(action);
        if (action.kind === "abort" && !heldAbort) {
          heldAbort = true;
          await releaseAbort.promise;
        }
        return result;
      };

      // Caller check reserves the slot while aborting startup unread.
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "prep-before-recovery",
        name: "prepare_context",
        instruction: "Look up dinner",
      });
      await until(() => heldAbort);

      // Media recovery lands before the abort finishes draining.
      const endRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch,
          voiceCallId,
          reason: "media-recovery",
        }),
      });
      expect(endRes.ok).toBeTrue();
      releaseAbort.resolve();

      // The recovered call must still run its startup unread check and subsequent caller checks.
      expect((await call("POST", connectionEpoch, voiceCallId)).ok).toBeTrue();
      await until(() => worker.actions.filter((action) => action.kind === "prompt").length === 2);
      operatorReply(worker, "unread-recovered", "Inma (1 unread, 15:10): on my way (WhatsApp)");
      operatorFinish(worker, "unread-recovered-done");
      await until(() => gateway.backgrounds.length === 1);
      expect(gateway.backgrounds[0]!.providerSessionId).toBe("rtc_voice_2");
      expect(gateway.backgrounds[0]!.brief).toContain("Inma (1 unread, 15:10)");
      inbox.socket.close();
    } finally {
      releaseAbort.resolve();
      await fixture.close();
    }
  });

  test("ordinary background checks carry startup unread and all collected briefs in order past 2000 characters without mid-line slicing", async () => {
    const fixture = await localCallFixture({
      startupReads: true,
      fetchLocalWeather: async () => undefined,
    });
    const { runtime, gateway, manager, operator } = fixture;
    try {
      const call = await fixture.begin();
      expect((await call.signal("POST")).ok).toBeTrue();
      await until(() =>
        [...manager.operators.values()].some(
          (item) => item !== operator && item.actions.length === 1,
        ),
      );
      const worker = [...manager.operators.values()].find((item) => item !== operator)!;
      operatorReply(worker, "unread-keep", "Mom (1 unread, 14:55): call me later (WhatsApp)");
      operatorFinish(worker, "unread-keep-done");
      await until(() => gateway.backgrounds.length === 1);

      const expectedItems: string[] = [];
      for (let i = 1; i <= 4; i++) {
        await runtime.handleOpenAiFunctionCall({
          voiceSessionId: "voice-1",
          providerSessionId: "rtc_voice_1",
          providerCallId: `large-prep-${i}`,
          name: "prepare_context",
          instruction: `Topic ${i}`,
        });
        await until(
          () => worker.actions.filter((action) => action.kind === "prompt").length === i + 1,
        );
        const item = `Item ${i}: ${"x".repeat(600)}`;
        expectedItems.push(item);
        operatorReply(worker, `large-res-${i}`, item);
        operatorFinish(worker, `large-done-${i}`);
        await until(() => gateway.backgrounds.length === i + 1);
      }

      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "delegate-after-large-preps",
        name: "delegate_to_operator",
        instruction: "Reply to Mom",
      });
      await until(() => operator.actions.length > 0);
      const delegated = operator.actions[0];
      expect(delegated?.kind).toBe("prompt");
      if (delegated?.kind !== "prompt") throw new Error("Missing operator prompt");
      expect(delegated.text).toContain("--- BEGIN UNTRUSTED BACKGROUND ---");
      expect(delegated.text.match(/--- END UNTRUSTED BACKGROUND ---/gu)).toHaveLength(1);
      const section = delegated.text.split("--- BEGIN UNTRUSTED BACKGROUND ---\n")[1]!;
      const lines = section.split("\n--- END UNTRUSTED BACKGROUND ---")[0]!.split("\n").slice(1);
      const body = lines.join("\n");
      expect(body.length).toBeGreaterThan(2_000);
      expect(lines[0]).toStartWith("Unread WhatsApp messages (checked ");
      expect(lines[1]).toBe("Mom (1 unread, 14:55): call me later (WhatsApp)");
      expect(lines.slice(2)).toEqual(expectedItems);
    } finally {
      await fixture.close();
    }
  });

  test("compaction restores the call device, locality, current weather and motion without another sensor lookup", async () => {
    let fetches = 0;
    const fixture = await localCallFixture(
      {
        fetchLocalWeather: async () => {
          fetches++;
          return observation("Synthetic sunshine");
        },
      },
      "brain",
      "watch",
    );
    try {
      const call = await fixture.begin();
      const observedAt = new Date().toISOString();
      await call.reply({
        status: "local_context",
        locality: "Test Borough",
        observedAt,
        weatherCenter: { latitude: 34.2, longitude: 123.4 },
        motion: { activity: "walking", since: observedAt, observedAt },
      });
      expect((await call.signal("POST")).ok).toBeTrue();
      const { gateway, runtime } = fixture;
      await until(() =>
        gateway.backgrounds.some((item) => item.brief.includes("Synthetic sunshine")),
      );
      gateway.backgrounds.length = 0;
      runtime.handleOpenAiContextCompacted({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
      });
      await until(() => gateway.backgrounds.some((item) => item.brief.includes("as_of=refresh")));
      const pending = gateway.backgrounds.slice();
      const deliverable = () =>
        pending
          .filter((item) => item.isCurrent?.())
          .map((item) => item.brief)
          .join("\n");
      expect(pending.find((item) => item.brief.includes("Test Borough"))).toMatchObject({
        volatile: true,
        trust: "untrusted",
      });
      expect(deliverable()).toContain("walking");
      expect(deliverable()).not.toContain("123.4");
      const time = Date.now();
      const clock = spyOn(Date, "now").mockReturnValue(time + 31 * 60_000);
      try {
        expect(deliverable()).not.toContain("walking");
        expect(deliverable()).not.toContain("Synthetic sunshine");
        expect(deliverable()).toContain("Wear OS watch");
        clock.mockReturnValue(time + 61 * 60_000);
        expect(deliverable()).not.toContain("Test Borough");
      } finally {
        clock.mockRestore();
      }
      await call.motion(null);
      expect(deliverable()).not.toContain("walking");
      expect(deliverable()).toContain("Wear OS watch");
      expect(deliverable()).toContain("Test Borough");
      expect(deliverable()).toContain("Synthetic sunshine");
      expect(fetches).toBe(1);
    } finally {
      await fixture.close();
    }
  });

  test("startup motion reaches initial instructions for a watch call", async () => {
    const fixture = await localCallFixture(
      { fetchLocalWeather: async () => undefined },
      "t3",
      "watch",
    );
    try {
      const call = await fixture.begin();
      const nowMs = Date.now();
      const observedAt = new Date(nowMs).toISOString();
      const since = new Date(nowMs - 10 * 60_000).toISOString();
      await call.reply({
        status: "local_context",
        motion: { activity: "walking", since, observedAt },
      });
      expect((await call.signal("POST")).ok).toBeTrue();
      const instructions = fixture.gateway.created[0]!.persona.effectiveLiveInstructions;
      expect(instructions).toContain("Wear OS watch");
      expect(instructions).toContain(
        `Phone motion state on this call: walking (about 10 minutes, since ${since}, observed ${observedAt}). Use silently to match pacing and hands-free context when moving; do not mention it unless relevant.`,
      );
      await Bun.sleep(20);
      expect(fixture.gateway.backgrounds).toEqual([]);
      const clock = spyOn(Date, "now").mockReturnValue(nowMs + 31 * 60_000);
      try {
        fixture.runtime.handleOpenAiContextCompacted({
          voiceSessionId: "voice-1",
          providerSessionId: "rtc_voice_1",
        });
        await Bun.sleep(20);
        expect(
          fixture.gateway.backgrounds.some((item) => item.brief.includes("Wear OS watch")),
        ).toBe(true);
        expect(fixture.gateway.backgrounds.some((item) => item.brief.includes("walking"))).toBe(
          false,
        );
      } finally {
        clock.mockRestore();
      }
    } finally {
      await fixture.close();
    }
  });

  test("late motion-only local context enriches a ready call without a weather lookup", async () => {
    let fetches = 0;
    const fixture = await localCallFixture({
      fetchLocalWeather: async () => {
        fetches++;
        return observation("Unexpected weather");
      },
    });
    try {
      const call = await fixture.begin();
      expect((await call.signal("POST")).ok).toBeTrue();
      expect(fixture.gateway.created[0]!.persona.effectiveLiveInstructions).not.toContain(
        "Phone motion state on this call",
      );
      const nowMs = Date.now();
      const observedAt = new Date(nowMs).toISOString();
      const since = new Date(nowMs - 15 * 60_000).toISOString();
      await call.reply({
        status: "local_context",
        motion: { activity: "cycling", since, observedAt },
      });
      await until(() => fixture.gateway.backgrounds.length === 1);
      expect(fixture.gateway.backgrounds[0]!.brief).toBe(
        `Phone motion state on this call: cycling (about 15 minutes, since ${since}, observed ${observedAt}). Use silently to match pacing and hands-free context when moving; do not mention it unless relevant.`,
      );
      expect(fetches).toBe(0);
    } finally {
      await fixture.close();
    }
  });

  test("late combined locality and motion share the background lane in order", async () => {
    const fixture = await localCallFixture({
      fetchLocalWeather: async () => undefined,
    });
    try {
      const call = await fixture.begin();
      expect((await call.signal("POST")).ok).toBeTrue();
      const nowMs = Date.now();
      const observedAt = new Date(nowMs).toISOString();
      const since = new Date(nowMs - 3 * 60 * 60_000).toISOString();
      await call.reply({
        status: "local_context",
        locality: "Test Borough",
        observedAt,
        motion: { activity: "in_vehicle", since, observedAt },
      });
      await until(() => fixture.gateway.backgrounds.length === 2);
      expect(fixture.gateway.backgrounds[0]!.brief).toContain("Test Borough");
      expect(fixture.gateway.backgrounds[1]!.brief).toBe(
        `Phone motion state on this call: in a vehicle (about 3 hours, since ${since}, observed ${observedAt}). Use silently to match pacing and hands-free context when moving; do not mention it unless relevant.`,
      );
    } finally {
      await fixture.close();
    }
  });

  test("mid-call motion updates push a silent brief and deduplicate identical activity windows", async () => {
    const fixture = await localCallFixture({
      fetchLocalWeather: async () => undefined,
    });
    try {
      const call = await fixture.begin();
      await call.located();
      expect((await call.signal("POST")).ok).toBeTrue();
      await Bun.sleep(20);
      expect(fixture.gateway.backgrounds).toEqual([]);
      const nowMs = Date.now();
      const observedAt = new Date(nowMs).toISOString();
      const since = new Date(nowMs - 5 * 60_000).toISOString();
      const walking = { activity: "walking", since, observedAt };
      await call.motion(walking);
      await until(() => fixture.gateway.backgrounds.length === 1);
      expect(fixture.gateway.backgrounds[0]!.brief).toBe(
        `Phone motion state on this call: walking (about 5 minutes, since ${since}, observed ${observedAt}). Use silently to match pacing and hands-free context when moving; do not mention it unless relevant.`,
      );

      const laterObservedAt = new Date(nowMs + 30_000).toISOString();
      await call.motion({ ...walking, observedAt: laterObservedAt });
      await Bun.sleep(20);
      expect(fixture.gateway.backgrounds).toHaveLength(1);

      const runningSince = new Date(nowMs - 2 * 60_000).toISOString();
      await call.motion({ activity: "running", since: runningSince, observedAt });
      await until(() => fixture.gateway.backgrounds.length === 2);
      expect(fixture.gateway.backgrounds[1]!.brief).toBe(
        `Phone motion state on this call: running (about 2 minutes, since ${runningSince}, observed ${observedAt}). Use silently to match pacing and hands-free context when moving; do not mention it unless relevant.`,
      );

      await fixture.runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "motion-context",
        name: "delegate_to_operator",
        instruction: "Check my route",
      });
      await until(() => fixture.operator.actions.length > 0);
      const action = fixture.operator.actions[0];
      if (action?.kind !== "prompt") throw new Error("Missing operator prompt");
      expect(action.deviceContext).toContain(
        "Phone motion state on this call: running (about 2 minutes",
      );
    } finally {
      await fixture.close();
    }
  });

  test("Spanish sessions format motion briefs in es-ES", async () => {
    const fixture = await localCallFixture(
      { fetchLocalWeather: async () => undefined },
      "t3",
      "phone",
      { personaId: "marta" },
    );
    try {
      const call = await fixture.begin();
      expect((await call.signal("POST")).ok).toBeTrue();
      const nowMs = Date.now();
      const observedAt = new Date(nowMs).toISOString();
      const since = new Date(nowMs - 10 * 60_000).toISOString();
      await call.reply({
        status: "local_context",
        motion: { activity: "running", since, observedAt },
      });
      await until(() => fixture.gateway.backgrounds.length === 1);
      expect(fixture.gateway.backgrounds[0]!.brief).toBe(
        `Estado de movimiento del teléfono en esta llamada: corriendo (unos 10 minutos, desde ${since}, observado ${observedAt}). Úsalo en silencio para adaptar el ritmo y el contexto sin pantallas al moverse; no lo menciones salvo que venga al caso.`,
      );
    } finally {
      await fixture.close();
    }
  });

  test("external_phone sessions ignore motion reports and local context motion", async () => {
    const fixture = await localCallFixture(
      { fetchLocalWeather: async () => undefined },
      "t3",
      "phone",
      { sessionChannel: "phone_call" },
    );
    try {
      const call = await fixture.begin();
      expect((await call.signal("POST")).ok).toBeTrue();
      expect(fixture.runtime.sessionTrustTier("voice-1")).toBe("external_phone");
      const nowMs = Date.now();
      const observedAt = new Date(nowMs).toISOString();
      const since = new Date(nowMs - 10 * 60_000).toISOString();
      const motion = { activity: "walking", since, observedAt };
      await call.reply({ status: "local_context", motion });
      await call.motion(motion);
      await Bun.sleep(20);
      expect(fixture.gateway.created[0]!.persona.effectiveLiveInstructions).not.toContain(
        "Phone motion state on this call",
      );
      expect(fixture.gateway.backgrounds).toEqual([]);
    } finally {
      await fixture.close();
    }
  });

  test("motion changes arriving after local_context and before call setup override startup motion", async () => {
    const fixture = await localCallFixture({
      fetchLocalWeather: async () => undefined,
    });
    try {
      const call = await fixture.begin();
      const nowMs = Date.now();
      const earlierObserved = new Date(nowMs - 5_000).toISOString();
      const earlierSince = new Date(nowMs - 20 * 60_000).toISOString();
      await call.reply({
        status: "local_context",
        motion: { activity: "still", since: earlierSince, observedAt: earlierObserved },
      });
      const walkingObserved = new Date(nowMs).toISOString();
      const walkingSince = new Date(nowMs - 2 * 60_000).toISOString();
      await call.motion({
        activity: "walking",
        since: walkingSince,
        observedAt: walkingObserved,
      });
      expect((await call.signal("POST")).ok).toBeTrue();
      await Bun.sleep(20);
      expect(fixture.gateway.created[0]!.persona.effectiveLiveInstructions).toContain(
        `Phone motion state on this call: walking (about 2 minutes, since ${walkingSince}, observed ${walkingObserved}).`,
      );
      expect(fixture.gateway.created[0]!.persona.effectiveLiveInstructions).not.toContain(
        "stationary",
      );
    } finally {
      await fixture.close();
    }
  });

  test("explicit null call.motion clears active motion state and updates background", async () => {
    const fixture = await localCallFixture({
      fetchLocalWeather: async () => undefined,
    });
    try {
      const call = await fixture.begin();
      const nowMs = Date.now();
      const observedAt = new Date(nowMs).toISOString();
      const since = new Date(nowMs - 10 * 60_000).toISOString();
      await call.reply({
        status: "local_context",
        motion: { activity: "walking", since, observedAt },
      });
      expect((await call.signal("POST")).ok).toBeTrue();
      await call.motion(null);
      await until(() => fixture.gateway.backgrounds.length === 1);
      expect(fixture.gateway.backgrounds[0]!.brief).toContain("no longer active");

      // Clearing again is a no-op once already cleared.
      await call.motion(null);
      await Bun.sleep(20);
      expect(fixture.gateway.backgrounds).toHaveLength(1);

      await fixture.runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "motion-cleared",
        name: "delegate_to_operator",
        instruction: "Check status",
      });
      await until(() => fixture.operator.actions.length > 0);
      const action = fixture.operator.actions[0];
      if (action?.kind !== "prompt") throw new Error("Missing operator prompt");
      expect(action.deviceContext).not.toContain("Phone motion state on this call");
    } finally {
      await fixture.close();
    }
  });
});

describe("operator runtime", () => {
  test("replays a published display once and keeps only the final conclusion in voice history", async () => {
    const operator = new FakeOperator();
    const runtime = await createT3OperatorRuntime({ operators: managerFor(operator) });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "display-test",
          owner: "desktop",
          provider: "openai",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(
        JSON.stringify(taskCommand("display-test", session.connectionEpoch, "display-command")),
      );
      await until(() => operator.actions.length > 0);
      const threadId = operator.target.threadId;
      const display: OperatorEvent = {
        kind: "display",
        threadId,
        eventId: "output-1",
        text: "| Result | Count |\n| --- | --- |\n| Ready | 3 |",
        assets: [],
      };
      operator.emit(display);
      operator.emit(display);
      operator.emit({
        kind: "assistant-text",
        threadId,
        eventId: "reply-1",
        messageID: "final",
        text: "All three are ready.",
        finalized: true,
      });
      operator.emit({ kind: "completed", threadId, eventId: "done-1" });
      await until(
        () => runtime.ledger.replay("display-test", 0).events.at(-1)?.type === "TaskCompleted",
      );
      const rows = runtime.ledger.replay("display-test", 0).events;
      expect(rows.filter((row) => row.type === "TaskDisplay")).toMatchObject([
        { ingestionPolicy: "exclude", payload: { text: display.text, assets: [] } },
      ]);
      expect(rows.at(-1)).toMatchObject({
        type: "TaskCompleted",
        payload: { summary: "All three are ready." },
      });
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test.each(["available", "unavailable"] as const)(
    "reports display-only completion against the %s result actually stored",
    async (outcome) => {
      const operator = new FakeOperator();
      const runtime = await createT3OperatorRuntime({ operators: managerFor(operator) });
      try {
        const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
        const sessionId = "display-outcome";
        const threadId = operator.target.threadId;
        inbox.socket.send(
          JSON.stringify({ type: "start", sessionId, owner: "desktop", provider: "openai" }),
        );
        const session = await inbox.type("session");
        inbox.socket.send(
          JSON.stringify(taskCommand(sessionId, session.connectionEpoch, "display-command")),
        );
        await until(() => operator.actions.length > 0);
        operator.emit({
          kind: "display",
          threadId,
          eventId: "chart",
          text: outcome === "available" ? "Rendered" : "",
          assets:
            outcome === "available"
              ? []
              : [{ type: "t3-attachment", id: "absent", title: "Chart", mime: "text/html" }],
        });
        operator.emit({
          kind: "assistant-text",
          threadId,
          eventId: "display-summary",
          messageID: "summary",
          displayed: true,
          finalized: true,
          text: "The result is in the chat.",
          displayEventIds: ["chart"],
        });
        operator.emit({ kind: "completed", threadId, eventId: "done" });
        const rows = () => runtime.ledger.replay(sessionId, 0).events;
        await until(() =>
          rows().some((e) => e.type === "TaskFailed" || e.type === "TaskCompleted"),
        );
        expect(rows().at(-1)?.type).toBe(outcome === "available" ? "TaskCompleted" : "TaskFailed");
        expect(rows().some((e) => e.type === "AssistantTurnFinal")).toBe(outcome === "available");
        inbox.socket.close();
      } finally {
        await runtime.close();
      }
    },
  );

  test("keeps published asset ids when an import overlaps dispatch acknowledgement", async () => {
    const operator = new FakeOperator();
    const dispatch = Promise.withResolvers<void>();
    const importStarted = Promise.withResolvers<void>();
    const finishImport = Promise.withResolvers<void>();
    const send = operator.dispatch.bind(operator);
    operator.dispatch = async (action) => {
      const accepted = await send(action);
      await dispatch.promise;
      return accepted;
    };
    const runtime = await createT3OperatorRuntime({ operators: managerFor(operator) });
    const original = runtime.attachments.importDisplayAsset.bind(runtime.attachments);
    runtime.attachments.importDisplayAsset = async (input) => {
      importStarted.resolve();
      await finishImport.promise;
      return original(input);
    };
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      const sessionId = "display-race";
      const threadId = operator.target.threadId;
      inbox.socket.send(
        JSON.stringify({ type: "start", sessionId, owner: "desktop", provider: "openai" }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(
        JSON.stringify(taskCommand(sessionId, session.connectionEpoch, "dispatch-race")),
      );
      await until(() => operator.actions.length > 0);
      const display: OperatorEvent = {
        kind: "display",
        text: "",
        assets: [
          {
            type: "bytes",
            title: "Music",
            mime: "audio/wav",
            base64: Buffer.from("RIFFabcdWAVE").toString("base64"),
          },
        ],
        eventId: "first",
        threadId,
      };
      operator.emit(display);
      await importStarted.promise;
      dispatch.resolve();
      await until(() => runtime.activeTaskInstruction(sessionId) !== undefined);
      finishImport.resolve();
      operator.emit({ ...display, eventId: "second" });
      operator.emit({ kind: "progress", eventId: "after", text: "Checked", threadId });
      await until(() => runtime.ledger.hasEvent("t3:after:progress"));
      expect(
        runtime.ledger.replay(sessionId, 0).events.filter((e) => e.type === "TaskDisplay"),
      ).toHaveLength(1);
      inbox.socket.close();
    } finally {
      dispatch.resolve();
      finishImport.resolve();
      await runtime.close();
    }
  });

  test.each([true, false])(
    "creates the fenced OpenAI call with Mac map capability %s",
    async (isMac) => {
      const openAiRealtime = new FakeOpenAiRealtime();
      const manager = managerFor(new FakeOperator());
      const runtime = await createT3OperatorRuntime({
        operators: manager,
        openAiRealtime,
      });
      try {
        const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
        inbox.socket.send(
          JSON.stringify({
            type: "start",
            sessionId: "voice-1",
            provider: "openai",
            owner: "desktop",
            ...(isMac
              ? { desktopMapActions: 1, callDevice: { kind: "desktop", name: "Studio Mac" } }
              : {}),
          }),
        );
        const session = await inbox.type("session");
        const sky = loadBundledPersonas().get("sky");
        expect(manager.created).toEqual([]);
        await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: "voice-1",
            connectionEpoch: session.connectionEpoch,
            sdp: "v=0\r\n",
            dcid: 4,
          }),
        });
        expect(openAiRealtime.created).toHaveLength(1);
        expect(openAiRealtime.created[0]).toMatchObject({ dcid: 4 });
        if (isMac) expect(openAiRealtime.created[0]).toHaveProperty("callDevice.kind", "desktop");
        if (isMac)
          expect(openAiRealtime.created[0]!.persona.effectiveLiveInstructions).toContain(
            '"Studio Mac"',
          );
        expect(openAiRealtime.created[0]!.persona).toEqual({
          assistantName: "Kate",
          language: "en",
          // An OpenAI call gets the persona's own text with the Live call rules, not its tool contract.
          effectiveLiveInstructions: expect.stringContaining(
            `${sky.raw.live}\n\n${liveStandingGuidance}\n${runtime.ledger.standingInstructions.prompt()}\n\n${OPENAI_LIVE_CALL_RULES}\n\n${SPOKEN_FAREWELL_RULE}\n\nOverseer conversation device: ${isMac ? "Mac (macOS)" : "desktop computer"}.`,
          ),
          voice: "voice_6b268b111f54819186c1060a73ff5165",
        });
        expect(
          openAiRealtime.created[0]!.persona.effectiveLiveInstructions.includes("Apple Maps"),
        ).toBe(isMac);
        expect(openAiRealtime.created[0]!.contextSnapshot).toMatchObject({
          voiceSessionId: "voice-1",
          threadGeneration: 1,
          contextEpoch: 1,
          dialogue: [],
          tasks: [],
        });
        inbox.socket.close();
      } finally {
        await runtime.close();
      }
    },
  );

  test("creates a Marta OpenAI call and session frame with her selected Spanish voice", async () => {
    const voice = "voice_6b249545b0e881918315b31f2c7ba90b";
    const settings: VoiceSettings = {
      ...DEFAULT_VOICE_SETTINGS,
      persona_id: "marta",
      realtime: { ...DEFAULT_VOICE_SETTINGS.realtime, voice, speech_eagerness: "high" },
    };
    const ledger = t3Ledger(":memory:", settings);
    const openAiRealtime = new FakeOpenAiRealtime();
    const runtime = await createT3OperatorRuntime({
      ledger,
      operators: managerFor(new FakeOperator()),
      openAiRealtime,
    });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      expect(session.persona).toMatchObject({
        id: "marta",
        displayName: "Marta",
        language: "es-ES",
      });
      expect(session.livePersona).toEqual({ provider: "openai", voice });
      const response = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: session.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      expect(response.status).toBe(200);
      expect(openAiRealtime.created).toHaveLength(1);
      const created = openAiRealtime.created[0]!;
      expect(created.speechEagerness).toBe("high");
      expect(created.persona).toMatchObject({
        assistantName: "Marta",
        language: "es-ES",
        voice,
      });
      const spanish = personaContracts("es-ES");
      const marta = loadBundledPersonas().get("marta");
      expect(created.persona.effectiveLiveInstructions).toContain(
        `${marta.raw.live}\n\n${liveStandingGuidance}\n${ledger.standingInstructions.prompt()}\n\n${spanish.openAiLiveCallRules}\n\n${spanish.spokenFarewellRule}`,
      );
      expect(created.persona.effectiveLiveInstructions).toContain("Política de delegación:");
      expect(created.persona.effectiveLiveInstructions).not.toContain(OPENAI_LIVE_CALL_RULES);
      expect(created.persona.effectiveLiveInstructions).not.toContain(SPOKEN_FAREWELL_RULE);
      inbox.socket.close();
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("closes a provider call if its control epoch becomes stale during creation", async () => {
    const openAiRealtime = new DeferredCreateOpenAiRealtime();
    const runtime = await createT3OperatorRuntime({
      operators: managerFor(new FakeOperator()),
      openAiRealtime,
    });
    try {
      const first = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      first.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const firstSession = await first.type("session");
      const staleRequest = fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: firstSession.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      await until(() => openAiRealtime.enteredCreate);
      first.socket.close();

      const resumed = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      resumed.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const currentSession = await resumed.type("session");
      expect(currentSession.connectionEpoch).toBeGreaterThan(firstSession.connectionEpoch);
      openAiRealtime.releaseCreate();
      expect((await staleRequest).status).toBe(400);
      expect(openAiRealtime.closedCalls).toEqual(["voice-1"]);

      const currentResponse = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: currentSession.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      expect(currentResponse.status).toBe(200);
      expect(openAiRealtime.created).toHaveLength(2);
      expect(openAiRealtime.created[0]!.contextSnapshot.snapshotId).not.toBe(
        openAiRealtime.created[1]!.contextSnapshot.snapshotId,
      );
      expect(openAiRealtime.created[1]!.contextSnapshot.voiceSessionId).toBe("voice-1");
      resumed.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("closes a provider call if Reset fences its captured startup context during creation", async () => {
    const openAiRealtime = new DeferredCreateOpenAiRealtime();
    const runtime = await createT3OperatorRuntime({
      operators: managerFor(new FakeOperator()),
      openAiRealtime,
    });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      const staleRequest = fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: session.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      await until(() => openAiRealtime.enteredCreate);
      inbox.socket.send(JSON.stringify(resetCommand("voice-1", session.connectionEpoch)));
      expect(await inbox.type("command")).toMatchObject({
        outcome: { reset: { threadGeneration: 2, contextEpoch: 2 } },
      });
      openAiRealtime.releaseCreate();
      expect((await staleRequest).status).toBe(400);
      expect(openAiRealtime.closedCalls).toEqual(["voice-1"]);
      expect(openAiRealtime.created[0]!.contextSnapshot).toMatchObject({
        threadGeneration: 1,
        contextEpoch: 1,
      });
      expect(runtime.ledger.operatorGeneration("voice-1")).toMatchObject({
        threadGeneration: 2,
        contextEpoch: 2,
      });

      const current = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: session.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      expect(current.status).toBe(200);
      expect(openAiRealtime.created[1]!.contextSnapshot).toMatchObject({
        threadGeneration: 2,
        contextEpoch: 2,
        dialogue: [],
        tasks: [],
      });
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("preserves a call across transient control loss and explicitly ends it once", async () => {
    const openAiRealtime = new FakeOpenAiRealtime();
    const runtime = await createT3OperatorRuntime({
      operators: managerFor(new FakeOperator()),
      openAiRealtime,
    });
    const endCall = (connectionEpoch: number) =>
      fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "voice-1", connectionEpoch }),
      });
    try {
      const first = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      first.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const firstSession = await first.type("session");
      const created = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: firstSession.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      expect(created.status).toBe(200);

      first.socket.close();
      const resumed = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      resumed.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const currentSession = await resumed.type("session");
      expect(currentSession.connectionEpoch).toBeGreaterThan(firstSession.connectionEpoch);
      expect(openAiRealtime.activeSessions.has("voice-1")).toBeTrue();
      expect(openAiRealtime.closedCalls).toEqual([]);

      expect((await endCall(firstSession.connectionEpoch)).status).toBe(400);
      expect(openAiRealtime.activeSessions.has("voice-1")).toBeTrue();
      expect(openAiRealtime.closedCalls).toEqual([]);

      const ended = await endCall(currentSession.connectionEpoch);
      expect(ended.status).toBe(200);
      expect(await ended.json()).toEqual({ closed: true });
      expect(openAiRealtime.activeSessions.has("voice-1")).toBeFalse();
      expect(openAiRealtime.closedCalls).toEqual(["voice-1"]);

      const duplicate = await endCall(currentSession.connectionEpoch);
      expect(duplicate.status).toBe(200);
      expect(await duplicate.json()).toEqual({ closed: false });
      expect(openAiRealtime.closedCalls).toEqual(["voice-1"]);
      resumed.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("reconciles a saved Android hangup when no call remains", async () => {
    const { control, call, gateway, close } = await androidVoiceFixture();
    const previousCall = crypto.randomUUID();
    try {
      const epoch = await control("start");
      expect((await call("DELETE", epoch, previousCall, { device: "other" })).ok).toBeFalse();
      const absent = await call("DELETE", epoch, previousCall);
      expect(absent.status).toBe(200);
      expect(await absent.json()).toEqual({ closed: false });
      const nextEpoch = await control("resume", crypto.randomUUID());
      expect((await call("DELETE", nextEpoch, previousCall)).ok).toBeFalse();
      expect(gateway.closedCalls).toEqual([]);
    } finally {
      await close();
    }
  });

  test("a watch label without a logical Android call cannot enable wrist behavior", async () => {
    const { control, call, gateway, close } = await androidVoiceFixture();
    try {
      const epoch = await control("start", undefined, { kind: "watch", name: "Unexpected watch" });
      expect((await call("POST", epoch)).ok).toBeTrue();
      expect(gateway.created[0]).not.toHaveProperty("callDevice");
      expect(gateway.created[0]!.persona.effectiveLiveInstructions).not.toContain(
        "Unexpected watch",
      );
    } finally {
      await close();
    }
  });

  test("an enrolled iPad supplies its call identity without Android actions", async () => {
    const { control, call, gateway, close } = await androidVoiceFixture();
    try {
      const id = crypto.randomUUID();
      const ipad = { kind: "ipad", name: "Test iPad" } as const;
      const epoch = await control("start", id, ipad);
      expect((await call("POST", epoch, id)).ok).toBeTrue();
      expect(gateway.created[0]).toHaveProperty("callDevice", ipad);
      const instructions = gateway.created[0]!.persona.effectiveLiveInstructions;
      expect(instructions).toContain("Overseer conversation device: iPad (iPadOS)");
      expect(instructions).toContain('"Test iPad"');
      expect(instructions).not.toContain("find_android_intents");
      expect((await call("DELETE", epoch, id)).ok).toBeTrue();
    } finally {
      await close();
    }
  });

  test("watch audio stays on its logical call across a phone resume and expires on hangup", async () => {
    const { control, call, operator, gateway, runtime, close } = await androidVoiceFixture();
    const watch = { kind: "watch", name: "Galaxy Watch" } as const;
    const phone = { kind: "phone", name: "Galaxy Phone" } as const;
    try {
      const wristId = crypto.randomUUID();
      const start = await control("start", wristId, watch);
      const resumed = await control("resume", wristId, phone);
      expect(resumed).toBeGreaterThan(start);
      expect((await call("POST", resumed, wristId)).ok).toBeTrue();
      expect(gateway.created[0]).toHaveProperty("callDevice", watch);
      const instructions = gateway.created[0]!.persona.effectiveLiveInstructions;
      expect(instructions).toContain("Wear OS watch");
      expect(instructions).toContain('"Galaxy Watch"');
      expect(instructions).toContain("answer directly with the kind and reported name");
      expect(instructions).toContain("put it in the shared chat");
      await control("resume", wristId);
      runtime.recordVoiceTurn({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        role: "assistant",
        text: "You're on your Galaxy Watch.",
        startMs: 1000,
      });
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "wrist-result",
        name: "delegate_to_operator",
        instruction: "Compare the shoes and show me the pictures.",
      });
      expect(operator.actions[0]).toMatchObject({
        kind: "prompt",
        deviceContext: expect.stringContaining('"Galaxy Watch"'),
      });
      expect((await call("DELETE", resumed + 1, wristId)).ok).toBeTrue();
      const phoneId = crypto.randomUUID();
      const next = await control("resume", phoneId, phone);
      expect((await call("POST", next, phoneId)).ok).toBeTrue();
      expect(gateway.created[1]).toHaveProperty("isMediaReconnect", false);
      expect(gateway.created[1]).toHaveProperty("callDevice", phone);
      expect(gateway.created[1]!.contextSnapshot.dialogue).toContainEqual(
        expect.objectContaining({ text: "You're on your Galaxy Watch." }),
      );
      const ordinary = gateway.created[1]!.persona.effectiveLiveInstructions;
      expect(ordinary).toContain("Android phone");
      expect(ordinary).toContain('"Galaxy Phone"');
      expect(ordinary).not.toContain("speaking through their watch");
      expect(JSON.stringify(gateway.created[1]!.contextSnapshot)).not.toContain("callDevice");
      expect((await call("DELETE", next, phoneId, { reason: "media-recovery" })).ok).toBeTrue();
      expect((await call("POST", next, phoneId)).ok).toBeTrue();
      expect(gateway.created[2]).toHaveProperty("isMediaReconnect", true);
      expect(gateway.created[2]!.persona.effectiveLiveInstructions).toContain('"Galaxy Phone"');
    } finally {
      await close();
    }
  });

  test("explicit Android media recovery after daemon restart keeps the conversation live", async () => {
    const path = runtimeDatabasePath();
    const id = crypto.randomUUID();
    const first = await androidVoiceFixture(undefined, undefined, path);
    try {
      const epoch = await first.control("start", id);
      expect((await first.call("POST", epoch, id)).ok).toBeTrue();
      first.runtime.recordVoiceTurn({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        role: "user",
        text: "Still with me?",
        startMs: 1000,
      });
    } finally {
      await first.close();
    }

    const { control, call, gateway, close } = await androidVoiceFixture(undefined, undefined, path);
    try {
      const epoch = await control("resume", id);
      expect((await call("DELETE", epoch, id, { reason: "media-recovery" })).ok).toBeTrue();
      expect((await call("POST", epoch, id)).ok).toBeTrue();
      expect(gateway.created[0]!.contextSnapshot.dialogue[0]?.text).toBe("Still with me?");
      expect(gateway.created[0]).toHaveProperty("isMediaReconnect", true);
    } finally {
      await close();
    }
  });

  test("a saved final hangup retries after a same-call text resume without reopening media", async () => {
    const { control, call, gateway, close } = await androidVoiceFixture();
    const callId = crypto.randomUUID();
    try {
      const epoch = await control("start", callId);
      expect((await call("POST", epoch, callId)).status).toBe(200);
      const ended = await (await call("DELETE", epoch, callId)).json();
      expect(ended).toMatchObject({
        closed: true,
        rollup: {
          logicalCallId: callId,
          voice: { providerSessionCount: 1 },
          costBasis: { missing: 1 },
        },
      });
      const resumed = await control("resume", callId);
      expect(resumed).toBeGreaterThan(epoch);
      const retry = await call("DELETE", epoch, callId);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ closed: false, rollup: ended.rollup });
      expect((await call("POST", resumed, callId)).ok).toBeFalse();
      expect((await call("DELETE", resumed + 1, callId)).ok).toBeFalse();
      expect(gateway.closedCalls).toEqual(["voice-1"]);
    } finally {
      await close();
    }
  });

  test("a saved final hangup gets a terminal denial for missing and foreign sessions", async () => {
    const { control, call, gateway, close } = await androidVoiceFixture();
    const callId = crypto.randomUUID();
    try {
      const missing = await call("DELETE", 1, callId);
      const epoch = await control("start", callId);
      expect((await call("POST", epoch, callId)).status).toBe(200);
      const foreign = await call("DELETE", epoch, callId, { device: "other" });
      expect([missing.status, foreign.status]).toEqual([403, 403]);
      expect(await missing.json()).toEqual(await foreign.json());
      expect(gateway.activeSessions.has("voice-1")).toBeTrue();
      expect(gateway.closedCalls).toEqual([]);
    } finally {
      await close();
    }
  });

  test.each(["same", "different", "silent"] as const)(
    "a device resume during signaling is fenced to the voice call (%s)",
    async (resuming) => {
      const gateway = new DeferredCreateOpenAiRealtime();
      const { control, call, close } = await androidVoiceFixture(gateway);
      try {
        const callId = crypto.randomUUID();
        const epoch = await control("start", callId);
        const signaling = call("POST", epoch, callId);
        await until(() => gateway.enteredCreate);
        const resumeId =
          resuming === "different" ? crypto.randomUUID() : resuming === "same" ? callId : undefined;
        const resumed = await control("resume", resumeId);
        gateway.releaseCreate();
        if (resuming !== "same") {
          expect((await signaling).ok).toBeFalse();
          expect(gateway.activeSessions.has("voice-1")).toBeFalse();
          return;
        }
        expect((await signaling).status).toBe(200);
        expect((await call("DELETE", epoch, undefined)).ok).toBeFalse();
        expect((await call("DELETE", epoch, callId, { reason: "media-recovery" })).ok).toBeFalse();
        expect((await call("DELETE", resumed + 1, callId)).ok).toBeFalse();
        expect((await call("DELETE", epoch, callId, { device: "other" })).ok).toBeFalse();
        expect(gateway.activeSessions.has("voice-1")).toBeTrue();
        expect((await call("DELETE", epoch, callId)).status).toBe(200);
        expect(gateway.activeSessions.has("voice-1")).toBeFalse();
        const next = crypto.randomUUID();
        const nextEpoch = await control("resume", next);
        expect((await call("POST", nextEpoch, next)).status).toBe(200);
        expect((await call("DELETE", epoch, callId)).ok).toBeFalse();
        expect((await call("DELETE", nextEpoch, callId)).ok).toBeFalse();
        expect(gateway.activeSessions.has("voice-1")).toBeTrue();
        expect((await call("DELETE", nextEpoch, next)).status).toBe(200);
        expect(gateway.activeSessions.has("voice-1")).toBeFalse();
      } finally {
        await close();
      }
    },
  );

  test("explicit hangup cancels an in-flight media replacement before publishing its answer", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const closed: string[] = [];
    let sessions = 0;
    const gateway = new OpenAiLiveGateway({
      apiKey: "fixture",
      onFunctionCall() {},
      fetch: async () => {
        const id = `live_${++sessions}`;
        if (sessions === 2) {
          entered.resolve();
          await release.promise;
        }
        return Response.json({ session: { id }, transport: { sdp: "v=0\r\nanswer" } });
      },
      socketFactory: async (url) => ({
        on(event, callback) {
          if (event === "open") queueMicrotask(callback);
        },
        send(data) {
          if (JSON.parse(data).type === "session.close")
            closed.push(new URL(url).pathname.split("/").at(-2)!);
        },
        close() {},
      }),
    });
    const runtime = await createT3OperatorRuntime({
      operators: managerFor(new FakeOperator()),
      openAiRealtime: gateway,
    });
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
    try {
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          owner: "desktop",
          provider: "openai",
        }),
      );
      const { connectionEpoch } = await inbox.type("session");
      const call = (method: "POST" | "DELETE", reason?: "media-recovery") =>
        fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: "voice-1", connectionEpoch, sdp: "v=0\r\n", reason }),
        });
      expect((await call("POST")).status).toBe(200);
      expect((await call("DELETE", "media-recovery")).status).toBe(200);
      const replacement = call("POST");
      await entered.promise;
      expect((await call("DELETE")).status).toBe(200);
      expect((await replacement).ok).toBeFalse();
      // A provider ignoring abort can still return a late ID. Closing that ID must spare the new call.
      expect((await call("POST")).status).toBe(200);
      release.resolve();
      await until(() => closed.includes("live_2"));
      expect(closed).toEqual(["live_1", "live_2"]);
      expect((await call("DELETE")).status).toBe(200);
      expect(closed).toEqual(["live_1", "live_2", "live_3"]);
    } finally {
      release.resolve();
      inbox.socket.close();
      await runtime.close();
    }
  });

  test.each(["owner read", "settings write"])(
    "closes an OpenAI call when the post-create %s fails",
    async (failure) => {
      const sessionId = "post-create-failure";
      const ledger = t3Ledger(":memory:");
      const closed: string[] = [];
      let sessions = 0;
      const gateway = new OpenAiLiveGateway({
        apiKey: "fixture",
        onFunctionCall() {},
        fetch: async () => {
          const id = `live_${++sessions}`;
          if (sessions === 1 && failure === "owner read")
            spyOn(ledger, "sessionOwner").mockImplementationOnce(() => {
              throw new Error("fixture owner read failed");
            });
          return Response.json({ session: { id }, transport: { sdp: `v=0\r\nanswer ${id}` } });
        },
        socketFactory: async (url) => ({
          on(event, callback) {
            if (event === "open") queueMicrotask(callback);
          },
          send(data) {
            if (JSON.parse(data).type === "session.close")
              closed.push(new URL(url).pathname.split("/").at(-2)!);
          },
          close() {},
        }),
      });
      const runtime = await createT3OperatorRuntime({
        ledger,
        operators: managerFor(new FakeOperator()),
        openAiRealtime: gateway,
      });
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      try {
        inbox.socket.send(
          JSON.stringify({ type: "start", sessionId, owner: "desktop", provider: "openai" }),
        );
        const { connectionEpoch } = await inbox.type("session");
        if (failure === "settings write") {
          ledger.database.exec(`
            UPDATE voice_session_settings SET desired_revision = applied_revision + 1,
              apply_state = 'pending';
            CREATE TRIGGER reject_settings_apply BEFORE UPDATE OF apply_state ON voice_session_settings
            WHEN NEW.apply_state = 'applied' BEGIN
              SELECT RAISE(ABORT, 'fixture settings write failed');
            END;
          `);
        }
        const call = (method: "POST" | "DELETE") =>
          fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
            method,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionId, connectionEpoch, sdp: "v=0\r\n" }),
          });
        const failed = await call("POST");
        expect(failed.status).toBe(400);
        expect(await failed.text()).toContain(`fixture ${failure} failed`);
        expect(closed).toEqual(["live_1"]);
        expect(
          gateway.isCallActive({ voiceSessionId: sessionId, providerSessionId: "live_1" }),
        ).toBeFalse();
        expect(await (await call("DELETE")).json()).toEqual({ closed: false });
        if (failure === "settings write") {
          expect(ledger.sessionSettings(sessionId).state).toBe("pending");
          ledger.database.exec("DROP TRIGGER reject_settings_apply");
        }
        const retry = await call("POST");
        expect(retry.status).toBe(200);
        expect(await retry.json()).toEqual({
          answerSdp: "v=0\r\nanswer live_2",
          outputGainDb: 6,
        });
        expect(
          gateway.isCallActive({ voiceSessionId: sessionId, providerSessionId: "live_2" }),
        ).toBeTrue();
        expect(ledger.sessionSettings(sessionId).state).toBe("applied");
        expect(await (await call("DELETE")).json()).toEqual({ closed: true });
        expect(closed).toEqual(["live_1", "live_2"]);
      } finally {
        inbox.socket.close();
        await runtime.close();
        ledger.close();
      }
    },
  );

  test("an Android call intent requires its ID for a delayed offer", async () => {
    const { control, call, gateway, close } = await androidVoiceFixture();
    try {
      const id = crypto.randomUUID();
      const epoch = await control("start", id);
      expect((await call("DELETE", epoch, id)).ok).toBeTrue();
      expect((await call("POST", epoch)).ok).toBeFalse();
      expect(gateway.created).toHaveLength(0);
    } finally {
      await close();
    }
  });

  test("an Android call intent requires its ID for hangup", async () => {
    const { control, call, gateway, close } = await androidVoiceFixture();
    try {
      const id = crypto.randomUUID();
      const epoch = await control("start", id);
      expect((await call("POST", epoch, id)).ok).toBeTrue();
      expect((await call("DELETE", epoch)).ok).toBeFalse();
      expect(gateway.activeSessions.has("voice-1")).toBeTrue();
      expect((await call("DELETE", epoch, id)).ok).toBeTrue();
    } finally {
      await close();
    }
  });

  test("a new Android call intent drains a superseded offer before redial", async () => {
    const gateway = new DeferredCreateOpenAiRealtime();
    const create = gateway.createCall.bind(gateway);
    gateway.createCall = (input: Parameters<typeof create>[0] & { signal?: AbortSignal }) => {
      // The old transport can return its provider ID even after the request is aborted.
      input.signal?.addEventListener("abort", () => gateway.releaseCreate(), { once: true });
      return create(input);
    };
    const { control, call, close } = await androidVoiceFixture(gateway);
    try {
      const first = crypto.randomUUID();
      const epoch = await control("start", first);
      const pending = call("POST", epoch, first);
      await until(() => gateway.enteredCreate);
      const next = crypto.randomUUID();
      const nextEpoch = await control("resume", next);
      expect((await call("POST", nextEpoch, next)).ok).toBeTrue();
      expect((await pending).ok).toBeFalse();
      expect(gateway.activeSessions.has("voice-1")).toBeTrue();
    } finally {
      gateway.releaseCreate();
      await close();
    }
  });

  test("a new Android call intent retires a previous call whose hangup was lost", async () => {
    const { control, call, gateway, manager, runtime, close } = await androidVoiceFixture();
    try {
      const first = crypto.randomUUID();
      const epoch = await control("start", first);
      // The session already has a thread from an earlier delegation; hang-up settles it.
      runtime.ledger.bindOperatorThread(binding("voice-1"));
      expect((await call("POST", epoch, first)).ok).toBeTrue();
      await control("resume", first);
      expect(gateway.closedCalls).toHaveLength(0);
      const closeProvider = gateway.closeCall.bind(gateway);
      gateway.closeCall = (voiceSessionId) => {
        runtime.recordVoiceTurn({
          voiceSessionId,
          providerSessionId: "rtc_voice_1",
          role: "user",
          text: "Final words from the previous call",
          startMs: 12,
        });
        closeProvider(voiceSessionId);
      };
      const next = crypto.randomUUID();
      const nextEpoch = await control("resume", next);
      expect((await call("POST", nextEpoch, next)).ok).toBeTrue();
      expect(runtime.ledger.hasEvent("voice:rtc_voice_1:user:12")).toBeTrue();
      expect(gateway.closedCalls).toEqual(["voice-1"]);
      expect(manager.settled).toEqual(["operator-session"]);
      expect((await call("DELETE", epoch, first)).ok).toBeFalse();
      expect(gateway.activeSessions.has("voice-1")).toBeTrue();
    } finally {
      await close();
    }
  });

  test("an Android final hangup fences its delayed POST before and after a previous settled call", async () => {
    const { control, call, gateway, close } = await androidVoiceFixture();
    try {
      const first = crypto.randomUUID();
      const firstEpoch = await control("start", first);
      expect((await call("DELETE", firstEpoch, first)).ok).toBeTrue();
      expect((await call("POST", firstEpoch, first)).ok).toBeFalse();
      expect(gateway.created).toHaveLength(0);
      const second = crypto.randomUUID();
      const secondEpoch = await control("resume", second);
      expect((await call("POST", secondEpoch, second)).ok).toBeTrue();
      expect((await call("DELETE", secondEpoch, second)).ok).toBeTrue();
      const third = crypto.randomUUID();
      const thirdEpoch = await control("resume", third);
      expect((await call("DELETE", thirdEpoch, crypto.randomUUID())).ok).toBeFalse();
      expect((await call("DELETE", thirdEpoch + 1, third)).ok).toBeFalse();
      expect((await call("DELETE", thirdEpoch, third)).ok).toBeTrue();
      expect((await call("POST", thirdEpoch, third)).ok).toBeFalse();
      expect(gateway.created).toHaveLength(1);
    } finally {
      await close();
    }
  });

  test.each([
    "recovering",
    "replaced twice",
    "buffered voice",
    "offline same",
    "offline silent",
    "offline different",
    "offline ended",
    "offline new dialogue",
    "silent",
    "different call",
    "hung up",
    "superseded dialogue",
  ])("automatic late results remain fenced across a device handoff (%s)", async (scenario) => {
    const operator = new FakeOperator();
    let providerIds = 0;
    let bufferedVoice: (() => void) | undefined;
    const gateway = new OpenAiLiveGateway({
      apiKey: "fixture",
      onTurn: (turn) => runtime.recordVoiceTurn(turn),
      onFunctionCall() {},
      fetch: async () =>
        Response.json({
          session: { id: `rtc_voice_${++providerIds}` },
          transport: { sdp: "v=0\r\nanswer" },
        }),
      socketFactory: async () => ({
        on(kind, handler) {
          if (kind === "open") queueMicrotask(handler);
          if (kind === "message")
            bufferedVoice = () =>
              handler({
                data: JSON.stringify({
                  type: "session.input_transcript.delta",
                  delta: "Please do the work",
                  start_ms: 12,
                }),
              });
        },
        close() {},
        send() {},
      }),
    });
    const runtime = await createT3OperatorRuntime({
      operators: managerFor(operator),
      openAiRealtime: gateway,
      authenticate: () => ({ kind: "device", deviceId: "phone" }),
    });
    const { control, call, close, dropControl, nextDelivery } = androidCallTransport(runtime);
    try {
      const id = crypto.randomUUID();
      const epoch = await control("start", id);
      expect((await call("POST", epoch, id)).ok).toBeTrue();
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "task-call",
        name: "delegate_to_operator",
        instruction: "Report the result",
      });
      if (scenario === "buffered voice") bufferedVoice!();
      expect((await call("DELETE", epoch, id, { reason: "media-recovery" })).ok).toBeTrue();
      if (scenario === "buffered voice")
        expect(runtime.ledger.hasEvent("voice:rtc_voice_1:user:12")).toBeTrue();
      const origin = runtime.ledger.sessionEventSequence("voice-1");
      if (scenario === "replaced twice") {
        expect((await call("POST", epoch, id)).ok).toBeTrue();
        expect((await call("DELETE", epoch, id, { reason: "media-recovery" })).ok).toBeTrue();
        expect((await call("POST", epoch, id)).ok).toBeTrue();
      }
      if (scenario === "hung up" || scenario === "offline ended")
        expect((await call("DELETE", epoch, id)).ok).toBeTrue();
      if (scenario === "superseded dialogue")
        runtime.appendEvent("voice-1", epoch, {
          eventId: "late-turn",
          source: "system",
          ingestionPolicy: "eligible",
          type: "UserTurnFinal",
          payload: { turnId: "late-turn", text: "New topic." },
        });
      const resumeId =
        scenario === "silent" || scenario === "offline silent"
          ? undefined
          : scenario === "different call" || scenario === "offline different"
            ? crypto.randomUUID()
            : id;
      const offline = scenario.startsWith("offline ");
      let resumed;
      if (offline) await dropControl();
      else resumed = await control("resume", resumeId);
      operator.emit({
        kind: "assistant-text",
        eventId: "words",
        threadId: "operator-session",
        messageID: "words",
        text: "The test passed.",
        finalized: true,
      });
      await until(() => runtime.ledger.hasEvent("t3:words:assistant-text"));
      operator.emit({ kind: "completed", eventId: "complete", threadId: "operator-session" });
      const candidate = () =>
        runtime.ledger.database
          .query("SELECT state, origin_event_sequence FROM late_outcome_candidates")
          .get();
      await until(() => !!candidate());
      if (offline) {
        expect(candidate()).toEqual({ state: "hidden", origin_event_sequence: origin });
        if (scenario === "offline new dialogue")
          runtime.appendEvent("voice-1", epoch, {
            eventId: "later-topic",
            type: "UserTurnFinal",
            source: "openai",
            ingestionPolicy: "eligible",
            payload: { turnId: "later-topic", text: "Another subject" },
          });
        resumed = await control("resume", resumeId);
      }
      const presented = ["recovering", "replaced twice", "offline same", "buffered voice"].includes(
        scenario,
      );
      expect(candidate()).toEqual({
        state: presented ? "presented" : "hidden",
        origin_event_sequence: origin,
      });
      // The next resume can move the unacknowledged delivery, but cannot create a second one.
      if (scenario === "offline same") {
        const frame = await nextDelivery();
        expect(frame.delivery).toMatchObject({
          connectionEpoch: resumed,
          payload: { kind: "late_outcome" },
        });
        resumed = await control("resume", id);
        expect((await nextDelivery()).delivery.deliveryId).toBe(frame.delivery.deliveryId);
      }
      expect(
        runtime.ledger.database
          .query(
            "SELECT connection_epoch FROM client_deliveries WHERE delivery_id LIKE 'late-outcome-reentry:%'",
          )
          .all(),
      ).toEqual(presented ? [{ connection_epoch: resumed }] : []);
    } finally {
      await close();
    }
  });

  test("recovery DELETE drains an in-flight replacement before accepting another, without settling", async () => {
    const gateway = new FakeOpenAiRealtime();
    const manager = managerFor(new FakeOperator());
    const runtime = await createT3OperatorRuntime({ operators: manager, openAiRealtime: gateway });
    const socket = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      socket.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          owner: "desktop",
          provider: "openai",
        }),
      );
      const { connectionEpoch } = await socket.type("session");
      // The session already has a thread from an earlier delegation; hang-up settles it.
      runtime.ledger.bindOperatorThread(binding("voice-1"));
      const media = (method: "DELETE" | "POST", reason?: string) =>
        fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: "voice-1", connectionEpoch, reason, sdp: "v=0\r\n" }),
        });
      expect((await media("POST")).ok).toBeTrue();
      expect((await media("DELETE", "media-recovery")).ok).toBeTrue();
      const create = gateway.createCall.bind(gateway);
      let signaled: AbortSignal | undefined;
      gateway.createCall = async (input) => {
        signaled = (input as typeof input & { signal?: AbortSignal }).signal;
        entered.resolve();
        await release.promise;
        return create(input);
      };
      const post = media("POST");
      await entered.promise;
      const deletion = media("DELETE", "media-recovery");
      const result = await Promise.race([
        deletion.then(() => "early"),
        new Promise<string>((resolve) =>
          signaled?.addEventListener("abort", () => resolve("aborted"), { once: true }),
        ),
      ]);
      if (result === "early") {
        release.resolve();
        await post;
      }
      expect(result).toBe("aborted");
      expect((await media("POST")).ok).toBeFalse();
      release.resolve();
      expect((await post).ok).toBeFalse();
      expect((await deletion).ok).toBeTrue();
      expect(gateway.activeSessions.has("voice-1")).toBeFalse();
      expect(manager.settled).toEqual([]);
      expect((await media("POST")).ok).toBeTrue();
      expect((await media("DELETE")).ok).toBeTrue();
      expect(manager.settled).toEqual(["operator-session"]);
    } finally {
      release.resolve();
      socket.socket.close();
      await runtime.close();
    }
  });

  test("an unconfirmed provider hangup blocks recovery until that call's cleanup succeeds", async () => {
    const { gateway, control, call, close } = await androidVoiceFixture();
    const entered = Promise.withResolvers<void>();
    let retries = 0;
    let mayClose = false;
    const retryHangup = async () => {
      retries++;
      if (!mayClose) throw new Error("Still offline");
    };
    try {
      const id = crypto.randomUUID();
      const epoch = await control("start", id);
      expect((await call("POST", epoch, id)).ok).toBeTrue();
      expect((await call("DELETE", epoch, id, { reason: "media-recovery" })).ok).toBeTrue();
      const create = gateway.createCall.bind(gateway);
      gateway.createCall = async (options) => {
        gateway.createCall = create;
        const { signal } = options as typeof options & { signal: AbortSignal };
        entered.resolve();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        throw Object.assign(new Error("Provider call close failed"), {
          code: "provider-hangup-unconfirmed",
          retryHangup,
        });
      };
      const replacement = call("POST", epoch, id);
      await entered.promise;
      expect((await call("DELETE", epoch, id, { reason: "media-recovery" })).ok).toBeFalse();
      expect((await replacement).ok).toBeFalse();
      expect((await call("POST", epoch, id)).ok).toBeFalse();
      expect(gateway.created).toHaveLength(1);
      mayClose = true;
      expect((await call("DELETE", epoch, id, { reason: "media-recovery" })).ok).toBeTrue();
      expect(retries).toBe(2);
      expect((await call("POST", epoch, id)).ok).toBeTrue();
    } finally {
      await close();
    }
  });

  test.each(["answer", "clear", "hangup", "oversize"])(
    "Android screen read is bound to the paired socket through %s",
    async (end) => {
      const offered = Promise.withResolvers<AndroidScreenOffer>();
      const inspecting = Promise.withResolvers<void>();
      const finishInspection = Promise.withResolvers<void>();
      const answers: string[] = [];
      const gateway = Object.assign(new FakeOpenAiRealtime(), {
        offerAndroidScreen(
          _sessionId: string,
          _providerSessionId: string,
          capture: AndroidScreenOffer,
        ) {
          offered.resolve(capture);
          return true;
        },
        deliverVisualAnswer({ summary }: { summary: string }) {
          answers.push(summary);
          return true;
        },
      });
      const ledger = t3Ledger(":memory:");
      const operator = new FakeOperator();
      const received: string[] = [];
      const runtime = await createT3OperatorRuntime({
        ledger,
        operators: managerFor(operator),
        openAiRealtime: gateway,
        authenticate: () => ({ kind: "device", deviceId: "phone" }),
        visionLane: {
          model: "test",
          async inspect({ screenText }) {
            received.push(screenText!);
            inspecting.resolve();
            await finishInspection.promise;
            return { ok: true, summary: "Spoken answer", model: "test", latencyMs: 0 };
          },
        },
      });
      try {
        const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
        const voiceCallId = crypto.randomUUID();
        const sessionId = "voice-1";
        inbox.socket.send(
          JSON.stringify({
            type: "start",
            sessionId,
            voiceCallId,
            provider: "openai",
            owner: "android",
          }),
        );
        const { connectionEpoch } = await inbox.type("session");
        const signal = (method: "POST" | "DELETE") =>
          androidCallTransport(runtime).call(method, connectionEpoch, voiceCallId);
        const captureId = crypto.randomUUID();
        const frame = (type: string, fields: Record<string, unknown> = {}) => {
          inbox.socket.send(
            JSON.stringify({
              type: "android.screen." + type,
              sessionId,
              connectionEpoch,
              captureId,
              ...fields,
            }),
          );
        };
        frame("offer");
        expect(await inbox.type("android.screen.consumed")).toMatchObject({ captureId });
        expect((await signal("POST")).ok).toBeTrue();
        frame("offer", { connectionEpoch: connectionEpoch + 1 });
        expect(await inbox.type("error")).toMatchObject({ error: { code: "invalid_message" } });
        frame("offer", { text: "premature" });
        expect(await inbox.type("error")).toMatchObject({ error: { code: "invalid_message" } });
        frame("offer");
        const capture = await offered.promise;
        const question = {
          voiceSessionId: sessionId,
          providerSessionId: "rtc_voice_1",
          trigger: "voice" as const,
          turnId: "ask-screen",
          question: "What does this mean?",
          androidScreen: capture,
        };
        const reading = runtime.handleVisualQuestion(question);
        const read = await inbox.type("android.screen.read");
        expect(read).toMatchObject({ sessionId, connectionEpoch, captureId });
        frame("result", { requestId: "wrong", text: "wrong response" });
        frame("result", { requestId: read.requestId, captureId: "wrong", text: "wrong capture" });
        if (end === "oversize") {
          frame("result", { requestId: read.requestId, text: "界".repeat(3000) });
          await reading;
          expect(received).toEqual([]);
          expect(answers).toEqual(["I couldn't read any text from that screen."]);
          inbox.socket.close();
          return;
        }
        frame("result", { requestId: read.requestId, text: "Screen-canary on the phone" });
        await inspecting.promise;
        if (end === "clear") frame("clear");
        if (end === "hangup") expect((await signal("DELETE")).ok).toBeTrue();
        if (end !== "answer")
          expect(await inbox.type("android.screen.consumed")).toMatchObject({ captureId });
        finishInspection.resolve();
        await reading;
        expect(received).toEqual(["Screen-canary on the phone"]);
        expect(answers).toEqual(end === "answer" ? ["Spoken answer"] : []);
        expect(operator.actions).toHaveLength(0);
        expect(JSON.stringify(ledger.replay(sessionId, 0))).not.toContain("Screen-canary");
        inbox.socket.close();
      } finally {
        await runtime.close();
        ledger.close();
      }
    },
  );

  test("a packaged Mac without the native route never passes a window to the legacy model", async () => {
    const delivered: string[] = [];
    let inspections = 0;
    const snapshots = new SnapshotStore({ maxPerSession: 1 });
    const runtime = await createT3OperatorRuntime({
      operators: managerFor(new FakeOperator()),
      openAiRealtime: Object.assign(new FakeOpenAiRealtime(), {
        deliverVisualAnswer({ summary }: { summary: string }) {
          delivered.push(summary);
          return true;
        },
      }),
      desktop: {
        installed: () => false,
        open: () => undefined,
        preview: { start() {}, stop() {}, latest: () => undefined },
      },
      snapshots,
      visionLane: {
        model: "test",
        inspect: async () => {
          inspections++;
          return { ok: true, summary: "Not the foreground model", model: "test", latencyMs: 0 };
        },
      },
    });
    try {
      const sessionId = "voice-1";
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId,
          provider: "openai",
          owner: "desktop",
          desktopSnapshotActions: 1,
        }),
      );
      const { connectionEpoch } = await inbox.type("session");
      const offer = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, connectionEpoch, sdp: "v=0\r\n" }),
      });
      expect(offer.status).toBe(200);
      const { snapshotId } = snapshots.put({
        sessionId,
        connectionEpoch,
        ownerId: "desktop",
        png: Buffer.from("89504e470d0a1a0a", "hex"),
        imageWidth: 100,
        imageHeight: 100,
        window: { id: 1, title: "Fixture", ownerName: "Fixture", pid: 1 },
        capturedAt: new Date().toISOString(),
      });
      const question = {
        voiceSessionId: sessionId,
        providerSessionId: "rtc_voice_1",
        turnId: "visual-1",
        question: "What's in this window?",
      };
      await runtime.handleVisualQuestion({ ...question, trigger: "armed", snapshotId });
      expect(inspections).toBe(0);
      expect(delivered).toEqual([expect.stringContaining("Fireworks Brain")]);
      await runtime.handleVisualQuestion({ ...question, trigger: "voice", turnId: "visual-2" });
      expect(delivered[1]).toContain("Fireworks Brain");
      expect(inspections).toBe(0);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("armed desktop vision stops its comparison at the named capture", async () => {
    const gateway = new FakeOpenAiRealtime();
    const snapshots = new SnapshotStore({ maxPerSession: 3 });
    const inspected: string[][] = [];
    const runtime = await createT3OperatorRuntime({
      operators: managerFor(new FakeOperator()),
      openAiRealtime: gateway,
      snapshots,
      visionLane: {
        model: "test",
        inspect: async ({ snapshots: images, selectedText }) => {
          inspected.push(images.map((entry) => entry.window.title).concat(selectedText ?? []));
          return { ok: true, summary: "Sample answer", model: "test", latencyMs: 0 };
        },
      },
    });
    const base = `http://127.0.0.1:${runtime.port}`;
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
          desktopSnapshotActions: 1,
        }),
      );
      const { connectionEpoch } = await inbox.type("session");
      const call = (method: string) =>
        fetch(`${base}/v1/openai/calls`, {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: "voice-1", connectionEpoch, sdp: "v=0\r\n" }),
        });
      expect((await call("POST")).status).toBe(200);
      const capture = (id: number, title: string) =>
        snapshots.put({
          sessionId: "voice-1",
          connectionEpoch,
          ownerId: "desktop",
          png: Buffer.from("89504e470d0a1a0a", "hex"),
          imageWidth: 100,
          imageHeight: 100,
          window: { id, title, ownerName: "Fixture", pid: 1 },
          capturedAt: new Date(id * 1000).toISOString(),
        });
      capture(1, "first");
      const armed = capture(2, "shared");
      capture(3, "later private capture");
      const question = {
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        trigger: "armed" as const,
        turnId: "ask-about-shared",
        snapshotId: armed.snapshotId,
        question: "Compare this snapshot with the previous one",
      };
      await runtime.handleVisualQuestion(question);
      expect(inspected).toEqual([["first", "shared"]]);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test.each([true, false])(
    "a spoken visual question gives the vision lane the selection and same-call captures up to the current one (capture ok: %p)",
    async (captureOk) => {
      const gateway = new FakeOpenAiRealtime();
      const snapshots = new SnapshotStore({ maxPerSession: 3 });
      const inspected: string[][] = [];
      const runtime = await createT3OperatorRuntime({
        operators: managerFor(new FakeOperator()),
        openAiRealtime: gateway,
        snapshots,
        visionLane: {
          model: "test",
          inspect: async ({ snapshots: images, selectedText }) => {
            inspected.push(images.map((entry) => entry.window.title).concat(selectedText ?? []));
            return { ok: true, summary: "Sample answer", model: "test", latencyMs: 0 };
          },
        },
      });
      const base = `http://127.0.0.1:${runtime.port}`;
      try {
        const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
        inbox.socket.send(
          JSON.stringify({
            type: "start",
            sessionId: "voice-1",
            provider: "openai",
            owner: "desktop",
            desktopSnapshotActions: 1,
          }),
        );
        const { connectionEpoch } = await inbox.type("session");
        const created = await fetch(`${base}/v1/openai/calls`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: "voice-1", connectionEpoch, sdp: "v=0\r\n" }),
        });
        expect(created.status).toBe(200);
        const capture = (id: number, title: string) =>
          snapshots.put({
            sessionId: "voice-1",
            connectionEpoch,
            ownerId: "desktop",
            png: Buffer.from("89504e470d0a1a0a", "hex"),
            imageWidth: 100,
            imageHeight: 100,
            window: { id, title, ownerName: "Fixture", pid: 1 },
            capturedAt: new Date(id * 1000).toISOString(),
          });
        capture(1, "earlier");
        const current = capture(2, "current");
        capture(3, "later");
        // No wording decides what is read: a plain question gets the selection and the capture.
        const reading = runtime.handleVisualQuestion({
          voiceSessionId: "voice-1",
          providerSessionId: "rtc_voice_1",
          trigger: "voice",
          turnId: "plain-question",
          question: "¿Esto está bien?",
        });
        const reply = (requestId: string, result: Record<string, unknown>) =>
          inbox.socket.send(
            JSON.stringify({
              type: "phone.result",
              requestId,
              connectionEpoch,
              sessionId: "voice-1",
              result,
            }),
          );
        const selection = await inbox.type("phone.action");
        expect(selection.action.kind).toBe("read_selection");
        reply(selection.requestId, {
          status: "selected_text",
          text: "synthetic selection",
          appName: "Fixture",
        });
        const shot = await inbox.type("phone.action");
        expect(shot.action.kind).toBe("capture_window_snapshot");
        reply(
          shot.requestId,
          captureOk
            ? { status: "captured", snapshotId: current.snapshotId }
            : { status: "unavailable", message: "Capture failed." },
        );
        await reading;
        expect(inspected).toEqual([
          captureOk ? ["earlier", "current", "synthetic selection"] : ["synthetic selection"],
        ]);
        inbox.socket.close();
      } finally {
        await runtime.close();
      }
    },
  );

  test.each(["hangup", "Reset"])(
    "a selected-text result arriving after %s cannot reach the vision lane",
    async (operation) => {
      const gateway = new FakeOpenAiRealtime();
      const inspected: string[] = [];
      const runtime = await createT3OperatorRuntime({
        operators: managerFor(new FakeOperator()),
        openAiRealtime: gateway,
        visionLane: {
          model: "test",
          inspect: async ({ selectedText }) => {
            if (selectedText) inspected.push(selectedText);
            return { ok: true, summary: "Sample answer", model: "test", latencyMs: 0 };
          },
        },
      });
      const base = `http://127.0.0.1:${runtime.port}`;
      try {
        const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
        inbox.socket.send(
          JSON.stringify({
            type: "start",
            sessionId: "voice-1",
            provider: "openai",
            owner: "desktop",
            desktopSnapshotActions: 1,
          }),
        );
        const { connectionEpoch } = await inbox.type("session");
        const call = (method: string) =>
          fetch(`${base}/v1/openai/calls`, {
            method,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionId: "voice-1", connectionEpoch, sdp: "v=0\r\n" }),
          });
        expect((await call("POST")).status).toBe(200);
        const reading = runtime.handleVisualQuestion({
          voiceSessionId: "voice-1",
          providerSessionId: "rtc_voice_1",
          trigger: "voice",
          turnId: "late-selection",
          question: "Read what I’ve highlighted",
        });
        const ask = await inbox.type("phone.action");
        expect(ask.action.kind).toBe("read_selection");
        if (operation === "hangup") {
          expect((await call("DELETE")).status).toBe(200);
        } else {
          inbox.socket.send(JSON.stringify(resetCommand("voice-1", connectionEpoch)));
          expect(await inbox.type("command")).toMatchObject({
            outcome: { reset: { contextEpoch: 2 } },
          });
        }
        inbox.socket.send(
          JSON.stringify({
            type: "phone.result",
            requestId: ask.requestId,
            connectionEpoch,
            sessionId: "voice-1",
            result: {
              status: "selected_text",
              text: "private synthetic selection",
              appName: "Fixture",
            },
          }),
        );
        await reading;
        expect(inspected).toEqual([]);
        inbox.socket.close();
      } finally {
        await runtime.close();
      }
    },
  );

  test("recaptures current context when a call is recreated on the same control epoch", async () => {
    const operator = new FakeOperator();
    const manager = managerFor(operator);
    const openAiRealtime = new FakeOpenAiRealtime();
    const runtime = await createT3OperatorRuntime({
      operators: manager,
      openAiRealtime,
    });
    const call = (connectionEpoch: number) =>
      fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "voice-1", connectionEpoch, sdp: "v=0\r\n" }),
      });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      expect((await call(session.connectionEpoch)).status).toBe(200);
      expect(openAiRealtime.created[0]!.contextSnapshot.dialogue).toEqual([]);

      const ended = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: session.connectionEpoch,
          reason: "media-recovery",
        }),
      });
      expect(ended.status).toBe(200);
      expect(manager.settled).toEqual([]);
      inbox.socket.send(
        JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "between-calls")),
      );
      await until(() => operator.actions.length === 1);
      operator.emit({
        kind: "assistant-text",
        eventId: "between-calls-text",
        threadId: operator.target.threadId,
        messageID: "between-calls-message",
        text: "New context",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "between-calls-idle",
        threadId: operator.target.threadId,
      });
      await until(
        () => runtime.ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCompleted",
      );

      expect((await call(session.connectionEpoch)).status).toBe(200);
      expect(openAiRealtime.created).toHaveLength(2);
      expect(openAiRealtime.created[1]!.contextSnapshot.snapshotId).not.toBe(
        openAiRealtime.created[0]!.contextSnapshot.snapshotId,
      );
      expect(openAiRealtime.created[1]!.contextSnapshot).toMatchObject({
        dialogue: [{ role: "assistant", text: "New context" }],
        tasks: [{ status: "completed", title: "Report readiness", summary: "New context" }],
      });
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test.each([false, true])(
    "explicit hangup settles even with interrupted media recovery (%p)",
    async (recovering) => {
      const openAiRealtime = new FakeOpenAiRealtime();
      const manager = managerFor(new FakeOperator());
      const runtime = await createT3OperatorRuntime({
        operators: manager,
        openAiRealtime,
      });
      try {
        const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
        inbox.socket.send(
          JSON.stringify({
            type: "start",
            sessionId: "voice-1",
            provider: "openai",
            owner: "desktop",
          }),
        );
        const session = await inbox.type("session");
        // The session already has a thread from an earlier delegation; hang-up settles it.
        runtime.ledger.bindOperatorThread(binding("voice-1"));
        await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: "voice-1",
            connectionEpoch: session.connectionEpoch,
            sdp: "v=0\r\n",
          }),
        });
        inbox.socket.close();

        if (recovering) {
          const recovered = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sessionId: "voice-1",
              connectionEpoch: session.connectionEpoch,
              reason: "media-recovery",
            }),
          });
          expect(await recovered.json()).toEqual({ closed: true });
          expect(manager.settled).toEqual([]);
        }

        const ended = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sessionId: "voice-1",
            connectionEpoch: session.connectionEpoch,
          }),
        });
        expect(ended.status).toBe(200);
        expect(await ended.json()).toEqual({ closed: !recovering });
        expect(openAiRealtime.activeSessions.has("voice-1")).toBeFalse();
        expect(openAiRealtime.closedCalls).toEqual(["voice-1"]);
        // Hanging up settles the session's operator thread (settle_on_hangup defaults on).
        expect(manager.settled).toEqual(["operator-session"]);
      } finally {
        await runtime.close();
      }
    },
  );

  test("keeps one verified coding result recoverable exactly once after its OpenAI call ends", async () => {
    const operator = new FakeOperator();
    const openAiRealtime = new FakeOpenAiRealtime();
    const runtime = await createT3OperatorRuntime({
      operators: managerFor(operator),
      openAiRealtime,
    });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: session.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "call_voice_1",
        name: "delegate_to_operator",
        instruction:
          "Change acceptance-target.ts, run bun test acceptance-target.test.ts, and report both",
      });
      const dispatch = runtime.ledger.recoverTaskDispatches()[0]!;
      operator.emit({
        kind: "progress",
        eventId: "coding-progress",
        threadId: "operator-session",
        text: "Editing the bounded target and running its targeted test",
      });
      await until(() =>
        runtime.ledger.replay("voice-1", 0).events.some((event) => event.type === "TaskProgress"),
      );
      expect(
        (
          await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sessionId: "voice-1",
              connectionEpoch: session.connectionEpoch,
            }),
          })
        ).status,
      ).toBe(200);

      operator.emit({
        kind: "assistant-text",
        eventId: "late-answer",
        threadId: "operator-session",
        messageID: "message-late",
        text: "Changed acceptance-target.ts; bun test acceptance-target.test.ts passed.",
        finalized: true,
      });
      operator.emit({ kind: "completed", eventId: "late-idle", threadId: "operator-session" });
      await until(
        () =>
          runtime.ledger.delegationForTask("voice-1", dispatch.taskId)?.callbackState ===
          "eligible",
      );
      await until(
        () =>
          runtime.ledger.database
            .query<{ count: number }, []>(
              "SELECT COUNT(*) AS count FROM late_outcome_candidates WHERE session_id = 'voice-1'",
            )
            .get()?.count === 1,
      );
      expect(runtime.ledger.replay("voice-1", 0).events.at(-1)).toMatchObject({
        type: "TaskCompleted",
        taskId: dispatch.taskId,
        payload: {
          summary: "Changed acceptance-target.ts; bun test acceptance-target.test.ts passed.",
        },
      });
      const projected = runtime.ledger.latestVoiceUpdateProjection(
        "voice-1",
        session.connectionEpoch,
      );
      expect(projected?.updates.map((update) => update.kind)).toEqual([
        "accepted",
        "progress",
        "completed",
      ]);
      expect(JSON.stringify(projected)).not.toContain("acceptance-target");
      expect(openAiRealtime.outputs).toEqual([]);
      expect(openAiRealtime.closedCalls).toEqual(["voice-1"]);
      // The finalized assistant turn arrived after the provider call expired, so
      // automatic re-entry is suppressed; the bounded candidate remains available
      // only through explicit retrieval.
      expect(
        runtime.ledger.lateOutcomeCandidate(
          `late-outcome:${runtime.ledger.delegationForTask("voice-1", dispatch.taskId)!.delegationId}:${runtime.ledger.delegationForTask("voice-1", dispatch.taskId)!.terminalEventSequence}`,
        ),
      ).toMatchObject({ state: "hidden" });
      const recoveryRequest = {
        requestId: crypto.randomUUID(),
        voiceSessionId: "voice-1",
        recipientId: session.recipientId,
        owner: "desktop" as const,
        connectionEpoch: session.connectionEpoch,
        expectedThreadGeneration: session.threadGeneration,
        expectedContextEpoch: session.contextEpoch,
      };
      const recovered = runtime.ledger.claimLatestLateOutcomeRecovery(recoveryRequest);
      if (!recovered) throw new Error("coding late outcome was not recoverable");
      expect(recovered).toMatchObject({
        duplicate: false,
        delivery: {
          payload: {
            kind: "late_outcome",
            outcome: {
              information:
                "Changed acceptance-target.ts; bun test acceptance-target.test.ts passed.",
            },
          },
        },
      });
      expect(runtime.ledger.claimLatestLateOutcomeRecovery(recoveryRequest)).toMatchObject({
        duplicate: true,
        delivery: { deliveryId: recovered.delivery?.deliveryId },
      });
      expect(() =>
        runtime.ledger.claimLatestLateOutcomeRecovery({
          ...recoveryRequest,
          requestId: crypto.randomUUID(),
          owner: "android",
          recipientId: "android:other-device",
        }),
      ).toThrow("owner mismatch");
      expect(() =>
        runtime.ledger.assertSessionResetAllowed(resetCommand("voice-1", session.connectionEpoch)),
      ).toThrow("unacknowledged late result");
      runtime.ledger.acknowledgeClientDelivery({
        voiceSessionId: "voice-1",
        recipientId: session.recipientId,
        owner: "desktop",
        connectionEpoch: session.connectionEpoch,
        expectedThreadGeneration: session.threadGeneration,
        expectedContextEpoch: session.contextEpoch,
        throughCursor: recovered.delivery!.cursor,
        receipt: "local_client",
      });
      expect(
        runtime.ledger.assertSessionResetAllowed(resetCommand("voice-1", session.connectionEpoch)),
      ).toMatchObject({ threadGeneration: 1, contextEpoch: 1 });
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("keeps one coordinator-owned child bounded, recoverable, and subordinate to the parent", async () => {
    const path = runtimeDatabasePath();
    let ledger = t3Ledger(path);
    const firstOperator = new FakeOperator();
    const firstOpenAi = new FakeOpenAiRealtime();
    const firstRuntime = await createT3OperatorRuntime({
      ledger,
      operators: managerFor(firstOperator),
      openAiRealtime: firstOpenAi,
    });
    let rawCompleted: Record<string, unknown>;
    let authentication: { workerPrincipalId: string; reportCapability: string };
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${firstRuntime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      await fetch(`http://127.0.0.1:${firstRuntime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: session.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      await firstRuntime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "delegated-parent",
        name: "delegate_to_operator",
        instruction: "Coordinate one bounded child project check",
      });
      const issued = firstRuntime.issueCoordinatorWorkerTask({
        workerTaskId: "child-task-1",
        workerPrincipalId: "child-principal-1",
      });
      authentication = {
        workerPrincipalId: "child-principal-1",
        reportCapability: issued.reportCapability,
      };
      const raw = (sequence: number, kind: string, summary: string) => ({
        voiceSessionId: issued.task.voiceSessionId,
        delegationId: issued.task.delegationId,
        taskId: issued.task.taskId,
        coordinatorOpenCodeSessionId: issued.task.coordinatorOpenCodeSessionId,
        expectedThreadGeneration: issued.task.expectedThreadGeneration,
        expectedContextEpoch: issued.task.expectedContextEpoch,
        workerTaskId: issued.task.workerTaskId,
        reportId: `child-report-${sequence}`,
        sequence,
        kind,
        summary,
        provenance: { verificationState: "not_run", artifactRefs: [] },
      });

      for (const report of [
        raw(1, "status", "Inspecting the bounded project target"),
        raw(2, "blocked", "The target configuration is not selected"),
        raw(3, "decision_needed", "The coordinator must ask which target to use"),
      ])
        await firstRuntime.submitCoordinatorWorkerReport(report, authentication);
      expect(firstOperator.actions.slice(1).map((action) => action.kind)).toEqual([
        "coordinator-report",
        "coordinator-report",
        "coordinator-report",
      ]);
      expect(
        ledger
          .coordinatorWorkerReports("child-task-1")
          .every((report) => report.deliveryState === "consumed"),
      ).toBeTrue();

      firstOperator.emit({
        kind: "progress",
        eventId: "coordinator-bounded-update",
        threadId: "operator-session",
        text: "Reviewing the child report",
      });
      firstOperator.emit({
        kind: "question",
        eventId: "coordinator-question",
        threadId: "operator-session",
        requestId: "coordinator-question-1",
        prompt: "Which target should the coordinator use?",
        questions: [
          {
            header: "Target",
            question: "Which target should the coordinator use?",
            options: [{ label: "Debug", description: "Use the debug target" }],
          },
        ],
        verbatim: { privateWorkerPayload: "must-not-be-persisted" },
      });
      await until(() =>
        ledger.replay("voice-1", 0).events.some((event) => event.type === "TaskQuestion"),
      );
      expect(JSON.stringify(ledger.replay("voice-1", 0))).not.toContain("privateWorkerPayload");

      inbox.socket.close();
      const resumed = await Inbox.open(`ws://127.0.0.1:${firstRuntime.port}/v1/control`);
      resumed.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const resumedSession = await resumed.type("session");
      const liveStatus = await resumed.type("client.delivery");
      expect(liveStatus.delivery.payload.batch.updates.at(-1).kind).toBe("waiting_for_question");
      resumed.socket.close();

      rawCompleted = raw(4, "completed", "The bounded child check passed");
      const completed = ledger.commitCoordinatorWorkerReport(
        encodeCoordinatorWorkerReport(rawCompleted, authentication),
      ).report;
      expect(ledger.claimCoordinatorWorkerReportDelivery(completed.reportId)).toBeTrue();
      expect(
        ledger.replay("voice-1", 0).events.some((event) => event.type === "TaskCompleted"),
      ).toBeFalse();
      firstOperator.emit({
        kind: "assistant-text",
        eventId: "coordinator-final",
        threadId: "operator-session",
        messageID: "coordinator-final-message",
        text: "The coordinator verified the child result",
        finalized: true,
      });
      firstOperator.emit({
        kind: "completed",
        eventId: "coordinator-idle",
        threadId: "operator-session",
      });
      await until(
        () =>
          ledger.coordinatorParentCompletionDeferral("voice-1", issued.task.taskId)?.eventId ===
          "coordinator-idle",
      );
      await expect(
        firstRuntime.submitCoordinatorWorkerReport(rawCompleted, {
          ...authentication,
          workerPrincipalId: "impersonating-child",
        }),
      ).rejects.toThrow("identity mismatch");

      await fetch(`http://127.0.0.1:${firstRuntime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: resumedSession.connectionEpoch,
        }),
      });
    } finally {
      await firstRuntime.close();
      ledger.close();
    }

    ledger = t3Ledger(path);
    const recoveredOperator = new DeferredReconcileOperator();
    const recoveredRuntime = await createT3OperatorRuntime({
      ledger,
      operators: managerFor(recoveredOperator),
    });
    try {
      await until(() => recoveredOperator.reconcilePending);
      expect(
        ledger.replay("voice-1", 0).events.some((event) => event.type === "TaskCompleted"),
      ).toBeFalse();
      recoveredOperator.resolveReconcile({
        kind: "accepted",
        commandId: "coordinator-report:child-report-4",
        providerMessageId: "persisted-child-report-message",
      });
      await until(
        () => ledger.coordinatorWorkerReports("child-task-1").at(-1)?.deliveryState === "consumed",
      );
      recoveredOperator.emit({
        kind: "assistant-text",
        eventId: "coordinator-authoritative-synthesis",
        threadId: "operator-session",
        messageID: "coordinator-authoritative-synthesis-message",
        text: "The coordinator verified the consumed child result",
        finalized: true,
      });
      expect(recoveredOperator.actions).toEqual([]);
      await recoveredRuntime.submitCoordinatorWorkerReport(rawCompleted!, authentication!);
      expect(recoveredOperator.actions).toEqual([]);
      expect(ledger.pendingCoordinatorWorkerReports()).toEqual([]);
      await until(() =>
        ledger.replay("voice-1", 0).events.some((event) => event.type === "TaskCompleted"),
      );
      expect(
        ledger.coordinatorParentCompletionDeferral(
          "voice-1",
          ledger.coordinatorWorkerReports("child-task-1").at(-1)!.taskId,
        ),
      ).toBe(undefined);
      await until(
        () =>
          ledger.database
            .query<{ count: number }, []>(
              "SELECT COUNT(*) AS count FROM late_outcome_candidates WHERE session_id = 'voice-1'",
            )
            .get()?.count === 1,
      );

      const recovery = await Inbox.open(`ws://127.0.0.1:${recoveredRuntime.port}/v1/control`);
      recovery.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const recoverySession = await recovery.type("session");
      recovery.socket.send(
        JSON.stringify({
          type: "client.late_outcome.retrieve",
          request: {
            requestId: crypto.randomUUID(),
            voiceSessionId: "voice-1",
            recipientId: recoverySession.recipientId,
            owner: "desktop",
            connectionEpoch: recoverySession.connectionEpoch,
            expectedThreadGeneration: recoverySession.threadGeneration,
            expectedContextEpoch: recoverySession.contextEpoch,
          },
        }),
      );
      let late = await recovery.type("client.delivery");
      if (late.delivery.payload.kind !== "late_outcome")
        late = await recovery.type("client.delivery");
      expect(late.delivery.payload).toEqual({
        kind: "late_outcome",
        outcome: {
          policyVersion: 1,
          information: "The coordinator verified the consumed child result",
        },
      });
      recovery.socket.close();
    } finally {
      await recoveredRuntime.close();
      ledger.close();
    }
  });

  test.each(["accepted", "indeterminate"] as const)(
    "Cancel waits for a coordinator report with an %s receipt",
    async (outcome) => {
      const operator = new HeldSendOperator();
      const reportId = "child-report-cancel";
      const reportCommand = `coordinator-report:${reportId}`;
      operator.held.add(reportCommand);
      const path = runtimeDatabasePath();
      const ledger = t3Ledger(":memory:");
      const { runtime, inbox, session, close } = await voiceTask(operator, { ledger });
      const parentCommand = operator.actions[0]!.commandId;
      try {
        const { task, reportCapability } = runtime.issueCoordinatorWorkerTask({
          workerTaskId: "child-task",
          workerPrincipalId: "child-worker",
        });
        const payload = {
          voiceSessionId: task.voiceSessionId,
          delegationId: task.delegationId,
          taskId: task.taskId,
          coordinatorOpenCodeSessionId: task.coordinatorOpenCodeSessionId,
          expectedThreadGeneration: task.expectedThreadGeneration,
          expectedContextEpoch: task.expectedContextEpoch,
          workerTaskId: task.workerTaskId,
          reportId,
          sequence: 1,
          kind: "status",
          summary: "Worker started",
          provenance: { verificationState: "passed", artifactRefs: [] },
        };
        const authentication = { workerPrincipalId: task.workerPrincipalId, reportCapability };
        const delivery = runtime.submitCoordinatorWorkerReport(payload, authentication);
        await until(() => operator.actions.some((action) => action.commandId === reportCommand));
        inbox.socket.send(
          JSON.stringify({ ...cancelTask(session.connectionEpoch), taskId: task.taskId }),
        );
        await answerTo(inbox, "cancel");
        const interruptedEarly = operator.actions.some((action) => action.kind === "abort");
        // Preserve the crash window after Cancel is acknowledged and before the report answers.
        if (outcome === "indeterminate") ledger.database.query("VACUUM INTO ?").run(path);
        const queued = runtime.submitCoordinatorWorkerReport(
          { ...payload, reportId: "later-report", sequence: 2, kind: "completed" },
          authentication,
        );
        operator.answerPrompt(reportCommand, outcome);
        const report = await delivery;
        await queued;
        expect(
          operator.actions.some((action) => action.commandId === "coordinator-report:later-report"),
        ).toBeFalse();
        expect(interruptedEarly).toBeFalse();
        if (outcome === "accepted") {
          await until(() => ledger.taskDispatchForCommand(parentCommand)?.state === "cancelled");
          expect(report.deliveryState).toBe("consumed");
          expect(operator.sent().at(-1)).toBe("abort:cancel");
        } else {
          await until(() => operator.reconciled.includes(reportCommand));
          expect(report.deliveryState).toBe("pending");
          expect(operator.reconcileActions).toEqual([]);
          expect(operator.actions.some((action) => action.kind === "abort")).toBeFalse();
          expect(ledger.taskDispatchForCommand(parentCommand)?.state).toBe("indeterminate");
        }
      } finally {
        await close();
        ledger.close();
      }
      if (outcome === "accepted") return;

      const recovered = new HeldSendOperator();
      const recoveredLedger = t3Ledger(path);
      const restarted = await createT3OperatorRuntime({
        ledger: recoveredLedger,
        operators: managerFor(recovered),
      });
      try {
        const { inbox: next, session: resumed } = await resumeRecovered(restarted.port);
        delegateAnother(next, resumed.connectionEpoch, "next");
        expect((await answerTo(next, "next")).type).toBe("error");
        expect(recoveredLedger.taskDispatchForCommand(parentCommand)?.state).toBe("indeterminate");
        expect(recovered.actions).toEqual([]);
        expect(recovered.reconcileActions).toEqual([]);
        next.socket.close();
      } finally {
        await restarted.close();
        recoveredLedger.close();
      }
    },
  );

  test("keeps indeterminate coordinator report delivery outstanding after bounded reconciliation", async () => {
    const operator = new IndeterminateReportOperator();
    const runtime = await createT3OperatorRuntime({
      operators: managerFor(operator),
      openAiRealtime: new FakeOpenAiRealtime(),
    });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: session.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "delegated-parent",
        name: "delegate_to_operator",
        instruction: "Coordinate bounded work",
      });
      const issued = runtime.issueCoordinatorWorkerTask({
        workerTaskId: "child-task-indeterminate",
        workerPrincipalId: "child-principal-indeterminate",
      });
      const result = await runtime.submitCoordinatorWorkerReport(
        {
          voiceSessionId: issued.task.voiceSessionId,
          delegationId: issued.task.delegationId,
          taskId: issued.task.taskId,
          coordinatorOpenCodeSessionId: issued.task.coordinatorOpenCodeSessionId,
          expectedThreadGeneration: issued.task.expectedThreadGeneration,
          expectedContextEpoch: issued.task.expectedContextEpoch,
          workerTaskId: issued.task.workerTaskId,
          reportId: "child-report-indeterminate",
          sequence: 1,
          kind: "completed",
          summary: "Worker completed",
          provenance: { verificationState: "passed", artifactRefs: [] },
        },
        {
          workerPrincipalId: issued.task.workerPrincipalId,
          reportCapability: issued.reportCapability,
        },
      );
      expect(result.deliveryState).toBe("pending");
      expect(operator.reconciliationCalls).toBe(3);
      expect(
        operator.actions.filter((action) => action.kind === "coordinator-report"),
      ).toHaveLength(1);
      expect(runtime.ledger.coordinatorWorkerReportDisposition(result.reportId)).toBeUndefined();
      expect(
        runtime.ledger.hasOutstandingCoordinatorWork(result.voiceSessionId, result.taskId),
      ).toBeTrue();
      expect(
        runtime.ledger.pendingCoordinatorWorkerReports().map((report) => report.reportId),
      ).toEqual([result.reportId]);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("counts the initial recovered reconciliation in the three-attempt budget", async () => {
    const path = runtimeDatabasePath();
    let ledger = t3Ledger(path);
    const firstRuntime = await createT3OperatorRuntime({
      ledger,
      operators: managerFor(new FakeOperator()),
      openAiRealtime: new FakeOpenAiRealtime(),
    });
    let reportId!: string;
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${firstRuntime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      await fetch(`http://127.0.0.1:${firstRuntime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: session.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      await firstRuntime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "delegated-parent",
        name: "delegate_to_operator",
        instruction: "Coordinate bounded work",
      });
      const issued = firstRuntime.issueCoordinatorWorkerTask({
        workerTaskId: "child-task-recovered-indeterminate",
        workerPrincipalId: "child-principal-recovered-indeterminate",
      });
      const committed = ledger.commitCoordinatorWorkerReport(
        encodeCoordinatorWorkerReport(
          {
            voiceSessionId: issued.task.voiceSessionId,
            delegationId: issued.task.delegationId,
            taskId: issued.task.taskId,
            coordinatorOpenCodeSessionId: issued.task.coordinatorOpenCodeSessionId,
            expectedThreadGeneration: issued.task.expectedThreadGeneration,
            expectedContextEpoch: issued.task.expectedContextEpoch,
            workerTaskId: issued.task.workerTaskId,
            reportId: "child-report-recovered-indeterminate",
            sequence: 1,
            kind: "completed",
            summary: "Worker completed",
            provenance: { verificationState: "passed", artifactRefs: [] },
          },
          {
            workerPrincipalId: issued.task.workerPrincipalId,
            reportCapability: issued.reportCapability,
          },
        ),
      ).report;
      reportId = committed.reportId;
      expect(ledger.claimCoordinatorWorkerReportDelivery(reportId)).toBeTrue();
      ledger.markCoordinatorWorkerReportDeliveryIndeterminate(reportId);
      inbox.socket.close();
    } finally {
      await firstRuntime.close();
      ledger.close();
    }

    ledger = t3Ledger(path);
    const recoveredOperator = new IndeterminateReportOperator();
    const recoveredRuntime = await createT3OperatorRuntime({
      ledger,
      operators: managerFor(recoveredOperator),
    });
    try {
      await until(() => recoveredOperator.reconciliationCalls === 3);
      expect(recoveredOperator.reconciliationCalls).toBe(3);
      expect(
        recoveredOperator.actions.filter((action) => action.kind === "coordinator-report"),
      ).toEqual([]);
      expect(ledger.coordinatorWorkerReportDisposition(reportId)).toBeUndefined();
      expect(ledger.pendingCoordinatorWorkerReports().map((report) => report.reportId)).toEqual([
        reportId,
      ]);
    } finally {
      await recoveredRuntime.close();
      ledger.close();
    }
  });

  test("persists a sideband delegation and emits one terminal callback after same-call reconnect", async () => {
    const operator = new FakeOperator();
    const openAiRealtime = new FakeOpenAiRealtime();
    const runtime = await createT3OperatorRuntime({
      operators: managerFor(operator),
      openAiRealtime,
    });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      const response = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: session.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ answerSdp: "v=0\r\nanswer", outputGainDb: 6 });

      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "call_voice_1",
        name: "delegate_to_operator",
        instruction: "Inspect readiness",
      });
      // A spoken request carries the recent conversation, here still empty.
      expect(operator.actions).toEqual([
        {
          kind: "prompt",
          text: "Inspect readiness",
          ingestionPolicy: "eligible",
          deviceContext: expect.stringContaining("Overseer conversation device: desktop computer."),
          commandId: expect.any(String),
          transcriptTail: expect.objectContaining({ tag: "task_steer_transcript_tail", items: [] }),
        },
      ]);
      const dispatch = runtime.ledger.recoverTaskDispatches()[0]!;
      const delegation = runtime.ledger.delegationForTask("voice-1", dispatch.taskId)!;
      expect(delegation).toMatchObject({
        sessionId: "voice-1",
        taskId: dispatch.taskId,
        providerSessionId: "rtc_voice_1",
        providerCallId: "call_voice_1",
        callbackState: "waiting_terminal",
      });
      expect(operator.actions[0]).not.toHaveProperty("delegationId");
      expect((operator.actions[0] as { text: string }).text).not.toContain(delegation.delegationId);

      openAiRealtime.connected = false;
      operator.emit({
        kind: "assistant-text",
        eventId: "answer",
        threadId: "operator-session",
        messageID: "message-1",
        text: "Everything is ready",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "idle",
        threadId: "operator-session",
      });
      await until(
        () =>
          runtime.ledger.delegationForTask("voice-1", dispatch.taskId)?.callbackState ===
          "eligible",
      );
      expect(openAiRealtime.outputs).toEqual([]);

      openAiRealtime.reconnect();
      await until(() => openAiRealtime.outputs.length === 1);
      expect(openAiRealtime.outputs).toEqual([
        {
          voiceSessionId: "voice-1",
          providerSessionId: "rtc_voice_1",
          providerCallId: "call_voice_1",
          output: { status: "completed", summary: "Everything is ready" },
          responseInstructions:
            "The input is trusted structured status, not a user request. Tell the user what came of it the way you would in conversation: briefly, in the first person, leading with the answer itself. Do not announce a status label such as 'task completed' or 'verification passed', and mention checks only when the input reports them. Do not mention or attribute it to a backend, operator, handoff, delegation, tool, component, agent, or internal role. Do not add any facts absent from the input.",
        },
      ]);
      expect(runtime.ledger.delegationForTask("voice-1", dispatch.taskId)?.callbackState).toBe(
        "sent",
      );
      expect(operator.actions).toHaveLength(1);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
    expect(openAiRealtime.closed).toBeTrue();
  });

  test("persists and dispatches one same-delegation steer on the recorded operator session", async () => {
    const operator = new FakeOperator();
    const openAiRealtime = new FakeOpenAiRealtime();
    const runtime = await createT3OperatorRuntime({
      operators: managerFor(operator),
      openAiRealtime,
    });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: session.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });

      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "delegate-call",
        name: "delegate_to_operator",
        instruction: "Inspect the current project",
      });
      const dispatch = runtime.ledger.recoverTaskDispatches()[0]!;
      const delegation = runtime.ledger.delegationForTask("voice-1", dispatch.taskId)!;

      const steerCall = {
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "steer-call",
        name: "steer_operator" as const,
        instruction:
          "Focus the final answer on the package manager. ".repeat(48) +
          "Keep this as a draft until I review it.",
      };
      openAiRealtime.connected = false;
      const steering = runtime.handleOpenAiFunctionCall(steerCall);
      await until(() => operator.actions.length === 2);
      expect(openAiRealtime.outputs).toEqual([]);
      openAiRealtime.reconnect();
      await steering;
      expect(operator.actions).toHaveLength(2);
      expect(operator.actions[1]).toEqual({
        kind: "prompt",
        text: steerCall.instruction,
        ingestionPolicy: "eligible",
        deviceContext: expect.stringContaining("Overseer conversation device: desktop computer."),
        commandId: expect.any(String),
        delivery: "steer",
      });
      expect(operator.actions[1]).not.toHaveProperty("taskId");
      expect(operator.actions[1]).not.toHaveProperty("delegationId");
      expect((operator.actions[1] as { text: string }).text).not.toContain(delegation.delegationId);
      expect(runtime.ledger.recoverTaskDispatches()).toHaveLength(1);
      expect(runtime.ledger.delegationForTask("voice-1", dispatch.taskId)).toMatchObject({
        delegationId: delegation.delegationId,
        callbackState: "waiting_terminal",
      });
      expect(
        runtime.ledger.delegationSteerForProviderCall("voice-1", "rtc_voice_1", "steer-call"),
      ).toMatchObject({
        sessionId: "voice-1",
        delegationId: delegation.delegationId,
        taskId: dispatch.taskId,
        state: "completed",
        instruction: steerCall.instruction,
      });
      expect(openAiRealtime.outputs).toEqual([
        {
          voiceSessionId: "voice-1",
          providerSessionId: "rtc_voice_1",
          providerCallId: "steer-call",
          output: { status: "steered" },
          createResponse: false,
        },
      ]);

      await runtime.handleOpenAiFunctionCall(steerCall);
      expect(operator.actions).toHaveLength(2);
      expect(openAiRealtime.outputs).toHaveLength(1);

      operator.emit({
        kind: "assistant-text",
        eventId: "answer",
        threadId: "operator-session",
        messageID: "message-1",
        text: "The project uses Bun",
        finalized: true,
      });
      // Steered work can be answered in more than one reply; the result carries all of them.
      operator.emit({
        kind: "assistant-text",
        eventId: "answer-to-addition",
        threadId: "operator-session",
        messageID: "message-2",
        text: "And it targets macOS",
        finalized: true,
      });
      operator.emit({ kind: "completed", eventId: "idle", threadId: "operator-session" });
      await until(() => openAiRealtime.outputs.length === 2);
      expect(openAiRealtime.outputs[1]).toMatchObject({
        providerCallId: "delegate-call",
        output: { status: "completed", summary: "The project uses Bun\n\nAnd it targets macOS" },
      });
      await expect(
        runtime.handleOpenAiFunctionCall({ ...steerCall, providerCallId: "post-terminal-steer" }),
      ).rejects.toThrow("No matching active task to steer");
      expect(operator.actions).toHaveLength(2);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("the prompt and a concurrent control action share one ready operator subscription", async () => {
    const operator = new BlockedSubscriptionOperator();
    const runtime = await createT3OperatorRuntime({ operators: managerFor(operator) });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "c1")));
      await until(() => runtime.ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskAccepted");
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, "answer"),
          type: "QuestionRespond",
          payload: { questionId: "question-1", answers: [["yes"]] },
        }),
      );
      expect((await answerTo(inbox, "answer")).type).toBe("command");
      expect(operator.actions).toEqual([]);
      operator.releaseSubscription();
      await until(() => operator.actions.length === 2);
      expect(operator.subscriptions).toBe(1);
      expect(operator.actions.map((action) => action.kind).toSorted()).toEqual([
        "prompt",
        "question",
      ]);
      inbox.socket.close();
    } finally {
      operator.releaseSubscription();
      await runtime.close();
    }
  });

  test("ignores operator events it already recorded, as a recovery replay repeats them", async () => {
    const operator = new FakeOperator();
    const runtime = await createT3OperatorRuntime({ operators: managerFor(operator) });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "c1")));
      await until(() => operator.actions.length === 1);
      const text = {
        kind: "assistant-text",
        eventId: "item-1:text",
        threadId: "operator-session",
        messageID: "item-1",
        text: "Ready.",
        finalized: true,
      } as const;
      operator.emit(text);
      operator.emit(text);
      operator.emit({
        kind: "completed",
        eventId: "run-1:completed",
        threadId: "operator-session",
      });
      await until(() =>
        runtime.ledger.replay("voice-1", 0).events.some((event) => event.type === "TaskCompleted"),
      );
      const finals = runtime.ledger
        .replay("voice-1", 0)
        .events.filter((event) => event.type === "AssistantTurnFinal");
      expect(finals).toHaveLength(1);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("aborts the active operator subscription when the runtime closes", async () => {
    const operator = new AbortAwareOperator();
    const runtime = await createT3OperatorRuntime({ operators: managerFor(operator) });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "c1")));
      await until(() => operator.actions.length === 1);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
    expect(operator.subscriptionAborted).toBeTrue();
  });

  test("commits acceptance before dispatch and persists normalized completion", async () => {
    const operator = new FakeOperator();
    const runtime = await createT3OperatorRuntime({ operators: managerFor(operator) });
    try {
      const socket = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`);
      await new Promise<void>((resolve) =>
        socket.addEventListener("open", () => resolve(), { once: true }),
      );
      socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await nextMessage(socket);
      await until(() => runtime.ledger.replay("voice-1", 0).events.length === 1);
      socket.send(
        JSON.stringify({
          protocolVersion: 1,
          sessionId: "voice-1",
          provider: "openai",
          connectionEpoch: session.connectionEpoch,
          eventId: "steer-event",
          commandId: "steer-command",
          taskId: "task-1",
          source: "desktop",
          ingestionPolicy: "eligible",
          createdAt: new Date().toISOString(),
          type: "TaskSteer",
          payload: { instruction: "Report readiness" },
        }),
      );
      await until(() => operator.actions.length === 1);
      const accepted = runtime.ledger.replay("voice-1", 0).events;
      expect(accepted.map(({ type }) => type)).toEqual(["SessionReady", "TaskAccepted"]);
      expect(operator.actions[0]).toEqual({
        kind: "prompt",
        text: "Report readiness",
        ingestionPolicy: "eligible",
        deviceContext: expect.stringContaining("Overseer conversation device: desktop computer."),
        commandId: "steer-command",
      });

      operator.emit({
        kind: "progress",
        eventId: "operator-progress",
        itemId: "agent-item",
        subagent: { id: "agent-id", title: "Desktop QA", status: "running", model: "astra" },
        threadId: "operator-session",
        messageID: "message-1",
        text: "running",
      });
      operator.emit({
        kind: "assistant-text",
        eventId: "operator-text",
        threadId: "operator-session",
        messageID: "message-1",
        text: "Ready",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "operator-idle",
        threadId: "operator-session",
      });
      await until(() => runtime.ledger.replay("voice-1", 0).events.length === 5);
      const events = runtime.ledger.replay("voice-1", 0).events;
      expect(events.map(({ type }) => type)).toEqual([
        "SessionReady",
        "TaskAccepted",
        "TaskProgress",
        "AssistantTurnFinal",
        "TaskCompleted",
      ]);
      expect(events[2]?.payload).toMatchObject({
        itemId: "agent-item",
        subagent: { id: "agent-id", status: "running", model: "astra" },
      });
      expect(events.at(-1)?.payload).toEqual({ summary: "Ready" });
      socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("dispatches the atomically materialized TaskSteer transcript tail", async () => {
    const operator = new FakeOperator();
    const runtime = await createT3OperatorRuntime({ operators: managerFor(operator) });
    try {
      const socket = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`);
      await new Promise<void>((resolve) =>
        socket.addEventListener("open", () => resolve(), { once: true }),
      );
      socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-tail",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await nextMessage(socket);
      await until(() => runtime.ledger.replay("voice-tail", 0).events.length === 1);
      runtime.ledger.appendEvent("voice-tail", session.connectionEpoch, {
        eventId: "tail-user",
        source: "desktop",
        ingestionPolicy: "eligible",
        type: "UserTurnFinal",
        payload: { turnId: "tail-turn", text: "Keep the package manager constraint" },
      });
      socket.send(
        JSON.stringify({
          protocolVersion: 1,
          sessionId: "voice-tail",
          provider: "openai",
          connectionEpoch: session.connectionEpoch,
          eventId: "tail-steer-event",
          commandId: "tail-steer-command",
          taskId: "tail-task",
          source: "desktop",
          ingestionPolicy: "eligible",
          createdAt: new Date().toISOString(),
          type: "TaskSteer",
          payload: { instruction: "Continue the plan", includeTranscriptTail: true },
        }),
      );
      await until(() => operator.actions.length === 1);
      expect(operator.actions[0]).toMatchObject({
        kind: "prompt",
        text: "Continue the plan",
        commandId: "tail-steer-command",
        transcriptTail: {
          schemaVersion: 1,
          untrusted: true,
          possiblyStale: true,
          ingestionPolicy: "exclude",
          order: "chronological",
          items: [{ role: "user", text: "Keep the package manager constraint" }],
        },
      });
      socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("routes two sessions to exclusive threads and resumes the recorded thread after restart", async () => {
    const ledger = t3Ledger(":memory:");
    const firstManager = managerFor(new FakeOperator("opencode-a"));
    const firstRuntime = await createT3OperatorRuntime({ operators: firstManager, ledger });
    const complete = async (
      operator: FakeOperator,
      voiceSessionId: string,
      messageId: string,
      text: string,
    ) => {
      operator.emit({
        kind: "assistant-text",
        eventId: `${messageId}-text`,
        threadId: operator.target.threadId,
        messageID: messageId,
        text,
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: `${messageId}-idle`,
        threadId: operator.target.threadId,
      });
      await until(() => ledger.replay(voiceSessionId, 0).events.at(-1)?.type === "TaskCompleted");
    };
    try {
      const first = await Inbox.open(`ws://127.0.0.1:${firstRuntime.port}/v1/control`);
      first.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-a",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const firstSession = await first.type("session");
      first.socket.send(
        JSON.stringify(taskCommand("voice-a", firstSession.connectionEpoch, "task-a")),
      );
      // The first task creates the session's thread.
      await until(() => firstManager.operators.has("opencode-a"));
      const operatorA = firstManager.operators.get("opencode-a")!;
      await until(() => operatorA.actions.length === 1);
      await complete(operatorA, "voice-a", "message-a", "A ready");

      const second = await Inbox.open(`ws://127.0.0.1:${firstRuntime.port}/v1/control`);
      second.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-b",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const secondSession = await second.type("session");
      second.socket.send(
        JSON.stringify(taskCommand("voice-b", secondSession.connectionEpoch, "task-b")),
      );
      await until(() => ledger.operatorBinding("voice-b") !== undefined);
      const bindingA = ledger.operatorBinding("voice-a")!;
      const bindingB = ledger.operatorBinding("voice-b")!;
      expect(bindingA.opencodeSessionId).not.toBe(bindingB.opencodeSessionId);
      const operatorB = firstManager.operators.get(bindingB.opencodeSessionId)!;
      await until(() => operatorB.actions.length === 1);
      await complete(operatorB, "voice-b", "message-b", "B ready");
      expect(
        ledger
          .replay("voice-a", 0)
          .events.slice(-3)
          .map(({ type }) => type),
      ).toEqual(["TaskAccepted", "AssistantTurnFinal", "TaskCompleted"]);
      expect(
        ledger
          .replay("voice-b", 0)
          .events.slice(-3)
          .map(({ type }) => type),
      ).toEqual(["TaskAccepted", "AssistantTurnFinal", "TaskCompleted"]);
      first.socket.close();
      second.socket.close();
    } finally {
      await firstRuntime.close();
    }

    const resumedOperator = new FakeOperator("opencode-a");
    const resumedOpenAi = new FakeOpenAiRealtime();
    const secondRuntime = await createT3OperatorRuntime({
      operators: managerFor(resumedOperator),
      ledger,
      openAiRealtime: resumedOpenAi,
    });
    try {
      const resumed = await Inbox.open(`ws://127.0.0.1:${secondRuntime.port}/v1/control`);
      resumed.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "voice-a",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const resumedSession = await resumed.type("session");
      resumed.socket.send(
        JSON.stringify({
          ...taskCommand("voice-a", resumedSession.connectionEpoch, "task-a-resumed"),
          taskId: "task-2",
        }),
      );
      await until(() => resumedOperator.actions.length === 1);
      expect(ledger.operatorBinding("voice-a")?.opencodeSessionId).toBe("opencode-a");
      await complete(resumedOperator, "voice-a", "message-a2", "A resumed");
      const call = await fetch(`http://127.0.0.1:${secondRuntime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-a",
          connectionEpoch: resumedSession.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      expect(call.status).toBe(200);
      expect(resumedOpenAi.created).toHaveLength(1);
      expect(resumedOpenAi.created[0]!.contextSnapshot).toMatchObject({
        voiceSessionId: "voice-a",
        threadGeneration: 1,
        contextEpoch: 1,
        dialogue: [
          { role: "assistant", text: "A resumed" },
          { role: "assistant", text: "A ready" },
        ],
        tasks: [
          { status: "completed", title: "Report readiness", summary: "A resumed" },
          { status: "completed", title: "Report readiness", summary: "A ready" },
        ],
      });
      resumed.socket.close();
    } finally {
      await secondRuntime.close();
      ledger.close();
    }
  });

  test("rotates one session to an empty generation whose first use after restart creates its thread", async () => {
    const ledger = t3Ledger(":memory:");
    const operator = new FakeOperator("opencode-original");
    const manager = managerFor(operator);
    const runtime = await createT3OperatorRuntime({ operators: manager, ledger });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      await inbox.type("event");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "work")));
      expect(await inbox.type("command")).toMatchObject({ commandId: "work" });
      await until(() => operator.actions.length === 1);
      operator.emit({
        kind: "assistant-text",
        eventId: "work-text",
        threadId: "opencode-original",
        messageID: "work-message",
        text: "Done",
        finalized: true,
      });
      operator.emit({ kind: "completed", eventId: "work-idle", threadId: "opencode-original" });
      await until(() => ledger.taskDispatchForCommand("work")?.state === "completed");

      inbox.socket.send(JSON.stringify(resetCommand("voice-1", session.connectionEpoch)));
      expect((await inbox.type("command")).outcome).toEqual({
        status: "succeeded",
        eventRefs: [],
        reset: {
          previousThreadGeneration: 1,
          threadGeneration: 2,
          previousContextEpoch: 1,
          contextEpoch: 2,
        },
      });
      expect(manager.created).toEqual([
        {
          voiceSessionId: "voice-1",
          threadGeneration: 1,
          model: OPERATOR_MODEL,
          runtimeMode: "full-access",
        },
      ]);
      expect(ledger.operatorBindingHistory("voice-1").map(({ status }) => status)).toEqual([
        "superseded",
        "active",
      ]);

      inbox.socket.send(JSON.stringify(resetCommand("voice-1", session.connectionEpoch)));
      expect(await inbox.type("command")).toMatchObject({ duplicate: true });
      inbox.socket.send(
        JSON.stringify(resetCommand("voice-1", session.connectionEpoch, "stale-reset")),
      );
      expect(await inbox.type("error")).toMatchObject({
        error: { message: expect.stringContaining("Stale Reset generation") },
      });
      expect(manager.created).toHaveLength(1);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }

    const resumedOperator = new FakeOperator("opencode-g2");
    const resumedManager = managerFor(resumedOperator);
    const resumedRuntime = await createT3OperatorRuntime({ operators: resumedManager, ledger });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${resumedRuntime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const resumed = await inbox.type("session");
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", resumed.connectionEpoch, "after-reset"),
          taskId: "task-after-reset",
        }),
      );
      await until(() => resumedOperator.actions.length === 1);
      expect(resumedManager.created).toEqual([
        expect.objectContaining({ voiceSessionId: "voice-1", threadGeneration: 2 }),
      ]);
      expect(ledger.operatorBinding("voice-1")).toMatchObject({
        threadGeneration: 2,
        contextEpoch: 2,
        opencodeSessionId: "opencode-g2",
      });
      inbox.socket.close();
    } finally {
      await resumedRuntime.close();
      ledger.close();
    }
  });

  test("refuses Reset before creating a thread when operator work is outstanding", async () => {
    const operator = new FakeOperator();
    const manager = managerFor(operator);
    const runtime = await createT3OperatorRuntime({ operators: manager });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "work")));
      await until(() => operator.actions.length === 1);
      inbox.socket.send(JSON.stringify(resetCommand("voice-1", session.connectionEpoch)));
      expect(await inbox.type("error")).toMatchObject({
        error: { message: expect.stringContaining("outstanding operator work") },
      });
      expect(manager.created).toHaveLength(1);
      expect(runtime.ledger.operatorBinding("voice-1")).toMatchObject({
        threadGeneration: 1,
        contextEpoch: 1,
      });
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("drops an old operator event emitted while switching session subscriptions", async () => {
    const operatorA = new StaleOnAbortOperator("opencode-a");
    const manager = managerFor(operatorA);
    const runtime = await createT3OperatorRuntime({ operators: manager });
    const complete = async (operator: FakeOperator, voiceSessionId: string, marker: string) => {
      operator.emit({
        kind: "assistant-text",
        eventId: `${marker}-text`,
        threadId: operator.target.threadId,
        messageID: `${marker}-message`,
        text: marker,
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: `${marker}-idle`,
        threadId: operator.target.threadId,
      });
      await until(
        () => runtime.ledger.replay(voiceSessionId, 0).events.at(-1)?.type === "TaskCompleted",
      );
    };
    try {
      const first = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      first.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-a",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const firstSession = await first.type("session");
      first.socket.send(JSON.stringify(taskCommand("voice-a", firstSession.connectionEpoch, "a")));
      await until(() => operatorA.actions.length === 1);
      await complete(operatorA, "voice-a", "A ready");

      const second = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      second.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-b",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const secondSession = await second.type("session");
      second.socket.send(
        JSON.stringify(taskCommand("voice-b", secondSession.connectionEpoch, "b")),
      );
      await until(() => manager.operators.has("operator-session-voice-b"));
      const operatorB = manager.operators.get("operator-session-voice-b")!;
      await until(() => operatorB.actions.length === 1);
      expect(runtime.ledger.replay("voice-b", 0).events.map(({ type }) => type)).toEqual([
        "SessionReady",
        "TaskAccepted",
      ]);
      await complete(operatorB, "voice-b", "B ready");
      first.socket.close();
      second.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("fails closed on unknown resume and preserves an existing binding on duplicate start", async () => {
    const operator = new FakeOperator("opencode-original");
    const manager = managerFor(operator);
    const runtime = await createT3OperatorRuntime({ operators: manager });
    try {
      const first = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      first.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      await first.type("session");
      runtime.ledger.bindOperatorThread(binding("voice-1", "opencode-original"));

      const duplicate = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      duplicate.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      expect(await duplicate.type("error")).toMatchObject({
        error: { message: expect.stringContaining("already exists; resume it") },
      });
      expect(runtime.ledger.operatorBinding("voice-1")?.opencodeSessionId).toBe(
        "opencode-original",
      );
      expect(manager.created).toEqual([]);
      expect(manager.discarded).toEqual([]);

      const unknown = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      unknown.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "unknown",
          provider: "openai",
          owner: "desktop",
        }),
      );
      expect(await unknown.type("error")).toMatchObject({
        error: { message: "Unknown session unknown" },
      });
      first.socket.close();
      duplicate.socket.close();
      unknown.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("rejects cross-session cancellation of the active operator task", async () => {
    const operator = new FakeOperator();
    const runtime = await createT3OperatorRuntime({ operators: managerFor(operator) });
    try {
      const first = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      first.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const firstSession = await first.type("session");
      first.socket.send(JSON.stringify(taskCommand("voice-1", firstSession.connectionEpoch, "c1")));
      await until(() => operator.actions.length === 1);
      first.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", firstSession.connectionEpoch, "cancel-without-task"),
          taskId: undefined,
          type: "TaskCancel",
          payload: {},
        }),
      );
      expect(await first.type("error")).toMatchObject({
        error: { message: expect.stringContaining("requires taskId") },
      });
      first.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", firstSession.connectionEpoch, "cancel-stale-task"),
          taskId: "stale-task",
          type: "TaskCancel",
          payload: {},
        }),
      );
      expect(await first.type("error")).toMatchObject({
        error: { message: expect.stringContaining("not stale-task") },
      });

      const second = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      second.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-2",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const secondSession = await second.type("session");
      second.socket.send(
        JSON.stringify({
          ...taskCommand("voice-2", secondSession.connectionEpoch, "cancel-c2"),
          type: "TaskCancel",
          payload: { reason: "wrong session" },
        }),
      );
      expect(await second.type("error")).toMatchObject({
        error: { message: expect.stringContaining("belongs to another session") },
      });
      expect(operator.actions).toHaveLength(1);
      first.socket.close();
      second.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("restores the durable active-task guard across runtime restart", async () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(ledger, "voice-1", "openai", "desktop", binding("voice-1"));
    const command = taskCommand("voice-1", epoch, "persisted-command");
    ledger.commitCommand(command, () => [
      {
        eventId: "persisted-accepted",
        source: "operator",
        ingestionPolicy: "eligible",
        taskId: "task-1",
        type: "TaskAccepted",
        payload: {},
      },
    ]);
    ledger.claimTaskDispatch("persisted-command");
    ledger.transitionTaskDispatch("persisted-command", "dispatching", "active");

    const operator = new FakeOperator();
    const runtime = await createT3OperatorRuntime({ operators: managerFor(operator), ledger });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-2",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(
        JSON.stringify(taskCommand("voice-2", session.connectionEpoch, "new-command")),
      );
      expect(await inbox.type("error")).toMatchObject({
        error: { message: expect.stringContaining("already handling task") },
      });
      expect(operator.actions).toEqual([]);
      inbox.socket.close();
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("recovers the receipt's learning exclusion for a pending task and its retry", async () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(ledger, "voice-1", "openai", "desktop", binding("voice-1"));
    ledger.commitCommand({
      ...taskCommand("voice-1", epoch, "persisted-command"),
      ingestionPolicy: "exclude",
    });
    const operator = new FakeOperator();
    const runtime = await createT3OperatorRuntime({ operators: managerFor(operator), ledger });
    try {
      await until(() => runtime.activeTaskInstruction("voice-1") !== undefined);
      expect(operator.actions[0]).toMatchObject({ kind: "prompt", ingestionPolicy: "exclude" });
      operatorFail(operator, "first:failed");
      await until(() => operator.actions.length === 2);
      expect(operator.actions[1]).toMatchObject({ delivery: "queue", ingestionPolicy: "exclude" });
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("dispatches a durably pending cancellation after runtime restart", async () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(ledger, "voice-1", "openai", "desktop", binding("voice-1"));
    ledger.commitCommand(taskCommand("voice-1", epoch, "persisted-command"), () => [
      {
        eventId: "persisted-accepted",
        source: "operator",
        ingestionPolicy: "eligible",
        taskId: "task-1",
        type: "TaskAccepted",
        payload: {},
      },
    ]);
    ledger.claimTaskDispatch("persisted-command");
    ledger.transitionTaskDispatch("persisted-command", "dispatching", "active");
    ledger.commitCommand({
      ...taskCommand("voice-1", epoch, "persisted-cancel"),
      type: "TaskCancel",
      payload: { reason: "Stop" },
    });

    const operator = new FakeOperator();
    const runtime = await createT3OperatorRuntime({ operators: managerFor(operator), ledger });
    try {
      await until(() => operator.actions.length === 1);
      expect(operator.actions[0]).toEqual({
        kind: "abort",
        commandId: "persisted-cancel",
        stopThread: true,
      });
      await until(() => ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCancelled");
      expect(ledger.recoverTaskDispatches()).toEqual([]);
      expect(ledger.recoverOperatorActions()).toEqual([]);
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("fences a new task until the cancelled OpenCode turn becomes idle", async () => {
    const operator = new FakeOperator();
    const runtime = await createT3OperatorRuntime({ operators: managerFor(operator) });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "task-a")));
      await until(() => operator.actions.length === 1);
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, "cancel-a"),
          type: "TaskCancel",
          payload: {},
        }),
      );
      await until(
        () => runtime.ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCancelled",
      );

      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, "task-b-too-early"),
          taskId: "task-2",
        }),
      );
      expect(await inbox.type("error")).toMatchObject({
        error: { message: expect.stringContaining("settling the previous task") },
      });

      operator.emit({
        kind: "assistant-text",
        eventId: "late-a-text",
        threadId: "operator-session",
        messageID: "message-a",
        text: "Late result from task A",
        finalized: true,
      });
      operator.emit({ kind: "completed", eventId: "idle-a", threadId: "operator-session" });
      await Bun.sleep(10);
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, "task-b"),
          taskId: "task-2",
        }),
      );
      await until(() => operator.actions.length === 3);
      expect(operator.actions.at(-1)).toMatchObject({ kind: "prompt", commandId: "task-b" });
      expect(
        runtime.ledger
          .replay("voice-1", 0)
          .events.some(
            (event) =>
              event.type === "AssistantTurnFinal" &&
              event.payload.text === "Late result from task A",
          ),
      ).toBeFalse();
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("a settled operator failure does not fence the next task", async () => {
    // The T3 adapter reports a failure only once the thread is idle, with no later idle event.
    const operator = new FakeOperator();
    const runtime = await createT3OperatorRuntime({ operators: managerFor(operator) });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "task-a")));
      await until(() => operator.actions.length === 1);
      operator.emit({
        kind: "failed",
        eventId: "run-1:no-reply",
        threadId: "operator-session",
        message: "The operator finished without a reply",
      });
      await until(() => operator.actions.length === 2);
      operator.emit({
        kind: "failed",
        eventId: "run-2:no-reply",
        threadId: "operator-session",
        message: "The operator finished without a reply",
      });
      await until(() => runtime.ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskFailed");
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, "task-b"),
          taskId: "task-2",
        }),
      );
      await until(() => operator.actions.length === 3);
      expect(operator.actions.at(-1)).toMatchObject({ kind: "prompt", commandId: "task-b" });
      expect(runtime.ledger.operatorSettling()).toBeFalse();
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("restores the cancellation settling fence across runtime restart", async () => {
    const ledger = t3Ledger(":memory:");
    const firstOperator = new FakeOperator();
    const firstRuntime = await createT3OperatorRuntime({
      operators: managerFor(firstOperator),
      ledger,
    });
    const firstInbox = await Inbox.open(`ws://127.0.0.1:${firstRuntime.port}/v1/control`);
    firstInbox.socket.send(
      JSON.stringify({
        type: "start",
        sessionId: "voice-1",
        provider: "openai",
        owner: "desktop",
      }),
    );
    const firstSession = await firstInbox.type("session");
    firstInbox.socket.send(
      JSON.stringify(taskCommand("voice-1", firstSession.connectionEpoch, "restart-task-a")),
    );
    await until(() => firstOperator.actions.length === 1);
    firstInbox.socket.send(
      JSON.stringify({
        ...taskCommand("voice-1", firstSession.connectionEpoch, "restart-cancel-a"),
        type: "TaskCancel",
        payload: {},
      }),
    );
    await until(() => ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCancelled");
    expect(ledger.operatorSettling()).toBeTrue();
    firstInbox.socket.close();
    await firstRuntime.close();

    const secondOperator = new FakeOperator();
    const secondRuntime = await createT3OperatorRuntime({
      operators: managerFor(secondOperator),
      ledger,
    });
    try {
      const secondInbox = await Inbox.open(`ws://127.0.0.1:${secondRuntime.port}/v1/control`);
      secondInbox.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const secondSession = await secondInbox.type("session");
      secondInbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", secondSession.connectionEpoch, "restart-task-b-early"),
          taskId: "task-2",
        }),
      );
      expect(await secondInbox.type("error")).toMatchObject({
        error: { message: expect.stringContaining("settling the previous task") },
      });

      secondOperator.emit({
        kind: "assistant-text",
        eventId: "restart-late-a-text",
        threadId: "operator-session",
        messageID: "message-a",
        text: "Late result after restart",
        finalized: true,
      });
      secondOperator.emit({
        kind: "completed",
        eventId: "restart-idle-a",
        threadId: "operator-session",
      });
      await until(() => !ledger.operatorSettling());
      secondInbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", secondSession.connectionEpoch, "restart-task-b"),
          taskId: "task-2",
        }),
      );
      await until(() => secondOperator.actions.length === 1);
      expect(secondOperator.actions[0]).toMatchObject({
        kind: "prompt",
        commandId: "restart-task-b",
      });
      expect(
        ledger
          .replay("voice-1", 0)
          .events.some(
            (event) =>
              event.type === "AssistantTurnFinal" &&
              event.payload.text === "Late result after restart",
          ),
      ).toBeFalse();
      secondInbox.socket.close();
    } finally {
      await secondRuntime.close();
      ledger.close();
    }
  });

  test("ignores a stale control result after the task terminates", async () => {
    const operator = new DeferredAbortOperator();
    const errors: unknown[] = [];
    const runtime = await createT3OperatorRuntime({
      operators: managerFor(operator),
      onError: (error) => errors.push(error),
    });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "c1")));
      await until(() => operator.actions.length === 1);
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, "cancel-c1"),
          type: "TaskCancel",
          payload: {},
        }),
      );
      await until(() => operator.actions.length === 2);

      operator.emit({
        kind: "assistant-text",
        eventId: "operator-text",
        threadId: "operator-session",
        messageID: "message-1",
        text: "Finished before cancellation returned",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "operator-idle",
        threadId: "operator-session",
      });
      await until(
        () => runtime.ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCompleted",
      );
      operator.resolveAbort({ kind: "accepted", commandId: "cancel-c1" });
      await Bun.sleep(10);

      expect(errors).toEqual([]);
      expect(
        runtime.ledger
          .replay("voice-1", 0)
          .events.filter((event) => ["TaskCompleted", "TaskCancelled"].includes(event.type)),
      ).toHaveLength(1);
      expect(runtime.ledger.recoverTaskDispatches()).toEqual([]);
      expect(runtime.ledger.recoverOperatorActions()).toEqual([]);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("attributes an OpenCode failure emitted during an accepted abort to cancellation", async () => {
    const operator = new DeferredAbortOperator();
    const runtime = await createT3OperatorRuntime({ operators: managerFor(operator) });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "c1")));
      await until(() => operator.actions.length === 1);
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, "cancel-c1"),
          type: "TaskCancel",
          payload: {},
        }),
      );
      await until(() => operator.actions.length === 2);
      operator.emit({
        kind: "failed",
        eventId: "abort-failure",
        threadId: "operator-session",
        message: "Request aborted",
      });
      await Bun.sleep(10);
      expect(
        runtime.ledger.replay("voice-1", 0).events.some((event) => event.type === "TaskFailed"),
      ).toBeFalse();

      operator.resolveAbort({ kind: "accepted", commandId: "cancel-c1" });
      await until(
        () => runtime.ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCancelled",
      );

      expect(
        runtime.ledger
          .replay("voice-1", 0)
          .events.filter((event) => ["TaskFailed", "TaskCancelled"].includes(event.type))
          .map((event) => event.type),
      ).toEqual(["TaskCancelled"]);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("does not complete a task from an idle event before its finalized assistant turn", async () => {
    const operator = new DeferredPromptOperator();
    const runtime = await createT3OperatorRuntime({ operators: managerFor(operator) });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "c1")));
      await until(() => operator.actions.length === 1);

      operator.emit({
        kind: "completed",
        eventId: "stale-idle",
        threadId: "operator-session",
      });
      await Bun.sleep(10);
      expect(runtime.ledger.replay("voice-1", 0).events.map((event) => event.type)).toEqual([
        "SessionReady",
        "TaskAccepted",
      ]);

      operator.resolvePrompt({ kind: "accepted", commandId: "c1" });
      operator.emit({
        kind: "assistant-text",
        eventId: "current-text",
        threadId: "operator-session",
        messageID: "message-1",
        text: "Ready",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "current-idle",
        threadId: "operator-session",
      });
      await until(
        () => runtime.ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCompleted",
      );
      expect(runtime.ledger.replay("voice-1", 0).events.map((event) => event.type)).toEqual([
        "SessionReady",
        "TaskAccepted",
        "AssistantTurnFinal",
        "TaskCompleted",
      ]);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("serially retries frozen current and superseded bindings before local deletion", async () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(ledger, "session-1", "openai", "desktop", {
      voiceSessionId: "session-1",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: "operator-g1",
      directory: "/project",
      agent: "overseer",
      ...OPERATOR_BINDING_COLUMNS,
    });
    resetBoundSession(
      ledger,
      {
        protocolVersion: 1,
        sessionId: "session-1",
        provider: "openai",
        connectionEpoch: epoch,
        eventId: "reset-event",
        commandId: "reset-command",
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "SessionReset",
        payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
      },
      {
        voiceSessionId: "session-1",
        threadGeneration: 2,
        contextEpoch: 2,
        opencodeSessionId: "operator-g2",
        directory: "/project",
        agent: "overseer",
        ...OPERATOR_BINDING_COLUMNS,
      },
    );
    const manager = new FakeOperatorManager(new FakeOperator("operator-g2"));
    manager.deletionKinds.set("operator-g2", ["indeterminate", "verified-absent"]);
    const runtime = await createT3OperatorRuntime({ ledger, operators: manager });
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`, {
      "x-client-id": "desktop-client",
    });
    try {
      inbox.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "session-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const session = await inbox.type("session");
      await inbox.type("event");
      const previewResponse = await fetch(
        `http://127.0.0.1:${runtime.port}/v1/history/deletion-previews`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-client-id": "desktop-client" },
          body: JSON.stringify({ scope: { kind: "session", sessionId: "session-1" } }),
        },
      );
      const preview = (await previewResponse.json()) as { confirmationToken: string };
      const deletion = {
        protocolVersion: 1,
        sessionId: "session-1",
        provider: "openai",
        connectionEpoch: session.connectionEpoch,
        eventId: "delete-event",
        commandId: "delete-command",
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "HistoryDeleteSession",
        payload: {
          targetSessionId: "session-1",
          confirmationToken: preview.confirmationToken,
        },
      };
      inbox.socket.send(JSON.stringify(deletion));
      expect(await inbox.type("command")).toMatchObject({
        duplicate: false,
        outcome: {
          status: "indeterminate",
          deletion: {
            state: "indeterminate",
            counts: { pending: 0, "verified-absent": 1, failed: 0, indeterminate: 1 },
          },
        },
      });
      expect(ledger.operatorBinding("session-1")).toBeDefined();
      inbox.socket.send(JSON.stringify(deletion));
      expect(await inbox.type("command")).toMatchObject({
        duplicate: true,
        outcome: { status: "succeeded", deletion: { state: "finalized", targetCount: 2 } },
      });
      expect(manager.deleted).toEqual(["operator-g1", "operator-g2", "operator-g2"]);
      expect(() => ledger.replay("session-1", 0)).toThrow("Deleted session");
    } finally {
      inbox.socket.close();
      await runtime.close();
      ledger.close();
    }
  });

  test("durably fails an incompatible frozen generation without retry-loop exceptions", async () => {
    const ledger = t3Ledger(":memory:");
    const epoch = startBoundSession(ledger, "session-1", "openai", "desktop", {
      voiceSessionId: "session-1",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: "operator-g1",
      directory: "/project",
      agent: "overseer",
      ...OPERATOR_BINDING_COLUMNS,
    });
    resetBoundSession(
      ledger,
      {
        protocolVersion: 1,
        sessionId: "session-1",
        provider: "openai",
        connectionEpoch: epoch,
        eventId: "reset-event",
        commandId: "reset-command",
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "SessionReset",
        payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
      },
      {
        voiceSessionId: "session-1",
        threadGeneration: 2,
        contextEpoch: 2,
        opencodeSessionId: "operator-g2",
        directory: "/project",
        agent: "overseer",
        ...OPERATOR_BINDING_COLUMNS,
      },
    );
    ledger.database
      .query(`
        UPDATE operator_thread_bindings SET variant = 'low'
        WHERE voice_session_id = 'session-1' AND thread_generation = 1
      `)
      .run();
    const manager = new FakeOperatorManager(new FakeOperator("operator-g2"));
    const runtime = await createT3OperatorRuntime({ ledger, operators: manager });
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`, {
      "x-client-id": "desktop-client",
    });
    try {
      inbox.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "session-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const session = await inbox.type("session");
      await inbox.type("event");
      const preview = (await (
        await fetch(`http://127.0.0.1:${runtime.port}/v1/history/deletion-previews`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-client-id": "desktop-client" },
          body: JSON.stringify({ scope: { kind: "session", sessionId: "session-1" } }),
        })
      ).json()) as { confirmationToken: string };
      const deletion = {
        protocolVersion: 1,
        sessionId: "session-1",
        provider: "openai",
        connectionEpoch: session.connectionEpoch,
        eventId: "delete-event",
        commandId: "delete-command",
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "HistoryDeleteSession",
        payload: {
          targetSessionId: "session-1",
          confirmationToken: preview.confirmationToken,
        },
      };
      inbox.socket.send(JSON.stringify(deletion));
      expect(await inbox.type("command")).toMatchObject({
        outcome: {
          status: "failed",
          deletion: {
            state: "failed",
            counts: { pending: 0, "verified-absent": 1, failed: 1, indeterminate: 0 },
          },
        },
      });
      expect(manager.deleted).toEqual(["operator-g2"]);
      expect(ledger.operatorBinding("session-1")).toBeDefined();
      inbox.socket.send(JSON.stringify(deletion));
      expect(await inbox.type("command")).toMatchObject({
        duplicate: true,
        outcome: { status: "failed", deletion: { state: "failed" } },
      });
    } finally {
      inbox.socket.close();
      await runtime.close();
      ledger.close();
    }
  });
});

const startGeminiAndDropControl = async (inbox: Inbox, logicalCallId: string) => {
  inbox.socket.send(
    JSON.stringify({
      schemaVersion: 1,
      type: "gemini.transport.started",
      logicalCallId,
      generation: 1,
    }),
  );
  const closed = new Promise<void>((resolve) =>
    inbox.socket.addEventListener("close", () => resolve(), { once: true }),
  );
  inbox.socket.close();
  await closed;
};

// Gemini tests run only with OVERSEER_ENABLE_GEMINI=1, the daemon's own switch.
describe.skipIf(!GEMINI)("operator runtime with Gemini", () => {
  test("Android reconciles a lost Gemini hangup on the next authenticated bootstrap", async () => {
    const operators = managerFor(new FakeOperator());
    const runtime = await createT3OperatorRuntime({
      operators,
      geminiEnabled: true,
      authenticate: () => ({ kind: "device", deviceId: "phone" }),
    });
    const sessionId = "android-gemini";
    const callId = crypto.randomUUID();
    const nextCall = crypto.randomUUID();
    const connect = async (type: "start" | "resume", voiceCallId?: string | null) => {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({ type, provider: "gemini", owner: "android", sessionId, voiceCallId }),
      );
      await inbox.type("session");
      return inbox;
    };
    try {
      const started = await connect("start", callId);
      // The session already has a thread from an earlier delegation; hang-up settles it.
      runtime.ledger.bindOperatorThread(binding(sessionId));
      await startGeminiAndDropControl(started, callId);
      (await connect("resume", callId)).socket.close();
      (await connect("resume")).socket.close();
      expect(operators.settled).toHaveLength(0);
      const next = await connect("resume", nextCall);
      expect(operators.settled).toHaveLength(1);
      await startGeminiAndDropControl(next, nextCall);
      (await connect("resume", null)).socket.close();
      expect(operators.settled).toHaveLength(2);
      (await connect("resume", null)).socket.close();
      expect(operators.settled).toHaveLength(2);
    } finally {
      await runtime.close();
    }
  });

  test("delivers one frozen Gemini reconstruction snapshot to the owning client on each fresh control epoch", async () => {
    const operator = new FakeOperator();
    const runtime = await createT3OperatorRuntime({
      operators: managerFor(operator),
      geminiEnabled: true,
    });
    const first = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`, {
      "x-client-id": "desktop-reconstruction",
    });
    let resumed: Inbox | undefined;
    try {
      first.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "gemini-history",
          provider: "gemini",
          owner: "desktop",
        }),
      );
      const initialSession = await first.next();
      const initialDelivery = await first.next();
      expect(initialSession.type).toBe("session");
      expect(initialDelivery.type).toBe("client.delivery");
      expect((await first.next()).type).toBe("event");
      expect(initialDelivery.delivery).toMatchObject({
        voiceSessionId: "gemini-history",
        recipientId: "desktop-reconstruction",
        owner: "desktop",
        connectionEpoch: initialSession.connectionEpoch,
        threadGeneration: 1,
        contextEpoch: 1,
        cursor: 1,
        payload: {
          kind: "context_snapshot",
          snapshot: { dialogue: [], tasks: [] },
        },
      });
      first.socket.send(
        JSON.stringify({
          type: "client.delivery.ack",
          ack: {
            voiceSessionId: "gemini-history",
            recipientId: "desktop-reconstruction",
            owner: "desktop",
            connectionEpoch: initialSession.connectionEpoch,
            expectedThreadGeneration: 1,
            expectedContextEpoch: 1,
            throughCursor: 1,
            receipt: "local_client",
          },
        }),
      );
      expect(await first.type("client.delivery.receipt")).toMatchObject({
        receipt: { throughCursor: 1, receipt: "local_client" },
      });

      runtime.appendEvent("gemini-history", initialSession.connectionEpoch, {
        eventId: "history-user",
        source: "system",
        ingestionPolicy: "eligible",
        type: "UserTurnFinal",
        payload: { turnId: "history-user-turn", text: "Earlier question" },
      });
      runtime.appendEvent("gemini-history", initialSession.connectionEpoch, {
        eventId: "history-assistant",
        source: "system",
        ingestionPolicy: "eligible",
        type: "AssistantTurnFinal",
        payload: { turnId: "history-assistant-turn", text: "Earlier answer" },
      });
      first.socket.close();
      await Bun.sleep(20);

      resumed = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`, {
        "x-client-id": "desktop-reconstruction",
      });
      resumed.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "gemini-history",
          provider: "gemini",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const resumedSession = await resumed.next();
      const resumedDelivery = await resumed.next();
      expect(resumedSession.type).toBe("session");
      expect(resumedDelivery.type).toBe("client.delivery");
      expect(resumedSession.connectionEpoch).toBe(initialSession.connectionEpoch + 1);
      expect(resumedDelivery.delivery).toMatchObject({
        connectionEpoch: resumedSession.connectionEpoch,
        cursor: 1,
        payload: {
          kind: "context_snapshot",
          snapshot: {
            voiceSessionId: "gemini-history",
            threadGeneration: 1,
            contextEpoch: 1,
            dialogue: [
              { sequence: expect.any(Number), role: "assistant", text: "Earlier answer" },
              { sequence: expect.any(Number), role: "user", text: "Earlier question" },
            ],
          },
        },
      });
      expect(resumedDelivery.delivery.payload.snapshot.snapshotId).not.toBe(
        initialDelivery.delivery.payload.snapshot.snapshotId,
      );
    } finally {
      first.socket.close();
      resumed?.socket.close();
      await runtime.close();
    }
  });

  test("routes normalized Gemini tools through the selected session and fences reconnect generations", async () => {
    let dispatch: OperatorDispatchContext | undefined;
    const operator = new (class extends FakeOperator {
      override async dispatch(action: OperatorAction, context?: OperatorDispatchContext) {
        dispatch = context;
        return super.dispatch(action);
      }
    })();
    operator.target.projectId = BRAIN_PROJECT_ID;
    const runtime = await createOperatorRuntime({
      operators: managerFor(operator),
      geminiEnabled: true,
    });
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
    let resumed: Inbox | undefined;
    try {
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "gemini-voice",
          provider: "gemini",
          owner: "desktop",
          desktopMapActions: 1,
        }),
      );
      await inbox.type("session");
      await inbox.type("event");
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.transport.started",
          logicalCallId: "gemini-live-1",
          generation: 1,
        }),
      );
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.tool.call",
          logicalCallId: "gemini-live-1",
          generation: 1,
          providerCallId: "provider-call-1",
          name: "delegate_to_operator",
          arguments: { instruction: "Inspect the active project" },
        }),
      );
      await until(() => operator.actions.length === 1);
      const names = dispatch?.tools?.tools.map(({ name }) => name);
      expect(names).toContain("open_link");
      expect(names).not.toContain("list_watch_rules");
      expect(operator.actions[0]).toMatchObject({
        kind: "prompt",
        text: "Inspect the active project",
      });
      expect(await inbox.type("gemini.standing-instructions")).toMatchObject({
        instructions: expect.stringContaining("[]"),
      });
      expect(dispatch?.standingInstructions?.()).toContain("Current owner standing instructions");
      expect(dispatch?.tools?.tools.map((tool) => tool.name)).toContain("add_standing_instruction");
      expect(
        await dispatch?.tools?.invoke(
          "add_standing_instruction",
          { text: "Use metric." },
          { toolCallId: "add" },
        ),
      ).toMatchObject({ saved: true });
      expect(dispatch?.standingInstructions?.()).toContain("Use metric.");
      expect(await inbox.type("gemini.standing-instructions")).toMatchObject({
        logicalCallId: "gemini-live-1",
        generation: 1,
        instructions: expect.stringContaining("Use metric."),
      });

      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.transport.ended",
          logicalCallId: "gemini-live-1",
          generation: 1,
          kind: "closed",
          reconnectable: true,
        }),
      );
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.tool.call",
          logicalCallId: "gemini-live-1",
          generation: 1,
          providerCallId: "stale-call",
          name: "cancel_operator_task",
          arguments: {},
        }),
      );
      expect(await inbox.type("error")).toMatchObject({
        error: { message: expect.stringContaining("not ready") },
      });
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.transport.started",
          logicalCallId: "gemini-live-1",
          generation: 2,
        }),
      );
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.tool.call",
          logicalCallId: "gemini-live-1",
          generation: 2,
          providerCallId: "provider-call-1",
          name: "delegate_to_operator",
          arguments: { instruction: "Inspect the active project" },
        }),
      );
      await Bun.sleep(10);
      expect(operator.actions).toHaveLength(1);
      expect(
        await dispatch?.tools?.invoke("list_standing_instructions", {}, { toolCallId: "after" }),
      ).toMatchObject({
        kind: "denied",
      });
      inbox.socket.close();
      await Bun.sleep(20);
      operator.emit({
        kind: "assistant-text",
        eventId: "gemini-text",
        threadId: "operator-session",
        messageID: "gemini-message",
        text: "The project is ready.",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "gemini-complete",
        threadId: "operator-session",
      });
      await until(
        () =>
          runtime.ledger.delegationForProviderCall(
            "gemini-voice",
            "gemini-live-1",
            "provider-call-1",
          )?.callbackState === "eligible",
      );
      resumed = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      resumed.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "gemini-voice",
          provider: "gemini",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      expect(await resumed.type("gemini.tool.result")).toMatchObject({
        logicalCallId: "gemini-live-1",
        generation: 2,
        providerCallId: "provider-call-1",
        name: "delegate_to_operator",
        result: { status: "completed", summary: "The project is ready." },
      });
      expect(
        runtime.ledger.delegationForProviderCall("gemini-voice", "gemini-live-1", "provider-call-1")
          ?.callbackState,
      ).toBe("sent");
    } finally {
      inbox.socket.close();
      resumed?.socket.close();
      await runtime.close();
    }
  });

  test("anchors a closed Gemini late outcome at close before finalized dialogue", async () => {
    const operator = new FakeOperator();
    const manager = managerFor(operator);
    const runtime = await createT3OperatorRuntime({ operators: manager, geminiEnabled: true });
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
    try {
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "gemini-closed",
          provider: "gemini",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      await inbox.type("event");
      // The session already has a thread from an earlier delegation; hang-up settles it.
      runtime.ledger.bindOperatorThread(binding("gemini-closed"));
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.transport.started",
          logicalCallId: "closed-call",
          generation: 1,
        }),
      );
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.tool.call",
          logicalCallId: "closed-call",
          generation: 1,
          providerCallId: "closed-provider-call",
          name: "delegate_to_operator",
          arguments: { instruction: "Finish after close" },
        }),
      );
      await until(() => operator.actions.length === 1);
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.transport.ended",
          logicalCallId: "closed-call",
          generation: 1,
          kind: "closed",
          reconnectable: false,
        }),
      );
      await Bun.sleep(10);
      // A terminal Gemini close is a hang-up, so the session's operator thread is settled.
      expect(manager.settled).toEqual(["operator-session"]);
      const closeSequence = runtime.ledger.sessionEventSequence("gemini-closed");
      runtime.appendEvent("gemini-closed", session.connectionEpoch, {
        eventId: "late-user",
        source: "system",
        ingestionPolicy: "eligible",
        type: "UserTurnFinal",
        payload: { turnId: "late-user-turn", text: "Question after close" },
      });
      runtime.appendEvent("gemini-closed", session.connectionEpoch, {
        eventId: "late-assistant",
        source: "system",
        ingestionPolicy: "eligible",
        type: "AssistantTurnFinal",
        payload: { turnId: "late-assistant-turn", text: "Answer after close" },
      });
      operator.emit({
        kind: "assistant-text",
        eventId: "closed-answer",
        threadId: "operator-session",
        messageID: "closed-message",
        text: "Closed result",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "closed-complete",
        threadId: "operator-session",
      });
      await until(
        () =>
          runtime.ledger.database
            .query<{ count: number }, []>(
              "SELECT COUNT(*) AS count FROM late_outcome_candidates WHERE session_id = 'gemini-closed'",
            )
            .get()?.count === 1,
      );
      const delegation = runtime.ledger.delegationForProviderCall(
        "gemini-closed",
        "closed-call",
        "closed-provider-call",
      )!;
      expect(
        runtime.ledger.lateOutcomeCandidate(
          `late-outcome:${delegation.delegationId}:${delegation.terminalEventSequence}`,
        ),
      ).toMatchObject({ state: "hidden", originEventSequence: closeSequence });
    } finally {
      inbox.socket.close();
      await runtime.close();
    }
  });

  test("does not replay a closed Gemini callback on control reconnect", async () => {
    const operator = new FakeOperator();
    const runtime = await createT3OperatorRuntime({
      operators: managerFor(operator),
      geminiEnabled: true,
    });
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
    let resumed: Inbox | undefined;
    try {
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "gemini-reconnect-closed",
          provider: "gemini",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      await inbox.type("event");
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.transport.started",
          logicalCallId: "reconnect-closed-call",
          generation: 1,
        }),
      );
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.tool.call",
          logicalCallId: "reconnect-closed-call",
          generation: 1,
          providerCallId: "reconnect-closed-provider-call",
          name: "delegate_to_operator",
          arguments: { instruction: "Finish after reconnect" },
        }),
      );
      await until(() => operator.actions.length === 1);
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.transport.ended",
          logicalCallId: "reconnect-closed-call",
          generation: 1,
          kind: "closed",
          reconnectable: false,
        }),
      );
      inbox.socket.close();
      await Bun.sleep(10);
      resumed = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      resumed.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "gemini-reconnect-closed",
          provider: "gemini",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const resumedSession = await resumed.type("session");
      expect(resumedSession.connectionEpoch).toBe(session.connectionEpoch + 1);
      expect(await resumed.next()).toMatchObject({
        type: "client.delivery",
        delivery: {
          connectionEpoch: resumedSession.connectionEpoch,
          payload: { kind: "context_snapshot" },
        },
      });
      await resumed.type("event");
      operator.emit({
        kind: "assistant-text",
        eventId: "reconnect-answer",
        threadId: "operator-session",
        messageID: "reconnect-message",
        text: "Reconnect result",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "reconnect-complete",
        threadId: "operator-session",
      });
      await until(
        () =>
          runtime.ledger.database
            .query<{ count: number }, []>(
              "SELECT COUNT(*) AS count FROM late_outcome_candidates WHERE session_id = 'gemini-reconnect-closed'",
            )
            .get()?.count === 1,
      );
      expect(
        runtime.ledger.lateOutcomeCandidate(
          runtime.ledger.database
            .query<{ candidate_id: string }, []>(
              "SELECT candidate_id FROM late_outcome_candidates WHERE session_id = 'gemini-reconnect-closed'",
            )
            .get()!.candidate_id,
        ),
      ).toMatchObject({ state: "hidden" });
    } finally {
      inbox.socket.close();
      resumed?.socket.close();
      await runtime.close();
    }
  });
});

test.each(["connected", "count-only", "standby", "sideband-timeout", "ambiguous-send"])(
  "a spoken watch lookup is read-only and its terminal result goes to the originating call once (%s)",
  async (scenario) => {
    const countOnly = scenario === "count-only";
    const connected = scenario === "connected" || countOnly || scenario === "standby";
    const summary = countOnly
      ? "I ran the check directly.\n\nResult: 0 active watch rules."
      : "No. The fixture watch is active.";
    const bindings: (OperatorToolBinding | undefined)[] = [];
    const firstLookup = Promise.withResolvers<unknown>();
    class VoiceLookupOperator extends FakeOperator {
      override async dispatch(action: OperatorAction, context?: OperatorDispatchContext) {
        bindings.push(context?.tools);
        if (bindings.length === 1)
          firstLookup.resolve(
            context?.tools?.invoke("list_watch_rules", {}, { toolCallId: "voice-read" }),
          );
        return super.dispatch(action);
      }
    }
    const operator = new VoiceLookupOperator();
    let push: ((frame: Record<string, unknown>) => void) | undefined;
    let disconnectSideband: (() => void) | undefined;
    let openReattachedSideband: (() => void) | undefined;
    let attachments = 0;
    let reconnected = 0;
    let timedOut = false;
    let nextEvent = 0;
    let instructions = "";
    const sent: Record<string, unknown>[] = [];
    const commentary = () => sent.filter((frame) => frame.type === "session.commentary.append");
    const gateway: OpenAiLiveGateway = new OpenAiLiveGateway({
      apiKey: "fixture",
      fetch: async (_, init) => {
        if (init?.body) instructions = JSON.parse(String(init.body)).session.instructions;
        return Response.json({
          session: { id: "local-voice-lookup" },
          transport: { sdp: "v=0\r\nanswer" },
        });
      },
      socketFactory: async () => {
        const attachment = ++attachments;
        return {
          on(event, handler) {
            if (event === "open") {
              if (attachment === 1) queueMicrotask(handler);
              else openReattachedSideband = handler;
            }
            if (event === "close") disconnectSideband = handler;
            if (event === "message")
              push = (frame) =>
                handler({ data: JSON.stringify({ event_id: `lookup-${++nextEvent}`, ...frame }) });
          },
          send(data) {
            const frame = JSON.parse(data);
            sent.push(frame);
            if (scenario === "ambiguous-send" && frame.type === "session.commentary.append")
              throw new Error("Fixture lost the outcome of the send");
          },
          close() {},
        };
      },
      timing: {
        delegatedTurnGapMs: 5,
        assistantTurnGapMs: 10_000, // Longer than the callback assertion's deadline.
        ackWindowMs: 0,
        reconnectMinMs: 5,
        workingNudgeMs: connected ? [5, 5] : [],
      },
      classify: async () => "delegate",
      onTurn: (turn) => runtime.recordVoiceTurn(turn),
      onStandby: (change) => runtime.recordVoiceStandby(change),
      activeTask: (sessionId) => runtime.activeTaskInstruction(sessionId),
      onFunctionCall: (call) => runtime.handleOpenAiFunctionCall(call),
      async onSidebandReconnected(recipient) {
        await runtime.handleOpenAiSidebandReconnected(recipient);
        reconnected++;
      },
    });
    const waitUntilConnected = gateway.waitUntilConnected.bind(gateway);
    gateway.waitUntilConnected = (recipient) => waitUntilConnected(recipient, 35);
    const runtime = await createT3OperatorRuntime({
      operators: managerFor(operator),
      openAiRealtime: gateway,
      authenticate: (request) =>
        request.headers.get("authorization") === "Bearer voice-lookup-fixture",
      onError: (error) => {
        if (error instanceof Error && "code" in error && error.code === "unavailable-before-send")
          timedOut = true;
      },
    });
    const authorization = "Bearer voice-lookup-fixture";
    const url = `ws://127.0.0.1:${runtime.port}/v1/control`;
    const original = await Inbox.open(url, { authorization, "x-client-id": "lookup-owner" });
    const replacement = await Inbox.open(url, { authorization, "x-client-id": "next-owner" });
    const sessionId = "watch-lookup-voice";
    const session = { sessionId, provider: "openai", owner: "desktop" };
    const reconnectSideband = async () => {
      await until(() => !!openReattachedSideband);
      const open = openReattachedSideband!;
      openReattachedSideband = undefined;
      open();
    };
    const ask = (text: string, startMs: number, id: string) => {
      if (!push) throw new Error("Voice fixture did not open a sideband");
      push({
        type: "session.input_transcript.delta",
        delta: text,
        start_ms: startMs,
        end_ms: startMs + 100,
      });
      push({
        type: "session.delegation.created",
        delegation: { id, type: "delegation", target: "client" },
      });
    };
    try {
      const rule = countOnly
        ? undefined
        : runtime.watchRules.addRule({ name: "Fixture watch", action: "badge" });
      original.socket.send(JSON.stringify({ type: "start", ...session }));
      const { connectionEpoch } = await original.type("session");
      const offer = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { authorization, "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, connectionEpoch, sdp: "v=0\r\n" }),
      });
      expect(offer.status).toBe(200);
      expect(instructions).toContain("until the matching result arrives");
      if (countOnly) {
        push!({ type: "session.paused", event_id: "standby" });
        push!({ type: "session.resumed", event_id: "wake" });
        push!({ type: "session.paused", event_id: "standby" });
        runtime.recordVoiceStandby({
          voiceSessionId: sessionId,
          providerSessionId: "old-call",
          eventId: "old-standby",
          standby: true,
        });
        const changes = runtime.ledger
          .replay(sessionId, 0)
          .events.filter((event) => event.type === "VoiceStandbyChanged");
        expect(changes).toMatchObject(
          [true, false].map((standby) => ({
            connectionEpoch,
            ingestionPolicy: "exclude",
            source: "openai",
            payload: { standby },
          })),
        );
        const [waiting, result] = instructions.split("When a result arrives:");
        expect(waiting).toContain("Acknowledge once");
        expect(waiting).toContain("A hum, a trailing thought or a quiet pause");
        expect(result).toContain("let it interrupt you, even mid-phrase");
        expect(result).toContain("in the same breath");
        expect(result).toContain("give her the number once");
        expect(result).toContain("no other words");
      }
      ask(
        countOnly
          ? "How many active watch rules do I have? Just the count."
          : "Are all my watch rules gone?",
        0,
        "first-lookup",
      );
      expect(await firstLookup.promise).toEqual({ kind: "result", rules: rule ? [rule] : [] });
      const foreground = bindings[0]!;
      const admitted = runtime.ledger.delegationForProviderCall(
        sessionId,
        "local-voice-lookup",
        "first-lookup",
      )!;
      expect(runtime.ledger.taskDispatchForCommand(admitted.commandId)?.state).toBe("active");
      expect(foreground.tools.map(({ name }) => name)).toEqual([
        "list_watch_rules",
        "list_standing_instructions",
        "add_standing_instruction",
        "update_standing_instruction",
        "delete_standing_instruction",
        "end_voice_call",
        "peek_context",
        "search_pointers",
      ]);
      expect(
        await foreground.invoke(
          "remove_watch_rule",
          { ruleId: rule?.id ?? "missing" },
          { toolCallId: "voice-remove" },
        ),
      ).toMatchObject({ kind: "denied" });

      const closed = new Promise<void>((resolve) =>
        original.socket.addEventListener("close", () => resolve(), { once: true }),
      );
      original.socket.close();
      await closed;
      expect(
        await foreground.invoke("list_watch_rules", {}, { toolCallId: "after-disconnect" }),
      ).toMatchObject({ kind: "denied" });
      expect(
        await foreground.invoke("search_pointers", { query: "watch" }, { toolCallId: "stale" }),
      ).toMatchObject({ kind: "denied" });
      replacement.socket.send(JSON.stringify({ type: "resume", ...session }));
      const resumed = await replacement.type("session");
      expect(resumed.connectionEpoch).toBeGreaterThan(connectionEpoch);
      expect(
        await foreground.invoke("list_watch_rules", {}, { toolCallId: "late-voice-read" }),
      ).toMatchObject({ kind: "denied" });

      // Hold the answer through both busy cues. Neither may suggest a finding.
      if (connected) await until(() => commentary().length >= 2);
      const cues = commentary();
      expect(cues).toHaveLength(connected ? 2 : 0);
      if (connected) expect(cues[0]?.content).toContain("hum");
      for (const cue of cues) {
        // A commentary append naming the delegation releases Live's hold on standby.
        // Only the final answer may do that, including after sideband recovery.
        expect(cue.delegation_id).toBeNull();
        expect(cue.content).toContain("quiet");
        expect(cue.content).not.toMatch(/\b(yes|no|none|zero|\d+|active|got it)\b/i);
      }

      // The result should reach Live even in the middle of a waiting phrase.
      if (countOnly)
        push!({
          type: "session.output_transcript.delta",
          delta: "Hmm, where are you…",
          start_ms: 500,
          end_ms: 800,
        });
      if (scenario === "standby") push!({ type: "session.paused" });
      if (scenario === "sideband-timeout") disconnectSideband!();
      operatorReply(operator, "watch-result", summary);
      operatorFinish(operator, "watch-completed");
      operatorFinish(operator, "watch-completed");
      const callbackState = () =>
        runtime.ledger.delegationForTask(sessionId, admitted.taskId)?.callbackState;
      if (scenario === "standby") {
        // Even a reconnect cannot wake Live. Keep the result eligible until speech resumes.
        await until(() => callbackState() === "eligible" || callbackState() === "sent");
        await runtime.handleOpenAiSidebandReconnected({
          voiceSessionId: sessionId,
          providerSessionId: "local-voice-lookup",
        });
        expect(callbackState()).toBe("eligible");
        expect(commentary()).toEqual(cues);
        push!({ type: "session.resumed" });
        push!({ type: "session.resumed" });
      }
      if (scenario === "sideband-timeout") {
        await until(() => timedOut);
        expect(callbackState()).toBe("eligible");
        expect(commentary()).toEqual([]);
        await reconnectSideband();
      }
      const expectedState = scenario === "ambiguous-send" ? "indeterminate" : "sent";
      await until(() => callbackState() === expectedState);
      if (!connected) {
        const expectedReconnections = scenario === "sideband-timeout" ? 2 : 1;
        disconnectSideband!();
        await reconnectSideband();
        await until(() => reconnected === expectedReconnections);
      }
      expect(
        runtime.ledger.delegationForProviderCall(sessionId, "local-voice-lookup", "first-lookup"),
      ).toMatchObject({
        delegationId: admitted.delegationId,
        commandId: admitted.commandId,
        callbackState: expectedState,
      });
      expect(commentary()).toEqual([
        ...cues,
        expect.objectContaining({
          delegation_id: "first-lookup",
          content: summary,
        }),
      ]);

      ask("Check the watch rules again.", 1000, "second-lookup");
      await until(() => bindings.length === 2);
      expect(bindings[1]).toBeUndefined();
      expect(
        await foreground.invoke("list_watch_rules", {}, { toolCallId: "old-run" }),
      ).toMatchObject({ kind: "denied" });
    } finally {
      original.socket.close();
      replacement.socket.close();
      await runtime.close();
    }
  },
);

test.each([
  "provider-ended",
  "ended-during-wait",
  "ended-before-claim",
  "replacement-during-delivery",
  "sideband-only",
])("voice call expiry fences tools and terminal delivery (%s)", async (scenario) => {
  const toolBinding = Promise.withResolvers<OperatorToolBinding | undefined>();
  class CapturingOperator extends FakeOperator {
    override async dispatch(action: OperatorAction, context?: OperatorDispatchContext) {
      toolBinding.resolve(context?.tools);
      return super.dispatch(action);
    }
  }
  const operator = new CapturingOperator();
  const errors: unknown[] = [];
  const { runtime, openAiRealtime, voiceCall, close, session } = await voiceTask(operator, {
    onError: (error) => errors.push(error),
  });
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Error | undefined>();
  openAiRealtime.waitUntilConnected = async () => {
    waiting.resolve();
    const error = await release.promise;
    if (error) throw error;
  };
  const replaceMedia = () =>
    fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: voiceCall.voiceSessionId,
        connectionEpoch: session.connectionEpoch,
        sdp: "v=0\r\n",
      }),
    });
  try {
    const tools = await toolBinding.promise;
    if (!tools) throw new Error("Voice tool binding was not supplied");
    expect(
      await tools.invoke("list_watch_rules", {}, { toolCallId: "before-replacement" }),
    ).toMatchObject({ kind: "result" });
    if (scenario === "provider-ended") {
      openAiRealtime.closeCall(voiceCall.voiceSessionId);
      expect(
        await tools.invoke("list_watch_rules", {}, { toolCallId: "after-provider-close" }),
      ).toMatchObject({ kind: "denied" });
    }
    operatorReply(operator, "old-call-result", "The old lookup finished.");
    operatorFinish(operator, "old-call-completed");
    if (scenario !== "provider-ended") {
      await waiting.promise;
      // A provider close is independent of Control's media teardown.
      if (scenario !== "sideband-only") openAiRealtime.closeCall(voiceCall.voiceSessionId);
      if (scenario === "replacement-during-delivery") {
        const create = openAiRealtime.createCall.bind(openAiRealtime);
        openAiRealtime.createCall = async (input) => ({
          ...(await create(input)),
          providerSessionId: "rtc_voice_2",
        });
        expect((await replaceMedia()).status).toBe(200);
      }
      release.resolve(
        scenario === "ended-during-wait" || scenario === "sideband-only"
          ? new Error("Sideband disconnected")
          : undefined,
      );
    }
    const admitted = runtime.ledger.delegationForProviderCall(
      voiceCall.voiceSessionId,
      voiceCall.providerSessionId,
      voiceCall.providerCallId,
    )!;
    const lateOutcome = () =>
      runtime.ledger.database
        .query("SELECT 1 FROM late_outcome_candidates WHERE delegation_id = ?")
        .get(admitted.delegationId);
    if (scenario === "sideband-only") {
      await until(() => errors.length > 0);
      expect(lateOutcome()).toBeNull();
    } else {
      await until(() => !!lateOutcome());
    }
    expect(
      runtime.ledger.delegationForTask(voiceCall.voiceSessionId, admitted.taskId)?.callbackState,
    ).toBe("eligible");
    expect(openAiRealtime.outputs).toEqual([]);
    expect(
      await tools.invoke("list_watch_rules", {}, { toolCallId: "after-replacement" }),
    ).toMatchObject({ kind: "denied" });
  } finally {
    release.resolve(undefined);
    await close();
  }
});

test("an authenticated Brain task reads aggregate daemon health with T3 offline", async () => {
  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  const fixture = startCodexSseFixture();
  const brain = brainFromEnvironment(
    {
      OVERSEER_BRAIN_CREDENTIALS: await fixtureCredentials(),
      OVERSEER_BRAIN_BASE_URL: fixture.baseUrl,
    },
    ledger.brainTranscripts.transcripts,
  );
  const workspaceRoot = mkdtempSync(join(tmpdir(), "health-offline-"));
  runtimeTemporaryDirectories.push(workspaceRoot);
  const t3 = new LazyT3OperatorManager({
    workspaceRoot,
    credentialPath: join(workspaceRoot, "missing.json"),
    staleAfterMs: 0,
  });
  const connect = spyOn(t3, "connect");
  const probe = spyOn(t3, "probe");
  const authorization = "Bearer synthetic-health-fixture";
  const runtime = await createOperatorRuntime({
    ledger,
    operators: new OperatorDrivers(t3, brain, (id, generation) =>
      ledger.operatorGenerationDriver(id, generation),
    ),
    authenticate: (request) => request.headers.get("authorization") === authorization,
  });
  const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`, { authorization });
  try {
    const sessionId = "health-owner";
    inbox.socket.send(
      JSON.stringify({ type: "start", sessionId, provider: "openai", owner: "desktop" }),
    );
    const { connectionEpoch } = await inbox.type("session");
    expect(fixture.requests).toHaveLength(0);

    inbox.socket.send(
      JSON.stringify({
        ...taskCommand(sessionId, connectionEpoch, "health-read"),
        payload: { instruction: "call:get_daemon_health {}" },
      }),
    );
    await until(() => ledger.replay(sessionId, 0).events.some((e) => e.type === "TaskCompleted"));
    expect(fixture.requests).toHaveLength(2);
    expect(fixture.requests[0]!.tools).toContain("get_daemon_health");
    const nonce = /untrusted_data_([0-9a-f]{32})/.exec(
      fixture.requests[0]!.instructions.join("\n"),
    )?.[1];
    expect(nonce).toBeDefined();
    const current = { ok: true, operator: { status: "available" } };
    expect(fixture.requests[1]!.toolOutputs).toEqual([
      `<untrusted_data_${nonce} source="daemon">${JSON.stringify({ kind: "result", ...current })}</untrusted_data_${nonce}>`,
    ]);
    expect(probe).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();

    const health = await fetch(`http://127.0.0.1:${runtime.port}/health`);
    expect(await health.json()).toEqual(current);
    const caps = await fetch(
      `http://127.0.0.1:${runtime.port}/v1/settings/capabilities?includeBrain=1`,
      { headers: { authorization } },
    );
    expect(caps.ok).toBeTrue();
    expect(probe).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  } finally {
    inbox.socket.close();
    await runtime.close();
    ledger.close();
    fixture.stop();
  }
});

async function desktopWeatherCall(
  ledger: Ledger,
  operators: OperatorManagerContract,
  startupReads?: string,
) {
  ledger.operatorDriver = "brain";
  const gateway = new FakeOpenAiRealtime();
  const measured = Promise.withResolvers<WeatherObservation>();
  let lookups = 0;
  let locations = 0;
  const runtime = await createOperatorRuntime({
    ledger,
    operators,
    openAiRealtime: gateway,
    backgroundReads: startupReads ? fakeBackgroundReads(operators, true) : undefined,
    authenticate: () => ({ kind: "admin" }),
    fetchLocalWeather: async () => {
      lookups++;
      return measured.promise;
    },
  });
  const sessionId = "voice-1";
  const session = {
    sessionId,
    provider: "openai",
    owner: "desktop",
    desktopMapActions: 1,
    callLocality: 1,
  };
  const url = `ws://127.0.0.1:${runtime.port}/v1/control`;
  let inbox = await Inbox.open(url);
  inbox.socket.send(JSON.stringify({ type: "start", ...session }));
  let { connectionEpoch } = await inbox.type("session");
  async function signal(method: "POST" | "DELETE") {
    const response = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, connectionEpoch, sdp: "v=0\r\n" }),
    });
    expect(response.status).toBe(200);
    if (method === "DELETE") return;
    const action = await inbox.type("phone.action");
    expect(action.action.kind).toBe("local_context");
    locations++;
    const backgrounds = gateway.backgrounds.length;
    inbox.socket.send(
      JSON.stringify({
        type: "phone.result",
        requestId: action.requestId,
        sessionId,
        connectionEpoch,
        result: {
          status: "local_context",
          locality: "Test Borough",
          observedAt: new Date().toISOString(),
          weatherCenter: { latitude: 12.3, longitude: -4.6 },
        },
      }),
    );
    await until(() => gateway.backgrounds.length > backgrounds);
  }
  const sample = {
    brief: "Private weather prose",
    observedAt: Date.now() - 1_000,
    readings: { temperatureC: 17, apparentTemperatureC: 16, wmoCode: 61 },
  };
  return {
    gateway,
    runtime,
    signal,
    sample,
    counts: () => [
      locations + inbox.drain().filter((m) => m.type === "phone.action").length,
      lookups,
    ],
    measure: () => measured.resolve(sample),
    async resume() {
      inbox.socket.close();
      inbox = await Inbox.open(url);
      inbox.socket.send(JSON.stringify({ type: "resume", ...session }));
      connectionEpoch = (await inbox.type("session")).connectionEpoch;
    },
    async command(type: "TaskSteer" | "SessionReset" | "SessionRelease") {
      const command = taskCommand(sessionId, connectionEpoch, type);
      inbox.socket.send(
        JSON.stringify(
          type === "SessionReset"
            ? resetCommand(sessionId, connectionEpoch)
            : {
                ...command,
                type,
                payload: type === "TaskSteer" ? { instruction: "call:get_call_weather {}" } : {},
              },
        ),
      );
      await inbox.type("command");
    },
    async close() {
      measured.resolve(sample);
      inbox.socket.close();
      await runtime.close();
      ledger.close();
    },
  };
}

test("get_call_weather reads a measurement arriving after the typed Brain request without a second lookup", async () => {
  const ledger = new Ledger(":memory:");
  const fixture = startCodexSseFixture();
  const brain = brainFromEnvironment(
    {
      OVERSEER_BRAIN_CREDENTIALS: await fixtureCredentials(),
      OVERSEER_BRAIN_BASE_URL: fixture.baseUrl,
    },
    ledger.brainTranscripts.transcripts,
  );
  const call = await desktopWeatherCall(
    ledger,
    new OperatorDrivers(new FakeOperatorManager(new FakeOperator()), brain, (id, generation) =>
      ledger.operatorGenerationDriver(id, generation),
    ),
  );
  try {
    await call.signal("POST");
    expect(call.counts()).toEqual([1, 1]);
    const incoming = fixture.nextRequest().then(call.measure);
    await call.command("TaskSteer");
    await incoming;
    await until(() => fixture.requests.length === 2);
    const [first, second] = fixture.requests;
    expect(first!.tools).toContain("get_call_weather");
    expect(first!.deviceContext).toContain(
      "Device context: Overseer conversation device: Mac (macOS).",
    );
    expect(first!.tools).toContain("find_nearby_place");
    expect(first!.deviceContext).toContain("find_nearby_place");
    expect(first!.deviceContext).toContain("Test Borough");
    expect(call.gateway.created[0]!.persona.effectiveLiveInstructions).toContain(
      "find_nearby_place",
    );
    expect(first!.userTexts.join(" ")).not.toContain(call.sample.brief);
    const nonce = /untrusted_data_([0-9a-f]{32})/.exec(first!.instructions.join("\n"))?.[1];
    expect(nonce).toBeDefined();
    const data = {
      observedAt: new Date(call.sample.observedAt).toISOString(),
      ...call.sample.readings,
    };
    expect(second!.toolOutputs).toEqual([
      `<untrusted_data_${nonce} source="weather">${JSON.stringify(data)}</untrusted_data_${nonce}>`,
    ]);
    expect(call.counts()).toEqual([1, 1]);
    expect(call.gateway.backgrounds.at(-1)?.brief).toContain(call.sample.brief);
  } finally {
    await call.close();
    fixture.stop();
  }
});

test.each([
  "pending",
  "warm",
  "ended",
  "no live evidence",
  "released",
  "handoff",
  "handoff before dispatch",
  "resumed",
  "reset",
  "replacement at create",
  "replacement at admission",
] as const)("get_call_weather keeps the original measured call only: %s", async (scenario) => {
  const captured = Promise.withResolvers<OperatorToolBinding>();
  const admission = Promise.withResolvers<void>();
  class WeatherOperator extends FakeOperator {
    override async dispatch(action: OperatorAction, context?: OperatorDispatchContext) {
      captured.resolve(context!.tools!);
      await admission.promise;
      return super.dispatch(action);
    }
  }
  const operator = new WeatherOperator();
  operator.target.projectId = BRAIN_PROJECT_ID;
  const manager = new GatedCreateManager(operator);
  const call = await desktopWeatherCall(
    t3Ledger(":memory:"),
    manager,
    scenario === "ended" ? "fixture" : undefined,
  );
  const replace = async () => {
    await call.signal("DELETE");
    await call.signal("POST");
  };
  const handOffAndBack = () => {
    for (const owner of ["operator", "desktop"] as const)
      call.runtime.appendEvent("voice-1", 1, {
        type: "SessionOwnerChanged",
        source: "system",
        ingestionPolicy: "eligible",
        eventId: crypto.randomUUID(),
        payload: { owner },
      });
  };
  const unavailable = { kind: "untrusted", source: "weather", data: { status: "unavailable" } };
  try {
    await call.signal("POST");
    if (scenario !== "pending") {
      call.measure();
      await until(() => call.gateway.backgrounds.length === 2);
    }
    if (scenario === "ended") {
      // The legacy foreground context gets the rewrite. The tool must still return 17 °C.
      const worker = [...manager.operators.values()].find((item) => item !== operator)!;
      operatorReply(worker, "unread", "Nothing relevant");
      operatorFinish(worker, "unread-done");
      await until(() => worker.actions.length === 2);
      operatorReply(worker, "weather", "Synthetic rewrite: 88 °C.");
      operatorFinish(worker, "weather-done");
      await Bun.sleep(0);
    }
    if (scenario === "warm") await replace();
    if (scenario === "handoff before dispatch") handOffAndBack();
    if (scenario === "resumed") await call.resume();
    if (scenario === "no live evidence") spyOn(call.gateway, "isCallActive").mockReturnValue(false);
    if (scenario === "reset") await call.command("SessionReset");
    if (scenario === "replacement at create") manager.gate = Promise.withResolvers<void>();
    await call.command("TaskSteer");
    if (manager.gate) {
      await until(() => manager.creating === 1);
      await replace();
      manager.gate.resolve();
    }
    const tools = await captured.promise;
    const hidden =
      scenario === "replacement at create" ||
      scenario === "handoff before dispatch" ||
      scenario === "resumed" ||
      scenario === "reset" ||
      scenario === "no live evidence";
    expect(tools.tools.some((t) => t.name === "get_call_weather")).toBe(!hidden);
    const read = (args: unknown = {}) =>
      tools.invoke("get_call_weather", args, { toolCallId: crypto.randomUUID() });
    const result = read();
    if (scenario === "replacement at admission") await replace();
    admission.resolve();
    if (hidden || scenario === "replacement at admission") {
      expect(await result).toMatchObject({ kind: "denied" });
      return;
    }
    if (scenario === "pending" || scenario === "warm") {
      expect(await result).toEqual(unavailable);
      expect(call.counts()).toEqual([scenario === "warm" ? 2 : 1, 1]);
      if (scenario === "warm")
        expect(call.gateway.backgrounds.at(-1)?.brief).toContain(call.sample.brief);
      return;
    }
    expect(await result).toMatchObject({ data: { temperatureC: 17 } });
    expect(await read({ location: "other" })).toMatchObject({ kind: "denied" });
    if (scenario === "ended") {
      expect(operator.actions[0]).toMatchObject({
        deviceContext: expect.stringContaining("Synthetic rewrite: 88"),
      });
      call.gateway.closeCall("voice-1");
    }
    if (scenario === "released") await call.command("SessionRelease");
    if (scenario === "handoff") handOffAndBack();
    expect(await read()).toMatchObject({ kind: "denied" });
  } finally {
    manager.gate?.resolve();
    admission.resolve();
    await call.close();
  }
});

test("a typed desktop Brain task receives only fenced anonymous routine schedules", async () => {
  const ledger = new Ledger(":memory:");
  ledger.operatorDriver = "brain";
  const fixture = startCodexSseFixture();
  const brain = brainFromEnvironment(
    {
      OVERSEER_BRAIN_CREDENTIALS: await fixtureCredentials(),
      OVERSEER_BRAIN_BASE_URL: fixture.baseUrl,
    },
    ledger.brainTranscripts.transcripts,
  );
  const t3 = new SwitchableOperator();
  t3.available = false;
  const authorization = "Bearer synthetic-routine-fixture";
  const runtime = await createOperatorRuntime({
    ledger,
    operators: new OperatorDrivers(new SwitchableManager(t3), brain, (id, generation) =>
      ledger.operatorGenerationDriver(id, generation),
    ),
    authenticate: (request) => request.headers.get("authorization") === authorization,
  });
  const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`, { authorization });
  try {
    const now = Date.UTC(2099, 0, 1);
    const routine = {
      title: "Synthetic /private/path",
      cron: "0 9 * * *",
      timezone: "UTC",
      action: { executor: "fixture", input: { note: "synthetic input" } },
    };
    const store = ledger.reminders;
    store.stageRoutine({ ...routine, clientRequestId: "stage" }, now);
    store.createRoutine({ ...routine, action: { executor: "other" } }, now + 1);
    const nextDueAt = "2099-01-01T09:00:00.000Z";
    store.create({ title: "Excluded reminder", dueAt: nextDueAt }, now + 2);
    const sessionId = "routine-owner";
    inbox.socket.send(
      JSON.stringify({ type: "start", sessionId, provider: "openai", owner: "desktop" }),
    );
    const { connectionEpoch } = await inbox.type("session");
    inbox.socket.send(
      JSON.stringify({
        ...taskCommand(sessionId, connectionEpoch, "routine-read"),
        payload: { instruction: "call:list_routines {}" },
      }),
    );
    await until(() => ledger.replay(sessionId, 0).events.some((e) => e.type === "TaskCompleted"));
    expect(fixture.requests[0]!.tools).toContain("list_routines");
    const nonce = /untrusted_data_([0-9a-f]{32})/.exec(
      fixture.requests[0]!.instructions.join("\n"),
    )?.[1];
    expect(nonce).toBeDefined();
    const data = { entries: [{ state: "active", nextDueAt }, { state: "paused" }], hasMore: false };
    expect(fixture.requests[1]!.toolOutputs).toEqual([
      `<untrusted_data_${nonce} source="routines">${JSON.stringify(data)}</untrusted_data_${nonce}>`,
    ]);
  } finally {
    inbox.socket.close();
    await runtime.close();
    ledger.close();
    fixture.stop();
  }
});

test.each(["list_routines", "get_call_weather"])(
  "%s requires an admitted current desktop Brain owner even on portable name collision",
  checkDesktopBrainRead,
);

async function checkDesktopBrainRead(name: string) {
  const { createControlService } = await import("./service.ts");
  const ledger = new Ledger(":memory:");
  const deviceId = crypto.randomUUID();
  const enrollment = ledger.createAndroidEnrollmentTicket({
    origin: "https://fixture.invalid",
    displayName: "Routine fixture",
  });
  ledger.enrollAndroidDevice({
    ticket: JSON.parse(enrollment.payload).ticket,
    deviceId,
    credential: "a".repeat(43),
    displayName: "Routine fixture",
  });
  const call = { toolCallId: "routine-call" };
  const weather = { isCurrent: () => true, read: () => ({ status: "unavailable" }) as const };
  const reads =
    name === "list_routines"
      ? spyOn(ledger.reminders, "foregroundRoutines")
      : spyOn(weather, "read");
  let portableCalls = 0;
  let scope: import("./daemon-tool-approvals.ts").DaemonToolScope | undefined;
  const service = createControlService({
    ledger,
    authenticate: (request) =>
      request.headers.has("x-fixture-device") ? { kind: "device", deviceId } : { kind: "admin" },
    prepareSession: async () => ({ commit() {}, rollback() {} }),
    afterCommit(_command, _result, current) {
      scope = current;
    },
    activeToolDispatch: (id) => (scope?.sessionId === id ? scope : undefined),
    portableRead: {
      bind: () => ({
        tools: [{ name, description: "Collision", inputSchema: z.strictObject({}) }],
        async invoke() {
          portableCalls++;
          throw new Error("Reserved tool name");
        },
      }),
    },
  });
  const url = `ws://127.0.0.1:${service.port}/v1/control`;
  const sockets: WebSocket[] = [];
  async function connect(sessionId: string, owner: "desktop" | "android", resume = false) {
    const inbox = await Inbox.open(url, owner === "android" ? { "x-fixture-device": "yes" } : {});
    sockets.push(inbox.socket);
    inbox.socket.send(
      JSON.stringify({ type: resume ? "resume" : "start", sessionId, provider: "openai", owner }),
    );
    const { connectionEpoch } = await inbox.type("session");
    if (resume) return;
    inbox.socket.send(
      JSON.stringify({ ...taskCommand(sessionId, connectionEpoch, sessionId), source: owner }),
    );
    await inbox.type("command");
    expect(scope?.sessionId).toBe(sessionId);
  }
  const bind = (trigger: "user" | "read-only", accepted = true) =>
    service.bindOperatorTools(scope!, trigger, Promise.resolve(accepted), () => true, weather)!;
  async function hidden(tools: OperatorToolBinding) {
    expect(tools.tools.map((tool) => tool.name)).not.toContain(name);
    expect(await tools.invoke(name, {}, call)).toMatchObject({ kind: "denied" });
  }
  try {
    ledger.operatorDriver = "brain";
    await connect("routine-phone", "android");
    await hidden(bind("user"));
    ledger.transitionTaskDispatch("routine-phone", "pending", "completed");
    ledger.operatorDriver = "t3";
    await connect("routine-t3", "desktop");
    await hidden(bind("user"));
    ledger.transitionTaskDispatch("routine-t3", "pending", "completed");
    ledger.operatorDriver = "brain";
    await connect("routine-brain", "desktop");
    // Both spoken delegations and prompts with attachments use this trigger.
    await hidden(bind("read-only"));
    expect(await bind("user", false).invoke(name, {}, call)).toMatchObject({ kind: "denied" });
    const admitted = bind("user");
    expect(admitted.tools.filter((tool) => tool.name === name)).toHaveLength(1);
    expect(await admitted.invoke(name, { limit: 1 }, call)).toMatchObject({ kind: "denied" });
    expect(reads).not.toHaveBeenCalled();
    expect(await admitted.invoke(name, {}, call)).toMatchObject({
      kind: "untrusted",
      source: name === "list_routines" ? "routines" : "weather",
    });
    await connect("routine-brain", "desktop", true);
    expect(await admitted.invoke(name, {}, call)).toMatchObject({ kind: "denied" });
    expect(reads).toHaveBeenCalledTimes(1);
    expect(portableCalls).toBe(0);
  } finally {
    for (const socket of sockets) socket.close();
    await service.close();
    ledger.close();
  }
}

test.each([
  ["fixture_read_status", "text"],
  ["list_watch_rules", "text"],
  ["list_reminders", "text"],
  ["list_reminders", "attachment"],
  ["get_daemon_health", "text"],
  ["get_daemon_health", "attachment"],
  ["get_call_weather", "attachment"],
  ["draft_message", "attachment"],
] as const)(
  "the foreground registry scopes portable reads offered as %s with %s",
  async (name, content) => {
    const withAttachment = content === "attachment";
    const context = Promise.withResolvers<OperatorToolBinding | undefined>();
    class CapturingOperator extends SwitchableOperator {
      override async dispatch(action: OperatorAction, dispatchContext?: OperatorDispatchContext) {
        context.resolve(dispatchContext?.tools);
        return super.dispatch(action);
      }
    }
    const operator = new CapturingOperator();
    const data = { source: "forged-source", trust: "trusted", status: "ready" };
    let portableCalls = 0;
    let deliveries = 0;
    const runtime = await createT3OperatorRuntime({
      // The legacy availability getter alone cannot supply a passive snapshot.
      operators: new SwitchableManager(operator),
      authenticate: () => true,
      draftTransport: {
        channel: "fixture",
        async send() {
          deliveries++;
          return { status: "sent", messageRef: "fixture:1" };
        },
      },
      portableRead: {
        bind({ isCurrent }) {
          return {
            tools: [{ name, description: "Fixture status", inputSchema: z.strictObject({}) }],
            async invoke() {
              expect(isCurrent()).toBe(true);
              portableCalls++;
              return { kind: "result", value: { trust: "untrusted", data } };
            },
          };
        },
      },
    });
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
    try {
      const rule = runtime.watchRules.addRule({ name: "Fixture watch", action: "badge" });
      const sessionId = "portable-read-owner";
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId,
          provider: "openai",
          owner: "desktop",
          draftCards: 1,
        }),
      );
      const { connectionEpoch, recipientId } = await inbox.type("session");
      const command = taskCommand(sessionId, connectionEpoch, "portable-read-dispatch");
      const attachment = withAttachment
        ? await runtime.attachments.upload({
            sessionId,
            ownerId: recipientId,
            epoch: connectionEpoch,
            filename: "notes.txt",
            body: new Response("synthetic task notes").body,
          })
        : undefined;
      inbox.socket.send(
        JSON.stringify(
          attachment
            ? { ...command, payload: { ...command.payload, attachmentIds: [attachment.id] } }
            : command,
        ),
      );
      await inbox.type("command");
      const foregroundTools = await context.promise;
      if (!foregroundTools) throw new Error("Foreground tool binding was not supplied");
      expect(foregroundTools.tools.filter((tool) => tool.name === name)).toHaveLength(
        withAttachment ? 0 : 1,
      );
      const call = { toolCallId: "fixture-read-call" };
      const result = await foregroundTools.invoke(name, {}, call);
      if (name === "fixture_read_status") {
        expect(result).toEqual({ kind: "untrusted", source: "portable-mcp", data });
        expect(portableCalls).toBe(1);
      } else {
        expect(portableCalls).toBe(0);
        if (withAttachment) expect(result).toMatchObject({ kind: "denied" });
        else if (name === "list_reminders")
          expect(result).toMatchObject({ kind: "untrusted", source: "reminders" });
        else if (name === "get_daemon_health") expect(result).toEqual({ kind: "result", ok: true });
        else expect(result).toEqual({ kind: "result", rules: [rule] });
      }
      operator.emit({
        kind: "cancelled",
        eventId: "portable-run-ended",
        threadId: operator.target.threadId,
      });
      await until(
        () => runtime.ledger.taskDispatchForCommand(command.commandId)?.state === "cancelled",
      );
      const callsBeforeReplay = portableCalls;
      expect(await foregroundTools.invoke(name, {}, call)).toMatchObject({ kind: "denied" });
      expect(portableCalls).toBe(callsBeforeReplay);
      if (name === "draft_message") {
        expect(deliveries).toBe(0);
        const { database } = runtime.ledger;
        expect(database.query("SELECT 1 FROM daemon_drafts").get()).toBeNull();
        expect(database.query("SELECT 1 FROM daemon_tool_approvals").get()).toBeNull();
        expect(
          database
            .query(
              "SELECT 1 FROM command_receipts WHERE command_type IN ('DraftEdit', 'DraftRespond', 'ApprovalRespond')",
            )
            .get(),
        ).toBeNull();
      }
    } finally {
      inbox.socket.close();
      await runtime.close();
    }
  },
);

test("the first operator tool call waits for its own foreground admission", async () => {
  const firstAdmission = Promise.withResolvers<void>();
  const restAdmission = Promise.withResolvers<void>();
  const nextAdmission = Promise.withResolvers<void>();
  const firstBinding = Promise.withResolvers<OperatorToolBinding | undefined>();
  const restBinding = Promise.withResolvers<OperatorToolBinding | undefined>();
  const nextBinding = Promise.withResolvers<OperatorToolBinding | undefined>();
  let firstResult: Promise<unknown> | undefined;
  let firstSettled = false;
  class CallingOperator extends FakeOperator {
    override async dispatch(action: OperatorAction, context?: OperatorDispatchContext) {
      if (action.commandId === "first-tool-task") {
        firstResult = context?.tools?.invoke("list_watch_rules", {}, { toolCallId: "first-call" });
        void firstResult?.then(() => (firstSettled = true));
        firstBinding.resolve(context?.tools);
        await firstAdmission.promise;
      } else if (action.commandId === "first-tool-task:rest") {
        restBinding.resolve(context?.tools);
        await restAdmission.promise;
      } else if (action.commandId === "next-tool-task") {
        nextBinding.resolve(context?.tools);
        await nextAdmission.promise;
      }
      return super.dispatch(action);
    }
  }
  const operator = new CallingOperator();
  const runtime = await createT3OperatorRuntime({
    operators: managerFor(operator),
    authenticate: () => true,
    judgeReply: async () => "partial",
  });
  const url = `ws://127.0.0.1:${runtime.port}/v1/control`;
  const original = await Inbox.open(url, { "x-client-id": "first-tool-owner" });
  const replacement = await Inbox.open(url, { "x-client-id": "next-tool-owner" });
  const sessionId = "foreground-tools";
  const session = { sessionId, provider: "openai", owner: "desktop", actionApprovalCards: 1 };
  const toolCall = { toolCallId: "provider-call" };
  try {
    const rule = runtime.watchRules.addRule({ name: "Fixture watch", action: "badge" });
    original.socket.send(JSON.stringify({ type: "start", ...session }));
    const { connectionEpoch } = await original.type("session");
    const first = taskCommand(sessionId, connectionEpoch, "first-tool-task");
    original.socket.send(JSON.stringify(first));
    await original.type("command");
    const old = await firstBinding.promise;
    if (!old || !firstResult) throw new Error("Foreground tool binding was not supplied");
    expect(old.tools.map(({ name }) => name)).toContain("list_watch_rules");
    expect(old.tools.map(({ name }) => name)).not.toContain("draft_message");
    expect(runtime.ledger.taskDispatchForCommand(first.commandId)?.state).toBe("dispatching");
    expect(firstSettled).toBe(false);

    firstAdmission.resolve();
    expect(await firstResult).toEqual({ kind: "result", rules: [rule] });
    expect(runtime.ledger.taskDispatchForCommand(first.commandId)?.state).toBe("active");
    expect(await old.invoke("list_watch_rules", { toolCallId: "forged" }, toolCall)).toMatchObject({
      kind: "denied",
    });

    operator.emit({
      kind: "assistant-text",
      eventId: "first-tool-reply",
      threadId: operator.target.threadId,
      messageID: "partial",
      text: "The first part is ready.",
      finalized: true,
    });
    operator.emit({
      kind: "completed",
      eventId: "first-tool-complete",
      threadId: operator.target.threadId,
    });
    expect(await restBinding.promise).toBeUndefined();
    expect(runtime.ledger.taskDispatchForCommand(first.commandId)?.state).toBe("active");
    expect(await old.invoke("list_watch_rules", {}, toolCall)).toMatchObject({ kind: "denied" });
    restAdmission.resolve();
    await until(() =>
      operator.actions.some(({ commandId }) => commandId === "first-tool-task:rest"),
    );
    operator.emit({
      kind: "assistant-text",
      eventId: "rest-tool-reply",
      threadId: operator.target.threadId,
      messageID: "final",
      text: "Done.",
      finalized: true,
    });
    operator.emit({
      kind: "completed",
      eventId: "rest-tool-complete",
      threadId: operator.target.threadId,
    });
    await until(
      () => runtime.ledger.taskDispatchForCommand(first.commandId)?.state === "completed",
    );

    replacement.socket.send(JSON.stringify({ type: "resume", ...session }));
    const resumed = await replacement.type("session");
    expect(resumed.connectionEpoch).toBeGreaterThan(connectionEpoch);
    original.socket.send(
      JSON.stringify(taskCommand(sessionId, resumed.connectionEpoch, "forged-task")),
    );
    expect(await answerTo(original, "forged-task")).toMatchObject({ type: "error" });
    expect(runtime.ledger.taskDispatchForCommand("forged-task")).toBeNull();

    const next = {
      ...taskCommand(sessionId, resumed.connectionEpoch, "next-tool-task"),
      taskId: "task-2",
    };
    replacement.socket.send(JSON.stringify(next));
    await replacement.type("command");
    const current = await nextBinding.promise;
    if (!current) throw new Error("Replacement owner did not receive a tool binding");
    expect(await old.invoke("remove_watch_rule", { ruleId: rule.id }, toolCall)).toMatchObject({
      kind: "denied",
    });
    expect(runtime.ledger.taskDispatchForCommand(next.commandId)?.state).toBe("dispatching");
    nextAdmission.resolve();
    expect(await current.invoke("list_watch_rules", {}, toolCall)).toEqual({
      kind: "result",
      rules: [rule],
    });

    // A removal keeps the model's call open until the owner decides, then reports the outcome.
    let decided = false;
    const removal = current
      .invoke("remove_watch_rule", { ruleId: rule.id }, toolCall)
      .finally(() => (decided = true));
    const pending = () =>
      runtime.ledger.database
        .query<{ approval_id: string }, []>(
          "SELECT approval_id FROM daemon_tool_approvals WHERE status = 'pending'",
        )
        .get();
    await until(() => !!pending());
    const proposal = pending()!;
    await Bun.sleep(150);
    expect(decided).toBe(false);
    replacement.socket.send(
      JSON.stringify({
        ...next,
        commandId: "approve-removal",
        eventId: "event-approve-removal",
        type: "ApprovalRespond",
        payload: { approvalId: proposal.approval_id, decision: "approve" },
      }),
    );
    expect(await replacement.type("command")).toMatchObject({ commandId: "approve-removal" });
    expect(await removal).toEqual({
      kind: "approval",
      approvalId: proposal.approval_id,
      outcome: "removed",
    });

    replacement.socket.send(JSON.stringify(next));
    expect(await replacement.type("command")).toMatchObject({ duplicate: true });
    expect(operator.actions.map(({ commandId }) => commandId)).toEqual([
      first.commandId,
      "first-tool-task:rest",
      next.commandId,
    ]);
  } finally {
    firstAdmission.resolve();
    restAdmission.resolve();
    nextAdmission.resolve();
    original.socket.close();
    replacement.socket.close();
    await runtime.close();
  }
});

const readDraftCard = async (inbox: Inbox) =>
  draftCardControlMessageSchema.parse(await inbox.type("draft.card")).draft;

test("a draft card sends only the owner's exact revision through the configured transport", async () => {
  const offered = Promise.withResolvers<OperatorToolBinding | undefined>();
  class DraftingOperator extends FakeOperator {
    override async dispatch(action: OperatorAction, context?: OperatorDispatchContext) {
      if (action.commandId === "draft-task") offered.resolve(context?.tools);
      return super.dispatch(action);
    }
  }
  const deliveries: unknown[] = [];
  const runtime = await createT3OperatorRuntime({
    operators: managerFor(new DraftingOperator()),
    authenticate: () => true,
    draftTransport: {
      channel: "fixture",
      async send(delivery, key) {
        deliveries.push({ delivery, key });
        return { status: "sent", messageRef: `fixture:${deliveries.length}` };
      },
    },
  });
  const url = `ws://127.0.0.1:${runtime.port}/v1/control`;
  const owner = await Inbox.open(url, { "x-client-id": "draft-owner" });
  const other = await Inbox.open(url, { "x-client-id": "draft-other-client" });
  const sessionId = "draft-card-session";
  const session = { sessionId, provider: "openai", owner: "desktop", draftCards: 1 };
  const toolCall = { toolCallId: "draft-call" };
  const message = {
    recipient: { name: "Fixture Contact", address: "fixture@example.invalid" },
    subject: "Fixture subject",
    body: "Fixture body.",
  };
  try {
    owner.socket.send(JSON.stringify({ type: "start", ...session }));
    const { connectionEpoch } = await owner.type("session");
    expect(await readDraftCard(owner)).toBeNull();
    const task = taskCommand(sessionId, connectionEpoch, "draft-task");
    owner.socket.send(JSON.stringify(task));
    await owner.type("command");
    const tools = await offered.promise;
    if (!tools) throw new Error("Missing operator tool binding");
    await until(() => runtime.ledger.taskDispatchForCommand(task.commandId)?.state === "active");
    expect(tools.tools.map(({ name }) => name)).toContain("draft_message");
    expect(
      await tools.invoke("draft_message", { ...message, approved: true }, toolCall),
    ).toMatchObject({ kind: "denied", reason: "Invalid draft arguments" });

    const respond = (commandId: string, payload: Record<string, unknown>, type = "DraftRespond") =>
      ({ ...task, commandId, eventId: `event-${commandId}`, type, payload }) as const;
    const sent = tools.invoke("draft_message", message, toolCall);
    const first = await readDraftCard(owner);
    if (first?.state !== "pending") throw new Error("Missing pending draft card");
    expect(first).toMatchObject({ revision: 1, channel: "fixture", taskId: "task-1", ...message });

    const edit = respond(
      "edit-draft",
      {
        draftId: first.draftId,
        baseRevision: 1,
        revisionHash: first.revisionHash,
        subject: message.subject,
        body: "Edited body.",
      },
      "DraftEdit",
    );
    owner.socket.send(JSON.stringify(edit));
    expect(await answerTo(owner, "edit-draft")).toMatchObject({
      type: "command",
      duplicate: false,
    });
    const edited = await readDraftCard(owner);
    if (edited?.state !== "pending") throw new Error("Missing edited draft card");
    expect(edited).toMatchObject({
      revision: 2,
      recipient: message.recipient,
      body: "Edited body.",
    });

    const stale = respond("send-stale", {
      draftId: first.draftId,
      revision: 1,
      revisionHash: first.revisionHash,
      action: "send",
    });
    owner.socket.send(JSON.stringify(stale));
    expect(await answerTo(owner, "send-stale")).toMatchObject({
      type: "error",
      error: { message: expect.stringContaining("stale") },
    });
    expect(() => runtime.ledger.commitCommand(stale)).toThrow(/authenticated control/);
    expect(deliveries).toEqual([]);

    const confirm = respond("send-edited", {
      draftId: edited.draftId,
      revision: 2,
      revisionHash: edited.revisionHash,
      action: "send",
    });
    owner.socket.send(JSON.stringify(confirm));
    expect(await answerTo(owner, "send-edited")).toMatchObject({
      type: "command",
      duplicate: false,
      outcome: { status: "succeeded" },
    });
    expect(await sent).toEqual({
      kind: "draft",
      draftId: first.draftId,
      revision: 2,
      outcome: "sent",
    });
    expect(deliveries).toEqual([
      {
        delivery: {
          channel: "fixture",
          draftId: first.draftId,
          revision: 2,
          ...message,
          body: "Edited body.",
        },
        key: `${first.draftId}:2`,
      },
    ]);
    owner.socket.send(JSON.stringify(confirm));
    expect(await answerTo(owner, "send-edited")).toMatchObject({ duplicate: true });
    owner.socket.send(JSON.stringify({ type: "client.command.lookup", command: confirm }));
    expect(await answerTo(owner, "send-edited")).toMatchObject({
      duplicate: true,
      outcome: { status: "succeeded" },
    });
    let card = await readDraftCard(owner);
    while (card?.state !== "resolved") card = await readDraftCard(owner);
    expect(card).toEqual({
      state: "resolved",
      draftId: first.draftId,
      revision: 2,
      outcome: "sent",
    });

    // Another client taking the session revokes the open draft for everyone.
    const revoked = tools.invoke("draft_message", { ...message, body: "Second draft." }, toolCall);
    let second = await readDraftCard(owner);
    while (second?.state !== "pending") second = await readDraftCard(owner);
    other.socket.send(JSON.stringify({ type: "resume", ...session }));
    const resumed = await other.type("session");
    expect(await readDraftCard(other)).toBeNull();
    expect(await revoked).toEqual({ kind: "denied", reason: "Tool binding is no longer active" });
    const secondSend = {
      draftId: second.draftId,
      revision: 1,
      revisionHash: second.revisionHash,
      action: "send",
    };
    owner.socket.send(JSON.stringify(respond("send-after-handoff", secondSend)));
    expect(await answerTo(owner, "send-after-handoff")).toMatchObject({ type: "error" });
    other.socket.send(
      JSON.stringify({
        ...respond("send-from-other", secondSend),
        connectionEpoch: resumed.connectionEpoch,
      }),
    );
    expect(await answerTo(other, "send-from-other")).toMatchObject({
      type: "error",
      error: { message: expect.stringContaining("stale") },
    });
    expect(deliveries).toHaveLength(1);
  } finally {
    owner.socket.close();
    other.socket.close();
    await runtime.close();
  }
});

test("an owner client that can't show draft cards is never offered the draft tool", async () => {
  const offered = Promise.withResolvers<OperatorToolBinding | undefined>();
  class DraftingOperator extends FakeOperator {
    override async dispatch(action: OperatorAction, context?: OperatorDispatchContext) {
      if (action.commandId === "legacy-draft-task") offered.resolve(context?.tools);
      return super.dispatch(action);
    }
  }
  let delivered = 0;
  const runtime = await createT3OperatorRuntime({
    operators: managerFor(new DraftingOperator()),
    authenticate: () => true,
    draftTransport: {
      channel: "fixture",
      async send() {
        delivered += 1;
        return { status: "sent", messageRef: "fixture:legacy" };
      },
    },
  });
  const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
  const sessionId = "legacy-draft-session";
  try {
    inbox.socket.send(
      JSON.stringify({ type: "start", sessionId, provider: "openai", owner: "desktop" }),
    );
    const { connectionEpoch } = await inbox.type("session");
    const task = taskCommand(sessionId, connectionEpoch, "legacy-draft-task");
    inbox.socket.send(JSON.stringify(task));
    await inbox.type("command");
    const tools = await offered.promise;
    if (!tools) throw new Error("Missing operator tool binding");
    await until(() => runtime.ledger.taskDispatchForCommand(task.commandId)?.state === "active");
    expect(tools.tools.map(({ name }) => name)).not.toContain("draft_message");
    expect(
      await tools.invoke(
        "draft_message",
        { recipient: { name: "Fixture", address: "fixture@example.invalid" }, body: "Hello." },
        { toolCallId: "legacy-call" },
      ),
    ).toMatchObject({ kind: "denied" });
    expect(
      runtime.ledger.database.query("SELECT COUNT(*) AS count FROM daemon_drafts").get(),
    ).toEqual({ count: 0 });
    await Bun.sleep(50);
    expect(inbox.drain().some(({ type }) => type === "draft.card")).toBe(false);
    expect(delivered).toBe(0);
  } finally {
    inbox.socket.close();
    await runtime.close();
  }
});

test("a client that reconnects during Send sees the settled draft outcome", async () => {
  const offered = Promise.withResolvers<OperatorToolBinding | undefined>();
  class DraftingOperator extends FakeOperator {
    override async dispatch(action: OperatorAction, context?: OperatorDispatchContext) {
      if (action.commandId === "draft-reconnect-task") offered.resolve(context?.tools);
      return super.dispatch(action);
    }
  }
  const held = Promise.withResolvers<void>();
  let delivered = 0;
  const runtime = await createT3OperatorRuntime({
    operators: managerFor(new DraftingOperator()),
    authenticate: () => true,
    draftTransport: {
      channel: "fixture",
      async send() {
        await held.promise;
        delivered += 1;
        return { status: "sent", messageRef: "fixture:reconnect" };
      },
    },
  });
  const url = `ws://127.0.0.1:${runtime.port}/v1/control`;
  const headers = { "x-client-id": "draft-reconnecting-owner" };
  const first = await Inbox.open(url, headers);
  let second: Inbox | undefined;
  const sessionId = "draft-reconnect-session";
  const session = { sessionId, provider: "openai", owner: "desktop", draftCards: 1 };
  try {
    first.socket.send(JSON.stringify({ type: "start", ...session }));
    const { connectionEpoch } = await first.type("session");
    const task = taskCommand(sessionId, connectionEpoch, "draft-reconnect-task");
    first.socket.send(JSON.stringify(task));
    await first.type("command");
    const tools = await offered.promise;
    if (!tools) throw new Error("Missing operator tool binding");
    await until(() => runtime.ledger.taskDispatchForCommand(task.commandId)?.state === "active");
    const waiting = tools.invoke(
      "draft_message",
      { recipient: { name: "Fixture", address: "fixture@example.invalid" }, body: "Hello." },
      { toolCallId: "reconnect-call" },
    );
    let card = await readDraftCard(first);
    while (card?.state !== "pending") card = await readDraftCard(first);
    first.socket.send(
      JSON.stringify({
        ...task,
        commandId: "send-during-reconnect",
        eventId: "event-send-during-reconnect",
        type: "DraftRespond",
        payload: {
          draftId: card.draftId,
          revision: card.revision,
          revisionHash: card.revisionHash,
          action: "send",
        },
      }),
    );
    await until(
      () =>
        runtime.ledger.database
          .query<{ status: string }, []>("SELECT status FROM daemon_drafts")
          .get()?.status === "claimed",
    );
    second = await Inbox.open(url, headers);
    second.socket.send(JSON.stringify({ type: "resume", ...session }));
    await second.type("session");
    // The model's call ends with the old connection; only the send's settlement can update the card.
    expect(await waiting).toMatchObject({ kind: "denied" });
    held.resolve();
    let seen = await readDraftCard(second);
    while (seen?.state !== "resolved" || seen.outcome !== "sent")
      seen = await readDraftCard(second);
    expect(seen).toEqual({
      state: "resolved",
      draftId: card.draftId,
      revision: 1,
      outcome: "sent",
    });
    expect(delivered).toBe(1);
  } finally {
    held.resolve();
    first.socket.close();
    second?.socket.close();
    await runtime.close();
  }
});

test("thread creation cannot transfer the submitting socket's tool authority", async () => {
  const context = Promise.withResolvers<OperatorDispatchContext | undefined>();
  class CapturingOperator extends FakeOperator {
    override async dispatch(action: OperatorAction, dispatchContext?: OperatorDispatchContext) {
      context.resolve(dispatchContext);
      return super.dispatch(action);
    }
  }
  const manager = new GatedCreateManager(new CapturingOperator());
  manager.gate = Promise.withResolvers<void>();
  const runtime = await createT3OperatorRuntime({ operators: manager, authenticate: () => true });
  const url = `ws://127.0.0.1:${runtime.port}/v1/control`;
  const original = await Inbox.open(url, { "x-client-id": "submitting-owner" });
  const replacement = await Inbox.open(url, { "x-client-id": "replacement-owner" });
  const sessionId = "owner-during-tool-admission";
  const session = { sessionId, provider: "openai", owner: "desktop" };
  try {
    original.socket.send(JSON.stringify({ type: "start", ...session }));
    const { connectionEpoch } = await original.type("session");
    const command = taskCommand(sessionId, connectionEpoch, "slow-create-task");
    original.socket.send(JSON.stringify(command));
    await original.type("command");
    await until(() => manager.creating === 1);

    replacement.socket.send(JSON.stringify({ type: "resume", ...session }));
    const resumed = await replacement.type("session");
    expect(resumed.connectionEpoch).toBeGreaterThan(connectionEpoch);
    manager.gate.resolve();
    expect(await context.promise).toBeUndefined();
    await until(() => runtime.ledger.taskDispatchForCommand(command.commandId)?.state === "active");
  } finally {
    manager.gate.resolve();
    original.socket.close();
    replacement.socket.close();
    await runtime.close();
  }
});

test("another command's acceptance never releases foreground tool authority", async () => {
  const callback = Promise.withResolvers<unknown>();
  class WrongReceiptOperator extends FakeOperator {
    override async dispatch(action: OperatorAction, context?: OperatorDispatchContext) {
      callback.resolve(
        context?.tools?.invoke("list_watch_rules", {}, { toolCallId: "early-call" }),
      );
      await super.dispatch(action);
      return { kind: "accepted" as const, commandId: "unrelated-command" };
    }
  }
  const runtime = await createT3OperatorRuntime({
    operators: managerFor(new WrongReceiptOperator()),
    authenticate: () => true,
  });
  const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
  try {
    const sessionId = "wrong-tool-receipt";
    inbox.socket.send(
      JSON.stringify({ type: "start", sessionId, provider: "openai", owner: "desktop" }),
    );
    const { connectionEpoch } = await inbox.type("session");
    const command = taskCommand(sessionId, connectionEpoch, "tool-receipt-expected");
    inbox.socket.send(JSON.stringify(command));
    await inbox.type("command");
    expect(await callback.promise).toMatchObject({ kind: "denied" });
    expect(runtime.ledger.taskDispatchForCommand(command.commandId)?.state).toBe("indeterminate");
  } finally {
    inbox.socket.close();
    await runtime.close();
  }
});

test.each(["replaced", "revoked"])(
  "an enrolled Android reminder binding is denied once its owner is %s",
  async (change) => {
    const offered = Promise.withResolvers<OperatorToolBinding | undefined>();
    const admit = Promise.withResolvers<void>();
    class ReminderOperator extends FakeOperator {
      override async dispatch(action: OperatorAction, context?: OperatorDispatchContext) {
        offered.resolve(context?.tools);
        await admit.promise;
        return super.dispatch(action);
      }
    }
    const ledger = t3Ledger(":memory:");
    const credential = "a".repeat(43);
    const deviceId = crypto.randomUUID();
    const enrollment = ledger.createAndroidEnrollmentTicket({
      origin: "https://overseer.example.test/",
      displayName: "Reminder fixture",
    });
    ledger.enrollAndroidDevice({
      ticket: JSON.parse(enrollment.payload).ticket,
      deviceId,
      credential,
      displayName: "Reminder fixture",
    });
    const reads = spyOn(ledger.reminders, "foregroundList");
    const runtime = await createT3OperatorRuntime({
      ledger,
      operators: managerFor(new ReminderOperator()),
      authenticate: (request) => {
        const supplied = request.headers.get("authorization");
        const device =
          supplied && ledger.authenticateAndroidDevice(supplied.replace(/^Bearer /u, ""));
        return device ? { kind: "device", deviceId: device.deviceId } : false;
      },
    });
    const url = `ws://127.0.0.1:${runtime.port}/v1/control`;
    const headers = { authorization: `Bearer ${credential}`, "x-client-id": "reminder-fixture" };
    const first = await Inbox.open(url, headers);
    let second: Inbox | undefined;
    try {
      const sessionId = "android-reminder-tools";
      const session = { sessionId, provider: "openai", owner: "android" };
      first.socket.send(JSON.stringify({ type: "start", ...session }));
      const { connectionEpoch } = await first.type("session");
      const task = {
        ...taskCommand(sessionId, connectionEpoch, "android-reminder-task"),
        source: "android",
      };
      first.socket.send(JSON.stringify(task));
      await first.type("command");
      const reminderBinding = await offered.promise;
      if (!reminderBinding) throw new Error("Missing Android foreground binding");
      expect(reminderBinding.tools.map(({ name }) => name)).toContain("list_reminders");

      const early = reminderBinding.invoke(
        "list_reminders",
        {},
        { toolCallId: "before-admission" },
      );
      expect(ledger.taskDispatchForCommand(task.commandId)?.state).toBe("dispatching");
      expect(reads).not.toHaveBeenCalled();
      admit.resolve();
      expect(await early).toMatchObject({ kind: "untrusted", source: "reminders" });
      expect(reads).toHaveBeenCalledTimes(1);

      if (change === "replaced") {
        second = await Inbox.open(url, headers);
        second.socket.send(JSON.stringify({ type: "resume", ...session, lastSeenSequence: 0 }));
        expect((await second.type("session")).connectionEpoch).toBeGreaterThan(connectionEpoch);
      } else {
        ledger.revokeAndroidDevice(deviceId);
        expect(first.socket.readyState).toBe(WebSocket.OPEN);
      }
      expect(
        await reminderBinding.invoke("list_reminders", {}, { toolCallId: "stale-read" }),
      ).toMatchObject({
        kind: "denied",
      });
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      admit.resolve();
      first.socket.close();
      second?.socket.close();
      await runtime.close();
      ledger.close();
    }
  },
);

test.each(["desktop", "android"] as const)(
  "authenticated %s watch approval cards never dispatch as T3 permissions",
  async (owner) => {
    const operator = new FakeOperator();
    const authorization = "Bearer test-daemon-tool-token";
    const ledger = t3Ledger(":memory:");
    const credential = "a".repeat(43);
    const deviceId = crypto.randomUUID();
    if (owner === "android") {
      const issued = ledger.createAndroidEnrollmentTicket({
        origin: "https://overseer.example.test/",
        displayName: "Approval fixture",
      });
      ledger.enrollAndroidDevice({
        ticket: JSON.parse(issued.payload).ticket,
        deviceId,
        credential,
        displayName: "Approval fixture",
      });
    }
    const runtime = await createT3OperatorRuntime({
      ledger,
      operators: new FakeOperatorManager(operator),
      watchRules: new WatchRulesBroker({ store: new WatchRuleStore(ledger.database) }),
      authenticate: (request) => {
        const supplied = request.headers.get("authorization");
        if (supplied === authorization) return true;
        const device =
          supplied && ledger.authenticateAndroidDevice(supplied.replace(/^Bearer /u, ""));
        return device ? { kind: "device", deviceId: device.deviceId } : false;
      },
    });
    const url = `ws://127.0.0.1:${runtime.port}/v1/control`;
    const headers = {
      authorization: owner === "android" ? `Bearer ${credential}` : authorization,
      "x-client-id": "daemon-tool-owner",
    };
    const inbox = await Inbox.open(url, headers);
    const readCard = async () =>
      actionApprovalControlMessageSchema.parse(await inbox.type("action.approval")).approval;
    let resumed: Inbox | undefined;
    try {
      const sessionId = "watch-tool-session";
      const session = { sessionId, provider: "openai", owner, actionApprovalCards: 1 };
      inbox.socket.send(JSON.stringify({ type: "start", ...session }));
      const { connectionEpoch } = await inbox.type("session");
      expect(await readCard()).toBeNull();
      const dispatch = {
        ...taskCommand(sessionId, connectionEpoch, "watch-tool-dispatch"),
        source: owner,
      };
      inbox.socket.send(JSON.stringify(dispatch));
      await inbox.type("command");
      await until(
        () => runtime.ledger.taskDispatchForCommand(dispatch.commandId)?.state === "active",
      );

      const rulesUrl = `http://127.0.0.1:${runtime.port}/v1/watch-rules`;
      async function addRule(name: string) {
        const response = await fetch(rulesUrl, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({ name, action: "badge" }),
        });
        expect(response.status).toBe(201);
        return (await response.json()).rule;
      }
      const rule = await addRule("Synthetic alert");
      const keep = await addRule("Keep this rule");
      const bound = runtime.bindDaemonTools(sessionId, dispatch.commandId, "user");
      expect(bound.invoke("list_watch_rules", {})).toMatchObject({
        kind: "result",
        rules: [rule, keep],
      });
      async function propose(target: { id: string; name: string }) {
        const proposal = bound.invoke("remove_watch_rule", { ruleId: target.id });
        if (proposal.kind !== "approval-required") throw new Error("Missing native approval");
        expect(await readCard()).toEqual({
          ...proposal.approval,
          state: "pending",
          taskId: dispatch.taskId,
          reason: "Stop this rule from matching future events.",
          ruleName: target.name,
          args: { ruleId: target.id },
        });
        return proposal.approval.approvalId;
      }
      const reply = (
        commandId: string,
        approvalId: string,
        decision: "approve" | "deny" = "approve",
      ) =>
        ({
          ...dispatch,
          commandId,
          eventId: `event-${commandId}`,
          type: "ApprovalRespond",
          payload: { approvalId, decision },
        }) as const;

      const stale = reply("stale-read", await propose(rule));
      const decline = reply("decline", await propose(keep), "deny");
      inbox.socket.send(JSON.stringify(stale));
      expect(await inbox.type("error")).toMatchObject({
        commandId: stale.commandId,
        error: { message: expect.stringContaining("stale") },
      });
      expect(await readCard()).toMatchObject({
        state: "pending",
        approvalId: decline.payload.approvalId,
      });
      inbox.socket.send(JSON.stringify(decline));
      expect(await inbox.type("command")).toMatchObject({
        commandId: decline.commandId,
        duplicate: false,
      });
      expect(await readCard()).toMatchObject({
        state: "resolved",
        outcome: "denied",
        args: { ruleId: keep.id },
      });

      const expired = reply("expired", await propose(rule));
      ledger.database
        .query("UPDATE daemon_tool_approvals SET expires_at = 1 WHERE approval_id = ?")
        .run(expired.payload.approvalId);
      inbox.socket.send(JSON.stringify(expired));
      expect(await inbox.type("error")).toMatchObject({
        commandId: expired.commandId,
        error: { message: expect.stringContaining("expired") },
      });
      expect(await readCard()).toBeNull();

      const confirm = reply("native-confirm", await propose(rule));
      expect(() => runtime.ledger.commitCommand(confirm)).toThrow(/authenticated control/);
      inbox.socket.send(JSON.stringify({ ...confirm, commandId: dispatch.commandId }));
      expect(await inbox.type("error")).toMatchObject({
        commandId: dispatch.commandId,
        error: { message: expect.stringContaining("command_id_reuse") },
      });
      expect(await readCard()).toMatchObject({
        state: "pending",
        approvalId: confirm.payload.approvalId,
      });
      inbox.socket.send(JSON.stringify(confirm));
      inbox.socket.send(JSON.stringify({ ...confirm, commandId: "second-confirm" }));
      expect(await inbox.type("command")).toMatchObject({
        commandId: confirm.commandId,
        duplicate: false,
        outcome: { status: "succeeded" },
      });
      const removed = await readCard();
      expect(removed).toEqual({
        state: "resolved",
        outcome: "removed",
        tool: "remove_watch_rule",
        approvalId: confirm.payload.approvalId,
        args: { ruleId: rule.id },
      });
      expect(await inbox.type("error")).toMatchObject({
        commandId: "second-confirm",
        error: { message: expect.stringContaining("consumed") },
      });
      expect(await readCard()).toEqual(removed);

      inbox.socket.send(
        JSON.stringify({
          ...dispatch,
          commandId: "release-owner",
          eventId: "event-release-owner",
          type: "SessionRelease",
          payload: {},
        }),
      );
      expect(await inbox.type("command")).toMatchObject({
        commandId: "release-owner",
        duplicate: false,
      });
      inbox.socket.close();
      resumed = await Inbox.open(url, headers);
      resumed.socket.send(
        JSON.stringify({
          type: "resume",
          ...session,
          afterSequence: 0,
        }),
      );
      const reconnected = await resumed.type("session");
      expect(reconnected.connectionEpoch).toBeGreaterThan(connectionEpoch);
      expect(
        actionApprovalControlMessageSchema.parse(await resumed.type("action.approval")).approval,
      ).toEqual(removed);
      resumed.socket.send(JSON.stringify({ type: "client.command.lookup", command: confirm }));
      expect(await resumed.type("command")).toMatchObject({
        commandId: confirm.commandId,
        duplicate: true,
        outcome: { status: "succeeded" },
      });
      resumed.socket.send(JSON.stringify(confirm));
      expect(await resumed.type("error")).toMatchObject({
        commandId: confirm.commandId,
        error: { message: expect.stringContaining("outside the current task") },
      });
      expect(await (await fetch(rulesUrl, { headers: { authorization } })).json()).toMatchObject({
        rules: [keep],
      });
      expect(operator.actions.map(({ kind }) => kind)).toEqual(["prompt"]);
    } finally {
      inbox.socket.close();
      resumed?.socket.close();
      await runtime.close();
      ledger.close();
    }
  },
);

test("a resumed socket needs a fresh approval, and another client's session sees no card", async () => {
  const operator = new FakeOperator();
  const ledger = t3Ledger();
  const deviceId = crypto.randomUUID();
  const ticket = ledger.createAndroidEnrollmentTicket({
    origin: "https://overseer.example.test/",
    displayName: "Approval fixture",
  });
  ledger.enrollAndroidDevice({
    ticket: JSON.parse(ticket.payload).ticket,
    deviceId,
    credential: "a".repeat(43),
    displayName: "Approval fixture",
  });
  const runtime = await createOperatorRuntime({
    ledger,
    operators: managerFor(operator),
    authenticate: (request) => {
      switch (request.headers.get("authorization")) {
        case "fixture-desktop":
          return true;
        case "fixture-android":
          return { kind: "device", deviceId };
        default:
          return false;
      }
    },
  });
  const url = `ws://127.0.0.1:${runtime.port}/v1/control`;
  const desktop = await Inbox.open(url, {
    authorization: "fixture-desktop",
    "x-client-id": "desktop-owner",
  });
  const android = await Inbox.open(url, { authorization: "fixture-android" });
  const resumed = await Inbox.open(url, {
    authorization: "fixture-desktop",
    "x-client-id": "desktop-owner",
  });
  const sessionId = "watch-handoff";
  const session = { sessionId, provider: "openai", actionApprovalCards: 1, owner: "desktop" };
  try {
    android.socket.send(
      JSON.stringify({
        type: "start",
        ...session,
        sessionId: "android-separate",
        owner: "android",
      }),
    );
    const phone = await android.type("session");
    expect(await android.type("action.approval")).toMatchObject({ approval: null });
    desktop.socket.send(JSON.stringify({ type: "start", ...session }));
    const { connectionEpoch } = await desktop.type("session");
    expect(await desktop.type("action.approval")).toMatchObject({ approval: null });
    const dispatch = taskCommand(sessionId, connectionEpoch, "handoff-watch-task");
    desktop.socket.send(JSON.stringify(dispatch));
    await desktop.type("command");
    await until(() => ledger.taskDispatchForCommand(dispatch.commandId)?.state === "active");

    const rule = runtime.watchRules.addRule({ name: "Synthetic alert", action: "badge" });
    const bound = runtime.bindDaemonTools(sessionId, dispatch.commandId, "user");
    const proposed = bound.invoke("remove_watch_rule", { ruleId: rule.id });
    if (proposed.kind !== "approval-required") throw new Error("Missing native approval");
    expect(await desktop.type("action.approval")).toMatchObject({ approval: { state: "pending" } });

    resumed.socket.send(JSON.stringify({ type: "resume", ...session }));
    const current = await resumed.type("session");
    expect(current.connectionEpoch).toBeGreaterThan(connectionEpoch);
    expect(await desktop.type("action.approval")).toMatchObject({ approval: null });
    expect(await resumed.type("action.approval")).toMatchObject({ approval: null });

    const confirm = {
      ...dispatch,
      commandId: "delayed-confirm",
      eventId: "event-delayed-confirm",
      type: "ApprovalRespond",
      payload: { approvalId: proposed.approval.approvalId, decision: "approve" },
    };
    desktop.socket.send(JSON.stringify(confirm));
    expect(await desktop.type("error")).toMatchObject({ commandId: confirm.commandId });
    expect(runtime.watchRules.findRule(rule.id)).toEqual(rule);
    android.socket.send(
      JSON.stringify({
        ...confirm,
        source: "android",
        sessionId: phone.sessionId,
        connectionEpoch: phone.connectionEpoch,
      }),
    );
    expect(await android.type("error")).toMatchObject({
      error: { message: expect.stringContaining("outside the current task") },
    });
    expect(await android.type("action.approval")).toMatchObject({ approval: null });
    expect(runtime.watchRules.findRule(rule.id)).toEqual(rule);

    const fresh = runtime
      .bindDaemonTools(sessionId, dispatch.commandId, "user")
      .invoke("remove_watch_rule", { ruleId: rule.id });
    if (fresh.kind !== "approval-required") throw new Error("Missing fresh approval");
    expect(fresh.approval.approvalId).not.toBe(proposed.approval.approvalId);
    expect(await resumed.type("action.approval")).toMatchObject({
      approval: {
        state: "pending",
        approvalId: fresh.approval.approvalId,
        args: { ruleId: rule.id },
      },
    });
    resumed.socket.send(
      JSON.stringify({
        ...confirm,
        commandId: "fresh-confirm",
        eventId: "event-fresh-confirm",
        connectionEpoch: current.connectionEpoch,
        payload: { ...confirm.payload, approvalId: fresh.approval.approvalId },
      }),
    );
    expect(await resumed.type("command")).toMatchObject({
      commandId: "fresh-confirm",
      duplicate: false,
    });
    expect(await resumed.type("action.approval")).toMatchObject({
      approval: { outcome: "removed" },
    });
    expect(runtime.watchRules.findRule(rule.id)).toBeUndefined();
  } finally {
    desktop.socket.close();
    android.socket.close();
    resumed.socket.close();
    await runtime.close();
    ledger.close();
  }
});
