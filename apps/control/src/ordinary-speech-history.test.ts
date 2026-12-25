import { expect, test } from "bun:test";
import { OpenAiLiveGateway, type LiveGatewayOptions } from "@overseer/provider-openai";
import { stoppedClock } from "@overseer/test-support/clock";
import { Ledger } from "./ledger.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { IdleOperatorManager, openSocket } from "./live-context-test-support.ts";

/** A call through the real gateway, runtime and ledger, with made-up verdicts. */
async function conversation({
  judgeScreen,
  camera,
}: {
  judgeScreen: NonNullable<LiveGatewayOptions["judgeScreen"]>;
  camera?: { on: boolean };
}) {
  const ledger = new Ledger(":memory:");
  const created: string[] = [];
  let receive!: (data: string) => void;
  const gateway: OpenAiLiveGateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    onFunctionCall() {},
    onVisualQuestion() {},
    canInspectScreen: () => !camera,
    cameraOn: () => camera?.on ?? false,
    classify: async () => "unsure",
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
    type: "start",
    provider: "openai",
    sessionId,
    owner: "desktop",
  });
  const call = (method: "POST" | "DELETE") =>
    fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId,
        connectionEpoch: socket.epoch,
        ...(method === "POST" && { sdp: "v=0\r\n" }),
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
  const close = async () => {
    socket.close();
    await runtime.close();
    ledger.close();
  };
  return { call, say, kept, created, close };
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
