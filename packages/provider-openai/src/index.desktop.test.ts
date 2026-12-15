import { afterEach, expect, test } from "bun:test";
import {
  createDecisionsClassifier,
  OpenAiLiveGateway,
  type FunctionCall,
  type LiveGatewayOptions,
  type LiveTurn,
  type TurnIntent,
  type VisualQuestion,
} from "./index.ts";

const session = { voiceSessionId: "voice", providerSessionId: "live_desktop" };
const calls: OpenAiLiveGateway[] = [];
afterEach(() => {
  for (const gateway of calls.splice(0)) gateway.closeAll();
});

async function fixture(initial: "read" | "on" = "on", kind: "desktop" | "phone" = "desktop") {
  const sent: { type: string; delegation_id: string | null; content: string }[] = [];
  const socket = {
    readyState: 1,
    onopen: null as (() => void) | null,
    onmessage: null as ((event: { data: string }) => void) | null,
    send(raw: string) {
      sent.push(JSON.parse(raw));
    },
    close() {},
  };
  const emit = (event: object) => socket.onmessage?.({ data: JSON.stringify(event) });
  const state = {
    mode: initial as "read" | "on" | undefined,
    intent: "visual" as TurnIntent | Promise<TurnIntent>,
    activeTask: undefined as string | undefined,
  };
  const turns: LiveTurn[] = [];
  const phases: Parameters<NonNullable<LiveGatewayOptions["onDesktopSpeech"]>>[0][] = [];
  const reads: VisualQuestion[] = [];
  const actions: VisualQuestion[] = [];
  const work: FunctionCall[] = [];
  const judged: Parameters<NonNullable<LiveGatewayOptions["classify"]>>[0][] = [];
  const gateway = new OpenAiLiveGateway({
    apiKey: "dummy",
    fetch: async () =>
      Response.json({ session: { id: session.providerSessionId }, transport: { sdp: "v=0\r\n" } }),
    socketFactory: async () => {
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
    timing: {
      userTurnGapMs: 12,
      delegatedTurnGapMs: 10,
      assistantTurnGapMs: 10,
      missedDelegationMs: 12,
      orphanDelegationMs: 15,
    },
    onTurn(turn) {
      turns.push(turn);
    },
    onFunctionCall(call) {
      work.push(call);
    },
    activeTask: () => state.activeTask,
    canInspectScreen: () => false,
    desktopMode: () => state.mode,
    snapshotConnectionEpoch: () => 7,
    onDesktopSpeech(event) {
      phases.push(event);
    },
    onVisualQuestion(question) {
      reads.push(question);
    },
    onDesktopRequest(question) {
      actions.push(question);
    },
    classify: async (request) => {
      judged.push(request);
      return state.intent;
    },
  });
  calls.push(gateway);
  await gateway.createCall({
    voiceSessionId: session.voiceSessionId,
    sdp: "v=0\r\n",
    callDevice: { kind },
    persona: { effectiveLiveInstructions: "Test", voice: "marin" },
  });
  const delegate = (id: string) => emit({ type: "session.delegation.created", delegation: { id } });
  const speak = (delta: string, id?: string) => {
    emit({ type: "session.input_transcript.delta", delta });
    if (id) delegate(id);
  };
  const result = (turn: VisualQuestion, summary: string, partial = false) =>
    gateway.deliverVisualAnswer({ ...session, turnId: turn.turnId, summary, partial });
  return {
    gateway,
    state,
    sent,
    turns,
    phases,
    reads,
    actions,
    work,
    judged,
    emit,
    delegate,
    speak,
    result,
  };
}

test("a named Mac window gets one private read with Computer Use off and no armed snapshot", async () => {
  const f = await fixture("read");
  f.speak("What does the Atlas window in Notes say?");
  await Bun.sleep(45);
  expect(f.judged[0]?.allowVisual).toBe(true);
  expect(f.reads).toMatchObject([
    {
      ...session,
      question: "What does the Atlas window in Notes say?",
      trigger: "voice",
      desktopMode: "read",
      connectionEpoch: 7,
    },
  ]);
  expect(f.result(f.reads[0]!, "Private sample")).toBe(true);
  f.emit({ type: "session.output_transcript.delta", delta: "Private sample" });
  await Bun.sleep(25);
  f.delegate("late");
  await Bun.sleep(30);
  expect(f.work).toEqual([]);
  expect(f.reads).toHaveLength(1);
  expect(f.turns).toEqual([]);
  expect(JSON.stringify(f.sent)).toContain("Private sample");
});

test("onset holds before words, unrelated speech resumes, correction supersedes and stop fences output", async () => {
  const f = await fixture();
  f.state.intent = "desktop";
  f.speak("Open the Atlas window", "a");
  await Bun.sleep(30);
  expect(f.actions).toHaveLength(1);
  const first = f.actions[0]!;
  expect(f.result(first, "Opened Notes", true)).toBe(true);
  expect(f.sent.at(-1)?.delegation_id).toBeNull();
  expect(f.gateway.desktopSpeechStarted(session)).toBe(true);
  expect(f.phases.at(-1)?.phase).toBe("start");
  expect(f.result(first, "stale progress", true)).toBe(false);
  f.state.intent = "none";
  f.speak("How tall is Everest?");
  await Bun.sleep(35);
  expect(f.phases.at(-1)?.phase).toBe("start");
  f.gateway.desktopSpeechEnded(session);
  await Bun.sleep(45);
  expect(f.phases.at(-1)?.phase).toBe("resume");
  f.state.intent = "desktop";
  f.speak("No, the other one", "b");
  await Bun.sleep(30);
  expect(f.actions).toHaveLength(2);
  const next = f.actions[1]!;
  expect(f.phases.at(-1)).toMatchObject({ phase: "replace", turnId: next.turnId });
  expect(f.result(first, "stale first")).toBe(false);
  expect(f.result(next, "Found it", true)).toBe(true);
  f.state.intent = "cancel";
  f.speak("Stop.");
  expect(f.result(next, "stale final")).toBe(false);
  await Bun.sleep(45);
  expect(f.phases.at(-1)?.phase).toBe("cancel");
  expect(f.result(next, "stale again")).toBe(false);
  expect(JSON.stringify(f.sent)).not.toContain("stale");
  expect(f.work).toEqual([]);
});

test("ordinary work and unrelated providers keep their existing routes", async () => {
  const f = await fixture();
  f.state.intent = "delegate";
  f.speak("Check my calendar", "calendar");
  await Bun.sleep(30);
  expect(f.work[0]?.name).toBe("delegate_to_operator");
  expect(f.turns.at(-1)?.visual).toBe(false);
  f.state.mode = undefined;
  f.state.activeTask = "Check calendar";
  f.state.intent = "steer";
  f.speak("Include Friday", "friday");
  await Bun.sleep(30);
  expect(f.work[1]?.name).toBe("steer_operator");
  expect(f.judged[1]?.allowVisual).toBe(false);
  expect(f.phases.map((e) => e.phase)).toEqual(["start", "resume"]);
});

test("the turn judge distinguishes UI interaction from inspection without a low-confidence steer fallback", async () => {
  const bodies: { questions: { choices: { value: string; description: string }[] }[] }[] = [];
  const classify = createDecisionsClassifier({
    apiKey: "dummy",
    fetch: (async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        answers: [
          {
            choice: "desktop",
            confidence: bodies.length === 1 ? 0.9 : 0.6,
            probabilities: [{ value: "desktop", probability: 0.6 }],
          },
        ],
      });
    }) as typeof fetch,
  });
  const dialogue = [{ role: "user" as const, text: "Click that tab" }];
  expect(await classify({ dialogue, desktopMode: "on", allowVisual: true })).toBe("desktop");
  expect(
    await classify({ dialogue, desktopMode: "on", desktopActive: true, allowVisual: true }),
  ).toBe("unsure");
  expect(await classify({ dialogue, allowVisual: true })).toBe("unsure");
  const choices = bodies.map((b) => b.questions[0]!.choices);
  expect(choices[0]!.find((c) => c.value === "visual")?.description).toContain(
    "named app or window",
  );
  expect(choices[1]!.map((c) => c.value)).toContain("cancel");
  expect(choices[2]!.map((c) => c.value)).not.toContain("desktop");
});

test("delegation alone, quoted output, ambiguity, read-only mode and guesses cannot drive the Mac", async () => {
  const f = await fixture();
  f.state.intent = "desktop";
  f.emit({ type: "session.output_transcript.delta", delta: "Click the button." });
  f.delegate("orphan");
  await Bun.sleep(30);
  f.speak("Open Notes");
  await Bun.sleep(45);
  f.state.intent = "unsure";
  f.speak("I said...", "unclear");
  await Bun.sleep(30);
  f.state.mode = "read";
  f.state.intent = "desktop";
  f.speak("Open Notes", "off");
  await Bun.sleep(30);
  expect(f.actions).toEqual([]);
  expect(f.reads).toEqual([]);
  expect(f.work).toEqual([]);
  expect(f.sent.at(-1)?.content).toContain("Computer Use is off");
});

test("a missing transcript never resumes work, even after a result arrives", async () => {
  const f = await fixture();
  f.speak("Read the highlighted text", "highlight");
  await Bun.sleep(30);
  expect(f.gateway.desktopSpeechStarted({ ...session, providerSessionId: "other" })).toBe(false);
  f.emit({ type: "session.input_audio.speech_started" });
  expect(f.result(f.reads[0]!, "stale")).toBe(false);
  f.emit({ type: "session.input_audio.speech_stopped" });
  await Bun.sleep(30);
  expect(f.phases.map((e) => e.phase)).toEqual(["start", "replace", "start", "cancel"]);
  expect(JSON.stringify(f.sent)).not.toContain("stale");
});

test("an unrelated turn releases a held result just once, without replay or tool context", async () => {
  const f = await fixture();
  f.state.intent = "desktop";
  f.speak("Open the Atlas window", "atlas");
  await Bun.sleep(30);
  f.gateway.desktopSpeechStarted(session);
  f.gateway.desktopSpeechEnded(session);
  const action = f.actions[0]!;
  expect(f.result(action, "sample private summary")).toBe(false);
  f.state.intent = "none";
  f.speak("What's seven times nine?");
  await Bun.sleep(45);
  expect(f.sent.filter((m) => m.content.includes("sample private summary"))).toMatchObject([
    { delegation_id: "atlas", type: "session.commentary.append" },
  ]);
  expect(f.result(action, "second final")).toBe(false);
  f.emit({ type: "session.output_transcript.delta", delta: "sample private summary" });
  await Bun.sleep(30);
  f.speak("Thanks");
  await Bun.sleep(45);
  expect(JSON.stringify(f.judged)).not.toContain("sample private summary");
  expect(JSON.stringify(f.turns)).not.toContain("sample private summary");
});

test("revoke during classification fences a late verdict even after a new grant", async () => {
  const f = await fixture();
  const verdict = Promise.withResolvers<TurnIntent>();
  f.state.intent = verdict.promise;
  f.speak("Open the Atlas window", "atlas");
  await Bun.sleep(30);
  expect(f.judged).toHaveLength(1);
  f.state.mode = "read";
  f.gateway.clearVisualSnapshot({ voiceSessionId: session.voiceSessionId, preserveArm: true });
  f.state.mode = "on";
  verdict.resolve("desktop");
  await Bun.sleep(20);
  expect(f.actions).toEqual([]);
  expect(f.work).toEqual([]);
  expect(f.phases.map((e) => e.phase)).toEqual(["start", "cancel"]);
});

test("a newer utterance fences older classifications and revoked output never reaches the call", async () => {
  const f = await fixture();
  const verdict = Promise.withResolvers<TurnIntent>();
  f.state.intent = verdict.promise;
  f.speak("Open Notes", "notes");
  await Bun.sleep(30);
  f.state.intent = "desktop";
  f.speak("Open Atlas instead", "atlas");
  await Bun.sleep(30);
  verdict.resolve("desktop");
  await Bun.sleep(20);
  expect(f.actions.map((a) => a.question)).toEqual(["Open Atlas instead"]);
  f.state.mode = "read";
  expect(f.result(f.actions[0]!, "stale progress", true)).toBe(false);
  f.state.mode = "on";
  expect(f.result(f.actions[0]!, "stale result")).toBe(false);
  expect(JSON.stringify(f.sent)).not.toContain("stale");
});

test("phone offers remain exclusive even if the desktop callback is configured", async () => {
  const f = await fixture("on", "phone");
  const offer = {
    connectionEpoch: 5,
    signal: new AbortController().signal,
    async read() {
      return "fixture";
    },
    finish() {},
  };
  expect(
    f.gateway.offerAndroidScreen(session.voiceSessionId, session.providerSessionId, offer),
  ).toBe(true);
  f.speak("What does this mean?", "phone");
  await Bun.sleep(30);
  expect(f.reads[0]?.androidScreen).toBe(offer);
  expect(f.judged[0]?.desktopMode).toBeUndefined();
  expect(f.phases).toEqual([]);
  expect(f.actions).toEqual([]);
});

test("waking on a stop holds a standby answer before any deferred speech", async () => {
  const f = await fixture();
  f.speak("What is in Notes?", "notes");
  await Bun.sleep(30);
  f.emit({ type: "session.paused" });
  expect(f.result(f.reads[0]!, "stale")).toBe(false);
  f.state.intent = "cancel";
  f.speak("Stop.");
  await Bun.sleep(45);
  expect(f.phases.at(-1)?.phase).toBe("cancel");
  expect(JSON.stringify(f.sent)).not.toContain("stale");
});

test("revoking a partial cuts the update short and closes the native handoff", async () => {
  const f = await fixture();
  f.state.intent = "desktop";
  f.speak("Open Notes", "notes");
  await Bun.sleep(30);
  const action = f.actions[0]!;
  expect(f.result(action, "Opened Notes", true)).toBe(true);
  f.emit({ type: "session.output_transcript.delta", delta: "Opened Notes" });
  f.gateway.clearVisualSnapshot({ voiceSessionId: session.voiceSessionId, preserveArm: true });
  expect(
    f.sent.some(
      (m) =>
        m.type === "session.instructions.append" &&
        m.content.includes("Stop the current desktop update"),
    ),
  ).toBe(true);
  expect(f.sent.filter((m) => m.delegation_id === "notes")).toHaveLength(1);
  expect(f.result(action, "stale")).toBe(false);
  await Bun.sleep(30);
  expect(f.turns).toEqual([]);
});
