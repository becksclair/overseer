/**
 * A question that the voice model answers without handing it off is looked into all the same, since
 * it may have guessed. These say what becomes of the result when it comes.
 */
import { describe, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { ownClock } from "@overseer/test-support/clock";
import { FakeSocket } from "./gateway-fixture.ts";
import { type FunctionCall, type LiveGatewayOptions, OpenAiLiveGateway } from "./index.ts";
import {
  type CheckJudge,
  createDecisionsClassifier,
  createHeardJudge,
  type HeardJudge,
  type HeardVerdict,
} from "./intent.ts";
import { openAiPrompts } from "./prompts/index.ts";

ownClock();

const QUESTION = "When does the courier come tomorrow?";
const HERS = "The courier comes at half past eight.";
const RESULT = "The courier comes tomorrow at 8:30.";

const turnEnds = () => Bun.sleep(2_000);
/** Until a question that was not handed off is given to the operator all the same. */
const handedOver = () => Bun.sleep(10_000);

type Heard = () => HeardVerdict | undefined | Promise<HeardVerdict>;

/** She is asked something, and nothing is handed off. `reply` is what she says to it, if anything. */
async function asked(
  { heard = () => "told" }: { heard?: Heard } = {},
  reply: string | undefined = HERS,
  options: Partial<LiveGatewayOptions> = {},
) {
  const calls: FunctionCall[] = [];
  const errors: unknown[] = [];
  const judged: Parameters<HeardJudge>[0][] = [];
  const socket = new FakeSocket();
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    fetch: async () =>
      Response.json({ session: { id: "provider" }, transport: { sdp: "v=0\r\n" } }),
    socketFactory: async () => {
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
    classify: async ({ dialogue }) => (dialogue.at(-1)!.text === QUESTION ? "delegate" : "none"),
    judgeHeard: async (input) => {
      // Whether they are leaving is asked with nothing open as well.
      if (!input.results.length) return { verdicts: [], mayBegin: false };
      judged.push(input);
      const { dialogue } = input;
      const hers = dialogue.findLastIndex(({ role }) => role === "assistant");
      return { verdicts: [await heard()], settledIn: [hers], mayBegin: false };
    },
    onFunctionCall: async (call) => void calls.push(call),
    onError: (error) => errors.push(error),
    workingNudges: "off",
    ...options,
  });
  await gateway.createCall({
    voiceSessionId: "session",
    sdp: "v=0\r\n",
    persona: { effectiveLiveInstructions: "Be Kate.", assistantName: "Kate", voice: "marin" },
  });
  const speaks = (side: "input" | "output") => (startMs: number, endMs: number, delta: string) =>
    socket.emit({
      type: `session.${side}_transcript.delta`,
      event_id: crypto.randomUUID(),
      delta,
      start_ms: startMs,
      end_ms: endMs,
    });
  const contents = (kind: string) =>
    socket.sent.flatMap(({ type, content }) =>
      type === `session.${kind}.append` ? [String(content)] : [],
    );
  const owner = speaks("input");
  const she = speaks("output");
  owner(1_000, 2_000, QUESTION);
  if (reply) {
    await turnEnds();
    she(4_000, 6_000, reply);
  }
  return {
    gateway,
    socket,
    calls,
    errors,
    judged,
    owner,
    she,
    /** What she is given to say. */
    spoken: () => contents("commentary"),
    silent: () => contents("thinking"),
    /** Live takes all that she was given silently, but for one. */
    confirm: (refused?: unknown) => {
      for (const { type, event_id } of socket.sent)
        if (type === "session.thinking.append" && event_id !== refused)
          socket.emit({ type: "session.thinking.appended", client_event_id: event_id });
    },
    /** All that she is given, in order. */
    reports: () =>
      socket.sent.flatMap(({ type, content }) =>
        /^session\.\w+\.append$/.test(String(type)) && content ? [String(content)] : [],
      ),
    answer: (
      output: Record<string, unknown>,
      input: {
        sources?: "kept-out";
        request?: string;
        providerCallId?: string;
        isPending?: () => boolean;
        changedSince?: () => string | undefined;
        outcomeKnownAt?: number;
        readyAt?: number;
      } = {},
    ) =>
      gateway.sendFunctionOutput({
        voiceSessionId: "session",
        providerSessionId: "provider",
        providerCallId: calls[0]!.providerCallId,
        output: { status: "completed", ...output },
        sources: [],
        request: QUESTION,
        ...input,
      }),
  };
}

test("a result that says what she has just said is not given to her to say again", async () => {
  const c = await asked();
  await handedOver();
  expect(c.calls).toMatchObject([{ name: "delegate_to_operator", instruction: QUESTION }]);
  await c.answer({ summary: RESULT });
  expect(c.spoken()).toEqual([]);
  // It is with her all the same, in case it adds to what she said.
  expect(c.silent().filter((text) => text.includes(RESULT))).toHaveLength(1);
  expect(c.judged).toEqual([
    {
      dialogue: [
        { role: "user", text: QUESTION },
        { role: "assistant", text: HERS },
      ],
      results: [{ text: RESULT }],
      unread: [[1]],
      isSilent: false,
    },
  ]);
  expect(c.errors).toEqual([]);
});

test.each(["added", "pendingAdditions"])(
  "an addition beside a partial reply cannot settle it in either reading (%s)",
  async (field) => {
    const c = await asked();
    const addition = "Wait,  the kettle.";
    c.owner(4_500, 6_500, addition);
    await handedOver();
    await c.answer({ status: "partial", summary: RESULT, [field]: ["Wait, the kettle."] });
    expect(c.spoken()).toEqual([]);
    c.owner(30_000, 31_000, "So?");
    await turnEnds();
    expect(c.judged.length).toBeGreaterThan(1);
    for (const { dialogue, unread } of c.judged) {
      const index = dialogue.findIndex(({ text }) => text === addition);
      expect(index).toBeGreaterThan(0);
      expect(unread![0]).not.toContain(index);
    }
  },
);

test("their question does not show that they heard it, if they talked over her answer", async () => {
  const c = await asked();
  c.owner(4_500, 6_500, "Wait, the kettle.");
  await handedOver();
  await c.answer({ summary: RESULT });
  expect(c.spoken()).toEqual([]);
  c.owner(30_000, 31_000, "So?");
  await turnEnds();
  expect(c.judged.length).toBeGreaterThan(1);
  for (const { dialogue, unread } of c.judged) {
    expect(dialogue[0]).toEqual({ role: "user", text: QUESTION });
    expect(unread![0]).not.toContain(0);
  }
  expect(c.errors).toEqual([]);
});

test.each([true, false])(
  "she can have told what came of an approval only once that was known: %p",
  async (wasKnown) => {
    const before = Date.now();
    const c = await asked();
    await handedOver();
    await c.answer({ summary: RESULT }, { outcomeKnownAt: wasKnown ? before : Date.now() });
    expect(c.spoken()).toEqual(wasKnown ? [] : [RESULT]);
    expect(c.judged.map(({ unread }) => unread)).toEqual(wasKnown ? [[[1]]] : []);
  },
);

test("the log names the request of every result that is with her, spoken or only noted", async () => {
  for (const [heard, spoken] of [
    ["told", []],
    ["awaited", [RESULT]],
  ] as const) {
    const events: Record<string, unknown>[] = [];
    const c = await asked({ heard: () => heard }, HERS, {
      onDiagnostic: (event) => void events.push(event),
    });
    await handedOver();
    const named = () => events.filter(({ type }) => type === "call.result_given");
    expect(named()).toEqual([]);
    await c.answer({ summary: RESULT });
    expect(c.spoken()).toEqual([...spoken]);
    expect(named()).toMatchObject([
      { delegationId: c.calls[0]!.providerCallId, status: "completed" },
    ]);
    // What was in it stays out of this entry.
    expect(JSON.stringify(named())).not.toContain(RESULT);
  }
});

test("the log says which of all that was sent to her belongs to a result", async () => {
  const events: Record<string, unknown>[] = [];
  const c = await asked({ heard: () => "awaited" }, HERS, {
    onDiagnostic: (event) => void events.push(event),
  });
  await handedOver();
  const long = `${"The courier stops at every kiosk. ".repeat(40)}${RESULT}`;
  await c.answer({ status: "partial", summary: long });
  await c.answer({ summary: "It leaves again at nine." });

  const given = events.flatMap(({ type, appends }) => {
    if (type !== "call.result_given") return [];
    const { first, last } = appends as { first: number; last: number };
    return [
      c.socket.sent.flatMap(({ event_id, content }) => {
        const count = Number(String(event_id).split("_").at(-1));
        return count >= first && count <= last ? [String(content)] : [];
      }),
    ];
  });
  expect(given).toHaveLength(2);
  expect(given[0]!.length).toBeGreaterThan(1);
  expect(given[0]!.join(" ")).toContain(RESULT);
  expect(given[0]!.join(" ")).not.toContain("It leaves again at nine.");
  expect(given[1]!.join(" ")).toContain("It leaves again at nine.");
  expect(given[1]!.join(" ")).not.toContain("kiosk");
});

test("what she is still saying when the result comes counts as well", async () => {
  const c = await asked({}, "Let me think.");
  await handedOver();
  c.she(9_000, 10_000, HERS);
  await c.answer({ summary: RESULT });
  expect(c.judged[0]!.dialogue.at(-1)).toEqual({ role: "assistant", text: HERS });
  expect(c.spoken()).toEqual([]);
});

for (const [what, verdict] of [
  ["corrects or adds to", "awaited"],
  ["only confirms something small beside", "minor"],
  ["may or may not be", undefined],
] as const)
  test(`a result that ${what} what she said is told`, async () => {
    const c = await asked({ heard: () => verdict });
    await handedOver();
    await c.answer({ summary: "The courier comes tomorrow at 10:15." });
    expect(c.spoken()).toEqual(["The courier comes tomorrow at 10:15."]);
  });

test("a judge that fails or is too late keeps no result back", async () => {
  for (const heard of [
    () => Promise.reject(new Error("Offline")),
    () => new Promise<HeardVerdict>(() => {}),
  ]) {
    const c = await asked({ heard });
    await handedOver();
    await c.answer({ summary: RESULT });
    expect(c.spoken()).toEqual([RESULT]);
  }
});

/** They want to know what comes of a check, also if it is what she had told them. */
describe("what she said and they then had her check", () => {
  const CHECK = "Are you sure? Have another look, will you?";
  async function checked(judgeCheck: CheckJudge, { heard }: { heard?: Heard } = {}) {
    const about: Parameters<CheckJudge>[0][] = [];
    const noted: object[] = [];
    const c = await asked(heard && { heard }, HERS, {
      judgeCheck: (input) => {
        about.push(input);
        return judgeCheck(input);
      },
      onDiagnostic: (event) => {
        if (event.type === "answered_herself") noted.push(event);
      },
    });
    c.owner(8_000, 9_000, CHECK);
    await handedOver();
    await c.answer({ summary: RESULT });
    return { ...c, about, noted };
  }

  test("is told, though it is the same", async () => {
    const c = await checked(async () => true);
    expect(c.spoken()).toEqual([RESULT]);
    expect(c.about).toEqual([
      {
        request: QUESTION,
        result: RESULT,
        call: [
          { role: "assistant", text: HERS, isTalkedOver: false },
          { role: "user", text: CHECK, isTalkedOver: false },
        ],
      },
    ]);
  });

  test("is not told again if they did not, or have heard what came of it", async () => {
    const c = await checked(async () => false);
    expect(c.about).toHaveLength(1);
    expect(c.spoken()).toEqual([]);
    expect(c.noted).toMatchObject([{ isCheckOpen: false, isLate: false }]);
  });

  test.each([
    ["fails", () => Promise.reject(new Error("Offline")), []],
    ["is too late", () => new Promise<boolean>(() => {}), [{ isCheckOpen: true, isLate: true }]],
  ])("is told if the judge of that %s", async (_, judgeCheck, noted) => {
    const c = await checked(judgeCheck);
    expect(c.spoken()).toEqual([RESULT]);
    expect(c.noted).toMatchObject(noted);
  });

  test("is told if they ask for the check only while the other judge reads", async () => {
    const about: Parameters<CheckJudge>[0][] = [];
    const verdict = Promise.withResolvers<HeardVerdict>();
    const c = await asked({ heard: () => verdict.promise }, HERS, {
      judgeCheck: async (input) => about.push(input) > 0,
    });
    await handedOver();
    const answered = c.answer({ summary: RESULT });
    await until(() => c.judged.length > 0);
    c.owner(20_000, 21_000, CHECK);
    verdict.resolve("told");
    await answered;
    expect(about).toMatchObject([{ call: [{ text: HERS }, { role: "user", text: CHECK }] }]);
    expect(c.spoken()).toEqual([RESULT]);
  });

  test("goes to no judge once they Reset the conversation", async () => {
    const about: unknown[] = [];
    const verdict = Promise.withResolvers<HeardVerdict>();
    const c = await asked({ heard: () => verdict.promise }, HERS, {
      judgeCheck: async (input) => about.push(input) > 0,
    });
    c.owner(8_000, 9_000, CHECK);
    await handedOver();
    const answered = c.answer({ summary: RESULT });
    await until(() => c.judged.length > 0);
    c.gateway.forgetConversation("session");
    verdict.resolve("told");
    await answered;
    expect(about).toEqual([]);
  });

  test("is not asked about if she has not told it", async () => {
    const c = await checked(async () => false, { heard: () => "awaited" });
    expect(c.spoken()).toEqual([RESULT]);
    expect(c.about).toEqual([]);
  });
});

test("no judge is asked if she said nothing to the question", async () => {
  const c = await asked({}, "");
  await handedOver();
  await c.answer({ summary: RESULT });
  expect(c.spoken()).toEqual([RESULT]);
  expect(c.judged).toEqual([]);
});

/** She says `reply` to it while it is looked into. */
async function handedOff(heard: Heard, reply = HERS, options: Partial<LiveGatewayOptions> = {}) {
  const c = await asked({ heard }, "", options);
  c.socket.emit({
    type: "session.delegation.created",
    event_id: "d",
    delegation: { id: "item_1" },
  });
  await until(() => c.calls.length > 0);
  c.she(4_000, 6_000, reply);
  await turnEnds();
  const closing = () =>
    c.socket.sent.filter(
      (sent) => sent.type === "session.commentary.append" && sent.delegation_id === "item_1",
    );
  return { ...c, closing };
}

/** They ask for something else, which she hands off, before the first result reaches her. */
async function asksMore(heard: Heard, reply?: string) {
  const c = await handedOff(heard, reply, { classify: async () => "delegate" });
  c.owner(8_000, 9_000, "And what is for dinner?");
  c.socket.emit({
    type: "session.delegation.created",
    event_id: "d2",
    delegation: { id: "item_2" },
  });
  await until(() => c.calls.length > 1);
  return c;
}

describe("a question that the voice model handed off", () => {
  test("is told if she has not said it", async () => {
    const c = await handedOff(() => undefined, "Let me look.");
    await c.answer({ summary: RESULT });
    expect(c.judged).toHaveLength(1);
    expect(c.closing()).toMatchObject([{ content: RESULT }]);
  });

  test("is not told again if she has, and its hand-off is closed all the same", async () => {
    const c = await handedOff(() => "told");
    await c.answer({ summary: RESULT });
    expect(c.silent().filter((text) => text.includes(RESULT))).toHaveLength(1);
    const { completedAlreadyGiven } = openAiPrompts("en").functionOutput;
    expect(c.spoken()).toEqual([completedAlreadyGiven]);
    expect(c.closing()).toMatchObject([{ content: completedAlreadyGiven }]);
  });

  test("is not told again either if they have asked for something else meanwhile", async () => {
    const c = await asksMore(() => "told");
    await c.answer({ summary: RESULT });
    expect(c.silent().filter((text) => text.includes(RESULT))).toHaveLength(1);
    const { completedAlreadyGiven } = openAiPrompts("en").functionOutput;
    expect(c.closing()).toMatchObject([{ content: completedAlreadyGiven }]);

    // What they asked for next goes on, and she has said nothing on it.
    const request = "And what is for dinner?";
    await c.answer({ summary: "Soup." }, { request, providerCallId: "item_2" });
    expect(c.spoken()).toEqual([completedAlreadyGiven, "Soup."]);
    expect(c.errors).toEqual([]);
  });

  test("is told, also after another request, if she has not said it", async () => {
    const c = await asksMore(() => undefined, "Let me look.");
    await c.answer({ summary: RESULT });
    expect(c.judged).toHaveLength(1);
    expect(c.closing()).toMatchObject([{ content: RESULT }]);
  });

  test("stays open after a part that she has told", async () => {
    const c = await handedOff(() => "told");
    await c.answer({ status: "partial", summary: RESULT });
    expect([c.spoken(), c.closing()]).toEqual([[], []]);
    await c.answer({ summary: "The driver is called Teo." });
    expect(c.closing()).toHaveLength(1);
  });
});

describe("a result that has waited", () => {
  test("comes with how long ago it came in, if they went on talking since", async () => {
    const c = await asked({ heard: () => undefined });
    await handedOver();
    const readyAt = Date.now();
    c.owner(20_000, 21_000, "And what is for dinner?");
    await turnEnds();
    c.she(23_000, 24_000, "Soup.");
    await turnEnds();
    await c.answer({ summary: RESULT }, { readyAt });
    expect(c.spoken()).toEqual([RESULT]);
    const age = Math.round((Date.now() - readyAt) / 1000);
    const { cameInBefore } = openAiPrompts("en").functionOutput;
    expect(c.silent().filter((text) => text.includes(cameInBefore(age)))).toHaveLength(1);
  });

  test("does not, if that is no time at all", async () => {
    const c = await asked({ heard: () => undefined });
    await handedOver();
    const readyAt = Date.now();
    await Bun.sleep(300);
    c.owner(20_000, 20_100, "And dinner?");
    await c.answer({ summary: RESULT }, { readyAt });
    expect(c.spoken()).toEqual([RESULT]);
    expect(c.silent().join()).not.toContain("came in");
  });

  test("comes with it, also if they had the parts before it", async () => {
    const c = await asked({ heard: () => undefined });
    await handedOver();
    const readyAt = Date.now();
    await Bun.sleep(1_500);
    c.owner(20_000, 21_000, "And what is for dinner?");
    await turnEnds();
    await c.answer({ summary: RESULT, earlierPartsTold: true }, { readyAt });
    expect(c.spoken()).toEqual([expect.stringContaining(RESULT)]);
    expect(c.silent().join()).toContain("came in");
  });

  test("does not, if nobody has said anything since", async () => {
    const c = await asked({ heard: () => undefined });
    await handedOver();
    const readyAt = Date.now();
    await turnEnds();
    await c.answer({ summary: RESULT }, { readyAt });
    expect(c.spoken()).toEqual([RESULT]);
    expect(c.silent().join()).not.toContain("came in");
  });
});

test("a question that was forgotten goes to no judge", async () => {
  const c = await asked();
  await handedOver();
  c.gateway.forgetConversation("session");
  await c.answer({ summary: RESULT });
  expect(c.judged).toEqual([]);
});

test("a question from long ago is not judged, and its result is told", async () => {
  const c = await asked();
  await handedOver();
  for (let turn = 0; turn < 12; turn++) {
    const at = 20_000 + turn * 4_000;
    (turn % 2 ? c.she : c.owner)(at, at + 500, "And so on.");
    await turnEnds();
  }
  await c.answer({ summary: RESULT });
  expect(c.spoken()).toEqual([RESULT]);
  expect(c.judged).toEqual([]);
});

test("nothing is judged while the call is locked", async () => {
  let isLocked = false;
  const c = await asked({}, HERS, { isPhoneAuthLocked: () => isLocked });
  await handedOver();
  isLocked = true;
  await c.answer({ summary: RESULT });
  expect(c.judged).toEqual([]);
});

test("no judge reads what was said about the camera", async () => {
  let turnId = "";
  const c = await asked({ heard: () => "awaited" }, HERS, {
    onVisualQuestion: (question) => void ({ turnId } = question),
  });
  await handedOver();
  c.gateway.armVisualSnapshot({ voiceSessionId: "session", armedUntil: Date.now() + 3_000 });
  c.owner(20_000, 21_000, "What is this?");
  await until(() => turnId !== "");
  c.gateway.deliverVisualAnswer({
    voiceSessionId: "session",
    providerSessionId: "provider",
    turnId,
    summary: "A tulip.",
  });
  c.she(22_000, 23_000, "That is a tulip.");
  await c.answer({ status: "partial", summary: RESULT });
  await turnEnds();
  await c.answer({ summary: RESULT });
  const said = [
    { role: "user", text: QUESTION },
    { role: "assistant", text: HERS },
  ] as const;
  expect(c.judged.map(({ dialogue }) => dialogue)).toEqual([[...said], [...said]]);
});

test("a result that also answers something they added is told", async () => {
  let isRunning = false;
  const c = await asked({}, HERS, {
    activeTask: () => (isRunning ? QUESTION : undefined),
    classify: async ({ activeTask }) => (activeTask ? "steer" : "delegate"),
  });
  await handedOver();
  isRunning = true;
  c.owner(20_000, 21_000, "And who sent it?");
  await handedOver();
  expect(c.calls.map(({ name }) => name)).toEqual(["delegate_to_operator", "steer_operator"]);
  await c.answer({ summary: RESULT });
  expect(c.spoken()).toEqual([RESULT]);
});

test("a repeated addition preserves the answer between the two requests", async () => {
  let isRunning = false;
  const c = await asked({ heard: () => "awaited" }, HERS, {
    activeTask: () => (isRunning ? QUESTION : undefined),
    classify: async ({ activeTask }) => (activeTask ? "steer" : "delegate"),
  });
  await handedOver();
  isRunning = true;
  c.owner(20_000, 21_000, QUESTION);
  await handedOver();
  expect(c.calls.map(({ name }) => name)).toEqual(["delegate_to_operator", "steer_operator"]);
  await c.answer({ status: "partial", summary: RESULT, added: [QUESTION] });
  const sent = c.socket.sent.findLast(({ type }) => type === "session.commentary.append")!;
  c.socket.emit({
    type: "session.commentary.appended",
    client_event_id: sent.event_id,
    start_ms: 25_000,
  });
  c.owner(30_000, 31_000, "So?");
  await turnEnds();
  expect(c.judged[0]?.unread).toEqual([[1]]);
});

test("what she said before the question is no answer to it", async () => {
  const c = await asked();
  await handedOver();
  c.owner(20_000, 21_000, QUESTION);
  await handedOver();
  expect(c.calls).toHaveLength(2);
  await c.answer({ summary: RESULT }, { providerCallId: c.calls[1]!.providerCallId });
  expect(c.judged).toEqual([]);
  expect(c.spoken()).toEqual([RESULT]);
});

test("only what she said since the question can answer it, and the rest is there to read", async () => {
  const c = await asked({}, "Tomorrow? The bakery opens at seven.");
  await handedOver();
  c.owner(20_000, 21_000, QUESTION);
  await turnEnds();
  c.she(23_000, 24_000, HERS);
  await handedOver();
  await c.answer({ summary: RESULT }, { providerCallId: c.calls[1]!.providerCallId });
  expect(c.judged).toMatchObject([{ dialogue: { length: 4 }, unread: [[3]] }]);
});

test("the work is over once its result is there, told or not", async () => {
  const c = await asked({}, HERS, { workingNudges: "commentary" });
  await handedOver();
  await c.answer({ summary: RESULT });
  const { length } = c.spoken();
  await Bun.sleep(60_000);
  expect(c.spoken()).toHaveLength(length);
});

test("a result that is kept out is told, since no judge may compare its words with hers", async () => {
  const c = await asked({}, "It is violet, as far as I remember.");
  await handedOver();
  await c.answer({ summary: "The password is tulip." }, { sources: "kept-out" });
  expect(c.spoken()).toEqual(["The password is tulip."]);
  expect(c.judged).toEqual([]);
});

test("the judge reads a note that leaves the question to her, and all that was said since", async () => {
  const note = "The reminder was not saved: a time is missing. Ask the owner for it.";
  const c = await asked({ heard: () => "awaited" }, "Let me look.");
  await handedOver();
  c.owner(20_000, 21_000, "Nora comes on Friday, by the way.");
  await turnEnds();
  c.she(22_000, 23_000, "Lovely, Friday it is.");
  await turnEnds();
  await c.answer({ summary: note });
  expect(c.judged).toEqual([
    {
      dialogue: [
        { role: "user", text: QUESTION },
        { role: "assistant", text: "Let me look." },
        { role: "user", text: "Nora comes on Friday, by the way." },
        { role: "assistant", text: "Lovely, Friday it is." },
      ],
      results: [{ text: note }],
      unread: [[1, 2, 3]],
      isSilent: false,
    },
  ]);
  expect(c.spoken()).toEqual([note]);
});

test("the rest of an answer does not overtake the part before it", async () => {
  const first = Promise.withResolvers<HeardVerdict>();
  const verdicts = [first.promise, Promise.resolve<HeardVerdict>("awaited")];
  const c = await asked({ heard: () => verdicts.shift()! });
  await handedOver();
  const part = c.answer({ status: "partial", summary: "Two couriers come." });
  const rest = c.answer({ summary: "The second comes at noon.", earlierPartsTold: true });
  await Bun.sleep(100);
  expect(c.spoken()).toEqual([]);
  first.resolve("awaited");
  await Promise.all([part, rest]);
  expect(c.spoken()).toEqual([
    expect.stringContaining("Two couriers come."),
    expect.stringContaining("The second comes at noon."),
  ]);
});

for (const [what, output] of [
  ["a failure", { status: "failed", message: "The calendar is offline." }],
  ["a question", { status: "question", prompt: "Which courier do you mean?" }],
  ["a cancellation", { status: "cancelled", reason: "The calendar is offline." }],
  ["the end without more to say", { summary: "", earlierPartsTold: true }],
] as const)
  test(`${what} does not overtake the part before it`, async () => {
    const verdict = Promise.withResolvers<HeardVerdict>();
    const c = await asked({ heard: () => verdict.promise });
    await handedOver();
    const before = c.reports().length;
    const part = c.answer({ status: "partial", summary: "Two couriers come." });
    const next = c.answer(output);
    await Bun.sleep(100);
    expect(c.reports()).toHaveLength(before);
    verdict.resolve("awaited");
    await Promise.all([part, next]);
    const [first, ...later] = c.reports().slice(before);
    expect(first).toContain("Two couriers come.");
    expect(later).toHaveLength(1);
  });

/** What keeps a report from being handed over, and how that ends if it does so on the same leg. */
const KEPT: Record<string, { begins: (c: Judging) => unknown; ends?: (c: Judging) => unknown }> = {
  standby: {
    begins: ({ socket }) => socket.emit({ type: "session.paused", event_id: "p" }),
    ends: ({ socket }) => socket.emit({ type: "session.resumed", event_id: "r" }),
  },
  "Analysis Mode": {
    begins: ({ gateway }) => gateway.setAnalysisMode("session", true, { source: "ui" }),
  },
  "the way out of Analysis Mode": {
    begins: ({ gateway }) => {
      for (const isOn of [true, false]) gateway.setAnalysisMode("session", isOn, { source: "ui" });
    },
  },
  "a phone lock": {
    begins: ({ lock }) => (lock.isOn = true),
    ends: ({ lock }) => (lock.isOn = false),
  },
};
const REPORTS = {
  "a result": { summary: "The second comes at noon." },
  "a question": { status: "question", prompt: "Which courier do you mean?" },
  "a failure": { status: "failed", message: "The calendar is offline." },
} as const;

type Judging = Awaited<ReturnType<typeof judging>>;
/** A part is with the judge, and another report on the same work waits behind it. */
async function judging(output: Record<string, unknown>, isPending?: () => boolean) {
  const verdict = Promise.withResolvers<HeardVerdict>();
  const lock = { isOn: false };
  const c = await asked({ heard: () => verdict.promise }, HERS, {
    isPhoneAuthLocked: () => lock.isOn,
  });
  await handedOver();
  const before = c.reports().length;
  const part = c.answer({ status: "partial", summary: RESULT });
  const next = c.answer(output, { ...(isPending && { isPending }) });
  return {
    ...c,
    lock,
    /** What became of both. */
    async judged() {
      verdict.resolve("awaited");
      return Promise.all([part, next]);
    },
    given: () => c.reports().slice(before),
  };
}

for (const [report, output] of Object.entries(REPORTS)) {
  for (const [what, { begins, ends }] of Object.entries(KEPT))
    test(`${report} is kept for later if ${what} begins while it waits`, async () => {
      const c = await judging(output);
      begins(c);
      const given = c.given().length;
      expect(await c.judged()).toEqual(["held_back", "held_back"]);
      expect(c.given()).toHaveLength(given);
      if (!ends) return;
      ends(c);
      const { length } = c.spoken();
      expect(await c.answer(output)).toBeUndefined();
      expect(c.spoken().slice(length)).toEqual([
        expect.stringContaining(Object.values(output).at(-1)!),
      ]);
    });

  test(`${report} is told no more if they Reset the conversation while it waits`, async () => {
    const c = await judging(output);
    c.gateway.forgetConversation("session");
    expect(await c.judged()).toEqual(["dropped", "dropped"]);
    expect(c.given()).toEqual([]);
    for (const usage_ratio of [0.95, 0.3])
      c.socket.emit({
        type: "session.usage.updated",
        event_id: crypto.randomUUID(),
        context_window: { usage_ratio },
      });
    const restated = c.reports().join();
    expect(restated).toContain("No work is in progress");
    expect(restated).not.toContain("Result 1");
  });
}

test("work whose result is told no more is over all the same", async () => {
  const verdict = Promise.withResolvers<HeardVerdict>();
  const c = await asked({ heard: () => verdict.promise }, HERS, { workingNudges: "commentary" });
  await handedOver();
  const result = c.answer({ summary: RESULT });
  c.gateway.forgetConversation("session");
  verdict.resolve("awaited");
  expect(await result).toBe("dropped");
  const { length } = c.spoken();
  await Bun.sleep(60_000);
  expect(c.spoken()).toHaveLength(length);
});

test("after a Reset, an addition is not promised how the work ended", async () => {
  const verdict = Promise.withResolvers<HeardVerdict>();
  let task: string | undefined;
  const c = await asked({ heard: () => verdict.promise }, HERS, {
    classify: async ({ dialogue }) => (dialogue.at(-1)!.text === QUESTION ? "delegate" : "steer"),
    activeTask: () => task,
  });
  await handedOver();
  task = QUESTION;
  c.owner(20_000, 21_000, "And note it down.");
  c.socket.emit({
    type: "session.delegation.created",
    event_id: crypto.randomUUID(),
    delegation: { id: "extra", type: "delegation", target: "client" },
  });
  // The judge still reads when the words are handed on, about a second after they were said.
  await Bun.sleep(800);
  const part = c.answer({ status: "partial", summary: RESULT });
  await Bun.sleep(300);
  expect(c.calls.at(-1)).toMatchObject({ name: "steer_operator", providerCallId: "extra" });
  const result = c.answer({ summary: RESULT });
  c.gateway.forgetConversation("session");
  verdict.resolve("awaited");
  expect(await Promise.all([part, result])).toEqual(["dropped", "dropped"]);
  const closed = c.socket.sent.filter(({ delegation_id }) => delegation_id === "extra");
  expect(closed.map(({ content }) => content)).toEqual([openAiPrompts("en").folded]);
});

test("a question that was answered on its card while it waited is not asked", async () => {
  let isPending = true;
  const c = await judging(REPORTS["a question"], () => isPending);
  isPending = false;
  expect(await c.judged()).toEqual([undefined, "dropped"]);
  expect(c.given()).toEqual([expect.stringContaining(RESULT)]);
});

test("of one in several parts, what she did not tell stays open", async () => {
  let now: HeardVerdict = "told";
  const c = await asked({ heard: () => now });
  await handedOver();
  await c.answer({ summary: `${RESULT}\n\nHe needs the crate open.` });
  c.confirm();
  now = "awaited";
  c.owner(20_000, 21_000, "Good.");
  await turnEnds();
  expect(c.judged.findLast(({ isReplyDue }) => !isReplyDue)!.results).toHaveLength(2);
});

for (const which of ["first", "last"] as const)
  test(`a long result that she reads silently is with her whole once if Live refuses its ${which} part`, async () => {
    const long = `${RESULT} ${"He rings twice and waits by the gate. ".repeat(30)}`.trim();
    const c = await asked();
    await handedOver();
    await c.answer({ summary: long });
    const parts = c.socket.sent.filter(
      ({ type, content }) =>
        type === "session.thinking.append" && String(content).includes("already spoken about this"),
    );
    expect(parts.length).toBeGreaterThan(1);
    const refused = parts.at(which === "first" ? 0 : -1)!.event_id;
    c.confirm(refused);
    c.socket.emit({
      type: "error",
      event_id: "refused",
      error: { client_event_id: refused, message: "No" },
    });
    for (let turn = 0; turn < 3; turn++) {
      c.owner(20_000 + turn * 4_000, 21_000 + turn * 4_000, "And so on.");
      await turnEnds();
    }
    const again = c.silent().filter((text) => text.includes("may not have heard"));
    expect(again.map((text) => /“([^]*)”/u.exec(text)![1]).join("")).toBe(long);
    expect(c.spoken()).toEqual([]);
  });

test("what they talked over is brought back, though she had begun to answer", async () => {
  let now: HeardVerdict = "told";
  const c = await asked({ heard: () => now }, "Let me think.");
  await handedOver();
  c.she(9_000, 10_000, HERS);
  await c.answer({ summary: RESULT });
  c.confirm();
  const read = () => c.silent().filter((text) => text.includes(RESULT));
  expect(read()).toHaveLength(1);
  now = "awaited";
  c.owner(20_000, 21_000, "Sorry, a van went by.");
  await turnEnds();
  expect(read()).toHaveLength(2);
  expect(c.spoken()).toEqual([]);
});

test.each([
  ["was withdrawn", { isPending: () => false }, 1],
  ["has gone on", { changedSince: () => "The owner approved it." }, 2],
] as const)(
  "what they talked over is brought back as it is by then, if it %s",
  async (_what, fate, times) => {
    let now: HeardVerdict = "told";
    let isLater = false;
    const c = await asked({ heard: () => now }, "Let me think.");
    await handedOver();
    c.she(9_000, 10_000, HERS);
    await c.answer(
      { summary: RESULT },
      {
        isPending: () => !isLater || !("isPending" in fate),
        changedSince: () => ("changedSince" in fate && isLater ? fate.changedSince() : undefined),
      },
    );
    c.confirm();
    isLater = true;
    now = "awaited";
    c.owner(20_000, 21_000, "Sorry, a van went by.");
    await turnEnds();
    expect(c.silent().filter((text) => text.includes(RESULT))).toHaveLength(times);
    expect(c.silent().some((text) => text.includes("The owner approved it."))).toBe(times > 1);
  },
);

test("one that stays open is with her three times in all, the first note included", async () => {
  let now: HeardVerdict = "told";
  const c = await asked({ heard: () => now }, "Let me think.");
  await handedOver();
  c.she(9_000, 10_000, HERS);
  await c.answer({ summary: RESULT });
  now = "awaited";
  for (let turn = 0; turn < 4; turn++) {
    c.owner(20_000 + turn * 4_000, 20_500 + turn * 4_000, "And so on.");
    await turnEnds();
  }
  const about = RESULT.slice(0, 20);
  expect(c.silent().filter((text) => text.includes(about))).toHaveLength(3);
});

test("once her answer has left what the judge reads, it is only said that they may not have heard it", async () => {
  let now: HeardVerdict | undefined = "told";
  const c = await asked({ heard: () => now });
  await handedOver();
  const goesOn = async (from: number, to: number) => {
    for (let turn = from; turn < to; turn++) {
      c.owner(20_000 + turn * 4_000, 20_500 + turn * 4_000, "And so on.");
      await turnEnds();
    }
  };
  await goesOn(0, 7);
  c.she(48_500, 49_500, "Did I say?");
  await c.answer({ summary: RESULT });
  await turnEnds();
  now = undefined;
  await goesOn(8, 24);
  expect(c.judged.at(-1)!.dialogue).not.toContainEqual({ role: "assistant", text: HERS });
  now = "awaited";
  await goesOn(24, 49);
  const { length } = c.silent().filter((text) => /may not have heard/u.test(text));
  expect(length).toBeGreaterThan(0);
  expect(c.silent().filter((text) => /have not heard/u.test(text))).toEqual([]);
});

test("what she has told herself is not brought up again, however a later reading takes it", async () => {
  let now: HeardVerdict = "told";
  const c = await asked({ heard: () => now });
  await handedOver();
  await c.answer({ summary: "The time is not in my notes. It is in the calendar." });
  c.confirm();
  now = "awaited";
  c.owner(20_000, 21_000, "Good.");
  await turnEnds();
  c.owner(25_000, 26_000, "And what else?");
  await Bun.sleep(60_000);
  expect(c.judged).toHaveLength(1);
  expect(c.silent().filter((text) => text.includes("not in my notes"))).toHaveLength(1);
  expect(c.spoken()).toEqual([]);
});

test("what they talked over earlier is brought back, though she had finished by then", async () => {
  let now: HeardVerdict = "told";
  const c = await asked({ heard: () => now });
  c.owner(5_000, 5_500, "Tim, not on the sofa!");
  await handedOver();
  await c.answer({ summary: RESULT });
  c.confirm();
  const read = () => c.silent().filter((text) => text.includes(RESULT));
  expect(read()).toHaveLength(1);
  now = "awaited";
  c.owner(20_000, 21_000, "Sorry about that.");
  await turnEnds();
  expect(read()).toHaveLength(2);
});

test("what they talk over after she has told it takes nothing back", async () => {
  const judged: Parameters<HeardJudge>[0][] = [];
  const c = await asked({}, HERS, {
    // Her first turn since the question is the one that says it.
    judgeHeard: async (input) => {
      if (!input.results.length) return { verdicts: [], mayBegin: false };
      judged.push(input);
      return {
        verdicts: [judged.length > 1 ? "awaited" : "told"],
        settledIn: [1],
        mayBegin: false,
      };
    },
  });
  await turnEnds();
  c.she(9_000, 11_000, "Shall I remind you?");
  c.owner(10_000, 10_500, "Tim, not on the sofa!");
  await handedOver();
  await c.answer({ summary: RESULT });
  c.confirm();
  c.owner(30_000, 31_000, "Sorry about that.");
  await turnEnds();
  expect(judged).toHaveLength(1);
  expect(c.silent().filter((text) => text.includes(RESULT))).toHaveLength(1);
});

test("the judge knows if the result can answer several requests", async () => {
  const c = await asked();
  await handedOver();
  const request = `${QUESTION}\nAnd what does he collect?`;
  await c.answer({ summary: RESULT }, { request });
  expect(c.judged[0]!.results).toEqual([{ text: RESULT, answersOneOrMoreOf: request }]);
});

test("a call that ends while it is judged is told nothing, so it is still to be told", async () => {
  const verdict = Promise.withResolvers<HeardVerdict>();
  const c = await asked({ heard: () => verdict.promise });
  await handedOver();
  const sent = c.answer({ summary: RESULT }).then(
    (outcome) => outcome,
    (error: Error) => error.message,
  );
  void c.gateway.closeCall("session");
  verdict.resolve("told");
  expect(await sent).toBe("held_back");
});

test("a result that could not be sent to her after it was judged is not taken for told", async () => {
  const verdict = Promise.withResolvers<HeardVerdict>();
  const c = await asked({ heard: () => verdict.promise });
  await handedOver();
  const sent = c.answer({ summary: RESULT }).then(
    () => "sent",
    (error: Error) => error.message,
  );
  // The line drops, and the call has not been told of it yet.
  c.socket.readyState = 3;
  verdict.resolve("told");
  expect(await sent).toBe("sideband send failed");
});

/** The real judge, which takes the scores of the model from here. */
const scored = (scores: (asked: string[]) => Record<string, Record<string, number> | undefined>) =>
  createHeardJudge({
    apiKey: "fixture",
    today: () => "Monday, June 8, 2026",
    fetch: (async (_url: string, init: RequestInit) => {
      const { questions } = JSON.parse(String(init.body)) as {
        questions: { name: string; choices: { value: string }[] }[];
      };
      const given = scores(questions.map(({ name }) => name));
      return Response.json({
        answers: questions.map(({ name, choices }) => {
          const probabilities = Object.entries(given[name] ?? { [choices[0]!.value]: 1 }).map(
            ([value, probability]) => ({ value, probability }),
          );
          const [likeliest] = probabilities.toSorted((a, b) => b.probability - a.probability);
          return {
            choice: likeliest!.value,
            confidence: likeliest!.probability,
            probabilities,
          };
        }),
      });
    }) as unknown as typeof fetch,
  });

describe("with a guest in the room", () => {
  const GREET = "Say hello to Paula, she is sitting next to me.";
  const HOLA = "Hola Paula, haha, qué gusto…";
  const GREETING = "Hello Paula, how lovely to meet you!";
  const TRANSLATE = "Can you translate for her? She only speaks Spanish.";

  /**
   * She is asked for it and greets the guest herself, and somebody laughs over that. As the result
   * comes the judge is unsure of it. At their next words it is as sure as `closed` says. It can also
   * be the `outcome` of something that they approved, which was known by then.
   */
  async function greeted(closed: number, missed: number, outcome?: true) {
    let reads = 0;
    const c = await asked({}, "", {
      classify: async ({ dialogue }) => (dialogue.at(-1)!.text === GREET ? "delegate" : "none"),
      judgePromise: async () => false,
      judgeHeard: scored((names) => {
        if (!names.includes("result_1")) return {};
        const [is, lacks] = reads++ ? [closed, missed] : [0.14, 0.46];
        return {
          result_1: { turn_3: is, none: 1 - is },
          heard_1: { closed: is, open: 1 - is },
          missed_1: { missed: lacks, nothing: 1 - lacks },
        };
      }),
    });
    await turnEnds();
    const from = Date.now() - 5_000;
    const now = () => Date.now() - from;
    c.owner(now(), now() + 900, GREET);
    await turnEnds();
    c.she(now(), now() + 1_500, HOLA);
    c.owner(now() + 200, now() + 1_400, "[laugh] Hola, hola…");
    await handedOver();
    await c.answer(
      { summary: GREETING },
      { request: GREET, ...(outcome && { outcomeKnownAt: from }) },
    );
    const given = c.socket.sent.findLast(({ type }) => type === "session.commentary.append");
    c.socket.emit({
      type: "session.commentary.appended",
      event_id: crypto.randomUUID(),
      client_event_id: given?.event_id,
      start_ms: now(),
    });
    c.confirm();
    for (let turn = 0; turn < 8; turn++) {
      await turnEnds();
      c.owner(now(), now() + 900, "And then he…");
    }
    await Bun.sleep(15_000);
    expect(c.errors).toEqual([]);
    const pressed = [...c.silent(), ...c.spoken()].filter((text) =>
      /still want to know/u.test(text),
    );
    return { reads, pressed };
  }

  test("a greeting that she has surely given is over at their next words, though they laughed", async () => {
    expect(await greeted(0.97, 0.3)).toEqual({ reads: 2, pressed: [] });
  });

  test("in doubt, if they would miss it or if it came of what they approved, it stays open", async () => {
    for (const [closed, missed, outcome] of [
      [0.6, 0.3],
      [0.97, 0.9],
      [0.1, 0.9],
      [0.97, 0.3, true],
    ] as const) {
      const { reads, pressed } = await greeted(closed, missed, outcome);
      expect(reads).toBeGreaterThan(4);
      expect(pressed).not.toEqual([]);
    }
  });

  test("what she only said that she can do comes back once, until she has done it", async () => {
    let verdict: HeardVerdict = "awaited";
    const c = await asked({}, "", {
      classify: createDecisionsClassifier({
        apiKey: "fixture",
        fetch: (async (_url: string, init: RequestInit) => {
          const { questions, input } = JSON.parse(String(init.body));
          const isIt = JSON.stringify(input.at(-1)).includes(TRANSLATE);
          const answers: Record<string, object> = {
            intent: { choice: "none", confidence: isIt ? 0.46 : 0.95 },
            asked: { choice: isIt ? "yes" : "no", confidence: 0.92 },
          };
          return Response.json({
            answers: questions.map(
              ({ name }: { name: string }) =>
                answers[name] ?? { choice: "nothing", confidence: 0.9 },
            ),
          });
        }) as unknown as typeof fetch,
      }),
      judgePromise: async () => false,
      judgeHeard: async ({ results }) => ({
        verdicts: results.map(() => verdict),
        isMissed: results.map(() => true),
        mayBegin: false,
      }),
    });
    await turnEnds();
    const from = Date.now() - 5_000;
    const now = () => Date.now() - from;
    c.owner(now(), now() + 900, TRANSLATE);
    await turnEnds();
    c.she(now(), now() + 900, "Sure, I can. Which bit?");
    await handedOver();
    const reminder = openAiPrompts("en").functionOutput.unanswered(TRANSLATE);
    const reminders = () => c.silent().filter((text) => text.includes(reminder));
    for (let turn = 0; turn < 3; turn++) {
      c.owner(now(), now() + 900, "The bit about the bridge.");
      await turnEnds();
      expect(reminders()).toHaveLength(1);
    }
    verdict = "told";
    c.owner(now(), now() + 900, "Gracias, haha.");
    await turnEnds();
    // Talking to somebody in the room is no work.
    expect(c.calls.filter(({ instruction }) => instruction === TRANSLATE)).toEqual([]);
  });
});
