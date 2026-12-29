/**
 * When she is given what became of a card they approved. In a brisk call the next one speaks before
 * the last turn counts as over, so there may be no moment in which nobody does.
 */
import { afterEach, describe, expect, jest, test } from "bun:test";
import type { Sources } from "@overseer/protocol";
import { ownClock } from "@overseer/test-support/clock";
import { FakeSocket } from "./gateway-fixture.ts";
import { type LiveGatewayOptions, OpenAiLiveGateway } from "./index.ts";
import type { HeardVerdict } from "./intent.ts";

ownClock();

const open: OpenAiLiveGateway[] = [];
afterEach(() => {
  for (const gateway of open.splice(0)) gateway.closeAll();
});

const FAILED = "The message did not go out.";
const TELL = `${FAILED} Tell them.`;
const RULE = "The camera stays off.";

async function call(sources: Sources = [], options: Partial<LiveGatewayOptions> = {}) {
  const socket = new FakeSocket();
  const judged: unknown[] = [];
  let verdict: HeardVerdict = "awaited";
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    classify: async () => "none",
    judgeHeard: async (input) => {
      judged.push(input);
      return { verdicts: input.results.map(() => verdict), mayBegin: true };
    },
    onFunctionCall: async () => {},
    fetch: async () => Response.json({ session: { id: "live_1" }, transport: { sdp: "v=0\r\n" } }),
    async socketFactory() {
      socket.readyState = 1;
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
    ...options,
  });
  open.push(gateway);
  const connect = async (isMediaReconnect: boolean) => {
    await gateway.createCall({
      voiceSessionId: "session",
      sdp: "v=0\r\n",
      isMediaReconnect,
      callDevice: { kind: "desktop" },
      persona: { effectiveLiveInstructions: "Be Kate.", assistantName: "Kate", voice: "marin" },
    });
    await Bun.sleep(10);
  };
  await connect(false);
  let isOutdated = false;
  const startedAt = Date.now();
  const now = () => Date.now() - startedAt;
  return {
    judged,
    handsOff: () =>
      socket.emit({
        type: "session.delegation.created",
        event_id: "handoff",
        delegation: { id: "handoff" },
      }),
    /** The owner says this, and their turn ends. */
    async says(delta: string) {
      const start_ms = now();
      socket.emit({
        type: "session.input_transcript.delta",
        event_id: crypto.randomUUID(),
        delta,
        start_ms,
        end_ms: start_ms + 500,
      });
      await Bun.sleep(5_000);
    },
    /** They have said this and go on. */
    begins(delta: string) {
      const start_ms = now();
      const event_id = crypto.randomUUID();
      const end_ms = start_ms + 100;
      socket.emit({ type: "session.input_transcript.delta", event_id, delta, start_ms, end_ms });
    },
    /** Live falls asleep in a silence, and their words wake it. */
    sleeps: (isAsleep: boolean) =>
      socket.emit({
        type: isAsleep ? "session.paused" : "session.resumed",
        event_id: crypto.randomUUID(),
      }),
    /** Somebody talks for this long. Live sends the words as they are said. */
    async talks(side: "input" | "output", ms: number) {
      for (let said = 0; said < ms; said += 200) {
        const startMs = now();
        await Bun.sleep(200);
        socket.emit({
          type: `session.${side}_transcript.delta`,
          event_id: crypto.randomUUID(),
          delta: "la ",
          start_ms: startMs,
          end_ms: now(),
        });
      }
    },
    fails: () =>
      gateway.noteWatch({
        voiceSessionId: "session",
        providerSessionId: "live_1",
        key: "approval-card:1",
        brief: FAILED,
        sources,
        bare: true,
        toSay: () => (isOutdated ? undefined : TELL),
      }),
    /** A card that waits, which she is told of silently. */
    waits: (onGiven?: () => void) =>
      gateway.noteWatch({
        voiceSessionId: "session",
        providerSessionId: "live_1",
        key: "approval-card:1",
        brief: "A card is open.",
        bare: true,
        onGiven,
      }),
    rules: () =>
      gateway.noteWatch({
        voiceSessionId: "session",
        providerSessionId: "live_1",
        key: "rule",
        brief: RULE,
        standing: {},
      }),
    nudges: (content: string) =>
      gateway.enqueueIdleNudge({ voiceSessionId: "session", content, sources: [] }),
    reports: (output: Record<string, unknown>) =>
      gateway.sendFunctionOutput({
        voiceSessionId: "session",
        providerSessionId: "live_1",
        providerCallId: "work",
        output,
        sources: [],
      }),
    reach: () => gateway.reachOf("session", "approval-card:1"),
    hearsIt: () => void (verdict = "told"),
    drops: () => gateway.closeCall("session"),
    reconnects: () => connect(true),
    /** Live takes what she was given silently. */
    takes() {
      for (const { type, event_id } of socket.sent)
        if (type === "session.thinking.append")
          socket.emit({ type: "session.thinking.appended", client_event_id: event_id });
    },
    takesAnother: () =>
      socket.emit({ type: "session.thinking.appended", client_event_id: "another" }),
    outdate: (value: boolean) => void (isOutdated = value),
    givenAll: () => socket.sent.flatMap(({ content }) => (content ? [String(content)] : [])),
    given: (kind: string) =>
      socket.sent.flatMap(({ type, content }) =>
        type === `session.${kind}.append` ? [String(content)] : [],
      ),
    /** Live puts what it was sent at `atMs` of the call. */
    place(atMs: number) {
      for (const { type, event_id } of socket.sent)
        if (/commentary/u.test(String(type)))
          socket.emit({ type: `${type}ed`, client_event_id: event_id, start_ms: atMs });
    },
  };
}

test("she is given it at once while she speaks, and they need no pause for it", async () => {
  const c = await call();
  setTimeout(c.fails, 3_000);
  await c.talks("output", 4_000);
  expect(c.given("commentary")).toEqual([TELL]);
  for (let turn = 0; turn < 4; turn++) {
    await Bun.sleep(1_000);
    await c.talks(turn % 2 ? "output" : "input", 4_000);
  }
  expect(c.given("commentary")).toEqual([TELL]);
});

test("she is given it as soon as they have spoken, also if she has begun to answer", async () => {
  const c = await call();
  setTimeout(c.fails, 3_000);
  await c.talks("input", 6_000);
  expect(c.given("thinking")).toEqual([FAILED]);
  expect(c.given("commentary")).toEqual([]);
  // A turn counts as over some time after its last word, and by then she may be speaking.
  await Bun.sleep(1_000);
  await c.talks("output", 2_000);
  expect(c.given("commentary")).toEqual([TELL]);
});

test("it is followed until they have heard it, unless a later card tells of it", async () => {
  for (const isOutdated of [false, true]) {
    const c = await call();
    c.fails();
    await Bun.sleep(100);
    c.place(1_000);
    await c.talks("output", 2_000);
    c.outdate(isOutdated);
    await Bun.sleep(1_000);
    await c.talks("input", 2_000);
    const reminded = c.given("thinking").filter((text) => text.includes("not heard this"));
    expect(reminded).toEqual(isOutdated ? [] : [expect.stringContaining(FAILED)]);
  }
});

test("it lets her take up what they asked for first", async () => {
  const c = await call();
  setTimeout(c.fails, 1_000);
  await c.talks("input", 3_000);
  c.handsOff();
  await Bun.sleep(1_500);
  expect(c.given("commentary")).not.toContain(TELL);
  await c.talks("output", 1_000);
  expect(c.given("commentary")).toContain(TELL);
});

test("no judge reads one that names what is kept out", async () => {
  const c = await call("kept-out");
  c.fails();
  await Bun.sleep(100);
  c.place(1_000);
  await c.talks("output", 2_000);
  await Bun.sleep(2_000);
  await c.talks("input", 2_000);
  await Bun.sleep(20_000);
  expect(JSON.stringify(c.judged)).not.toContain(FAILED);
});

test("word of a card counts as given once Live took it, and as heard once she was heard to say it", async () => {
  const c = await call();
  expect(c.reach()).toBeUndefined();
  c.handsOff();
  const given = jest.fn();
  c.waits(given);
  // It waits for her acknowledgement.
  expect(c.reach()).toEqual({ state: "waiting" });
  await c.talks("output", 1_000);
  await Bun.sleep(1_000);
  expect(c.given("thinking")).toContain("A card is open.");
  c.takesAnother();
  expect(c.reach()).toEqual({ state: "sent" });
  expect(given).not.toHaveBeenCalled();
  c.takes();
  c.takes();
  expect(given).toHaveBeenCalledTimes(1);
  const at = Date.now();
  expect(c.reach()).toEqual({ state: "given", at });

  // What came of it is another fact, which she has not been given yet.
  const speaking = c.talks("input", 2_000);
  await Bun.sleep(500);
  c.fails();
  c.takes();
  expect(c.reach()).toEqual({ state: "given", at: Date.now(), said: "not_yet" });
  await speaking;
  await Bun.sleep(1_500);
  expect(c.given("commentary")).toContain(TELL);
  expect(c.reach()).toMatchObject({ state: "given", said: "unsure" });
  c.place(3_000);
  c.hearsIt();
  await c.talks("output", 2_000);
  await Bun.sleep(1_000);
  await c.talks("input", 1_000);
  await Bun.sleep(1_000);
  expect(c.reach()).toMatchObject({ state: "given", said: "heard" });
  expect(c.reach()).not.toHaveProperty("isDown");
  await c.drops();
  expect(c.reach()).toMatchObject({ state: "given", said: "heard", isDown: true });
  // They have heard it, so the next connection gets it as something she had.
  await c.reconnects();
  expect(c.given("thinking").at(-1)).toMatch(
    /^You were already given .* ago: The message did not/su,
  );
});

const DOOR = "Hold on, the door.";
const wantsQuiet: LiveGatewayOptions["judgeQuiet"] = async (dialogue) =>
  dialogue.at(-1)?.text.endsWith(DOOR) === true;

test("while they want quiet she is given nothing of it, and it goes out once they are back", async () => {
  const back = jest.fn();
  const c = await call([], { judgeQuiet: wantsQuiet, onOwnerBack: back });
  await c.says(DOOR);
  c.fails();
  await Bun.sleep(60_000);
  expect([...c.given("thinking"), ...c.given("commentary")]).toEqual([]);
  // Whoever tells them after the call knows by this that she has not.
  expect(c.reach()).toEqual({ state: "waiting" });
  await c.says("Here I am.");
  expect(c.given("thinking")).toEqual([FAILED]);
  expect(c.given("commentary")).toEqual([TELL]);
  expect(back).toHaveBeenCalledTimes(1);
  await Bun.sleep(60_000);
  expect(c.given("commentary")).toEqual([TELL]);
});

test.each([true, false])(
  "it waits while it is read whether they want quiet, and no longer: %s",
  async (isQuiet) => {
    const reading = Promise.withResolvers<boolean>();
    const c = await call([], { judgeQuiet: () => reading.promise });
    void c.says("Hm, let me see.");
    await Bun.sleep(1_000);
    c.fails();
    await Bun.sleep(1_300);
    expect([...c.given("thinking"), ...c.given("commentary")]).toEqual([]);
    reading.resolve(isQuiet);
    await Bun.sleep(50);
    expect(c.given("commentary")).toEqual(isQuiet ? [] : [TELL]);
  },
);

test("what she has silently is not hers to say any more once they want quiet", async () => {
  const c = await call([], { judgeQuiet: wantsQuiet });
  const said = c.says("Well, ");
  c.fails();
  // What they have said so far is read first.
  await Bun.sleep(10);
  expect(c.given("thinking")).toEqual([FAILED]);
  await c.says(DOOR);
  await said;
  await Bun.sleep(60_000);
  expect(c.given("commentary")).toEqual([]);
  await c.says("Here I am.");
  expect(c.given("commentary")).toEqual([TELL]);
});

test("one that waits for the end of a quiet goes over a new connection, and is said once", async () => {
  const c = await call([], { judgeQuiet: wantsQuiet });
  await c.says(DOOR);
  c.fails();
  await c.drops();
  await c.reconnects();
  await Bun.sleep(60_000);
  expect([...c.given("thinking"), ...c.given("commentary")]).toEqual([]);
  await c.says("Here I am.");
  await Bun.sleep(60_000);
  expect(c.given("commentary")).toEqual([TELL]);
});

test("a silent note waits as well, but no rule does", async () => {
  const c = await call([], { judgeQuiet: wantsQuiet });
  await c.says(DOOR);
  c.waits();
  c.rules();
  await Bun.sleep(60_000);
  expect(c.given("thinking")).toEqual([]);
  expect(c.given("instructions")).toEqual([expect.stringContaining(RULE)]);
  await c.says("Here I am.");
  expect(c.given("thinking")).toEqual(["A card is open."]);
});

test("she has it before they have finished if what they say asks for no quiet", async () => {
  const c = await call([], { judgeQuiet: wantsQuiet });
  setTimeout(c.fails, 3_000);
  void c.talks("input", 6_000);
  await Bun.sleep(3_500);
  expect(c.given("thinking")).toEqual([FAILED]);
  expect(c.given("commentary")).toEqual([]);
});

const PHONE = "hold on, the phone.";
type Call = Awaited<ReturnType<typeof call>>;
/** Whatever can reach her by itself, and the words of it. */
const SENDERS: Record<string, { words: string; send: (c: Call) => unknown }> = {
  "a silent note": { words: "A card is open.", send: (c) => c.waits() },
  "a note to say": { words: TELL, send: (c) => c.fails() },
  "what a pause is waited for": {
    words: "The train is late.",
    send: (c) => c.nudges("The train is late."),
  },
  "a result": {
    words: "The table is booked.",
    send: (c) => c.reports({ status: "completed", summary: "The table is booked." }),
  },
  "a question": {
    words: "Which colour?",
    send: (c) => c.reports({ status: "question", prompt: "Which colour?", isParked: true }),
  },
};
/** What can come about while they are away. None of it brings them back. */
const MEANWHILE: Record<string, (c: Call) => unknown> = {
  "nothing is said": () => {},
  "she falls asleep": (c) => c.sleeps(true),
  "they begin to speak and ask again": async (c) => {
    c.begins("So, ");
    // Read by itself, this asks for nothing.
    await Bun.sleep(300);
  },
  "the connection is replaced": async (c) => {
    await c.drops();
    await c.reconnects();
  },
};

describe.each(Object.keys(SENDERS))("while they are away: %s", (sender) => {
  const { words, send } = SENDERS[sender]!;
  const reached = (c: Call) =>
    [...c.given("thinking"), ...c.given("commentary")].filter((text) => text.includes(words));

  test.each(
    Object.keys(MEANWHILE).flatMap((what) =>
      [true, false].map((isFirst) => [what, isFirst ? "after" : "before", isFirst] as const),
    ),
  )("%s %s it comes", async (what, _, isFirst) => {
    let isHeld = false;
    let isRefused = false;
    const sends = async () => {
      const outcome = await send(c);
      isHeld = outcome === "held_back";
      // A call that sleeps does not take what a pause is waited for, and whoever sent it knows.
      isRefused = outcome === false;
    };
    const c = await call([], {
      judgeQuiet: async (dialogue) => /(?:door|phone)\.$/u.test(dialogue.at(-1)!.text),
      // The daemon keeps a result that is held back until then.
      onOwnerBack: () => (isHeld ? sends() : undefined),
    });
    await c.says(DOOR);
    if (isFirst) await sends();
    await MEANWHILE[what]!(c);
    if (!isFirst) await sends();
    await Bun.sleep(300);
    expect(reached(c)).toEqual([]);
    if (what === "they begin to speak and ask again") await c.says(PHONE);
    await Bun.sleep(60_000);
    expect(reached(c)).toEqual([]);

    c.sleeps(false);
    await c.says("Here I am.");
    await Bun.sleep(60_000);
    expect(reached(c)).toHaveLength(isRefused ? 0 : 1);
  });

  test.each([true, false])(
    "it waits while that is read, and they want quiet: %s",
    async (isQuiet) => {
      const reading = Promise.withResolvers<boolean>();
      let isHeld = false;
      const sends = async () => void (isHeld = (await send(c)) === "held_back");
      const c = await call([], {
        judgeQuiet: () => reading.promise,
        onOwnerBack: () => (isHeld ? sends() : undefined),
      });
      void c.says("Hm, let me see.");
      await Bun.sleep(1_000);
      void sends();
      await Bun.sleep(1_000);
      expect(reached(c)).toEqual([]);
      reading.resolve(isQuiet);
      await Bun.sleep(10_000);
      expect(reached(c)).toHaveLength(isQuiet ? 0 : 1);
    },
  );
});

test("once they are back she has what came of a card before the result that waited with it", async () => {
  const result = { status: "completed", summary: "The table is booked." };
  const c = await call([], {
    judgeQuiet: wantsQuiet,
    onOwnerBack: () => c.reports(result),
  });
  await c.says(DOOR);
  c.waits();
  await c.reports(result);
  await c.says("Here I am.");
  expect(
    c
      .givenAll()
      .map((text) => /card|table/u.exec(text)?.[0])
      .filter(Boolean),
  ).toEqual(["card", "table"]);
});

test("what she knew before they went is not told to a new connection until they are back", async () => {
  const c = await call([], { judgeQuiet: wantsQuiet });
  c.waits();
  c.takes();
  await c.talks("output", 1_000);
  await c.says(DOOR);
  await c.drops();
  const before = c.given("thinking").length;
  await c.reconnects();
  await Bun.sleep(60_000);
  expect(c.given("thinking").slice(before)).toEqual([]);
  await c.says("Here I am.");
  expect(c.given("thinking").slice(before)).toEqual([expect.stringContaining("A card is open.")]);
});
