import { expect, test } from "bun:test";
import { OpenAiLiveGateway } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { Ledger } from "./ledger.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { IdleOperatorManager, openSocket } from "./live-context-test-support.ts";

test("a new call remembers ordinary speech from one that could see the screen, never half an exchange", async () => {
  const ledger = new Ledger(":memory:");
  const created: string[] = [];
  let receive!: (data: string) => void;
  const lastWords = Promise.withResolvers<void>();
  const gateway: OpenAiLiveGateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    onFunctionCall() {},
    onVisualQuestion() {},
    canInspectScreen: () => true,
    classify: async () => "unsure",
    judgeScreen: async ({ dialogue }) => {
      const { text } = dialogue.at(-1)!;
      if (text === "And tell her that") await lastWords.promise;
      return text === "What does COBALT mean there?" ? "screen" : "ordinary";
    },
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
  try {
    expect((await call("POST")).ok).toBe(true);
    say("input", "My sister lands on Friday.", 100);
    say("output", "I bet you've missed her.", 200);
    await until(() => kept().length === 2);
    say("input", "What does COBALT mean there?", 500);
    say("output", "Which COBALT?", 600);
    await Bun.sleep(80);
    say("input", "And tell her that", 900);
    await call("DELETE");

    // The next call starts while those last words are still being judged.
    const next = call("POST");
    await Bun.sleep(30);
    expect(created).toHaveLength(1);
    lastWords.resolve();
    expect((await next).ok).toBe(true);
    const conversation = [
      "My sister lands on Friday.",
      "I bet you've missed her.",
      "And tell her that",
    ];
    expect(kept()).toEqual(conversation);
    const [, second] = created;
    // The replayed conversation comes after the summary of the last call, which quotes it too.
    const places = conversation.map((text) => second!.lastIndexOf(text));
    expect(places).not.toContain(-1);
    expect(places).toEqual(places.toSorted((a, b) => a - b));
    expect(second).not.toContain("COBALT");
  } finally {
    lastWords.resolve();
    socket.close();
    await runtime.close();
    ledger.close();
  }
});
