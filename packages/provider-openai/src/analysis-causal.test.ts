import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { until } from "@overseer/test-support";
import {
  createBackgroundJudge,
  createDecisionsClassifier,
  createRegisterJudge,
  OpenAiLiveGateway,
  type LiveGatewayOptions,
  type VisualQuestion,
} from "./index.ts";
import type { CausalEvent } from "./analysis-causal.ts";

ownClock();

const decisions = (choice: string, confidence: number) => ({
  apiKey: "fixture",
  fetch: (async () =>
    Response.json({
      answers: [
        {
          choice,
          confidence,
          probabilities: [
            { value: "none", probability: 1 - confidence },
            { value: choice, probability: confidence },
          ],
        },
      ],
    })) as unknown as typeof fetch,
});

for (const [choice, confidence, briefed, expected, gate] of [
  ["hangup", 0.7, false, "hangup", ["HANGUP_MIN_CONFIDENCE", 0.7]],
  ["hangup", 0.69, false, "unsure", ["HANGUP_MIN_CONFIDENCE", 0.7]],
  ["delegate", 0.74, true, "unsure", ["BRIEFED_DELEGATE_MIN_CONFIDENCE", 0.75]],
  ["delegate", 0.75, true, "delegate", ["BRIEFED_DELEGATE_MIN_CONFIDENCE", 0.75]],
  ["delegate", 0.6, false, "delegate", null],
] as const)
  test(`real gate ${choice} ${confidence} briefed=${briefed}`, async () => {
    const classifier = createDecisionsClassifier(decisions(choice, confidence));
    let applied: unknown = null;
    expect(
      await classifier({
        dialogue: [{ role: "user", text: "Which branch?" }],
        allowHangup: true,
        ownerBriefingCovers: briefed ? ["calendar"] : [],
        onThreshold: (...pair) => {
          applied = pair;
        },
      }),
    ).toBe(expected);
    expect(applied).toEqual(gate);
  });

class Socket {
  onmessage: ((event: { data: string }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = 1;
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  send() {}
  emit(type: string, data: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify({ type, event_id: crypto.randomUUID(), ...data }) });
  }
}

async function scene(
  choice: string,
  assistantName = "Kate",
  registerConfidence = 0.92,
  overrides: Partial<LiveGatewayOptions> = {},
) {
  const socket = new Socket();
  const turns: { text: string; events: CausalEvent[] }[] = [];
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    ...overrides,
    timing: {
      userTurnGapMs: 10,
      assistantTurnGapMs: 10,
      delegatedTurnGapMs: 5,
      missedDelegationMs: 10,
      analysisQuestionGapMs: 5,
      workingNudgeMs: [],
      ...overrides.timing,
    },
    fetch: async () =>
      Response.json({ session: { id: "provider" }, transport: { sdp: "v=0\r\n" } }),
    socketFactory: async () => {
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
    classify: overrides.classify ?? createDecisionsClassifier(decisions(choice, 0.85)),
    judgeRegister: createRegisterJudge(decisions("task", registerConfidence)),
    judgeBackground: createBackgroundJudge(decisions("no", 0.9)),
    onCausalTurn: ({ heardTranscript }) => {
      const turn = { text: heardTranscript, events: [] as CausalEvent[] };
      turns.push(turn);
      // Like the control ledger, forget a turn withdrawn into Analysis Mode.
      return (event) => {
        if (event.type !== "withdrawn") turn.events.push(event);
        else if (turns.includes(turn)) turns.splice(turns.indexOf(turn), 1);
      };
    },
    onFunctionCall: () => {},
    onAnalysisQuestion: async () => "Private readout",
  });
  await gateway.createCall({
    voiceSessionId: "session",
    sdp: "v=0\r\n",
    isMediaReconnect: false,
    persona: { effectiveLiveInstructions: "Be Kate.", assistantName, voice: "marin" },
  });
  let start = 0;
  function speak(text: string, role = "input", extra = {}) {
    start += 1000;
    socket.emit(`session.${role}_transcript.delta`, {
      delta: text,
      start_ms: start,
      end_ms: start + 500,
      ...extra,
    });
  }
  return { gateway, turns, speak, socket };
}

const routes = (events: CausalEvent[]) =>
  events.flatMap((e) => (e.type === "decision" && e.decision.kind === "route" ? [e.decision] : []));
const handoff = (socket: Socket) =>
  socket.emit("session.delegation.created", {
    delegation: { id: "late", type: "delegation", target: "client" },
  });
const desktop: Partial<LiveGatewayOptions> = {
  desktopMode: () => "on",
  snapshotConnectionEpoch: () => 1,
  onDesktopRequest: () => {},
};

for (const [label, options, choice, outcome] of [
  [
    "screen availability is not a visual claim",
    { onVisualQuestion: () => {} },
    "no_handoff",
    "conversation",
  ],
  ["desktop clarification is not a visual claim", desktop, "uncertain", "withheld"],
  [
    "unclear offer is held back",
    { waitingTask: () => ({ state: "offered" as const, instruction: "Read", offerId: "offer" }) },
    "OFFER_UNCLEAR",
    "withheld",
  ],
] as const)
  test(label, async () => {
    const { gateway, speak, socket, turns } = await scene("unsure", "Kate", 0.92, {
      ...options,
      classify: async () => "unsure",
    });
    try {
      speak("Could you perhaps?");
      if (choice === "OFFER_UNCLEAR") handoff(socket);
      await Bun.sleep(65);
      expect(routes(turns[0]!.events)).toEqual([{ kind: "route", choice, outcome }]);
    } finally {
      gateway.closeAll();
    }
  });

test("handoff during desktop recovery preserves the sole withheld route", async () => {
  const { gateway, speak, socket, turns } = await scene("none", "Kate", 0.92, {
    ...desktop,
    classify: async () => {
      handoff(socket);
      return "none";
    },
  });
  try {
    speak("Just talking.");
    await Bun.sleep(65);
    expect(routes(turns[0]!.events)).toEqual([
      { kind: "route", choice: "NOT_WORK", outcome: "withheld" },
    ]);
  } finally {
    gateway.closeAll();
  }
});

test("late delegation takes ownership of the route and completion exactly once", async () => {
  const { gateway, speak, socket, turns } = await scene("none", "Kate", 0.92, {
    timing: { missedDelegationMs: 1000 },
  });
  try {
    speak("Just chatting.");
    await Bun.sleep(40);
    expect(turns).toHaveLength(1);
    handoff(socket);
    await Bun.sleep(35);
    expect(routes(turns[0]!.events)).toEqual([
      { kind: "route", choice: "NOT_WORK", outcome: "withheld" },
    ]);
    expect(turns[0]!.events.filter((e) => e.type === "status")).toEqual([
      { type: "status", status: "completed" },
    ]);
  } finally {
    gateway.closeAll();
  }
});

test("desktop dispatch binds the exact visual question before the runtime handles it", async () => {
  let linked: VisualQuestion | undefined;
  const { gateway, speak, turns } = await scene("desktop", "Kate", 0.92, {
    ...desktop,
    classify: async () => "desktop",
    onDesktopRequest: (q) => {
      const request = turns[0]?.events.find((e) => e.type === "request");
      if (request?.request === q) linked = q;
    },
  });
  try {
    speak("Open the notes app.");
    await Bun.sleep(65);
    expect(linked?.question).toBe("Open the notes app.");
    expect(routes(turns[0]!.events)).toEqual([
      { kind: "route", choice: "desktop", outcome: "desktop" },
    ]);
  } finally {
    gateway.closeAll();
  }
});

test("disconnect flush preserves both early assistant utterances and interrupts the user turn", async () => {
  const { gateway, speak, turns } = await scene("none", "Kate", 0.92, {
    timing: { userTurnGapMs: 1000 },
  });
  try {
    speak("One question");
    speak("Yes.", "output");
    await Bun.sleep(35);
    speak("Go on.", "output");
    await Bun.sleep(35);
    gateway.closeCall("session");
    expect(turns[0]?.events.filter((e) => e.type === "status" || e.type === "delivery")).toEqual([
      { type: "delivery", spokenResponse: "Yes. Go on." },
      { type: "status", status: "interrupted" },
    ]);
  } finally {
    gateway.closeAll();
  }
});

for (const [choice, route, outcome] of [
  ["delegate", "delegate_to_operator", "delegated"],
  ["none", "NOT_WORK", "withheld"],
  ["offer", "NOT_ASKED", "withheld"],
] as const)
  test(`native handoff: ${route}`, async () => {
    const { gateway, turns, speak, socket } = await scene(choice);
    try {
      speak("Check my branch.");
      socket.emit("session.delegation.created", {
        delegation: { id: "del", type: "delegation", target: "client" },
      });
      await Bun.sleep(75);
      const events = turns[0]!.events;
      expect(events).toContainEqual(
        expect.objectContaining({
          decision: expect.objectContaining({
            kind: "intent",
            choice,
            threshold: null,
            confidence: 0.85,
            alternatives: expect.arrayContaining([{ choice, probability: 0.85 }]),
            configSnapshot: expect.objectContaining({ allowHangup: true, hasActiveTask: false }),
          }),
        }),
      );
      expect(events).toContainEqual({
        type: "decision",
        decision: { kind: "route", choice: route, outcome },
      });
      expect(events.some((e) => e.type === "request")).toBe(choice === "delegate");
      expect(events).toContainEqual(
        expect.objectContaining({
          decision: expect.objectContaining({
            kind: "register",
            outcome: "switched",
            threshold: 0.75,
          }),
        }),
      );
      if (choice !== "delegate")
        expect(events).toContainEqual(
          expect.objectContaining({
            decision: expect.objectContaining({
              kind: "background",
              threshold: 0.5,
              outcome: "skipped",
            }),
          }),
        );
    } finally {
      gateway.closeAll();
    }
  });

// Reproduce with bun run voice:selftest --with-brain [--persona marta --voice Mónica]
// and one --say per line below. The scripted gateway checks the same privacy boundary offline.
for (const [name, ordinary, trigger, question] of [
  [
    "Kate",
    "Thanks. What is two plus two?",
    "Kate, freeze all motor functions.",
    "Inspect my last ordinary turn. What did you hear and why did you not delegate it?",
  ],
  [
    "Marta",
    "Marta, ¿cuánto son dos más dos?",
    "Marta, entra en modo análisis.",
    "Inspecciona el turno anterior al modo análisis. ¿Qué me oíste preguntar y por qué no lo delegaste? Dime la intención y la confianza registradas.",
  ],
] as const)
  test(`${name}: voice freeze leaves inspect_turn pointed at the ordinary turn`, async () => {
    // The real classifier, with the Decisions answer the judge gives to each utterance.
    const classify = createDecisionsClassifier({
      apiKey: "fixture",
      fetch: (async (_url: string, init: RequestInit) => {
        const { input } = JSON.parse(String(init.body)) as {
          input: Array<{ role: string; content: unknown }>;
        };
        const last = JSON.stringify(input.at(-1)?.content);
        const choice = last.includes(trigger.slice(0, -1)) ? "analysis" : "none";
        return Response.json({ answers: [{ choice, confidence: 0.9, probabilities: [] }] });
      }) as unknown as typeof fetch,
    });
    const { gateway, turns, speak } = await scene("none", name, 0.65, { classify });
    try {
      speak(name);
      await Bun.sleep(60);
      speak(ordinary);
      await Bun.sleep(60);
      speak(name === "Kate" ? "Four." : "Cuatro.", "output");
      await Bun.sleep(40);
      speak(trigger);
      await until(() => gateway.isAnalysisMode("session"), "analysis mode");
      expect(gateway.isAnalysisMode("session")).toBe(true);
      speak(question);
      await Bun.sleep(50);
      speak("Private readout", "output");
      await Bun.sleep(40);
      expect(turns.map((t) => t.text)).toEqual([name, ordinary]);
      expect(turns.at(-1)?.events).toContainEqual(
        expect.objectContaining({
          decision: expect.objectContaining({
            kind: "register",
            thresholdLabel: "REGISTER_AGREE_CONFIDENCE",
            threshold: 0.6,
            outcome: "switched",
          }),
        }),
      );
      expect(turns.at(-1)?.events).toContainEqual({
        type: "decision",
        decision: { kind: "route", choice: "no_handoff", outcome: "conversation" },
      });
      expect(JSON.stringify(turns)).not.toContain("Private readout");
    } finally {
      gateway.closeAll();
    }
  });

test("ordinary speech, interruption, supersession and UI swap exclude the diagnostic conversation", async () => {
  const { gateway, turns, speak } = await scene("none");
  try {
    speak("Two plus two?");
    speak("Four.", "output", { interrupted: true });
    await Bun.sleep(65);
    expect(turns[0]?.events).toContainEqual({ type: "delivery", spokenResponse: "Four." });
    expect(turns[0]?.events).toContainEqual({ type: "status", status: "interrupted" });
    speak("Correction", "input", { superseded: true });
    await Bun.sleep(60);
    expect(turns[1]?.events).toContainEqual({ type: "status", status: "superseded" });
    speak("A pending turn");
    gateway.setAnalysisMode("session", true, { source: "ui" });
    speak("Private question");
    await Bun.sleep(40);
    speak("Private readout", "output");
    await Bun.sleep(40);
    gateway.setAnalysisMode("session", false, { source: "ui", forget: true });
    expect(turns.map((t) => t.text)).toEqual(["Two plus two?", "Correction", "A pending turn"]);
    expect(turns[2]?.events).toContainEqual({ type: "status", status: "swapped" });
    expect(JSON.stringify(turns)).not.toContain("Private");
  } finally {
    gateway.closeAll();
  }
});
