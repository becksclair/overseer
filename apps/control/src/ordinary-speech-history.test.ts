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

describe("a call that goes on after its connection was lost", () => {
  const before = ["Is the fair on?", "It opens at ten."] as const;
  const after = ["And the market?", "That opens at noon."] as const;
  const look = ["What does COBALT mean there?", "COBALT is the blue one."] as const;
  const next = ["Good morning.", "Morning!"] as const;

  test.each(
    (["media", "daemon"] as const).flatMap((lost) =>
      (
        [
          ["nothing", [...before, ...after]],
          ["screen", [...before, after[0]]],
          ["analysis", [...before, after[0]]],
          ["kept-out", [...before, after[0]]],
          ["unknown", [...before, after[0]]],
          ["early reset", []],
          ["reset", []],
        ] as const
      ).map(([what, saved]) => [lost, what, saved] as const),
    ),
  )("(%s) still keeps out what its earlier connection knew: %s", async (lost, what, saved) => {
    using timers = stoppedClock();
    const options: Parameters<typeof conversation>[0] = {
      judgeScreen: async () => "ordinary",
      classify: async ({ dialogue }) => {
        if (dialogue.at(-1)!.text !== look[0]) return "none";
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
      if (what === "screen" || what === "analysis") await speak(look);
      if (what === "kept-out" || what === "unknown")
        host.gateway.addBackground({
          ...host.ids(),
          brief: "The locker code is 4417",
          ...(what === "kept-out" && { sources: what }),
        });

      if (lost === "media") await call("DELETE", { ...attempt, reason: "media-recovery" });
      else {
        await timers.through(host.stop());
        host = await conversation({ ...options, goesOn: host });
      }
      const heard = host.remember();
      await call("POST", attempt);
      expect(host.created).toHaveLength(2);
      await speak(after);
      await call("DELETE", attempt);
      heard.push(...host.remember());
      expect(heard.toSorted()).toEqual(saved.toSorted());

      await call("POST", { desktopAttemptId: crypto.randomUUID() });
      await speak(next);
      await call("DELETE", {});
      // The history that a later call starts with has the labels of the replies in it.
      expect(host.remember()).toEqual(what === "nothing" ? [...next] : [next[0]]);
      expect(host.remember()).toEqual([]);
    } finally {
      await host.close();
    }
  });
});
