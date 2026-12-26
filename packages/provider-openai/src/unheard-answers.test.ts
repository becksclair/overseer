/**
 * An answer she was given stays with her until the owner has heard it. A judge reads the
 * conversation for that, and here its verdicts are given. Whether she then says it is hers.
 */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { ownClock } from "@overseer/test-support/clock";
import { FakeSocket } from "./gateway-fixture.ts";
import { OpenAiLiveGateway, type LiveGatewayOptions } from "./index.ts";
import { createHeardJudge, type HeardJudge, type HeardVerdict } from "./intent.ts";

ownClock();

const TULIPS = "The tulips cost four euros.";
const ROSES = "The roses are sold out.";
type Asked = Parameters<HeardJudge>[0];

/** A private call. `heard` says how it stands with each result, and may take its time. */
async function call(
  heard: (result: string, asked: Asked) => HeardVerdict | undefined | Promise<HeardVerdict>,
  options: Partial<LiveGatewayOptions> & { channel?: "phone_call" } = {},
) {
  const asked: Asked[] = [];
  const errors: unknown[] = [];
  let socket = new FakeSocket();
  const { channel, ...rest } = options;
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    fetch: async () =>
      Response.json({ session: { id: "provider" }, transport: { sdp: "v=0\r\n" } }),
    socketFactory: async () => {
      socket = new FakeSocket();
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
    classify: async () => "none",
    judgeOpenTurn: async () => false,
    judgeHeard: async (input) => {
      asked.push(input);
      return Promise.all(input.results.map((result) => heard(result, input)));
    },
    onFunctionCall: async () => {},
    onError: (error) => errors.push(error),
    ...rest,
  });
  const connect = (isMediaReconnect: boolean, analysisSwap?: "enter" | "exit") =>
    gateway.createCall({
      voiceSessionId: "session",
      sdp: "v=0\r\n",
      isMediaReconnect,
      supportsAnalysisSwap: true,
      ...(analysisSwap && { analysisSwap }),
      ...(channel && { sessionChannel: channel }),
      persona: { effectiveLiveInstructions: "Be Kate.", assistantName: "Kate", voice: "marin" },
    });
  await connect(false);
  const push = (type: string, data: object = {}) =>
    socket.emit({ type, event_id: crypto.randomUUID(), ...data });
  const speaks = (side: "input" | "output") => (startMs: number, endMs: number, delta: string) =>
    push(`session.${side}_transcript.delta`, { delta, start_ms: startMs, end_ms: endMs });
  const contents = (kind: string) =>
    socket.sent.flatMap(({ type, content }) =>
      type === `session.${kind}.append` ? [String(content)] : [],
    );
  const unheard = (kind: string) => contents(kind).filter((text) => /have not heard/u.test(text));
  return {
    gateway,
    asked,
    errors,
    push,
    contents,
    owner: speaks("input"),
    she: speaks("output"),
    async result(summary: string, atMs?: number) {
      await gateway.sendFunctionOutput({
        voiceSessionId: "session",
        providerSessionId: "provider",
        providerCallId: "item_1",
        output: { status: "completed", summary },
        sources: [],
      });
      const { event_id } = socket.sent.findLast(
        ({ type }) => type === "session.commentary.append",
      )!;
      if (atMs !== undefined)
        push("session.commentary.appended", { client_event_id: event_id, start_ms: atMs });
    },
    /** What she silently read that the owner has not heard. */
    notes: () => unheard("thinking"),
    /** The same as something to say now. */
    cues: () => unheard("commentary"),
    compact() {
      for (const usage_ratio of [0.95, 0.3])
        push("session.usage.updated", { context_window: { usage_ratio } });
      return contents("instructions").at(-1)!;
    },
    async analysis(isOn: boolean) {
      gateway.setAnalysisMode("session", isOn, { source: "ui" });
      await connect(false, isOn ? "enter" : "exit");
    },
    async reconnect() {
      void gateway.closeCall("session");
      await connect(true);
    },
  };
}

/** Until a turn has ended, and less than what counts as silence. */
const turnEnds = () => Bun.sleep(2_000);
const longSilence = () => Bun.sleep(20_000);
/** A verdict is in, and what follows from it has been sent. */
const verdict = () => Bun.sleep(10);

test("an answer passed over is with her before she replies to the next words, until it is told", async () => {
  let verdictNow: HeardVerdict = "awaited";
  const c = await call(() => verdictNow);
  c.owner(0, 900, "What do the tulips cost?");
  await turnEnds();
  c.she(1_500, 2_000, "Let me look.");
  await turnEnds();
  await c.result(TULIPS, 5_000);
  c.owner(5_200, 5_600, "And Nora wrote ");
  await verdict();
  expect(c.notes()).toEqual([expect.stringContaining(`“${TULIPS}”`)]);
  expect(c.asked).toEqual([
    {
      dialogue: [
        { role: "user", text: "What do the tulips cost?" },
        { role: "assistant", text: "Let me look." },
      ],
      results: [TULIPS],
    },
  ]);
  c.owner(5_700, 6_000, "to me.");
  await turnEnds();
  c.she(7_000, 7_500, "What did she say?");
  await turnEnds();
  expect(c.notes()).toHaveLength(1);

  // It is still open in the next turn, and so it is while she has not said it.
  c.owner(10_000, 11_000, "She comes on Friday.");
  await turnEnds();
  expect(c.notes()).toHaveLength(2);
  c.she(12_000, 14_000, "Lovely. The tulips are four euros, by the way.");
  await turnEnds();

  verdictNow = "told";
  c.owner(16_000, 17_000, "Thank you.");
  await turnEnds();
  c.owner(20_000, 21_000, "What else is there?");
  await longSilence();
  expect(c.asked).toHaveLength(3);
  expect(c.notes()).toHaveLength(2);
  expect(c.cues()).toEqual([]);
});

test("a long answer is given in full once, and then in short", async () => {
  const c = await call(() => "awaited");
  const long = `Four shops have tulips. ${"One of them is far away. ".repeat(40)}${TULIPS}`;
  await c.result(long, 1_000);
  c.owner(2_000, 3_000, "So.");
  await turnEnds();
  const parts = c.notes().map((note) => /“(.*)”$/su.exec(note)?.[1]);
  expect(parts.length).toBeGreaterThan(1);
  expect(parts.join("")).toBe(long);
  expect(c.notes().every((note) => Buffer.byteLength(note) <= 500)).toBe(true);
  c.owner(6_000, 7_000, "And now?");
  await turnEnds();
  expect(c.notes()).toHaveLength(parts.length + 1);
  expect(c.notes().at(-1)!.length).toBeLessThan(300);
});

test("without another word from the owner it is brought up in the silence, once", async () => {
  const c = await call(() => "awaited");
  c.she(500, 3_000, "So I told Nora that we would see.");
  await c.result(TULIPS, 1_000);
  // She may take five seconds to begin with an answer.
  await Bun.sleep(7_000);
  expect(c.asked).toEqual([]);
  await Bun.sleep(3_000);
  expect(c.cues()).toEqual([expect.stringContaining(TULIPS)]);
  await longSilence();
  c.she(40_000, 41_000, "Anyway.");
  await longSilence();
  expect(c.cues()).toHaveLength(1);
  expect(c.notes()).toEqual([]);
});

test("what she told in the silence is settled without a word", async () => {
  const c = await call(() => "told");
  await c.result(TULIPS, 1_000);
  c.she(2_000, 3_000, "The tulips cost four euros.");
  await longSilence();
  c.owner(30_000, 31_000, "Good.");
  await longSilence();
  expect(c.asked).toHaveLength(1);
  expect([...c.cues(), ...c.notes()]).toEqual([]);
});

test("nothing is brought up over somebody who begins to speak while it is judged", async () => {
  const gate = Promise.withResolvers<HeardVerdict>();
  const c = await call((_, { dialogue }) => (dialogue.length ? "awaited" : gate.promise));
  await c.result(TULIPS, 1_000);
  await until(() => c.asked.length === 1);
  c.owner(12_000, 12_500, "Wait, ");
  gate.resolve("awaited");
  await turnEnds();
  expect(c.cues()).toEqual([]);
});

test("a note does not cut off what she is about to say of a request she took on", async () => {
  const gate = Promise.withResolvers<HeardVerdict>();
  const c = await call(() => gate.promise);
  await c.result(TULIPS, 1_000);
  c.owner(2_000, 3_000, "Look up the roses too.");
  c.push("session.delegation.created", { delegation: { id: "item_2" } });
  gate.resolve("awaited");
  await verdict();
  expect(c.notes()).toEqual([]);
});

test("what she said in a turn that no judge may read keeps an answer from being judged", async () => {
  let turnId = "";
  const c = await call(() => "awaited", {
    onVisualQuestion: (question) => void ({ turnId } = question),
  });
  c.gateway.armVisualSnapshot({ voiceSessionId: "session", armedUntil: Date.now() + 60_000 });
  c.owner(1_000, 2_000, "What is this?");
  await until(() => turnId !== "");
  await c.result(TULIPS, 4_000);
  c.gateway.deliverVisualAnswer({
    voiceSessionId: "session",
    providerSessionId: "provider",
    turnId,
    summary: "A tulip.",
  });
  c.she(5_000, 6_000, "A tulip, and those cost four euros.");
  await longSilence();
  c.owner(30_000, 31_000, "Pretty.");
  await longSilence();
  expect(c.asked).toEqual([]);
  expect([...c.cues(), ...c.notes()]).toEqual([]);
});

test("a verdict that comes after their turn adds nothing to it, and nothing waits for it", async () => {
  const gate = Promise.withResolvers<HeardVerdict>();
  const c = await call(() => gate.promise);
  await c.result(TULIPS, 1_000);
  c.owner(2_000, 3_000, "What did Nora want?");
  await turnEnds();
  c.she(4_000, 5_000, "She asked about Friday.");
  gate.resolve("awaited");
  await verdict();
  expect(c.notes()).toEqual([]);
  await turnEnds();
  c.owner(8_000, 9_000, "Right.");
  await verdict();
  expect(c.notes()).toHaveLength(1);
});

test("when they start again while she tells it, it is judged by how far she came", async () => {
  const c = await call(() => "awaited");
  c.owner(0, 900, "What do the ");
  await turnEnds();
  await c.result(TULIPS, 2_000);
  c.she(2_500, 3_000, "So the tulips ");
  c.owner(2_900, 3_400, "Sorry, I meant ");
  await verdict();
  // She may still be going on, so nothing is judged yet.
  expect(c.asked).toEqual([]);
  await Bun.sleep(1_000);
  c.owner(4_000, 4_400, "the ones ");
  await Bun.sleep(1_000);
  expect(c.asked).toHaveLength(1);
  expect(c.asked[0]!.dialogue.at(-1)).toEqual({ role: "assistant", text: "So the tulips" });
  expect(c.notes()).toHaveLength(1);
  c.owner(5_000, 5_400, "in the window.");
  await turnEnds();
  expect(c.asked).toHaveLength(1);
});

test("what she puts in while they go on does not make her read it twice", async () => {
  const c = await call(() => "awaited");
  await c.result(TULIPS, 1_000);
  c.owner(2_000, 2_500, "Nora wrote ");
  await verdict();
  c.she(2_600, 2_800, "Oh!");
  await Bun.sleep(1_000);
  c.owner(3_600, 4_000, "that she comes ");
  await Bun.sleep(1_000);
  c.owner(4_600, 5_000, "on Friday.");
  await turnEnds();
  expect(c.notes()).toHaveLength(1);
});

test("one that arrived over their words is noted as that, and stays open", async () => {
  let verdictNow: HeardVerdict = "awaited";
  const c = await call(() => verdictNow);
  c.owner(1_000, 1_400, "And while ");
  await c.result(TULIPS, 1_500);
  c.owner(1_600, 3_000, "you are there, look at the roses.");
  await turnEnds();
  expect(c.contents("thinking").filter((text) => text.includes(TULIPS))).toEqual([
    expect.stringContaining("while they were still talking"),
  ]);
  c.she(5_000, 5_500, "Sure.");
  await turnEnds();
  c.owner(8_000, 9_000, "Thanks.");
  await turnEnds();
  expect(c.notes()).toEqual([expect.stringContaining(TULIPS)]);
  verdictNow = "told";
  c.owner(12_000, 13_000, "Fine.");
  await longSilence();
  expect(c.notes()).toHaveLength(1);
  expect(c.cues()).toEqual([]);
});

test("of several open answers she reads those that still count, oldest first", async () => {
  const NEWER = "The tulips now cost five euros.";
  const c = await call((result) => (result === TULIPS ? "told" : "awaited"));
  await c.result(TULIPS, 1_000);
  await c.result(ROSES, 1_200);
  await c.result(NEWER, 1_400);
  c.owner(2_000, 3_000, "So?");
  await turnEnds();
  expect(c.asked[0]!.results).toEqual([TULIPS, ROSES, NEWER]);
  expect(c.notes()).toEqual([expect.stringContaining(`${ROSES}\n${NEWER}`)]);
  await longSilence();
  expect(c.asked[1]!.results).toEqual([ROSES, NEWER]);
  expect(c.cues()).toEqual([expect.stringContaining(`${ROSES}\n${NEWER}`)]);
});

test("a confirmation that nobody waits for is noted once and left to her", async () => {
  const c = await call(() => "minor");
  await c.result("The reminder is set.", 1_000);
  c.owner(2_000, 3_000, "Nora wrote to me.");
  await turnEnds();
  c.owner(6_000, 7_000, "She is well.");
  await longSilence();
  expect(c.notes()).toHaveLength(1);
  expect(c.cues()).toEqual([]);
  expect(c.asked).toHaveLength(1);
  // Nothing has shown that they heard it.
  expect(c.compact()).toContain("Result 1 she may not have heard: The reminder is set.");
});

test("a judge that fails or is unsure changes nothing, and is asked again", async () => {
  const c = await call((_, { dialogue }) => {
    if (dialogue.length > 1) return undefined;
    throw new Error("Offline");
  });
  await c.result(TULIPS, 1_000);
  c.owner(2_000, 3_000, "Hello?");
  await turnEnds();
  c.owner(6_000, 7_000, "Are you there?");
  await turnEnds();
  c.owner(9_000, 9_500, "Hm.");
  await longSilence();
  expect(c.errors).toHaveLength(2);
  expect(c.asked).toHaveLength(4);
  expect([...c.cues(), ...c.notes()]).toEqual([]);
});

test("a silence without a verdict leaves it to the next one", async () => {
  let verdictNow: HeardVerdict | undefined;
  const c = await call(() => verdictNow);
  await c.result(TULIPS, 1_000);
  await longSilence();
  expect(c.asked).toHaveLength(1);
  verdictNow = "awaited";
  c.she(30_000, 31_000, "Such a quiet day.");
  await longSilence();
  expect(c.cues()).toHaveLength(1);
});

test("a compaction does not call an open answer told, and it is given in full again", async () => {
  const c = await call((result) => (result === ROSES ? "told" : "awaited"));
  const long = `${TULIPS} ${"They are red. ".repeat(20)}`.trim();
  await c.result(ROSES, 800);
  await c.result(long, 1_000);
  c.owner(2_000, 3_000, "So?");
  await turnEnds();
  const state = c.compact();
  expect(state).toContain(`Result 1 she was told: ${ROSES}`);
  expect(state).toContain(`Result 2 she may not have heard: ${TULIPS}`);
  c.owner(6_000, 7_000, "And?");
  await turnEnds();
  expect(c.notes().at(-1)).toContain(long);
});

test("the state after a compaction still fits one append when nothing was told", async () => {
  const c = await call(() => "awaited", { activeTask: () => "t".repeat(500) });
  for (const [at, letter] of ["a", "b"].entries()) await c.result(letter.repeat(500), at);
  for (const key of ["one", "two"])
    c.gateway.noteWatch({
      voiceSessionId: "session",
      providerSessionId: "provider",
      key,
      brief: "w".repeat(600),
    });
  const state = c.compact();
  expect(state.match(/may not have heard/gu)).toHaveLength(2);
  expect(state).toEndWith("state>>>");
});

test("a Reset leaves nothing to tell, not even from a verdict on its way", async () => {
  const gate = Promise.withResolvers<HeardVerdict>();
  const c = await call(() => gate.promise);
  await c.result(TULIPS, 1_000);
  c.owner(2_000, 3_000, "So?");
  c.gateway.forgetConversation("session");
  gate.resolve("awaited");
  await longSilence();
  c.owner(30_000, 31_000, "Hello?");
  await longSilence();
  expect(c.asked).toHaveLength(1);
  expect([...c.cues(), ...c.notes()]).toEqual([]);
});

test("a call that reconnects keeps them, and has read nothing of them", async () => {
  const c = await call(() => "awaited");
  const long = `${TULIPS} ${"They are red. ".repeat(20)}`.trim();
  await c.result(long, 90_000);
  c.owner(91_000, 92_000, "So?");
  await turnEnds();
  expect(c.notes()).toHaveLength(1);
  await c.reconnect();
  // The clock of the new session starts again.
  c.owner(100, 900, "Can you hear me?");
  await turnEnds();
  expect(c.notes()).toEqual([expect.stringContaining(long)]);
});

test("they outlast Analysis Mode, in which nothing is judged", async () => {
  const c = await call(() => "awaited");
  await c.result(TULIPS, 90_000);
  await c.analysis(true);
  c.owner(100, 900, "How are you?");
  await longSilence();
  expect(c.asked).toEqual([]);
  await c.analysis(false);
  c.owner(100, 900, "Hello again.");
  await verdict();
  expect(c.notes()).toEqual([expect.stringContaining(TULIPS)]);
});

test("a call that ended with one open says nothing more", async () => {
  const c = await call(() => "awaited");
  await c.result(TULIPS, 1_000);
  void c.gateway.closeCall("session", { hungUp: true });
  await longSilence();
  expect(c.asked).toEqual([]);
  expect(c.cues()).toEqual([]);
});

test("in standby nothing is judged, and their next words bring it back", async () => {
  const c = await call(() => "awaited");
  await c.result(TULIPS, 1_000);
  c.push("session.paused");
  await longSilence();
  expect(c.asked).toEqual([]);
  c.owner(30_000, 31_000, "Kate?");
  await verdict();
  expect(c.notes()).toHaveLength(1);
});

test("a call with somebody else is never judged for it", async () => {
  const c = await call(() => "awaited", {
    channel: "phone_call",
    isExternalPhoneSession: () => true,
  });
  await c.result(TULIPS, 1_000);
  c.owner(2_000, 3_000, "Good morning.");
  await longSilence();
  c.owner(30_000, 31_000, "Hello?");
  await longSilence();
  expect(c.asked).toEqual([]);
  expect([...c.cues(), ...c.notes()]).toEqual([]);
});

test("what came in before the owner was known to be on the line stays out of it", async () => {
  let isExternal = true;
  const c = await call(() => "awaited", {
    channel: "phone_call",
    isExternalPhoneSession: () => isExternal,
  });
  await c.result(TULIPS, 1_000);
  isExternal = false;
  c.owner(2_000, 3_000, "It is me.");
  await longSilence();
  expect(c.asked).toEqual([]);
  await c.result(ROSES, 30_000);
  await longSilence();
  expect(c.asked.map(({ results }) => results)).toEqual([[ROSES]]);
});

test("a call without results asks no judge", async () => {
  const c = await call(() => "awaited");
  c.owner(0, 900, "Good morning.");
  await turnEnds();
  c.she(1_500, 2_000, "Morning!");
  await longSilence();
  expect(c.asked).toEqual([]);
});

const judge = (respond: (body: any) => Response) =>
  createHeardJudge({
    apiKey: "fixture",
    fetch: (async (_url, init) => respond(JSON.parse(String(init?.body)))) as typeof fetch,
  });

/** Its two answers about one result. */
const answers = (closed: number, missed: number) => [
  { choice: "closed", confidence: 0.1, probabilities: [{ value: "closed", probability: closed }] },
  { choice: "missed", confidence: 0.1, probabilities: [{ value: "missed", probability: missed }] },
];

test("the judge is asked once about all results, and an unsure answer is no verdict", async () => {
  let body: any;
  const verdicts = await judge((asked) => {
    body = asked;
    return Response.json({
      answers: [
        ...answers(0.9, 0.9),
        ...answers(0.1, 0.9),
        ...answers(0.6, 0.9),
        ...answers(0.1, 0.1),
      ],
    });
  })({
    dialogue: [{ role: "assistant", text: "The tulips are four euros." }],
    results: [TULIPS, ROSES, "Perhaps.", "Done."],
  });
  expect(verdicts).toEqual(["told", "awaited", undefined, "minor"]);
  expect(body.questions).toHaveLength(8);
  expect(body.input.at(-1).content).toContain(`{"result":2,"text":"${ROSES}"}`);
});

test("a result that the judge left out has no verdict", async () => {
  const verdicts = await judge(() => Response.json({ answers: answers(0.1, 0.9) }))({
    dialogue: [],
    results: [TULIPS, ROSES],
  });
  expect(verdicts).toEqual(["awaited", undefined]);
});

test("a judge that cannot be reached knows nothing of any result", async () => {
  const input = { dialogue: [], results: [TULIPS] };
  expect(await judge(() => new Response("", { status: 500 }))(input)).toEqual([]);
});
