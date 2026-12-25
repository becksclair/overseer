import { describe, expect, test } from "bun:test";
import { OpenAiLiveGateway, type LiveGatewayOptions } from "@overseer/provider-openai";
import { stoppedClock } from "@overseer/test-support/clock";
import { HindsightSpeech } from "./hindsight-live.ts";
import { HindsightReceipts, hindsightRetainRequest } from "./hindsight-receipts.ts";
import { Ledger } from "./ledger.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { resetCommand } from "./runtime-fixture.ts";
import { IdleOperatorManager, openSocket } from "./live-context-test-support.ts";

/** A call through the real gateway, runtime and ledger, with made-up verdicts. */
async function conversation({
  judgeScreen,
  classify = async () => "unsure",
  camera,
  goesOn,
}: {
  judgeScreen: NonNullable<LiveGatewayOptions["judgeScreen"]>;
  classify?: LiveGatewayOptions["classify"];
  camera?: { on: boolean };
  /** The device was on a call when the daemon stopped, and comes back to it. */
  goesOn?: { ledger: Ledger; created: string[] };
}) {
  const ledger = goesOn?.ledger ?? new Ledger(":memory:");
  const created = goesOn?.created ?? [];
  let receive!: (data: string) => void;
  const gateway: OpenAiLiveGateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    onFunctionCall() {},
    onVisualQuestion() {},
    canInspectScreen: () => !camera,
    cameraOn: () => camera?.on ?? false,
    classify,
    judgeScreen,
    onTurn: (turn) => runtime.recordVoiceTurn(turn),
    fetch: async (_url, init) => {
      created.push(String(init?.body));
      return Response.json({
        session: { id: `live-${created.length}` },
        transport: { sdp: "v=0\r\nanswer" },
      });
    },
    socketFactory: async () => ({
      on(event, callback) {
        if (event === "open") queueMicrotask(callback);
        if (event === "message") receive = callback;
      },
      send() {},
      close() {},
    }),
    timing: { userTurnGapMs: 20, assistantTurnGapMs: 20, missedDelegationMs: 20 },
  });
  const runtime = await createOperatorRuntime({
    ledger,
    port: 0,
    openAiRealtime: gateway,
    operators: new IdleOperatorManager(),
    ...(camera && {
      camera: {
        isOn: () => camera.on,
        closeSession: () => void (camera.on = false),
        closeConnection() {},
        closeAll() {},
        recentLog: () => [],
      } as unknown as NonNullable<Parameters<typeof createOperatorRuntime>[0]["camera"]>,
    }),
  });
  const sessionId = "sess-ordinary";
  const socket = await openSocket(runtime.port!, {
    type: goesOn ? "resume" : "start",
    ...(goesOn && { afterSequence: 0 }),
    provider: "openai",
    sessionId,
    owner: "desktop",
  });
  const call = (method: "POST" | "DELETE", extra: object = {}) =>
    fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId,
        connectionEpoch: socket.epoch,
        ...(method === "POST" && { sdp: "v=0\r\n" }),
        ...extra,
      }),
    });
  const say = (role: "input" | "output", delta: string, start_ms: number) =>
    receive(
      JSON.stringify({
        type: `session.${role}_transcript.delta`,
        event_id: `${role}-${start_ms}`,
        delta,
        start_ms,
        end_ms: start_ms + 50,
      }),
    );
  /** The provider ends the call, before the app does. */
  const end = () => receive(JSON.stringify({ type: "session.closed", event_id: "end" }));
  /** What the ledger holds of the conversation, oldest first. */
  const kept = () =>
    ledger
      .replay(sessionId, 0)
      .events.flatMap((event) =>
        (event.type === "UserTurnFinal" || event.type === "AssistantTurnFinal") &&
        event.ingestionPolicy === "eligible"
          ? [event.payload.text]
          : [],
      );
  /** Saves for memory what is complete by now, as the daemon does. */
  const remember = () => {
    const receipts = new HindsightReceipts(ledger.database);
    const speech = new HindsightSpeech(receipts);
    const saved: string[] = [];
    for (;;) {
      const { threadGeneration } = ledger.operatorGeneration(sessionId)!;
      const scope = { sessionId, threadGeneration };
      const next = speech.next(scope, runtime.openCall(sessionId));
      if (!next) return saved;
      const request = hindsightRetainRequest(
        scope,
        "capture",
        `${threadGeneration}:${next.id}`,
        "synthetic",
        next.text,
      );
      expect(speech.reserve(request, next, runtime.openCall(sessionId))).toBe(true);
      saved.push(...next.text.split("\n"));
    }
  };
  const reset = () => {
    socket.send(resetCommand(sessionId, socket.epoch));
    return () => ledger.operatorGeneration(sessionId)?.threadGeneration === 2;
  };
  const stop = async () => {
    socket.close();
    await runtime.close();
  };
  const close = async () => {
    await stop();
    ledger.close();
  };
  return {
    call,
    say,
    end,
    kept,
    created,
    close,
    stop,
    remember,
    reset,
    ledger,
    gateway,
    ids: () => ({ voiceSessionId: sessionId, providerSessionId: `live-${created.length}` }),
  };
}

test("a new call remembers ordinary speech from one that could see the screen, never half an exchange", async () => {
  using timers = stoppedClock();
  const lastWords = Promise.withResolvers<void>();
  const { call, say, kept, created, close } = await conversation({
    judgeScreen: async ({ dialogue }) => {
      const { text } = dialogue.at(-1)!;
      if (text === "And tell her that") await lastWords.promise;
      return text === "What does COBALT mean there?" ? "screen" : "ordinary";
    },
  });
  try {
    expect((await timers.through(call("POST"))).ok).toBe(true);
    say("input", "My sister lands on Friday.", 100);
    say("output", "I bet you've missed her.", 200);
    await timers.until(() => kept().length === 2);
    say("input", "What does COBALT mean there?", 500);
    say("output", "Which COBALT?", 600);
    await timers.pass(80);
    say("input", "And tell her that", 900);
    await timers.through(call("DELETE"));

    // The next call starts while those last words are still being judged.
    const next = call("POST");
    await timers.pass(30);
    expect(created).toHaveLength(1);
    lastWords.resolve();
    expect((await timers.through(next)).ok).toBe(true);
    const remembered = [
      "My sister lands on Friday.",
      "I bet you've missed her.",
      "And tell her that",
    ];
    expect(kept()).toEqual(remembered);
    const [, second] = created;
    // The replayed conversation comes after the summary of the last call, which quotes it too.
    const places = remembered.map((text) => second!.lastIndexOf(text));
    expect(places).not.toContain(-1);
    expect(places).toEqual(places.toSorted((a, b) => a - b));
    expect(second).not.toContain("COBALT");
  } finally {
    lastWords.resolve();
    await close();
  }
});

test.each(["screen", "ordinary"] as const)(
  "the next call hears the last words of a camera call only if they were ordinary (%s)",
  async (verdict) => {
    using timers = stoppedClock();
    const camera = { on: false };
    const { call, say, kept, created, close } = await conversation({
      judgeScreen: async () => verdict,
      camera,
    });
    try {
      expect((await timers.through(call("POST"))).ok).toBe(true);
      camera.on = true;
      say("input", "What does COBALT mean there?", 100);
      say("output", "COBALT is the blue one.", 200);
      expect((await timers.through(call("DELETE"))).ok).toBe(true);
      expect(camera.on).toBe(false);
      expect((await timers.through(call("POST"))).ok).toBe(true);
      const ordinary = verdict === "ordinary";
      expect(kept()).toEqual(
        ordinary ? ["What does COBALT mean there?", "COBALT is the blue one."] : [],
      );
      expect(created[1]!.includes("COBALT")).toBe(ordinary);
    } finally {
      await close();
    }
  },
);

describe("a call that goes on", () => {
  const before = ["Is the fair on?", "It opens at ten."] as const;
  const after = ["And the market?", "That opens at noon."] as const;
  const look = ["What does COBALT mean there?", "COBALT is the blue one."] as const;
  const next = ["Good morning.", "Morning!"] as const;

  const kinds = [
    "nothing",
    "screen",
    "analysis",
    "kept-out",
    "unknown",
    "early reset",
    "reset",
    "an ordinary verdict",
    "a screen verdict",
    "an unsure verdict",
    "no verdict yet",
  ] as const;
  const outcome = (lost: string, what: (typeof kinds)[number]) => {
    if (what.endsWith("reset")) return [];
    // Only a lost connection ends Analysis Mode here.
    if (what === "analysis" && lost === "nothing") return before;
    if (what === "nothing") return [...before, ...after];
    if (what === "an ordinary verdict") return [...before, ...look, ...after];
    if (what !== "no verdict yet") return [...before, after[0]];
    // The verdict comes just before the hangup, and is that the words were ordinary.
    if (lost === "nothing") return [...before, ...look, ...after];
    return lost === "media" ? [...before, ...look, after[0]] : [...before, after[0]];
  };

  test.each(
    ["media", "daemon", "nothing"].flatMap((lost) => kinds.map((what) => [lost, what] as const)),
  )("(lost: %s) keeps out only what it holds: %s", async (lost, what) => {
    using timers = stoppedClock();
    const isJudged = what.includes("verdict");
    const verdict = Promise.withResolvers<"ordinary">();
    const options: Parameters<typeof conversation>[0] = {
      judgeScreen: async ({ dialogue }) => {
        if (dialogue.at(-1)!.text !== look[0]) return "ordinary";
        if (what === "no verdict yet") return verdict.promise;
        if (what === "a screen verdict") return "screen";
        return what === "an unsure verdict" ? "unsure" : "ordinary";
      },
      classify: async ({ dialogue }) => {
        if (dialogue.at(-1)!.text !== look[0]) return "none";
        if (isJudged) return "unsure";
        return what === "analysis" ? "analysis" : "visual";
      },
    };
    let host = await conversation(options);
    let at = 0;
    const speak = async ([question, answer]: readonly [string, string]) => {
      host.say("input", question, (at += 1_000));
      await timers.pass(80);
      host.say("output", answer, at + 500);
      await timers.pass(80);
    };
    const attempt = { desktopAttemptId: crypto.randomUUID() };
    const call = async (method: "POST" | "DELETE", extra: object) =>
      expect((await timers.through(host.call(method, extra))).ok).toBe(true);
    try {
      await call("POST", attempt);
      if (what !== "early reset") await speak(before);
      if (what.endsWith("reset")) await timers.until(host.reset());
      if (what === "screen" || what === "analysis" || isJudged) await speak(look);
      if (what === "kept-out" || what === "unknown")
        host.gateway.addBackground({
          ...host.ids(),
          brief: "The locker code is 4417",
          ...(what === "kept-out" && { sources: what }),
        });

      if (lost === "media") await call("DELETE", { ...attempt, reason: "media-recovery" });
      if (lost === "daemon") {
        await timers.through(host.stop());
        host = await conversation({ ...options, goesOn: host });
      }
      const heard = host.remember();
      if (lost !== "nothing") {
        // A connection that takes over does not wait for a late verdict for long.
        const answered = call("POST", attempt);
        await timers.pass(1_100);
        await answered;
        expect(host.created).toHaveLength(2);
      }
      await speak(after);
      if (lost !== "daemon") verdict.resolve("ordinary");
      await timers.pass(80);
      await call("DELETE", attempt);
      heard.push(...host.remember());
      const saved: readonly string[] = outcome(lost, what);
      expect(heard.toSorted()).toEqual(saved.toSorted());
      // The history that a later call starts with has the labels of the replies in it.
      const isClean = saved.includes(after[1]) || !host.kept().includes(after[1]);

      await call("POST", { desktopAttemptId: crypto.randomUUID() });
      await speak(next);
      await call("DELETE", {});
      expect(host.remember()).toEqual(isClean ? [...next] : [next[0]]);
      expect(host.remember()).toEqual([]);
    } finally {
      await host.close();
    }
  });
});

test("words that the daemon's stop cut short count as about the screen for the call that goes on", async () => {
  using timers = stoppedClock();
  const options: Parameters<typeof conversation>[0] = {
    judgeScreen: async () => "ordinary",
    classify: async () => "none",
  };
  let host = await conversation(options);
  const attempt = { desktopAttemptId: crypto.randomUUID() };
  try {
    expect((await timers.through(host.call("POST", attempt))).ok).toBe(true);
    host.say("input", "What does COBALT", 100);
    await timers.through(host.stop());
    host = await conversation({ ...options, goesOn: host });
    expect((await timers.through(host.call("POST", attempt))).ok).toBe(true);
    host.say("input", "Is the fair on?", 200);
    await timers.pass(80);
    host.say("output", "It opens at ten.", 300);
    await timers.pass(80);
    expect((await timers.through(host.call("DELETE", attempt))).ok).toBe(true);
    expect(host.remember()).toEqual(["What does COBALT", "Is the fair on?"]);
  } finally {
    await host.close();
  }
});

test.each(["ordinary", "screen", "unsure"] as const)(
  "what she says while a verdict is open waits for it, and is kept if the words were ordinary (%s)",
  async (verdict) => {
    using timers = stoppedClock();
    const judged = Promise.withResolvers<void>();
    const { call, say, remember, close } = await conversation({
      judgeScreen: async ({ dialogue }) => {
        if (dialogue.at(-1)!.text !== "What about COBALT?") return "ordinary";
        await judged.promise;
        return verdict;
      },
      classify: async ({ dialogue }) =>
        dialogue.at(-1)!.text === "What about COBALT?" ? "unsure" : "none",
    });
    try {
      expect((await timers.through(call("POST"))).ok).toBe(true);
      for (const [at, role, text] of [
        [100, "input", "What about COBALT?"],
        [200, "output", "It is blue."],
        [300, "input", "When does the ferry leave?"],
        [400, "output", "At nine, by the blue sign."],
      ] as const) {
        say(role, text, at);
        await timers.pass(80);
      }
      expect(remember()).toEqual([]);
      judged.resolve();
      await timers.pass(80);
      say("input", "Thanks.", 900);
      await timers.pass(80);
      say("output", "Any time.", 1_000);
      await timers.pass(80);
      expect((await timers.through(call("DELETE"))).ok).toBe(true);
      expect(remember()).toEqual(
        verdict === "ordinary"
          ? [
              "What about COBALT?",
              "When does the ferry leave?",
              "Thanks.",
              "It is blue.",
              "At nine, by the blue sign.",
              "Any time.",
            ]
          : ["When does the ferry leave?", "Thanks."],
      );
    } finally {
      judged.resolve();
      await close();
    }
  },
);

test("the last words of a call that the provider ended are all waited for", async () => {
  using timers = stoppedClock();
  const first = Promise.withResolvers<void>();
  // One more turn fills its stretch, and the stretch then passes the turn in between.
  const long = "We walked through the orchard. ".repeat(48).trim();
  const { call, say, end, kept, remember, close } = await conversation({
    judgeScreen: async ({ dialogue }) => {
      if (dialogue.at(-1)!.text === "First to the market.") await first.promise;
      return "ordinary";
    },
  });
  try {
    expect((await timers.through(call("POST"))).ok).toBe(true);
    say("input", long, 50);
    await timers.until(() => kept().length === 1);
    say("input", "First to the market.", 100);
    await timers.pass(80);
    say("input", "Then take the train home.", 200);
    end();
    await timers.until(() => kept().length === 2);
    expect(remember()).toEqual([]);
    first.resolve();
    await timers.until(() => kept().length === 3);
    expect((await timers.through(call("DELETE"))).ok).toBe(true);
    expect(remember()).toEqual([long, "First to the market.", "Then take the train home."]);
  } finally {
    first.resolve();
    await close();
  }
});
