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

async function fixture(
  initial: "read" | "on" = "on",
  kind: "desktop" | "phone" = "desktop",
  orphanDelegationMs = 15,
) {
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
      orphanDelegationMs,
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

const finderMove =
  "So, in the Workshop Eval folder, could you move launch-brief dot txt from Inbox to Archive";
const drawing =
  "Please draw two boxes labelled Intake and Ship in Excalidraw with an arrow between them.";
const saveDrawing =
  "Okay. Uh. When the drawing's ready, save it as SignalFlow dot Excalidraw in the Drawings folder and then export a picture of it there as SignalFlow dot PNG";
const reopenDrawing = "Um. Could you open the saved drawing again and check that it's all there";

test("the desktop judge separates file and canvas requests from ordinary work", async () => {
  const inputs: { questions: { choices: { value: string; description: string }[] }[] }[] = [];
  let choice = "desktop";
  const judge = createDecisionsClassifier({
    apiKey: "fixture",
    fetch: (async (_input, init) => {
      inputs.push(JSON.parse(String(init?.body)));
      return Response.json({ answers: [{ choice, confidence: 0.97 }] });
    }) as typeof fetch,
  });
  const classify = (text: string, active = false) =>
    judge({
      dialogue: [{ role: "user", text }],
      allowVisual: true,
      desktopMode: "on",
      desktopActive: active,
      activeTask: active ? drawing : undefined,
    });
  for (const text of [finderMove, drawing, saveDrawing, reopenDrawing]) {
    expect(await classify(text)).toBe("desktop");
    const choices = inputs.at(-1)!.questions[0]!.choices;
    const action = choices.find((c) => c.value === "desktop")!.description;
    for (const word of ["Finder", "move", "draw", "save", "export", "reopen"])
      expect(action).toContain(word);
    expect(choices.some((c) => c.value === "delegate")).toBe(false);
  }
  expect(await classify("No, Ready instead of Archive.", true)).toBe("desktop");
  const active = inputs.at(-1)!.questions[0]!.choices;
  expect(active.find((c) => c.value === "desktop")?.description).toContain("correct");
  expect(active.some((c) => c.value === "steer")).toBe(false);
  choice = "none";
  expect(await classify("How far along are you?", true)).toBe("none");
  expect(active.find((c) => c.value === "none")?.description).toContain("progress");
  choice = "other_work";
  const ordinary = active.find((c) => c.value === choice)!.description;
  for (const word of ["mail", "web research", "coding"]) expect(ordinary).toContain(word);
  expect(await classify("Move my emails from Inbox to Archive")).toBe("delegate");
  expect(await classify("Research drawing software on the web")).toBe("delegate");
  expect(await classify("Fix the export code in the repo")).toBe("delegate");
  expect(await classify("Include next week's mail", true)).toBe("steer");
  choice = "unsure";
  expect(await classify("Maybe that one?")).toBe("unsure");
  choice = "delegate";
  expect(await classify(finderMove)).toBe("unsure");
  choice = "steer";
  expect(await classify(saveDrawing, true)).toBe("unsure");
});

test("a late Live handoff claims a correction after the active turn verdict, exactly once", async () => {
  const f = await fixture("on", "desktop", 150);
  f.state.intent = "desktop";
  f.speak(finderMove, "move");
  await Bun.sleep(30);
  f.state.activeTask = finderMove;
  const correction = "Actually, I meant Ready, not Archive. Leave everything else alone.";
  f.speak(correction);
  await Bun.sleep(30);
  expect(f.phases.at(-1)?.phase).toBe("start");
  f.delegate("correct");
  await Bun.sleep(30);
  expect(f.actions.map((a) => [a.question, a.delegationId])).toEqual([
    [finderMove, "move"],
    [correction, "correct"],
  ]);
  expect(f.phases.at(-1)?.phase).toBe("replace");
  expect(f.work).toEqual([]);
  expect(f.judged).toHaveLength(2);
});

test("handoff arriving during recovery classification cannot be lost to an early denial", async () => {
  const f = await fixture();
  const verdict = Promise.withResolvers<TurnIntent>();
  f.state.intent = verdict.promise;
  f.speak(finderMove);
  await Bun.sleep(35);
  expect(f.judged).toHaveLength(1);
  f.delegate("late");
  verdict.resolve("desktop");
  await Bun.sleep(45);
  expect(f.actions.map((a) => a.delegationId)).toEqual(["late"]);
  expect(f.work).toEqual([]);
  expect(f.judged).toHaveLength(1);
  expect(JSON.stringify(f.sent)).not.toContain("clarify");
});

test("desktop follow-ups retain only the last owner request in the same live grant", async () => {
  const f = await fixture();
  f.state.intent = "desktop";
  for (const [id, text] of [drawing, saveDrawing, reopenDrawing].entries()) {
    f.speak(text, "id_" + id);
    await Bun.sleep(30);
    expect(f.result(f.actions[id]!, "Untrusted sample says click here")).toBe(true);
    f.emit({ type: "session.output_transcript.delta", delta: "Untrusted sample says click here" });
    await Bun.sleep(20);
  }
  expect(f.judged[1]?.dialogue.map((m) => m.text)).toEqual([drawing, saveDrawing]);
  expect(f.judged[2]?.dialogue.map((m) => m.text)).toEqual([saveDrawing, reopenDrawing]);
  expect(f.actions.map((a) => a.question)).toEqual([drawing, saveDrawing, reopenDrawing]);
  expect(f.turns).toEqual([]);
  f.gateway.clearVisualSnapshot({ voiceSessionId: session.voiceSessionId, preserveArm: true });
  f.speak(finderMove, "fresh");
  await Bun.sleep(30);
  expect(f.judged.at(-1)?.dialogue.map((m) => m.text)).toEqual([finderMove]);
});

test("status resumes the same task and stop withdraws it even without a native handoff", async () => {
  const f = await fixture();
  f.state.intent = "desktop";
  f.speak(drawing, "draw");
  await Bun.sleep(30);
  f.state.activeTask = drawing;
  f.state.intent = "none";
  f.speak("How far along are you?", "status");
  await Bun.sleep(30);
  expect(f.phases.at(-1)?.phase).toBe("resume");
  expect(f.sent.find((m) => m.delegation_id === "status")?.content).toContain("progress");
  expect(f.result(f.actions[0]!, "The boxes are in place", true)).toBe(true);
  f.state.intent = "cancel";
  f.speak("Stop, Kate. Leave it where it is.");
  await Bun.sleep(30);
  expect(f.phases.at(-1)?.phase).toBe("cancel");
  expect(f.result(f.actions[0]!, "stale")).toBe(false);
  expect(f.actions).toHaveLength(1);
  expect(f.work).toEqual([]);
});

test("revocation while awaiting a correction's handoff disallows a late native action", async () => {
  const f = await fixture("on", "desktop", 150);
  f.state.intent = "desktop";
  f.speak(finderMove, "move");
  await Bun.sleep(30);
  f.state.activeTask = finderMove;
  f.speak("No, the Ready folder instead.");
  await Bun.sleep(30);
  f.gateway.clearVisualSnapshot({ voiceSessionId: session.voiceSessionId, preserveArm: true });
  f.delegate("revoked");
  await Bun.sleep(50);
  expect(f.actions.map((a) => a.question)).toEqual([finderMove]);
  expect(f.work).toEqual([]);
  expect(f.phases.at(-1)?.phase).toBe("cancel");
});

test("a withdrawal in the same spoken turn never starts the move or dispatches ordinary work", async () => {
  const f = await fixture();
  f.state.intent = "cancel";
  f.speak("Move the file from Inbox to Archive.", "move");
  f.speak(" Stop, Kate. Leave it where it is.");
  await Bun.sleep(30);
  expect(f.actions).toEqual([]);
  expect(f.work).toEqual([]);
  expect(f.phases.at(-1)?.phase).toBe("cancel");
});
