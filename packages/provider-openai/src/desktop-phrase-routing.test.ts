import { afterEach, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import {
  type DesktopPhrase,
  type DesktopRouteReason,
  type FunctionCall,
  type LiveGatewayOptions,
  OpenAiLiveGateway,
  type TurnIntent,
  type VisualQuestion,
} from "./index.ts";

ownClock();

const ids = { voiceSessionId: "voice", providerSessionId: "live_phrase" };
const open: OpenAiLiveGateway[] = [];
afterEach(() => {
  for (const gateway of open.splice(0)) gateway.closeAll();
});

const GAP = 15;
/** Long enough for a finished turn to be routed, and for an unclaimed handoff to time out. */
const settle = () => Bun.sleep(80);

async function call(options: Partial<LiveGatewayOptions> = {}) {
  const socket = {
    readyState: 1,
    onopen: null as (() => void) | null,
    onclose: null as (() => void) | null,
    onmessage: null as ((event: { data: string }) => void) | null,
    send(raw: string) {
      sent.push(JSON.parse(raw));
    },
    close() {},
  };
  const sent: { type: string; delegation_id: string | null; content: string }[] = [];
  const state = {
    mode: "on" as "on" | "read" | undefined,
    allowed: true,
    activeTask: undefined as string | undefined,
    intent: "desktop" as TurnIntent | Promise<TurnIntent>,
    /** The simple command the judge names for the next turns, if any. */
    phrase: { kind: "scroll", direction: "down", amount: "step" } as DesktopPhrase | undefined,
  };
  const actions: VisualQuestion[] = [];
  const asked: DesktopPhrase[] = [];
  const judged: string[] = [];
  const offered: boolean[] = [];
  const context: (string | undefined)[] = [];
  const work: FunctionCall[] = [];
  const routes: DesktopRouteReason[] = [];
  const gateway = new OpenAiLiveGateway({
    apiKey: "dummy",
    fetch: async () =>
      Response.json({ session: { id: ids.providerSessionId }, transport: { sdp: "v=0\r\n" } }),
    socketFactory: async () => {
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
    timing: {
      userTurnGapMs: GAP,
      delegatedTurnGapMs: GAP,
      assistantTurnGapMs: 5,
      missedDelegationMs: GAP,
      orphanDelegationMs: GAP,
      ackWindowMs: 0,
    },
    desktopMode: () => state.mode,
    snapshotConnectionEpoch: () => 1,
    activeTask: () => state.activeTask,
    canInspectScreen: () => false,
    onDesktopRoute: (reason) => routes.push(reason),
    onDesktopRequest: (request) => void actions.push(request),
    onVisualQuestion: () => {},
    onFunctionCall: (item) => void work.push(item),
    allowDesktopPhrase({ phrase }) {
      asked.push(phrase);
      return state.allowed;
    },
    // Stands in for the judge: the test says what it would decide and name for these words.
    classify: async ({ dialogue, desktopPhrases, onDesktopPhrase, assistantAsked }) => {
      judged.push(dialogue.at(-1)!.text);
      offered.push(!!desktopPhrases);
      context.push(assistantAsked);
      const intent = await state.intent;
      if (desktopPhrases && state.phrase) onDesktopPhrase?.(state.phrase);
      return intent;
    },
    ...options,
  });
  open.push(gateway);
  await gateway.createCall({
    voiceSessionId: ids.voiceSessionId,
    sdp: "v=0\r\n",
    callDevice: { kind: "desktop" },
    persona: { effectiveLiveInstructions: "Test", voice: "marin", assistantName: "Kate" },
  });
  const emit = (event: object) => socket.onmessage?.({ data: JSON.stringify(event) });
  const hear = (delta: string, extra: object = {}) =>
    emit({ type: "session.input_transcript.delta", delta, ...extra });
  const delegate = (id: string) => emit({ type: "session.delegation.created", delegation: { id } });
  const finish = (action = actions.at(-1)!) =>
    gateway.deliverVisualAnswer({ ...ids, turnId: action.turnId, summary: "Scrolled down." });
  return {
    gateway,
    state,
    actions,
    asked,
    judged,
    offered,
    context,
    work,
    routes,
    sent,
    emit,
    hear,
    delegate,
    finish,
  };
}

const down = { kind: "scroll", direction: "down", amount: "step" } as const;

test("a desktop verdict that names a simple command goes to the host as that command", async () => {
  const c = await call();
  c.hear("Scroll down.");
  await settle();
  expect(c.judged).toEqual(["Scroll down."]);
  expect(c.offered).toEqual([true]);
  expect(c.actions).toHaveLength(1);
  expect(c.actions[0]).toMatchObject({ phrase: down, question: "Scroll down.", desktopMode: "on" });
  expect(c.work).toEqual([]);
  expect(c.routes).toEqual(["instant"]);
});

test("a desktop verdict without a named command goes to the Brain", async () => {
  const c = await call();
  c.state.phrase = undefined;
  c.hear("Scroll down until you find the invoice.");
  await settle();
  expect(c.asked).toEqual([]);
  expect(c.actions).toHaveLength(1);
  expect(c.actions[0]).not.toHaveProperty("phrase");
  expect(c.routes).toEqual(["action"]);
});

test.each(["none", "visual", "unsure"] as const)(
  "a named command never acts without a desktop verdict (%s)",
  async (intent) => {
    const c = await call();
    c.state.intent = intent;
    c.hear("Scroll down.");
    await settle();
    expect(c.asked).toEqual([]);
    expect(c.actions.some((action) => action.phrase)).toBeFalse();
  },
);

test("nothing is judged until the caller has finished speaking", async () => {
  const c = await call();
  c.state.phrase = undefined;
  c.gateway.desktopSpeechStarted(ids);
  c.hear("Scroll down");
  await settle();
  expect(c.judged).toEqual([]);
  expect(c.actions).toEqual([]);

  c.hear(" and open the second one");
  c.gateway.desktopSpeechEnded(ids);
  await settle();
  expect(c.asked).toEqual([]);
  expect(c.judged).toEqual(["Scroll down and open the second one"]);
  expect(c.actions).toHaveLength(1);
  expect(c.actions[0]).not.toHaveProperty("phrase");
});

test.each(["partial", "interrupted", "truncated", "replayed", "superseded", "temporary"])(
  "a transcript marked %s is never a phrase",
  async (mark) => {
    const c = await call();
    c.hear("Scroll down.", { [mark]: true });
    await settle();
    expect(c.asked).toEqual([]);
    expect(c.actions).toEqual([]);
  },
);

test("the assistant's own words are never a phrase", async () => {
  const c = await call();
  c.emit({ type: "session.output_transcript.delta", delta: "Scroll down." });
  await settle();
  expect(c.asked).toEqual([]);
  expect(c.actions).toEqual([]);
});

test("without the setting, or when the host declines, the request goes to the Brain", async () => {
  for (const c of [await call({ allowDesktopPhrase: undefined }), await call()]) {
    c.state.allowed = false;
    c.hear("Scroll down.", {});
    await settle();
    expect(c.judged).toEqual(["Scroll down."]);
    expect(c.actions).toHaveLength(1);
    expect(c.actions[0]).not.toHaveProperty("phrase");
    expect(c.routes).toEqual(["action"]);
  }
});

test.each(["read", undefined] as const)(
  "with Computer Use in mode %p no phrase reaches the host",
  async (mode) => {
    const c = await call();
    c.state.mode = mode;
    c.hear("Scroll down.");
    await settle();
    expect(c.asked).toEqual([]);
    expect(c.actions).toEqual([]);
    expect(c.offered.every((offered) => !offered)).toBeTrue();
    if (mode) expect(c.routes).toEqual(["disabled"]);
  },
);

// Live can raise its handoff at any point around the words. One request gets one action.
test.each([
  ["before any words", ["id", "words"]],
  ["while the words arrive", ["words", "id"]],
  ["twice, around the words", ["id", "words", "other"]],
  ["right after the turn is claimed", ["words", "wait", "id"]],
  ["after the action has finished", ["words", "wait", "finish", "id"]],
  ["after it finished, twice", ["words", "wait", "finish", "id", "other"]],
])("a handoff %s starts nothing more", async (_name, steps) => {
  const c = await call();
  c.gateway.desktopSpeechStarted(ids);
  for (const step of steps) {
    if (step === "wait") await settle();
    else if (step === "finish") expect(c.finish()).toBe(true);
    else if (step === "words") {
      c.hear("Scroll down.");
      c.gateway.desktopSpeechEnded(ids);
    } else c.delegate(step);
  }
  await settle();
  if (!steps.includes("finish")) expect(c.finish()).toBe(true);
  await settle();

  expect(c.actions).toHaveLength(1);
  expect(c.actions[0]).toMatchObject({ phrase: down });
  expect(c.judged).toEqual(["Scroll down."]);
  expect(c.work).toEqual([]);
  // Each handoff is closed exactly once, so Live does not wait on it.
  for (const id of ["id", "other"])
    expect(c.sent.filter((event) => event.delegation_id === id)).toHaveLength(
      steps.includes(id) ? 1 : 0,
    );
});

test("a handoff that arrives as the turn ends joins the same action", async () => {
  // The claim and a late handoff can share one tick in either order.
  for (const late of [GAP - 1, GAP, GAP + 1]) {
    const c = await call();
    c.hear("Scroll down.");
    setTimeout(() => c.delegate("edge"), late);
    await settle();
    expect(c.actions).toHaveLength(1);
    expect(c.judged).toEqual(["Scroll down."]);
    expect(c.work).toEqual([]);
  }
});

test("turning Computer Use off cannot turn a late handoff into ordinary work", async () => {
  const c = await call();
  c.hear("Scroll down.");
  await settle();
  c.finish();
  c.state.mode = "read";
  c.delegate("late");
  await settle();
  expect(c.actions).toHaveLength(1);
  expect(c.judged).toEqual(["Scroll down."]);
  expect(c.work).toEqual([]);
});

test("a replayed transcript event is not a second request", async () => {
  const c = await call();
  c.hear("Scroll down.", { event_id: "same" });
  await settle();
  c.hear("Scroll down.", { event_id: "same" });
  await settle();
  expect(c.actions).toHaveLength(1);
});

test("a phrase during a running Mac task is left to the correction path", async () => {
  const c = await call();
  c.state.phrase = undefined;
  c.hear("Open the report.");
  await settle();
  expect(c.actions).toHaveLength(1);
  c.state.intent = "desktop_followup";
  c.state.phrase = down;
  c.hear("Scroll down.");
  await settle();
  expect(c.asked).toEqual([]);
  expect(c.offered).toEqual([true, false]);
  expect(c.judged).toEqual(["Open the report.", "Scroll down."]);
  expect(c.actions).toHaveLength(2);
  expect(c.actions[1]).not.toHaveProperty("phrase");
  expect(c.actions[1]!.desktopReferences).toEqual(["Open the report."]);
});

test("a phrase while a phrase is still running is left to the correction path too", async () => {
  const c = await call();
  c.hear("Scroll down.");
  await settle();
  c.hear("Scroll up.");
  await settle();
  expect(c.asked).toEqual([down]);
  expect(c.judged).toEqual(["Scroll down.", "Scroll up."]);
  expect(c.offered).toEqual([true, false]);
});

test("a phrase during other operator work is left to the existing judge", async () => {
  const c = await call();
  c.state.activeTask = "Fix the build";
  c.state.intent = "steer";
  c.hear("Scroll down.");
  await settle();
  expect(c.asked).toEqual([]);
  expect(c.offered).toEqual([false]);
  expect(c.work.map(({ name }) => name)).toEqual(["steer_operator"]);
});

test("a phrase cannot answer an open offer to hold other work", async () => {
  const c = await call({
    waitingTask: () => ({ state: "offered", offerId: "offer", instruction: "Fix the build" }),
  });
  c.hear("Scroll down.");
  await settle();
  expect(c.asked).toEqual([]);
  expect(c.offered).toEqual([false]);
});

test("again needs a phrase as the caller's previous turn", async () => {
  const again: DesktopPhrase = { kind: "again" };
  const c = await call();
  c.state.phrase = again;
  c.hear("Again.");
  await settle();
  expect(c.asked).toEqual([]);
  expect(c.actions.at(-1)).not.toHaveProperty("phrase");
  c.finish();

  c.state.phrase = down;
  c.hear("Scroll down.");
  await settle();
  c.finish();
  c.state.phrase = again;
  for (const _ of [1, 2]) {
    c.hear("Again.");
    await settle();
    expect(c.asked.at(-1)).toEqual(again);
    expect(c.actions.at(-1)).toMatchObject({ phrase: again });
    c.finish();
  }

  c.state.intent = "none";
  c.hear("That's a nice photo.");
  await settle();
  const asked = c.asked.length;
  c.state.intent = "desktop";
  c.hear("Again.");
  await settle();
  expect(c.asked).toHaveLength(asked);
  expect(c.judged.at(-1)).toBe("Again.");
});

test("the judge hears what the assistant just asked before it names a command", async () => {
  const c = await call();
  c.state.phrase = undefined;
  c.emit({ type: "session.output_transcript.delta", delta: "Should the fox go back or forward?" });
  await settle();
  c.hear("Go back.");
  await settle();
  expect(c.offered).toEqual([true]);
  expect(c.context).toEqual(["Should the fox go back or forward?"]);
  expect(c.asked).toEqual([]);
});

test("a phrase cannot act after the grant was withdrawn and given back", async () => {
  const c = await call();
  c.gateway.desktopSpeechStarted(ids);
  c.hear("Scroll down.");
  c.gateway.clearVisualSnapshot({ voiceSessionId: ids.voiceSessionId, preserveArm: true });
  c.gateway.desktopSpeechEnded(ids);
  await settle();
  expect(c.asked).toEqual([]);
  expect(c.actions).toEqual([]);
});
