import { afterEach, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import {
  type DesktopRouteReason,
  type FunctionCall,
  OpenAiLiveGateway,
  type TurnIntent,
  type VisualQuestion,
} from "./index.ts";

ownClock();

const ids = { voiceSessionId: "voice", providerSessionId: "live_desktop" };
const open: OpenAiLiveGateway[] = [];
afterEach(() => {
  for (const gateway of open.splice(0)) gateway.closeAll();
});

const GAP = 15;
/** Long enough for a finished turn to be routed, and for an unclaimed handoff to time out. */
const settle = () => Bun.sleep(80);

async function call() {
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
    activeTask: undefined as string | undefined,
    intent: "desktop" as TurnIntent,
  };
  const actions: VisualQuestion[] = [];
  const judged: string[] = [];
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
    engageDesktop() {
      if (state.mode) state.mode = "on";
      return state.mode === "on";
    },
    releaseDesktop() {
      state.mode = "read";
    },
    snapshotConnectionEpoch: () => 1,
    activeTask: () => state.activeTask,
    canInspectScreen: () => false,
    onDesktopRoute: (reason) => routes.push(reason),
    onDesktopRequest: (request) => void actions.push(request),
    onVisualQuestion: () => {},
    onFunctionCall: (item) => void work.push(item),
    classify: async ({ dialogue, assistantAsked }) => {
      judged.push(dialogue.at(-1)!.text);
      context.push(assistantAsked);
      return state.intent;
    },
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
    judged,
    context,
    work,
    routes,
    sent,
    emit,
    hear,
    delegate,
    finish,
    isInUse: () => state.mode === "on",
  };
}

test.each(["Scroll down.", "Scroll down until you find the invoice.", "Next tab.", "Go back."])(
  "the desktop handles the full request once (%s)",
  async (question) => {
    const c = await call();
    c.hear(question);
    await settle();
    expect(c.judged).toEqual([question]);
    expect(c.actions).toHaveLength(1);
    expect(c.actions[0]).toMatchObject({ question, desktopMode: "on" });
    expect(c.work).toEqual([]);
    expect(c.routes).toEqual(["action"]);
  },
);

test("nothing is judged until the caller has finished speaking", async () => {
  const c = await call();
  c.gateway.desktopSpeechStarted(ids);
  c.hear("Scroll down");
  await settle();
  expect(c.judged).toEqual([]);
  expect(c.actions).toEqual([]);

  c.hear(" and open the second one");
  c.gateway.desktopSpeechEnded(ids);
  await settle();
  expect(c.judged).toEqual(["Scroll down and open the second one"]);
  expect(c.actions).toHaveLength(1);
});

test.each(["partial", "interrupted", "truncated", "replayed", "superseded", "temporary"])(
  "a transcript marked %s is never a request",
  async (mark) => {
    const c = await call();
    c.hear("Scroll down.", { [mark]: true });
    await settle();
    expect(c.actions).toEqual([]);
  },
);

test("the assistant's own words are never a request", async () => {
  const c = await call();
  c.emit({ type: "session.output_transcript.delta", delta: "Scroll down." });
  await settle();
  expect(c.actions).toEqual([]);
});

test("asking is all it takes to have the computer, until the caller talks about something else", async () => {
  const c = await call();
  c.state.mode = "read";
  c.hear("Scroll down.");
  await settle();
  expect(c.actions).toMatchObject([{ question: "Scroll down.", desktopMode: "on" }]);
  expect(c.finish()).toBe(true);

  c.state.intent = "none";
  c.hear("That was a long day.");
  await settle();
  expect(c.isInUse()).toBe(false);
  expect(c.actions).toHaveLength(1);
});

test("without a computer beside the call no action reaches the host", async () => {
  const c = await call();
  c.state.mode = undefined;
  c.hear("Scroll down.");
  await settle();
  expect(c.actions).toEqual([]);
});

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
  expect(c.actions[0]?.question).toBe("Scroll down.");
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

test("releasing the computer cannot turn a late handoff into ordinary work", async () => {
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

test("a scroll request during a running Mac task is left to the correction path", async () => {
  const c = await call();
  c.hear("Open the report.");
  await settle();
  expect(c.actions).toHaveLength(1);
  c.state.intent = "desktop_followup";
  c.hear("Scroll down.");
  await settle();
  expect(c.judged).toEqual(["Open the report.", "Scroll down."]);
  expect(c.actions).toHaveLength(2);
  expect(c.actions[1]!.desktopReferences).toEqual(["Open the report."]);
});

test("a scroll request during other operator work is left to the existing judge", async () => {
  const c = await call();
  c.state.activeTask = "Fix the build";
  c.state.intent = "steer";
  c.hear("Scroll down.");
  await settle();
  expect(c.work.map(({ name }) => name)).toEqual(["steer_operator"]);
});

test("the judge hears what the assistant just asked before routing a request", async () => {
  const c = await call();
  c.emit({ type: "session.output_transcript.delta", delta: "Should the fox go back or forward?" });
  await settle();
  c.hear("Go back.");
  await settle();
  expect(c.context).toEqual(["Should the fox go back or forward?"]);
});

test("a scroll request cannot act after the grant was withdrawn and given back", async () => {
  const c = await call();
  c.gateway.desktopSpeechStarted(ids);
  c.hear("Scroll down.");
  c.gateway.clearVisualSnapshot({ voiceSessionId: ids.voiceSessionId, preserveArm: true });
  c.gateway.desktopSpeechEnded(ids);
  await settle();
  expect(c.actions).toEqual([]);
});
