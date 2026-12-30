import { describe, expect, test } from "bun:test";
import type { Claim } from "./hindsight-recall.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import type {
  OperatorAction,
  OperatorDispatchContext,
  OperatorToolBinding,
} from "@overseer/operator-contract";
import { Ledger } from "./ledger.ts";
import type { TandemPicker } from "@overseer/provider-openai";
import { createOperatorRuntime } from "./runtime.ts";
import {
  BRAIN_PROJECT_ID,
  brainFromEnvironment,
  DEFAULT_BRAIN_MODEL,
  OperatorDrivers,
} from "./operator-drivers.ts";
import { LazyT3OperatorManager } from "./t3-operator-manager.ts";
import type { ResolvedTandem, TandemSelection } from "./subagents-config.ts";
import { TaskEffortChoices } from "./task-effort-choice.ts";
import { BRAIN_PROVIDER } from "@overseer/brain-operator";
import { fixtureCredentials, startCodexSseFixture } from "@overseer/brain-operator/testing";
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
  operatorReply,
  operatorFinish,
} from "./runtime-fixture.ts";

cleanUpRuntimeDatabases();

const CONVERSATION = [
  "Her: Irma's birthday is on Saturday the 29th.",
  "Kate: Anything planned?",
  "Her: Dinner at Casa Lumbre at 8.",
].join("\n");

async function backgroundCall(
  options: {
    whatsappRead?: Parameters<typeof createOperatorRuntime>[0]["whatsappRead"];
    /** What memory answers to a question for the call. */
    recall?: (query: string) => Promise<(string | Claim)[]>;
    /** How long a read may take, in place of the usual limit. */
    timeoutMs?: number;
  } = {},
) {
  const manager = new FakeOperatorManager(new FakeOperator());
  const openAiRealtime = new FakeOpenAiRealtime();
  const reads: FakeOperator[] = [];
  const runtime = await createT3OperatorRuntime({
    operators: manager,
    openAiRealtime,
    backgroundReads: options.recall
      ? undefined
      : {
          async context() {
            const operator = new FakeOperator("read-" + reads.length);
            reads.push(operator);
            return { operator, async close() {} };
          },
        },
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
    ...(options.timeoutMs !== undefined && { quietPrepTimeoutMs: options.timeoutMs }),
  });
  const { inbox, session } = await startSession(runtime);
  await openAiCall(runtime, "POST", { connectionEpoch: session.connectionEpoch });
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
  const answer = async (index: number, text: string) => {
    await until(() => reads[index]?.actions.length);
    const read = reads[index]!;
    operatorReply(read, "result", text);
    operatorFinish(read, "done");
  };
  const close = async () => {
    inbox.socket.close();
    await runtime.close();
  };
  return { runtime, openAiRealtime, manager, prepare, reset, close, reads, answer };
}

const said = (text: string, minute: number): Claim => ({
  text,
  sourceRole: "user",
  eventTime: `2026-03-01T10:0${minute}:00.000Z`,
});

describe("background notes and a Reset", () => {
  test("the new thread gets what was found since, and what still waits outside the conversation", async () => {
    const call = await backgroundCall({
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
      await call.answer(0, "The kayak is ready (mail)");
      await heard("kayak");
      await call.reset();
      await until(() => forgotten.length === 1);
      expect(forgotten).toEqual(["voice-1"]);
      await call.prepare("Her: Order the tulips.");
      await call.answer(1, "The tulips arrive tomorrow (mail)");
      await heard("tulips");
      expect(JSON.stringify(call.reads[1]!.actions)).not.toContain("kayak");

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
      expect(prompt()!.text).toContain("The tulips arrive tomorrow (mail)");
      expect(prompt()!.text).not.toContain("From the conversation:");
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
    const call = await backgroundCall({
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
    const call = await backgroundCall({ recall: async () => bank });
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
      expect(call.openAiRealtime.backgrounds).toHaveLength(3);
    } finally {
      await call.close();
    }
  });

  test("a lookup that is under way stops, and one that waits never starts", async () => {
    const call = await backgroundCall();
    try {
      await call.prepare("Her: The surprise is a kayak.");
      await until(() => call.reads[0]?.actions.length);
      await call.prepare("Her: Hide the kayak behind the boathouse.");
      await call.reset();
      await until(() => call.reads[0]?.actions.some((action) => action.kind === "abort"));
      await call.prepare("Her: Order the tulips.");
      await call.answer(1, "Tulips are due tomorrow (calendar)");
      await until(() => call.openAiRealtime.backgrounds.length > 0);
      expect(call.openAiRealtime.backgrounds.map(({ brief }) => brief).join("\n")).not.toContain(
        "kayak",
      );
      expect(call.reads).toHaveLength(2);
      expect(JSON.stringify(call.reads[1]!.actions)).not.toContain("kayak");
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
  const call = await backgroundCall({ timeoutMs: 24 * 60 * 60_000 });
  try {
    await call.prepare(CONVERSATION, "look-1");
    await until(() => call.reads[0]?.actions.length);
    await call.prepare(`${CONVERSATION}\nHer: And book the table.`, "look-2");
    await call.runtime.handleOpenAiFunctionCall({
      voiceSessionId: "voice-1",
      providerSessionId: "rtc_voice_1",
      providerCallId: "again",
      name: "delegate_to_operator",
      instruction: "And book the table.",
      endsLook,
    });
    await call.answer(expected.requests - 1, "The table seats four (notes)");
    await until(() => call.openAiRealtime.backgrounds.length === 1);
    expect(call.reads).toHaveLength(expected.requests);
    expect(
      call.reads.flatMap((read) => read.actions.filter((action) => action.kind === "abort")),
    ).toHaveLength(expected.cancelled);
    expect(call.openAiRealtime.backgrounds).toHaveLength(1);
  } finally {
    await call.close();
  }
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
