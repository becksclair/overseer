/**
 * What the daemon does with a report that waits in the call until a part before it was compared with
 * what she had said herself, if the call changes meanwhile.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { FakeSocket } from "@overseer/provider-openai/testing";
import { until } from "@overseer/test-support";
import {
  authenticateDesktop,
  type GatewayOptions,
  liveGateway,
  openDesktop,
} from "./analysis-runtime-fixture.ts";
import {
  cleanUpRuntimeDatabases,
  createT3OperatorRuntime,
  FakeOperator,
  managerFor,
  operatorFail,
  operatorFinish,
  operatorReply,
  resetCommand,
  taskCommand,
} from "./runtime-fixture.ts";
import { PluginApprovals } from "./plugin-approvals.ts";
import { t3Ledger } from "./test-support.ts";
import { voiceNoteTag } from "./voice-note.ts";

afterEach(cleanUpRuntimeDatabases);

const QUESTION = "When does the courier come tomorrow?";
const COURIERS = "Two couriers come.";
const RESULT = "The courier comes tomorrow at 8:30.";
const WHICH = "Which courier do you mean?";
const SESSION = "voice-1";

/** She has answered a question herself, and the operator looks into it all the same. */
async function call(
  timing: GatewayOptions["timing"] = {},
  partialReplyDelayMs = 0,
  judgeQuiet?: GatewayOptions["judgeQuiet"],
) {
  const operator = new FakeOperator();
  const ledger = t3Ledger(":memory:");
  const waiting: ((verdict: "awaited") => void)[] = [];
  let isDecided = false;
  const { gateway, sockets } = liveGateway("live", {
    // The verdict comes when a test gives it, however long that takes.
    timing: { missedDelegationMs: 5, answeredHerselfMs: 2 ** 30, ...timing },
    workingNudges: "off",
    classify: async ({ dialogue }) => (dialogue.at(-1)!.text === QUESTION ? "delegate" : "none"),
    judgeHeard: async ({ isReplyDue }) => {
      // Whether they are leaving is read at every turn, and here they never are.
      if (isReplyDue) return { verdicts: [], mayBegin: false };
      const { promise, resolve } = Promise.withResolvers<"awaited">();
      if (isDecided) resolve("awaited");
      else waiting.push(resolve);
      return { verdicts: [await promise], mayBegin: false };
    },
    judgeQuiet,
    onOwnerBack: (back) => runtime.handleOwnerBack(back),
    onSidebandReconnected: (back) => runtime.handleOpenAiSidebandReconnected(back),
    onTurn: (turn) => runtime.recordVoiceTurn(turn),
    onAnalysisModeChanged: (change) => runtime.recordVoiceAnalysisMode(change),
    onStandby: (change) => runtime.recordVoiceStandby(change),
    onFunctionCall: (request) => runtime.handleOpenAiFunctionCall(request),
  });
  const errors: unknown[] = [];
  const runtime = await createT3OperatorRuntime({
    ledger,
    operators: managerFor(operator),
    openAiRealtime: gateway,
    authenticate: authenticateDesktop,
    partialReplyDelayMs,
    jobAlertTiming: { seenWaitMs: 0, reconnectWaitMs: 0, startDelayMs: 0 },
    onError: (error) => void errors.push(error),
  });
  // Live can send something before the daemon has taken a new connection up.
  let onConnected: ((socket: FakeSocket) => void) | undefined;
  const createCall = gateway.createCall.bind(gateway);
  gateway.createCall = async (...input) => {
    const created = await createCall(...input);
    onConnected?.(sockets.at(-1)!);
    return created;
  };
  const messages: Record<string, any>[] = [];
  const desktop = await openDesktop(runtime, { sessionId: SESSION, clientId: "desk" }, (message) =>
    messages.push(message),
  );
  expect((await desktop.offerCall({ supportsAnalysisSwap: true })).status).toBe(200);
  await until(() => sockets[0]?.onmessage);
  const socket = sockets[0]!;
  const push = (type: string, data: object = {}) =>
    socket.emit({ type, event_id: crypto.randomUUID(), ...data });
  await gateway.waitUntilConnected({ voiceSessionId: SESSION, providerSessionId: "live_1" });
  push("session.input_transcript.delta", { delta: QUESTION, start_ms: 1_000, end_ms: 2_000 });
  await until(() => operator.actions.length === 1);
  push("session.output_transcript.delta", {
    delta: "The courier comes at half past eight.",
    start_ms: 3_000,
    end_ms: 5_000,
  });
  const isRecorded = (wanted: string) =>
    ledger.replay(SESSION, 0).events.some(({ type }) => type === wanted);
  const callback = () =>
    ledger.database
      .query<{ state: string }, []>("SELECT callback_state AS state FROM delegations")
      .get()!.state;
  return {
    operator,
    gateway,
    ledger,
    messages,
    desktop,
    sockets,
    errors,
    push,
    callback,
    isRecorded,
    /** She has not told what is with the judge now nor, unless `isOnlyNow`, anything after it. */
    decide(isOnlyNow = false) {
      isDecided = !isOnlyNow;
      for (const resolve of waiting.splice(0)) resolve("awaited");
    },
    taskId: () =>
      ledger.database.query<{ id: string }, []>("SELECT task_id AS id FROM delegations").get()!.id,
    /** Whether the first connection is still there. */
    isUp: () => gateway.isCallActive({ voiceSessionId: SESSION, providerSessionId: "live_1" }),
    isStandby: () =>
      ledger
        .replay(SESSION, 0)
        .events.flatMap(({ type, payload }) => (type === "VoiceStandbyChanged" ? [payload] : []))
        .at(-1)?.standby === true,
    isJudged: () => until(() => waiting.length > 0),
    /** The operator cannot go on without an answer. */
    async ask() {
      operator.emit({
        kind: "question",
        eventId: "question",
        threadId: operator.target.threadId,
        requestId: "request-1",
        prompt: WHICH,
        questions: [{ header: "Courier", question: WHICH, options: [] }],
        verbatim: {},
      });
      await until(() => isRecorded("TaskQuestion"));
    },
    /** Analysis Mode has a connection of its own, and so has the call after it. */
    async swap(analysisSwap: "enter" | "exit", swapGeneration: number) {
      const count = sockets.length;
      const swap = { supportsAnalysisSwap: true, analysisSwap, swapGeneration };
      expect((await desktop.offerCall(swap)).ok).toBeTrue();
      await until(() => sockets.length > count);
    },
    /** The app connects again, for the same call or, after a hang-up, for a new one. */
    async reconnect() {
      const count = sockets.length;
      expect((await desktop.offerCall({ supportsAnalysisSwap: true })).ok).toBeTrue();
      await gateway.waitUntilConnected({
        voiceSessionId: SESSION,
        providerSessionId: `live_${count + 1}`,
      });
    },
    whenConnected: (act: typeof onConnected) => void (onConnected = act),
    /** What she is given to say, by default on the first connection. */
    spoken: (connection = 0) =>
      sockets[connection]!.sent.flatMap(({ type, content }) =>
        type === "session.commentary.append" ? [String(content)] : [],
      ),
    async [Symbol.asyncDispose]() {
      desktop.socket.close();
      await runtime.close();
    },
  };
}

test("a result that standby kept back is told once it is over", async () => {
  await using c = await call();
  operatorReply(c.operator, "reply", RESULT);
  await c.isJudged();
  operatorFinish(c.operator, "done");
  c.push("session.paused");
  c.decide();
  await until(() => c.callback() === "eligible");
  expect(c.spoken()).toEqual([]);
  c.push("session.resumed");
  await until(() => c.callback() === "sent");
  expect(c.spoken().filter((text) => text.includes(RESULT))).toHaveLength(1);
  expect(c.errors).toEqual([]);
});

test("that a result is older than what came of its card is said right before it, also after a compaction", async () => {
  using older = spyOn(PluginApprovals.prototype, "unknownAt").mockReturnValue(true);
  await using c = await call();
  operatorReply(c.operator, "reply", RESULT);
  operatorFinish(c.operator, "done");
  await c.isJudged();
  for (const usage_ratio of [0.95, 0.3])
    c.push("session.usage.updated", { context_window: { usage_ratio } });
  const { length: compactedAt } = c.sockets[0]!.sent;
  c.push("session.paused");
  await until(() => c.isStandby());
  c.decide();
  c.push("session.resumed");
  await until(() => c.spoken().length > 0);
  expect(older).toHaveBeenCalled();
  const given = c.sockets[0]!.sent.slice(compactedAt).map(({ content }) => String(content ?? ""));
  const at = (words: string) => given.findIndex((content) => content.includes(words));
  expect(at("before its author knew the latest")).toBeGreaterThanOrEqual(0);
  expect(at("before its author knew the latest")).toBeLessThan(at(RESULT));
});

test.each([
  ["a part", 0],
  ["the whole", 2 ** 30],
])("%s is asked what it does not know of the cards by when it was written", async (_, delayMs) => {
  const askedOf: number[] = [];
  using changed = spyOn(PluginApprovals.prototype, "changedSince").mockImplementation(
    (_session, _generation, writtenAt) => {
      askedOf.push(writtenAt);
      return { now: ["declined"], waits: { sameOne: false, newOne: false } };
    },
  );
  await using c = await call({}, delayMs);
  const given: (() => string | undefined)[] = [];
  const askedBefore: number[] = [];
  const give = c.gateway.sendFunctionOutput.bind(c.gateway);
  c.gateway.sendFunctionOutput = async (input) => {
    askedBefore.push(changed.mock.calls.length);
    given.push(input.changedSince!);
    return give(input);
  };
  const from = Date.now();
  operatorReply(c.operator, "reply", RESULT);
  await until(() => c.isRecorded("AssistantTurnFinal"));
  const writtenBy = Date.now();
  await until(() => Date.now() > writtenBy);
  if (delayMs) operatorFinish(c.operator, "done");
  await until(() => given.length === 1);
  // Only once somebody wants to know, since it can change as long as the text is open.
  expect(askedBefore).toEqual([0]);
  expect(given[0]!()).toContain("the owner said no to it");
  expect(askedOf[0]).toBeWithin(from, writtenBy + 1);
  c.decide();
});

test("what was told before that is not told again", async () => {
  await using c = await call();
  const first = COURIERS;
  operatorReply(c.operator, "first", first);
  await c.isJudged();
  c.decide(true);
  await until(() => c.spoken().length === 1);
  operatorReply(c.operator, "second", RESULT);
  await c.isJudged();
  c.push("session.paused");
  operatorFinish(c.operator, "done");
  await until(() => c.callback() === "eligible");
  c.decide();
  await Bun.sleep(0);
  c.push("session.resumed");
  await until(() => c.callback() === "sent");
  expect(c.spoken()).toHaveLength(2);
  expect(c.spoken()[1]).toContain(RESULT);
  expect(c.spoken()[1]).not.toContain(first);
});

test.each([
  ["the end", false],
  ["a part and the end", true],
])("nor when standby came while %s waited in the call", async (_what, isPartWaiting) => {
  await using c = await call();
  const first = COURIERS;
  operatorReply(c.operator, "first", first);
  await c.isJudged();
  c.decide(true);
  await until(() => c.spoken().length === 1);
  operatorReply(c.operator, "second", RESULT);
  if (isPartWaiting) await c.isJudged();
  operatorFinish(c.operator, "done");
  await until(() => c.callback() === "sending");
  await c.isJudged();
  c.push("session.paused");
  c.decide();
  await until(() => c.callback() === "eligible");
  expect(c.spoken()).toHaveLength(1);
  c.push("session.resumed");
  await until(() => c.callback() === "sent");
  expect(c.spoken()).toHaveLength(2);
  expect(c.spoken()[1]).toContain(RESULT);
  expect(c.spoken()[1]).not.toContain(first);
});

test.each([
  ["after its end was held back", true],
  ["before the work ended", false],
])("what was left to tell is forgotten when the call ends %s", async (_when, isHeldBack) => {
  const left = new Set<Map<unknown, unknown>>();
  const { set } = Map.prototype;
  // Nothing outside shows it: the daemon would only hold every such answer for as long as it runs.
  using _ = spyOn(Map.prototype, "set").mockImplementation(function (
    this: Map<unknown, unknown>,
    key,
    value,
  ) {
    if (value?.replies?.some(({ text }: { text: string }) => text === RESULT)) left.add(this);
    return set.call(this, key, value);
  });
  await using c = await call();
  operatorReply(c.operator, "first", "Two couriers come.");
  await c.isJudged();
  c.decide(true);
  await until(() => c.spoken().length === 1);
  if (isHeldBack) {
    operatorReply(c.operator, "second", RESULT);
    operatorFinish(c.operator, "done");
    await until(() => c.callback() === "sending");
    await c.isJudged();
    c.push("session.paused");
    c.decide();
    await until(() => c.callback() === "eligible");
    expect([...left].map(({ size }) => size)).toEqual([1]);
  }
  expect((await c.desktop.endCall()).ok).toBeTrue();
  if (!isHeldBack) {
    operatorReply(c.operator, "second", RESULT);
    operatorFinish(c.operator, "done");
  }
  // The result is kept for later instead, which is when this call is done with it.
  await until(() => c.ledger.database.query("SELECT 1 FROM late_outcome_candidates").get());
  expect([...left].map(({ size }) => size)).toEqual([0]);
  expect(c.spoken()).toHaveLength(1);
});

for (const event of ["error", "session.closed"]) {
  test(`an answer held in standby survives an exhausted account (${event})`, async () => {
    await using c = await call();
    operatorReply(c.operator, "reply", RESULT);
    await c.isJudged();
    operatorFinish(c.operator, "done");
    c.push("session.paused");
    c.decide();
    await until(() => c.callback() === "eligible");
    c.push(event, { error: { code: "credit_balance_exhausted" } });
    expect(c.isUp()).toBeFalse();
    await until(
      () => c.ledger.database.query("SELECT 1 FROM late_outcome_candidates").get(),
      "answer kept for later",
    );
    expect(c.spoken()).toEqual([]);
  });
}

test("a failure that standby kept back is told once it is over", async () => {
  await using c = await call();
  operatorReply(c.operator, "reply", RESULT);
  await c.isJudged();
  operatorFail(c.operator, "failed", "The calendar is offline.");
  // It is tried once more before it is told.
  await until(() => c.operator.actions.length === 2);
  operatorFail(c.operator, "failed again", "The calendar is offline.");
  await until(() => c.callback() === "sending");
  c.push("session.paused");
  c.decide();
  await until(() => c.callback() === "eligible");
  expect(c.spoken()).toEqual([]);
  c.push("session.resumed");
  await until(() => c.callback() === "sent");
  expect(c.spoken().filter((text) => text.includes("The calendar is offline."))).toHaveLength(1);
});

test.each([
  ["on the first attempt", undefined],
  ["again on the second", RESULT],
  ["on the first attempt, before the second repeated one that was told,", COURIERS],
])("a part %s that standby kept back is told with the failure", async (_when, repeated) => {
  await using c = await call();
  operatorReply(c.operator, "first", COURIERS);
  await c.isJudged();
  c.decide(true);
  await until(() => c.spoken().length === 1);
  operatorReply(c.operator, "second", RESULT);
  await c.isJudged();
  operatorFail(c.operator, "failed", "The calendar is offline.");
  await until(() => c.operator.actions.length === 2);
  if (repeated) operatorReply(c.operator, "third", repeated);
  operatorFail(c.operator, "failed again", "The calendar is offline.");
  await until(() => c.callback() === "sending");
  c.push("session.paused");
  c.decide();
  await until(() => c.callback() === "eligible");
  c.push("session.resumed");
  await until(() => c.callback() === "sent");
  expect(c.spoken()).toHaveLength(2);
  const told = c.spoken()[1]!;
  expect(told).toContain("The calendar is offline.");
  expect(told.split(RESULT)).toHaveLength(2);
  // What she was given before is not among it.
  expect(told).not.toContain(COURIERS);
});

test("a second part in the same words as one that was told is told as well", async () => {
  await using c = await call();
  operatorReply(c.operator, "first", "Done.");
  await c.isJudged();
  c.decide();
  await until(() => c.spoken().length === 1);
  operatorReply(c.operator, "second", "Done.");
  operatorFinish(c.operator, "done");
  await until(() => c.callback() === "sent");
  expect(c.spoken()).toHaveLength(2);
  expect(c.spoken()[1]).toEndWith("Done.");
});

test.each(["fails", "completes"])(
  "so is one of two in a failed attempt when the retry says it once and %s",
  async (how) => {
    await using c = await call();
    operatorReply(c.operator, "first", "Done.");
    await c.isJudged();
    c.decide(true);
    await until(() => c.spoken().length === 1);
    operatorReply(c.operator, "second", "Done.");
    await c.isJudged();
    c.push("session.paused");
    await until(() => c.isStandby());
    c.decide();
    operatorFail(c.operator, "failed", "The calendar is offline.");
    await until(() => c.operator.actions.length === 2);
    c.push("session.resumed");
    await until(() => !c.isStandby());
    operatorReply(c.operator, "third", COURIERS);
    await until(() => c.spoken().length === 2);
    operatorReply(c.operator, "fourth", "Done.");
    if (how === "fails") operatorFail(c.operator, "failed again", "The calendar is offline.");
    else operatorFinish(c.operator, "done");
    await until(() => c.callback() === "sent");
    expect(c.spoken().join("\n").split("Done.")).toHaveLength(3);
  },
);

test.each([
  ["fails", "The calendar is offline."],
  ["stops by itself", "stopped"],
])(
  "a part that came right before the work %s is told with that, and its note once",
  async (_how, why) => {
    await using c = await call();
    c.decide();
    const isFailure = why.startsWith("The");
    if (isFailure) {
      operatorFail(c.operator, "failed", why);
      await until(() => c.operator.actions.length === 2);
    }
    const tag = voiceNoteTag(SESSION);
    operatorReply(c.operator, "reply", `${RESULT}\n<${tag}>Ask if that suits them.</${tag}>`);
    if (isFailure) operatorFail(c.operator, "failed again", why);
    else
      c.operator.emit({
        kind: "cancelled",
        eventId: "cancelled",
        threadId: c.operator.target.threadId,
      });
    await until(() => c.callback() === "sent");
    expect(c.spoken().at(-1)).toContain(why);
    // The start of a long text comes in silent parts before the one that is spoken.
    const told = c.sockets[0]!.sent.map(({ content }) => String(content ?? "")).join("\n");
    expect(told.split(RESULT)).toHaveLength(2);
    expect(told.split("Ask if that suits them.")).toHaveLength(2);
  },
);

test("what rests on something that was taken back is not told when the work stops for that", async () => {
  await using c = await call();
  c.decide();
  operatorReply(c.operator, "reply", RESULT);
  c.operator.emit({
    kind: "cancelled",
    eventId: "cancelled",
    threadId: c.operator.target.threadId,
    reason: "source-withdrawn",
  });
  await until(() => c.callback() === "sent");
  expect(c.spoken()).toHaveLength(1);
  expect(c.spoken()[0]).not.toContain(RESULT);
});

test("nor is a part of it that waited in the call for a judgement", async () => {
  await using c = await call();
  operatorReply(c.operator, "reply", RESULT);
  await c.isJudged();
  c.operator.emit({
    kind: "cancelled",
    eventId: "cancelled",
    threadId: c.operator.target.threadId,
    reason: "source-withdrawn",
  });
  await Bun.sleep(0);
  c.decide();
  await until(() => c.callback() === "sent");
  expect(c.spoken()).toHaveLength(1);
  expect(c.spoken()[0]).not.toContain(RESULT);
});

test("a question that standby kept back is asked once it is over", async () => {
  await using c = await call();
  operatorReply(c.operator, "reply", RESULT);
  await c.isJudged();
  await c.ask();
  c.push("session.paused");
  c.decide();
  await Bun.sleep(0);
  expect(c.spoken()).toEqual([]);
  c.push("session.resumed");
  await until(() => c.spoken().length > 0);
  expect(c.spoken()).toEqual([expect.stringContaining(WHICH)]);
});

test.each([
  ["before Analysis Mode and was judged before its connection", "before"],
  ["before Analysis Mode and was judged on its connection", "during"],
  ["before Analysis Mode and was judged after it", "after"],
  ["during Analysis Mode", undefined],
])("a question that came %s is asked on the connection after that", async (_when, judged) => {
  await using c = await call();
  if (judged) {
    operatorReply(c.operator, "reply", RESULT);
    await c.isJudged();
    await c.ask();
  }
  expect((await c.desktop.setAnalysis({ active: true })).ok).toBeTrue();
  if (judged === "before") c.decide();
  await Bun.sleep(0);
  await c.swap("enter", 1);
  if (judged === "during") c.decide();
  if (!judged) await c.ask();
  await Bun.sleep(0);
  expect((await c.desktop.setAnalysis({ active: false })).ok).toBeTrue();
  await c.swap("exit", 2);
  if (judged === "after") c.decide();
  await until(() => c.spoken(2).length > 0);
  expect(c.spoken(2)).toEqual([expect.stringContaining(WHICH)]);
  expect([...c.spoken(0), ...c.spoken(1)]).toEqual([]);
});

test("a question that came in standby is asked once it is over", async () => {
  await using c = await call();
  c.push("session.paused");
  await until(() => c.isStandby());
  await c.ask();
  await Bun.sleep(0);
  expect(c.spoken()).toEqual([]);
  c.push("session.resumed");
  await until(() => c.spoken().length > 0);
  expect(c.spoken()).toEqual([expect.stringContaining(WHICH)]);
});

describe("a question of the operator", () => {
  type Call = Awaited<ReturnType<typeof call>>;
  const drops = async (c: Call) =>
    void expect((await c.desktop.endCall({ reason: "media-recovery" })).ok).toBeTrue();

  const waits = async (c: Call) => {
    c.push("session.paused");
    await until(() => c.isStandby());
    await c.ask();
    await Bun.sleep(0);
  };

  test.each<[string, (c: Call) => Promise<void>]>([
    ["came in standby, before the media dropped", async (c) => (await waits(c), drops(c))],
    [
      "came in standby, before the provider ended the session",
      async (c) => (await waits(c), c.push("session.closed")),
    ],
    ["came between two connections", async (c) => (await drops(c), c.ask())],
    [
      "was held when they hung up",
      async (c) => (await waits(c), void expect((await c.desktop.endCall()).ok).toBeTrue()),
    ],
  ])("that %s is asked on the next connection", async (_when, act) => {
    await using c = await call();
    await act(c);
    expect(c.spoken()).toEqual([]);
    await c.reconnect();
    await until(() => c.spoken(1).length > 0);
    expect(c.spoken(1)).toEqual([expect.stringContaining(WHICH)]);
    // Once it was asked, a further connection does not ask it again.
    await drops(c);
    await c.reconnect();
    await Bun.sleep(0);
    expect(c.spoken(2)).toEqual([]);
  });

  test("that came in Analysis Mode is asked on the next connection if the app never swapped", async () => {
    await using c = await call({ swapParkTimeoutMs: 1 });
    expect((await c.desktop.setAnalysis({ active: true })).ok).toBeTrue();
    await c.ask();
    expect((await c.desktop.setAnalysis({ active: false })).ok).toBeTrue();
    await until(() => !c.isUp());
    await c.reconnect();
    await until(() => c.spoken(1).length > 0);
    expect(c.spoken(1)).toEqual([expect.stringContaining(WHICH)]);
    expect(c.spoken()).toEqual([]);
  });

  test("that waits is not asked on a connection in standby from its start until that is over", async () => {
    await using c = await call();
    await drops(c);
    await c.ask();
    c.whenConnected((socket) => socket.emit({ type: "session.paused", event_id: "paused" }));
    await c.reconnect();
    await Bun.sleep(0);
    expect(c.isStandby()).toBeTrue();
    expect(c.spoken(1)).toEqual([]);
    c.sockets[1]!.emit({ type: "session.resumed", event_id: "resumed" });
    await until(() => c.spoken(1).length > 0);
    expect(c.spoken(1)).toEqual([expect.stringContaining(WHICH)]);
  });

  test("that was answered meanwhile is not asked on the next connection", async () => {
    await using c = await call();
    await waits(c);
    await drops(c);
    c.desktop.socket.send(
      JSON.stringify({
        ...taskCommand(SESSION, c.desktop.connectionEpoch, "answer"),
        taskId: c.taskId(),
        type: "QuestionRespond",
        payload: { questionId: "request-1", answers: [["The one at noon"]] },
      }),
    );
    await until(() => c.operator.actions.some(({ kind }) => kind === "question"));
    await c.reconnect();
    await Bun.sleep(0);
    expect(c.spoken(1)).toEqual([]);
  });
});

test("no Reset comes between a result and the call that waits to be given it", async () => {
  await using c = await call();
  operatorReply(c.operator, "reply", RESULT);
  await c.isJudged();
  operatorFinish(c.operator, "done");
  await until(() => c.callback() === "sending");
  const reset = (id: string) =>
    c.desktop.socket.send(JSON.stringify(resetCommand(SESSION, c.desktop.connectionEpoch, id)));
  reset("early");
  await until(() => JSON.stringify(c.messages).includes("outstanding delegation callback"));
  expect(c.ledger.operatorGeneration(SESSION)?.threadGeneration).toBe(1);
  c.decide();
  await until(() => c.callback() === "sent");
  expect(c.spoken().filter((text) => text.includes(RESULT))).toHaveLength(1);
  reset("late");
  await until(() => c.ledger.operatorGeneration(SESSION)?.threadGeneration === 2);
});

describe("while they have asked for a moment", () => {
  const MOMENT = "Hold on, someone is at the door.";
  const BACK = "I am back.";
  type Judge = NonNullable<GatewayOptions["judgeQuiet"]>;
  type Call = Awaited<ReturnType<typeof quietCall>>;
  /**
   * They want quiet from the moment they ask for it until they say anything else. What she said before
   * that can come after it here, since a turn is added once it has ended.
   */
  const lastWords = (dialogue: Parameters<Judge>[0]) =>
    dialogue.findLast(({ role }) => role === "user")?.text;
  const isMoment: Judge = async (dialogue) => lastWords(dialogue) === MOMENT;
  const quietCall = async ({
    partialReplyDelayMs = 2 ** 30,
    isDecided = true,
    judge = isMoment,
  } = {}) => {
    const c = await call({ quietJudgeMs: 2 ** 30 }, partialReplyDelayMs, judge);
    const says = (delta: string, start_ms: number, connection = 0) =>
      c.sockets[connection]!.emit({
        type: "session.input_transcript.delta",
        event_id: crypto.randomUUID(),
        delta,
        start_ms,
        end_ms: start_ms + 500,
      });
    const hasEnded = (words: string) =>
      until(() =>
        c.ledger
          .replay(SESSION, 0)
          .events.some(({ type, payload }) => type === "UserTurnFinal" && payload.text === words),
      );
    if (isDecided) c.decide();
    await hasEnded(QUESTION);
    says(MOMENT, 60_000);
    await hasEnded(MOMENT);
    const given = c.sockets[0]!.sent.length;
    return {
      ...c,
      says,
      hasEnded,
      finish() {
        operatorReply(c.operator, "reply", RESULT);
        operatorFinish(c.operator, "done");
      },
      sinceThen: () => c.sockets[0]!.sent.slice(given),
      /** How often she, or the app for her, was given the result to say, on all connections. */
      told: () =>
        c.sockets
          .flatMap(({ sent }) => sent)
          .filter(
            ({ type, content }) =>
              type === "session.commentary.append" && String(content).includes(RESULT),
          ).length +
        c.messages.filter(
          ({ type, delivery }) =>
            type === "client.delivery" && JSON.stringify(delivery).includes(RESULT),
        ).length,
      inbox: () => c.ledger.phoneErrands.listInboxItems({ kind: "job_result" }),
    };
  };
  /** A judge that has not decided on `words` until it is told what they want. */
  const undecidedOn = (words: string) => {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const asked = Promise.withResolvers<void>();
    const judge: Judge = (dialogue) => {
      if (lastWords(dialogue) !== words) return isMoment(dialogue);
      asked.resolve();
      return promise;
    };
    return { judge, resolve, isAsked: asked.promise };
  };
  /** A part of the result comes in, and the call takes it only later. */
  const partHeld = async (c: Call) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const give = c.gateway.sendFunctionOutput.bind(c.gateway);
    c.gateway.sendFunctionOutput = async (input) => {
      const outcome = await give(input);
      if (outcome === "held_back") resolve();
      return outcome;
    };
    operatorReply(c.operator, "held", COURIERS);
    await promise;
  };
  const lateOnes = (c: Call) =>
    c.ledger.database
      .query<{ information: string }, []>("SELECT information FROM late_outcome_candidates")
      .all();
  /** After the call the owner finds it once in the inbox, and no Reset is held up by it. */
  const isKeptForLater = async (c: Call) => {
    await until(() => c.inbox().length > 0);
    expect(c.inbox()).toHaveLength(1);
    expect(c.sockets.flatMap(({ sent }) => sent).map(({ content }) => content)).not.toContain(
      RESULT,
    );
    await until(() => c.callback() === "eligible");
    expect(c.errors).toEqual([]);
  };

  test("a result waits, and she knows nothing of it until they are back", async () => {
    await using c = await quietCall();
    c.finish();
    await until(() => c.callback() === "eligible");
    expect(JSON.stringify(c.sinceThen())).not.toContain(RESULT);
    // Their words last half a second up to when they arrive, and are to begin after it came in.
    const cameIn = Date.now();
    await until(() => Date.now() > cameIn + 500);
    c.says(BACK, 90_000);
    await until(() => c.callback() === "sent");
    expect(c.told()).toBe(1);
    // By then it is no longer new.
    const notes = c.sinceThen().filter(({ type }) => type === "session.thinking.append");
    expect(notes.map(({ content }) => content)).toContainEqual(
      expect.stringMatching(/What follows came in \d+ seconds ago/),
    );
    expect(c.errors).toEqual([]);
  });

  test("a result is told if they came back while it was compared with what she had said", async () => {
    await using c = await quietCall({ isDecided: false });
    c.finish();
    await c.isJudged();
    c.says(BACK, 90_000);
    await c.hasEnded(BACK);
    await Bun.sleep(0);
    expect(c.spoken()).toEqual([]);
    c.decide();
    await until(() => c.callback() === "sent");
    expect(c.told()).toBe(1);
  });

  test("so does a failure", async () => {
    await using c = await quietCall();
    operatorReply(c.operator, "reply", COURIERS);
    operatorFail(c.operator, "failed", "The site is down.");
    // It is tried once more before it is told.
    await until(() => c.operator.actions.length === 2);
    operatorFail(c.operator, "failed again", "The site is down.");
    await until(() => c.callback() === "eligible");
    expect(c.spoken()).toEqual([]);
    c.says(BACK, 90_000);
    await until(() => c.callback() === "sent");
    expect(c.spoken()).toEqual([expect.stringContaining("The site is down.")]);
  });

  test.each([
    ["fails", "hang-up"],
    ["fails", "reconnect"],
    ["fails", "return"],
    ["stops by itself", "hang-up"],
    ["stops by itself", "reconnect"],
    ["stops by itself", "return"],
  ])(
    "what had come in before the work %s waits with word of that, also over a %s",
    async (how, end) => {
      await using c = await quietCall({ partialReplyDelayMs: 0 });
      await partHeld(c);
      const hasFailed = how === "fails";
      if (hasFailed) {
        operatorFail(c.operator, "failed", "The site is down.");
        await until(() => c.operator.actions.length === 2);
        operatorFail(c.operator, "failed again", "The site is down.");
      } else
        c.operator.emit({
          kind: "cancelled",
          eventId: "cancelled",
          threadId: c.operator.target.threadId,
        });
      await until(() => c.callback() === "eligible");
      const given = () => JSON.stringify(c.sockets.flatMap(({ sent }) => sent));
      const why = hasFailed ? "The site is down." : "stopped";
      expect(given()).not.toContain(COURIERS);
      if (end === "return") {
        c.says(BACK, 90_000);
        await until(() => c.callback() === "sent");
        expect(given().split(COURIERS)).toHaveLength(2);
        expect(given()).toContain(why);
        return;
      }
      if (end === "reconnect") {
        expect((await c.desktop.endCall({ reason: "media-recovery" })).ok).toBeTrue();
        await c.reconnect();
        expect(given()).not.toContain(COURIERS);
        c.says(BACK, 9_000, 1);
        await until(() => given().includes(COURIERS));
      }
      expect((await c.desktop.endCall()).ok).toBeTrue();
      await until(() => c.inbox().length > 0);
      expect(c.inbox()).toHaveLength(1);
      expect(c.inbox()[0]!.summary).toStartWith(`${COURIERS}\n\n`);
      expect(c.inbox()[0]!.summary).toContain(why);
      expect(lateOnes(c)).toEqual([{ information: expect.stringContaining(COURIERS) }]);
    },
  );

  test.each(["before", "after"])(
    "what they were told of it is not told again if the work fails %s they hang up",
    async (when) => {
      await using c = await quietCall({ partialReplyDelayMs: 0 });
      c.says(BACK, 90_000);
      await c.hasEnded(BACK);
      operatorReply(c.operator, "told", RESULT);
      await until(() => c.told() === 1);
      c.says(MOMENT, 120_000);
      await partHeld(c);
      const fails = async () => {
        operatorFail(c.operator, "failed", "The site is down.");
        await until(() => c.operator.actions.length === 2);
        operatorFail(c.operator, "failed again", "The site is down.");
        await until(() => c.callback() === "eligible");
      };
      if (when === "before") await fails();
      expect((await c.desktop.endCall()).ok).toBeTrue();
      if (when === "after") await fails();
      await until(() => c.inbox().length > 0);
      expect(c.inbox().map(({ summary }) => summary)).toEqual([`${COURIERS}\n\nThe site is down.`]);
      expect(lateOnes(c)).toEqual([{ information: expect.stringContaining(COURIERS) }]);
      expect(lateOnes(c)[0]!.information).not.toContain(RESULT);
    },
  );

  test("a part of what still runs waits as well, and is told before the rest", async () => {
    await using c = await quietCall({ partialReplyDelayMs: 0 });
    await partHeld(c);
    expect(c.spoken()).toEqual([]);
    c.says(BACK, 90_000);
    await until(() => c.spoken().length === 1);
    expect(c.spoken()[0]).toContain(COURIERS);
    operatorReply(c.operator, "second", RESULT);
    operatorFinish(c.operator, "done");
    await until(() => c.callback() === "sent");
    expect(c.spoken().filter((text) => text.includes(COURIERS))).toHaveLength(1);
    expect(c.told()).toBe(1);
  });

  test("a question that the work cannot go on without is asked all the same", async () => {
    await using c = await quietCall();
    await c.ask();
    await until(() => c.spoken().some((text) => text.includes(WHICH)));
  });

  test("it is kept for after the call if they never come back", async () => {
    await using c = await quietCall();
    c.finish();
    await until(() => c.callback() === "eligible");
    expect((await c.desktop.endCall()).ok).toBeTrue();
    await isKeptForLater(c);
  });

  test("so it is if they hang up while it is read whether they want quiet", async () => {
    const { judge, resolve, isAsked } = undecidedOn(MOMENT);
    await using c = await quietCall({ judge });
    c.finish();
    await isAsked;
    await until(() => c.callback() === "sending");
    expect((await c.desktop.endCall()).ok).toBeTrue();
    resolve(true);
    await isKeptForLater(c);
  });

  test.each([true, false])(
    "it outlasts a lost line to the voice, also while that is read (%s)",
    async (isRead) => {
      const { judge, resolve, isAsked } = undecidedOn(MOMENT);
      if (!isRead) resolve(true);
      await using c = await quietCall({ judge });
      c.finish();
      if (isRead) await isAsked;
      await until(() => c.callback() === (isRead ? "sending" : "eligible"));
      c.sockets[0]!.close();
      resolve(true);
      await until(() => c.callback() === "eligible");
      await until(() => c.sockets.length > 1);
      await c.gateway.waitUntilConnected({ voiceSessionId: SESSION, providerSessionId: "live_1" });
      expect(c.told()).toBe(0);
      c.says(BACK, 90_000, 1);
      await until(() => c.callback() === "sent");
      expect(c.told()).toBe(1);
      expect(c.errors).toEqual([]);
    },
  );

  /** They want quiet, and the app connects again. `when` says when the result is there. */
  const reconnected = async (when: "before" | "read" | "between") => {
    const { judge, resolve, isAsked } = undecidedOn(MOMENT);
    if (when !== "read") resolve(true);
    const c = await quietCall({ judge });
    if (when !== "between") c.finish();
    if (when === "before") await until(() => c.callback() === "eligible");
    if (when === "read") {
      await isAsked;
      await until(() => c.callback() === "sending");
    }
    // While something runs, it is read as they say it.
    await isAsked;
    expect((await c.desktop.endCall({ reason: "media-recovery" })).ok).toBeTrue();
    if (when === "between") {
      c.finish();
      await until(() => c.isRecorded("TaskCompleted"));
    }
    const starts: string[] = [];
    const create = c.gateway.createCall.bind(c.gateway);
    c.gateway.createCall = async (...input) => {
      starts.push(JSON.stringify(input[0].contextSnapshot));
      return create(...input);
    };
    await c.reconnect();
    resolve(true);
    return { ...c, starts, [Symbol.asyncDispose]: c[Symbol.asyncDispose] };
  };

  describe("a new connection for the same call", () => {
    test.each(["before", "read", "between"] as const)(
      "is given nothing of it until they are back (%s)",
      async (when) => {
        await using c = await reconnected(when);
        await until(() => c.ledger.database.query("SELECT 1 FROM late_outcome_candidates").get());
        expect(c.starts.join()).not.toContain(RESULT);
        expect(c.starts.at(-1)).toContain('"status":"active"');
        expect(c.told()).toBe(0);
        c.says("[hum]", 5_000, 1);
        await c.hasEnded("[hum]");
        c.says(BACK, 9_000, 1);
        await until(() => c.told() > 0);
        expect(c.told()).toBe(1);
        expect(c.errors).toEqual([]);
      },
    );

    test("gives it at once if they were back with their last words before it", async () => {
      await using c = await quietCall();
      c.finish();
      await until(() => c.callback() === "eligible");
      c.says(BACK, 90_000);
      expect((await c.desktop.endCall({ reason: "media-recovery" })).ok).toBeTrue();
      await c.reconnect();
      await until(() => c.told() > 0);
      expect(c.told()).toBe(1);
      expect(c.errors).toEqual([]);
    });

    test("for Analysis Mode and after it keeps it back as well", async () => {
      await using c = await quietCall();
      c.finish();
      await until(() => c.callback() === "eligible");
      expect((await c.desktop.setAnalysis({ active: true })).ok).toBeTrue();
      await c.swap("enter", 1);
      expect((await c.desktop.setAnalysis({ active: false })).ok).toBeTrue();
      await c.swap("exit", 2);
      await c.gateway.waitUntilConnected({ voiceSessionId: SESSION, providerSessionId: "live_3" });
      expect(c.told()).toBe(0);
      c.says(BACK, 9_000, 2);
      await until(() => c.told() > 0);
      expect(c.told()).toBe(1);
      expect(c.errors).toEqual([]);
    });

    test("leaves it for after the call if they never come back", async () => {
      await using c = await reconnected("before");
      expect(c.told()).toBe(0);
      expect((await c.desktop.endCall()).ok).toBeTrue();
      await isKeptForLater(c);
    });

    test("that never comes leaves it for after the call as well", async () => {
      await using c = await quietCall();
      c.finish();
      await until(() => c.callback() === "eligible");
      expect((await c.desktop.endCall({ reason: "media-recovery" })).ok).toBeTrue();
      expect(c.told()).toBe(0);
      expect((await c.desktop.endCall()).ok).toBeTrue();
      await isKeptForLater(c);
    });
  });
});
