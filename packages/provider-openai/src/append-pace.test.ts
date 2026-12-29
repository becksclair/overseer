/**
 * Live reads one append after the other and refuses what has waited too long behind the others, as
 * was measured on live calls. The service here does the same, on a clock of its own.
 */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { ownClock } from "@overseer/test-support/clock";
import { FakeSocket } from "./gateway-fixture.ts";
import {
  type LiveDiagnostic,
  type LiveGatewayOptions,
  type LiveTurn,
  OpenAiLiveGateway,
  openAiPrompts,
  type OpenWork,
} from "./index.ts";

ownClock();

const READ_MS = 600;
const REFUSED_AFTER_MS = 5_400;
const ANSWER_MS = 6_000;
/** After that long without a word from anybody, the time is hers. */
const SILENT_MS = 10_000;
/** Words that she did not hand over herself are acted on about this long after them. */
const SETTLES_MS = 4_300;
const PROMPTS = openAiPrompts("en");

type Append = { type: string; event_id: string; content: string; delegation_id: string | null };
type Answer = "takes" | "refuses" | "is silent";

/** `answers` says what the service does with an append once it is its turn. */
async function call(
  options: Partial<LiveGatewayOptions> & {
    answers?: (append: Append) => Answer;
    sessionChannel?: "phone_call";
  } = {},
) {
  const { answers = () => "takes", sessionChannel, ...rest } = options;
  /** In the order in which they were sent, with when that was. */
  const sent: (Append & { atMs: number })[] = [];
  /** What has reached her, in its order. */
  const taken: Append[] = [];
  const refused: Append[] = [];
  const diagnostics: LiveDiagnostic[] = [];
  const errors: string[] = [];
  let socket!: FakeSocket;
  let opensAfterMs = 0;
  let queue = Promise.resolve();
  /** While Live sleeps, its time stands still. */
  let awake = Promise.resolve();
  let wake: (() => void) | undefined;
  const instructionsAhead: number[] = [];
  const isAnswered = (id: string) => [...taken, ...refused].some(({ event_id }) => event_id === id);
  const connect = () => {
    socket = new FakeSocket();
    const own = socket;
    const isOn = () => own === socket && own.readyState === 1;
    queue = Promise.resolve();
    const send = own.send.bind(own);
    own.send = (raw) => {
      send(raw);
      const append = JSON.parse(raw) as Append;
      if (!append.type.endsWith(".append")) return;
      if (isRule(append))
        instructionsAhead.push(
          sent.filter((other) => isRule(other) && !isAnswered(other.event_id)).length,
        );
      sent.push({ ...append, atMs: Date.now() });
      let isOver = false;
      const answer = (isTaken: boolean) => {
        if (isOver || !isOn()) return;
        isOver = true;
        (isTaken ? taken : refused).push(append);
        const { event_id: client_event_id, type } = append;
        own.emit(
          isTaken
            ? { type: `${type}ed`, client_event_id, start_ms: 0 }
            : { type: "error", error: { client_event_id, code: "refused", message: "Too late" } },
        );
      };
      const sentIn = awake;
      const giveUp = setTimeout(async () => {
        if (sentIn !== awake) {
          await awake;
          await Bun.sleep(REFUSED_AFTER_MS);
        }
        answer(false);
      }, REFUSED_AFTER_MS);
      queue = queue.then(async () => {
        await awake;
        if (isOver) return;
        clearTimeout(giveUp);
        const does = answers(append);
        await Bun.sleep(READ_MS);
        await awake;
        if (does !== "is silent") answer(does === "takes");
      });
    };
    setTimeout(() => own.onopen?.(), opensAfterMs);
    return own;
  };
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    fetch: async () =>
      Response.json({ session: { id: "provider" }, transport: { sdp: "v=0\r\n" } }),
    socketFactory: async () => connect(),
    classify: async () => "none",
    onFunctionCall: async () => {},
    onDiagnostic: (event) => diagnostics.push(event),
    onError: (error) => errors.push(String(error)),
    ...rest,
  });
  await gateway.createCall({
    voiceSessionId: "session",
    sdp: "v=0\r\n",
    sessionChannel,
    persona: { effectiveLiveInstructions: "Be Kate.", assistantName: "Kate", voice: "marin" },
  });
  await gateway.waitUntilConnected({ voiceSessionId: "session", providerSessionId: "provider" });
  const push = (type: string, data: object = {}) =>
    socket.emit({ type, event_id: crypto.randomUUID(), ...data });
  let atMs = 0;
  return {
    gateway,
    sent,
    taken,
    refused,
    diagnostics,
    errors,
    /** How many parts were still without an answer as each part was sent. */
    instructionsAhead,
    push,
    says: (delta: string) =>
      push("session.input_transcript.delta", {
        delta,
        start_ms: (atMs += 5_000),
        end_ms: atMs + 500,
      }),
    replies: (delta: string) =>
      push("session.output_transcript.delta", {
        delta,
        start_ms: (atMs += 5_000),
        end_ms: atMs + 500,
      }),
    handsOver: (id: string) =>
      push("session.delegation.created", { delegation: { id }, delegation_id: id }),
    /** The next connection opens after that long. */
    disconnects: (forMs = 0) => {
      opensAfterMs = forMs;
      socket.close();
    },
    sleeps: () => {
      ({ promise: awake, resolve: wake } = Promise.withResolvers<void>());
      push("session.paused");
    },
    wakes: () => {
      wake?.();
      push("session.resumed");
    },
    /** Live never answered it, and says only now that it did not take it. */
    refusesLate: ({ event_id }: Append) =>
      push("error", { error: { client_event_id: event_id, code: "refused", message: "Too late" } }),
    /** The service has something else to do before it goes on. */
    isBusyFor: (ms: number) => void (queue = queue.then(() => Bun.sleep(ms))),
  };
}
type Call = Awaited<ReturnType<typeof call>>;

const LAST_RULE = "Rule 299: keep to the letter of this one.";
const PERSONA = [
  "You are Kate, and this is your owner.",
  ...Array.from({ length: 300 }, (_, index) => `Rule ${index}: keep to the letter of this one.`),
].join("\n");
const isRule = ({ type }: Append) => type === "session.instructions.append";
const textOf = (appends: readonly Append[]) =>
  appends
    .filter(isRule)
    .map(({ content }) => content)
    .join("");
const give = (c: Call, withOpenWork = false) =>
  c.gateway.updateSessionInstructions("session", PERSONA, { sources: [], withOpenWork });
const allIn = (c: Call) => until(() => textOf(c.taken).includes(LAST_RULE), "the last rule");
/** How often a note with these words has reached her. */
const got = (c: Call, words: string) =>
  c.taken.filter(({ content }) => content.includes(words)).length;

test("long instructions go two parts at a time, and what comes meanwhile goes in between", async () => {
  const c = await call();
  expect(give(c)).toBe(true);
  await Bun.sleep(2 * READ_MS + 100);
  const before = c.taken.length;
  await c.gateway.sendFunctionOutput({
    voiceSessionId: "session",
    providerSessionId: "provider",
    providerCallId: "item",
    output: { status: "completed", summary: "The ferry leaves at nine." },
    sources: [],
  });
  await until(() => got(c, "The ferry leaves at nine."), "the result");
  // Only the parts that were on their way were ahead of it.
  const meanwhile = c.taken.slice(before);
  const ahead = meanwhile.findIndex(({ content }) => content.includes("The ferry leaves at nine."));
  expect(meanwhile.slice(0, ahead).filter(isRule)).toHaveLength(2);
  expect(textOf(c.taken)).not.toContain(LAST_RULE);
  await allIn(c);
  expect(textOf(c.taken)).toBe(PERSONA);
  expect(c.sent.filter(isRule).length).toBeGreaterThan(5);
  expect(Math.max(...c.instructionsAhead)).toBe(1);
  expect(c.refused).toEqual([]);
  expect(c.errors).toEqual([]);
});

test("newer instructions come after the ones that are still on their way", async () => {
  const c = await call({ openWork: () => [OPEN] });
  give(c);
  expect(c.gateway.updateSessionInstructions("session", "And one more.")).toBe(true);
  await until(() => got(c, "And one more."), "the newer ones");
  expect(textOf(c.taken)).toBe(`${PERSONA}And one more.`);
  // Not everybody who is given instructions may know what is open.
  expect(got(c, OPEN.what!)).toBe(0);
});

const OPEN: OpenWork = { what: "The report on tulips", state: "running", sources: [], at: 0 };
test.each([
  { open: [OPEN], comesSecond: true },
  { open: [], comesSecond: false },
])("she reads who she is and then what is open: $comesSecond", async ({ open, comesSecond }) => {
  const c = await call({ openWork: () => open });
  give(c, true);
  await allIn(c);
  expect(c.taken[0]!.content).toStartWith("You are Kate, and this is your owner.");
  expect(c.taken[1]!.content.includes("The report on tulips")).toBe(comesSecond);
  expect(isRule(c.taken[1]!)).toBe(!comesSecond);
  expect(textOf(c.taken)).toBe(PERSONA);
});

test("the open work names where it comes from, and the instructions around it draw on nothing", async () => {
  const open: OpenWork[] = [{ ...OPEN, sources: [{ kind: "whatsapp" }] }];
  for (const withOpenWork of [true, false]) {
    const turns: LiveTurn[] = [];
    const c = await call({ openWork: () => open, onTurn: (turn) => turns.push(turn) });
    c.gateway.ownerUnlocked("session");
    give(c, withOpenWork);
    await allIn(c);
    c.replies("Hello, you.");
    await until(() => turns.length > 0, "what she said");
    expect(turns.map((turn) => turn.sources)).toEqual([withOpenWork ? open[0]!.sources : []]);
  }
});

test("without an answer to one part the others go on, and nothing is given twice", async () => {
  let part = 0;
  const c = await call({ answers: () => (++part === 2 ? "is silent" : "takes") });
  give(c);
  await allIn(c);
  expect(textOf(c.sent)).toBe(PERSONA);
});

test.each([false, true])(
  "newer instructions reach her although the last part never had an answer (they speak: %p)",
  async (speaks) => {
    const c = await call({
      answers: ({ content }) => (content.includes(LAST_RULE) ? "is silent" : "takes"),
    });
    give(c);
    await until(() => textOf(c.sent).includes(LAST_RULE), "the last part");
    await Bun.sleep(READ_MS);
    if (speaks) c.says("Well, I was wondering");
    c.gateway.updateSessionInstructions("session", NEWER);
    await until(() => got(c, "And one more."), "the newer ones");
    // The part without an answer is given up as one, and not as a reason to stop.
    expect(textOf(c.sent)).toBe(PERSONA + NEWER);
  },
);

test("a part that is refused late still comes, and before anything that is not sent yet", async () => {
  const parts = ["Part 1", "Part 2", "Part 3", "Part 4", "Part 5"].map((name) =>
    `${name}. `.padEnd(1_600, "x"),
  );
  const c = await call({
    answers: ({ content }) => (content.startsWith("Part 1") ? "is silent" : "takes"),
  });
  c.gateway.updateSessionInstructions("session", parts.join(""));
  // The other place goes on without it.
  const names = () => c.sent.map(({ content }) => content.slice(0, 6));
  await until(() => names().length === 3, "the third part");
  c.refusesLate(c.sent[0]!);
  await until(() => names().includes("Part 5"), "the last part");
  expect(names().toSpliced(names().lastIndexOf("Part 1"), 1)).toEqual([
    "Part 1",
    "Part 2",
    "Part 3",
    "Part 4",
    "Part 5",
  ]);
  expect(names().lastIndexOf("Part 1")).toBeLessThan(names().indexOf("Part 5"));
});

const STAY_LOCKED = "That was not it. The line stays locked.";
const OPEN_LINE = `The line is open.\n${PERSONA}`;
test("once newer instructions are on their way, nothing older comes after them", async () => {
  const c = await call({
    answers: ({ content }) => (content === STAY_LOCKED ? "is silent" : "takes"),
  });
  c.gateway.updateSessionInstructions("session", STAY_LOCKED);
  await Bun.sleep(ANSWER_MS + 100);
  // Nothing else was waiting, and it is on record all the same.
  expect(c.diagnostics).toContainEqual(
    expect.objectContaining({ type: "append.unanswered", append: c.sent[0]!.event_id }),
  );
  c.gateway.updateSessionInstructions("session", OPEN_LINE);
  await until(() => got(c, "The line is open."), "the first newer part");
  c.refusesLate(c.sent[0]!);
  await allIn(c);
  expect(textOf(c.sent)).toBe(STAY_LOCKED + OPEN_LINE);
  // Neither does it when the connection drops, which leaves it without an answer for good.
  c.disconnects();
  c.gateway.updateSessionInstructions("session", "And one more.");
  await until(() => got(c, "And one more."), "what came on the next connection");
  expect(got(c, STAY_LOCKED)).toBe(0);
  expect(textOf(c.sent)).toBe(`${STAY_LOCKED}${OPEN_LINE}And one more.`);
});

test("instructions that were refused go again before newer ones begin", async () => {
  let refusals = 0;
  const c = await call({
    answers: ({ content }) => (content === STAY_LOCKED && !refusals++ ? "refuses" : "takes"),
  });
  c.gateway.updateSessionInstructions("session", STAY_LOCKED);
  c.gateway.updateSessionInstructions("session", OPEN_LINE);
  await allIn(c);
  expect(c.refused).toHaveLength(1);
  expect(textOf(c.taken)).toBe(STAY_LOCKED + OPEN_LINE);
});

test("the time for which Live sleeps does not count as a missing answer", async () => {
  const c = await call();
  give(c);
  await Bun.sleep(READ_MS / 2);
  c.sleeps();
  await Bun.sleep(3 * ANSWER_MS);
  c.wakes();
  await allIn(c);
  expect(Math.max(...c.instructionsAhead)).toBe(1);
  expect(c.diagnostics.filter(({ type }) => type === "append.unanswered")).toEqual([]);
});

test("while they speak only the first part goes, and the rest once they have finished", async () => {
  const c = await call();
  c.says("Hey, remind me");
  give(c);
  const words = setInterval(() => c.says(" of the ferry"), 500);
  await Bun.sleep(5_000);
  expect(c.sent.filter(isRule)).toHaveLength(1);
  clearInterval(words);
  await allIn(c);
  expect(textOf(c.taken)).toBe(PERSONA);
});

/** What she can be read before they are likely to speak, and as she begins to answer them. */
const IN_A_PAUSE = 5;
const A_TURN = 2;
const ruleCount = (c: Call) => c.sent.filter(isRule).length;
test("what is more than she can be read before they speak waits until they have finished", async () => {
  const c = await call();
  c.says("Copper lantern.");
  c.handsOver("passphrase");
  give(c);
  await Bun.sleep(ANSWER_MS);
  // Their words are known only a while after they are said, so nothing else may be on its way. That
  // what they said before has settled since does not bring more.
  expect(ruleCount(c)).toBe(IN_A_PAUSE);
  expect(c.taken.filter(isRule)).toHaveLength(IN_A_PAUSE);
  c.says("Hey, remind me of the ferry.");
  await Bun.sleep(1_000);
  expect(ruleCount(c)).toBe(IN_A_PAUSE);
  // That she took it for complete is known before their turn has settled.
  c.handsOver("ferry");
  await Bun.sleep(100);
  expect(ruleCount(c)).toBe(IN_A_PAUSE + A_TURN);
  await Bun.sleep(ANSWER_MS);
  expect(ruleCount(c)).toBe(IN_A_PAUSE + A_TURN);
  await allIn(c);
  expect(textOf(c.taken)).toBe(PERSONA);
});

test.each([
  { what: "a few rules", heldTo: "Rule 3:", open: [], goes: A_TURN },
  { what: "many rules", heldTo: "Rule 130:", open: [], goes: 4 },
  { what: "many rules beside open work", heldTo: "Rule 90:", open: [OPEN], goes: 3 },
  { what: "as many rules as there can be", heldTo: "Rule 299:", open: [], goes: 8 },
])("$what: $goes parts of her instructions go before they ask for anything", async (at) => {
  const c = await call({ openWork: () => at.open });
  const options = { sources: [], withOpenWork: true, heldTo: at.heldTo };
  c.gateway.updateSessionInstructions("session", PERSONA, options);
  await Bun.sleep(ANSWER_MS);
  expect(ruleCount(c)).toBe(at.goes);
  expect(textOf(c.taken)).toContain(at.heldTo);
  c.says("Hey, remind me of the ferry.");
  c.handsOver("ferry");
  await allIn(c);
  expect(textOf(c.taken)).toBe(PERSONA);
});

test("a second handover of the same words brings no further part", async () => {
  const c = await call();
  give(c);
  await Bun.sleep(ANSWER_MS);
  c.says("Hey, remind me of the ferry and the tide.");
  c.handsOver("ferry");
  await Bun.sleep(100);
  c.handsOver("tide");
  await Bun.sleep(ANSWER_MS);
  expect(ruleCount(c)).toBe(IN_A_PAUSE + A_TURN);
  await allIn(c);
  expect(textOf(c.taken)).toBe(PERSONA);
});

test("if they go on after she took it for complete, no further part goes until their next turn", async () => {
  const c = await call();
  give(c);
  await Bun.sleep(ANSWER_MS);
  c.says("Hey, remind me of the ferry");
  c.handsOver("ferry");
  c.says(" and of the tide");
  expect(ruleCount(c)).toBe(IN_A_PAUSE + A_TURN);
  const words = setInterval(() => c.says(" and the wind"), 500);
  await Bun.sleep(3_000);
  clearInterval(words);
  expect(ruleCount(c)).toBe(IN_A_PAUSE + A_TURN);
  await Bun.sleep(2_000);
  expect(ruleCount(c)).toBe(IN_A_PAUSE + A_TURN);
  c.says("And the wind?");
  c.handsOver("wind");
  await Bun.sleep(ANSWER_MS);
  expect(ruleCount(c)).toBeGreaterThan(IN_A_PAUSE + A_TURN);
  await allIn(c);
  expect(textOf(c.taken)).toBe(PERSONA);
});

test("how things stand on this connection waits until she knows who she is", async () => {
  const c = await call();
  const note = (key: string, thisConnectionOnly: boolean) =>
    c.gateway.noteWatch({
      voiceSessionId: "session",
      providerSessionId: "provider",
      key,
      brief: `News of ${key}.`,
      sources: [],
      thisConnectionOnly,
    });
  give(c);
  note("cards", true);
  note("tides", false);
  await Bun.sleep(ANSWER_MS);
  expect([got(c, "News of tides."), got(c, "News of cards.")]).toEqual([1, 0]);
  await until(() => got(c, "News of cards."), "the other note");
  expect(textOf(c.taken)).toBe(PERSONA);
});

test("the rest comes also if nobody says a word", async () => {
  const c = await call();
  give(c);
  await Bun.sleep(2 * READ_MS + SILENT_MS);
  expect(ruleCount(c)).toBe(IN_A_PAUSE);
  await allIn(c);
  expect(textOf(c.taken)).toBe(PERSONA);
});

const NEWER = `${PERSONA.replaceAll("Rule", "Habit")} And one more.`;
/** Longer than any sound of theirs goes on without a word of it. */
const WORDLESS_MS = 10_000;
test.each([
  { ends: "never", waitsMs: WORDLESS_MS },
  { ends: "with the connection", waitsMs: 2_000 },
  { ends: "after a second", waitsMs: 1_000 },
])("a sound without words, which ends $ends, does not keep her instructions", async (sound) => {
  const c = await call();
  c.push("session.input_audio.speech_started");
  give(c);
  await Bun.sleep(900);
  expect(c.sent.filter(isRule)).toHaveLength(1);
  if (sound.ends === "with the connection") c.disconnects();
  await Bun.sleep(100);
  if (sound.ends === "after a second") c.push("session.input_audio.speech_stopped");
  await Bun.sleep(sound.waitsMs - 900);
  expect(c.sent.filter(isRule).length).toBeGreaterThan(1);
  c.gateway.updateSessionInstructions("session", NEWER);
  await until(() => got(c, "And one more."), "the newer ones");
  expect(textOf(c.taken)).toBe(PERSONA + NEWER);
});

test("as they begin to speak, no further part goes", async () => {
  const c = await call();
  give(c);
  await Bun.sleep(2 * READ_MS + 100);
  c.says("Hey, remind me");
  const { length } = c.sent;
  const words = setInterval(() => c.says(" of the ferry"), 500);
  await Bun.sleep(2 * ANSWER_MS);
  expect(c.sent.filter(isRule)).toHaveLength(length);
  clearInterval(words);
  await allIn(c);
  expect(textOf(c.taken)).toBe(PERSONA);
});

test("while Live sleeps, nothing more is sent, and it goes on from there", async () => {
  const c = await call();
  give(c);
  await Bun.sleep(READ_MS + 100);
  c.sleeps();
  const { length } = c.sent;
  await Bun.sleep(3 * ANSWER_MS);
  expect(c.sent).toHaveLength(length);
  c.wakes();
  await allIn(c);
  expect(textOf(c.taken)).toBe(PERSONA);
});

test("refused parts are given again in their place", async () => {
  const c = await call();
  c.isBusyFor(REFUSED_AFTER_MS + 1_000);
  give(c);
  await allIn(c);
  expect(c.refused.length).toBeGreaterThan(1);
  expect(textOf(c.taken)).toBe(PERSONA);
  expect(c.diagnostics.filter(({ type }) => type === "append.refused")).toEqual(
    c.refused.map(() => expect.objectContaining({ code: "refused", isGivenAgain: true })),
  );
});

test("a refused part goes again without waiting for the next pause", async () => {
  const c = await call();
  give(c);
  await until(() => ruleCount(c) === IN_A_PAUSE, "the last part before they speak");
  const last = c.sent.findLast(isRule)!;
  c.refusesLate(last);
  await Bun.sleep(ANSWER_MS / 2);
  expect(ruleCount(c)).toBe(IN_A_PAUSE + 1);
  expect(c.sent.findLast(isRule)!.content).toBe(last.content);
});

test("a part that Live will not have does not hold up the rest", async () => {
  const c = await call({
    answers: ({ content }) => (content.includes("Rule 40:") ? "refuses" : "takes"),
  });
  give(c);
  await allIn(c);
  // Once beside another one, and twice by itself.
  expect(c.refused).toHaveLength(3);
  expect(textOf([c.refused[0]!])).toContain("Rule 40:");
  expect(c.errors).toHaveLength(3);
  const rest = PERSONA.replace(c.refused[0]!.content, "");
  expect(textOf(c.taken)).toBe(rest);
});

test("a part whose answer is lost with the connection is given on the next one", async () => {
  const c = await call();
  give(c);
  await Bun.sleep(READ_MS + 100);
  expect(c.taken).toHaveLength(1);
  c.disconnects();
  await allIn(c);
  expect(textOf(c.taken)).toBe(PERSONA);
});

test("a note that waited too long is given again, and still concludes her handoff", async () => {
  const c = await call({ openWork: () => [OPEN] });
  c.isBusyFor(REFUSED_AFTER_MS + 1_000);
  c.says("Lovely weather today.");
  c.handsOver("talk");
  await until(() => got(c, PROMPTS.notWork), "the note");
  expect(c.refused).toHaveLength(2);
  expect(c.taken).toEqual([
    expect.objectContaining({ content: PROMPTS.handOverAgain }),
    expect.objectContaining({
      type: "session.commentary.append",
      delegation_id: "talk",
      content: expect.stringContaining(PROMPTS.notWork),
    }),
  ]);
  // It says what goes on, as the first one did.
  expect(c.taken[1]!.content).toContain(OPEN.what!);
});

test.each([
  { when: "at their next words if a judge follows it", isFollowed: true },
  { when: "at once if nobody does", isFollowed: false },
])("word that nothing was started is given again $when", async ({ isFollowed }) => {
  let turn = 0;
  const c = await call({
    classify: async () => (turn++ ? "none" : "delegate"),
    onFunctionCall: async () => {
      throw new Error("offline");
    },
    ...(isFollowed && { judgeHeard: async () => ({ verdicts: [], mayBegin: false }) }),
  });
  const word = PROMPTS.delegateFailed(false);
  c.isBusyFor(REFUSED_AFTER_MS + SETTLES_MS);
  c.says("Find the ferry.");
  await until(() => c.refused.some(({ content }) => content.includes(word)), "the refusal");
  await Bun.sleep(ANSWER_MS);
  expect(got(c, word)).toBe(isFollowed ? 0 : 1);
  c.says("Are you there?");
  await Bun.sleep(4 * ANSWER_MS);
  expect(got(c, word)).toBe(1);
});

test("a refused note goes in between the parts that are still to come", async () => {
  const c = await call({ classify: async () => "delegate", openWork: () => [OPEN] });
  c.isBusyFor(REFUSED_AFTER_MS + SETTLES_MS);
  c.says("Find the ferry.");
  await until(() => c.sent.length === 1, "the note");
  await Bun.sleep(1_000);
  give(c);
  await until(() => got(c, PROMPTS.workStarted), "the note");
  expect(c.refused).toHaveLength(1);
  expect(textOf(c.taken)).not.toContain(LAST_RULE);
});

test("notes that Live will not have at all are given up", async () => {
  const c = await call({
    answers: () => "refuses",
    classify: async () => "delegate",
    openWork: () => [OPEN],
    workingNudges: "off",
  });
  c.says("Find the ferry.");
  await until(() => c.sent.length === 1, "the note");
  for (const key of ["tide", "wind", "rain"]) {
    c.gateway.noteWatch({
      voiceSessionId: "session",
      providerSessionId: "provider",
      key,
      brief: `News of the ${key}.`,
      sources: [],
    });
    await Bun.sleep(100);
  }
  await Bun.sleep(10 * ANSWER_MS);
  const { length } = c.sent;
  await Bun.sleep(20 * ANSWER_MS);
  expect(c.sent).toHaveLength(length);
});

test("what she can do right now is given again as it stands by then", async () => {
  const c = await call();
  c.isBusyFor(REFUSED_AFTER_MS + 1_000);
  c.gateway.noteCamera("session", { kind: "off" });
  await until(() => got(c, PROMPTS.capabilitiesPrefix), "her capabilities");
  expect(c.refused).toHaveLength(1);
});

test.each([true, false])(
  "she hears again that work has started if it still runs: %p",
  async (runs) => {
    let task: string | undefined;
    const c = await call({
      classify: async () => "delegate",
      onFunctionCall: async () => void (task = "Find the ferry."),
      activeTask: () => task,
      openWork: () => (task ? [OPEN] : []),
      workingNudges: "off",
    });
    c.says("Find the ferry.");
    c.isBusyFor(10_000);
    await until(() => c.sent.length > 0, "the note");
    expect(c.sent[0]!.content).toBe(PROMPTS.workStarted);
    if (!runs) task = undefined;
    await until(() => c.refused.length > 0, "the refusal");
    await Bun.sleep(3 * ANSWER_MS);
    expect(got(c, PROMPTS.workStarted)).toBe(runs ? 1 : 0);
  },
);

test("updates that Live refuses in a crowd each reach her once, and none that is replaced", async () => {
  const c = await call();
  const note = (key: number, brief = `Fact ${key}.`) =>
    c.gateway.noteWatch({
      voiceSessionId: "session",
      providerSessionId: "provider",
      key: `fact-${key}`,
      brief,
      sources: [],
    });
  for (let key = 0; key < 14; key++) note(key);
  // It is refused right after this.
  await Bun.sleep(REFUSED_AFTER_MS - 100);
  expect(c.refused).toEqual([]);
  note(13, "Fact 13 is over.");
  await Bun.sleep(4 * ANSWER_MS);
  expect(c.refused.length).toBeGreaterThan(3);
  for (let key = 0; key < 13; key++) expect(got(c, `Fact ${key}.`)).toBe(1);
  expect([got(c, "Fact 13."), got(c, "Fact 13 is over.")]).toEqual([0, 1]);
});

test("of two changes of tone only the last is given again", async () => {
  const registers = ["flirting", "task"] as const;
  let turn = 0;
  const c = await call({
    judgeRegister: async () => ({ register: registers[turn++]!, confidence: 1 }),
  });
  c.isBusyFor(9_000);
  c.says("Hey you.");
  await until(() => c.sent.length === 1, "the first line");
  c.says("Down to business.");
  await Bun.sleep(4 * ANSWER_MS);
  expect(c.refused.length).toBeGreaterThan(0);
  const lines = c.taken.filter(isRule).map(({ content }) => content);
  expect(lines).toEqual([expect.stringContaining(PROMPTS.registerLines.task)]);
});

const ownersLine = { sessionChannel: "phone_call", isExternalPhoneSession: () => false } as const;
const DAY = "The ferry is at six.";
/** What is on that day, as the daemon tells it. She has it once `onSent` says so. */
function tellDay(c: Call, isCurrent = () => true) {
  const told = { times: 0 };
  c.gateway.addBackground({
    voiceSessionId: "session",
    providerSessionId: "provider",
    volatile: true,
    isDay: true,
    brief: DAY,
    sources: [],
    isCurrent,
    onSent: () => {
      told.times++;
      const on = { voiceSessionId: "session", providerSessionId: "provider" };
      c.gateway.setOwnerBriefingCoverage(on, ["calendar"]);
    },
  });
  return told;
}
const giveLine = (c: Call) =>
  c.gateway.updateSessionInstructions("session", PERSONA, { sources: [], heldTo: "Rule 20:" });
const sentDay = (c: Call) => c.sent.findIndex(({ content }) => content.includes(DAY));

test("on an unlocked line their day comes right behind the rules, and the rest of who she is after it", async () => {
  const c = await call(ownersLine);
  giveLine(c);
  await Bun.sleep(400);
  const told = tellDay(c);
  await until(() => got(c, DAY), "their day");
  expect(sentDay(c)).toBe(A_TURN);
  expect(told.times).toBe(1);
  await Bun.sleep(ANSWER_MS);
  expect(ruleCount(c)).toBe(A_TURN);
  await allIn(c);
  expect(textOf(c.taken)).toBe(PERSONA);
  expect(got(c, DAY)).toBe(1);
});

test("a day that is late still comes ahead of the rest of who she is", async () => {
  const c = await call(ownersLine);
  giveLine(c);
  await Bun.sleep(7_500);
  tellDay(c);
  await Bun.sleep(READ_MS + 100);
  expect(got(c, DAY)).toBe(1);
  expect(ruleCount(c)).toBe(A_TURN);
});

test.each([[], [OPEN]])(
  "rules of any length go without a pause, and their day right behind them",
  async (...work) => {
    const c = await call({ ...ownersLine, openWork: () => work });
    c.gateway.updateSessionInstructions("session", PERSONA, {
      sources: [],
      withOpenWork: true,
      heldTo: PERSONA.slice(0, PERSONA.lastIndexOf("Rule ")),
    });
    const startedAt = Date.now();
    tellDay(c);
    await until(() => got(c, DAY), "their day");
    const before = c.sent.slice(0, sentDay(c)).filter(isRule);
    expect(before.length).toBeGreaterThan(IN_A_PAUSE);
    expect(textOf(before)).toBe(PERSONA);
    // Nothing but the reading of it takes time.
    expect(c.sent[sentDay(c)]!.atMs - startedAt).toBeLessThanOrEqual(sentDay(c) * READ_MS);
  },
);

test("a line that opens while word of a failed attempt still waits begins with that, the rules and their day", async () => {
  const c = await call(ownersLine);
  c.disconnects(2_000);
  c.gateway.updateSessionInstructions("session", STAY_LOCKED);
  c.gateway.updateSessionInstructions("session", PERSONA, { sources: [], heldTo: "Rule 90:" });
  tellDay(c);
  await until(() => got(c, DAY), "their day");
  const before = c.sent.slice(0, sentDay(c));
  expect(before[0]!.content).toBe(STAY_LOCKED);
  expect(textOf(before)).toContain("Rule 90:");
  // Nothing but the reading of it takes time.
  const tookMs = c.sent[sentDay(c)]!.atMs - before[0]!.atMs;
  expect(tookMs).toBeLessThanOrEqual(before.length * READ_MS);
  await allIn(c);
  expect(textOf(c.taken)).toBe(STAY_LOCKED + PERSONA);
});

test("a day that Live refuses comes again, and counts only once she has been read it", async () => {
  let isRefused = false;
  const c = await call({
    ...ownersLine,
    answers: ({ content }) => {
      if (!content.includes(DAY) || isRefused) return "takes";
      isRefused = true;
      return "refuses";
    },
  });
  giveLine(c);
  const told = tellDay(c);
  await until(() => c.refused.length, "the refusal");
  expect(told.times).toBe(0);
  await until(() => got(c, DAY), "their day");
  expect(told.times).toBe(1);
});

test("a day that is outdated by the time it is refused does not come again", async () => {
  let isCurrent = true;
  const c = await call({
    ...ownersLine,
    answers: ({ content }) => (content.includes(DAY) ? "refuses" : "takes"),
  });
  giveLine(c);
  const told = tellDay(c, () => isCurrent);
  await until(() => sentDay(c) >= 0, "their day");
  isCurrent = false;
  await allIn(c);
  expect(c.sent.filter(({ content }) => content.includes(DAY))).toHaveLength(1);
  expect(told.times).toBe(0);
});

test("a day that was on its way as the connection dropped comes on the next one", async () => {
  const c = await call(ownersLine);
  giveLine(c);
  await until(() => c.taken.length === A_TURN, "the rules");
  const told = tellDay(c);
  await Bun.sleep(READ_MS / 2);
  expect(sentDay(c)).toBe(A_TURN);
  c.disconnects(2_000);
  await until(() => told.times, "their day");
  expect(got(c, DAY)).toBe(1);
});

test("a day told of while there is no connection comes first on the next one, without a word from them", async () => {
  const c = await call(ownersLine);
  giveLine(c);
  await Bun.sleep(9_300);
  c.disconnects(2_000);
  const told = tellDay(c);
  await until(() => told.times, "their day");
  expect(got(c, DAY)).toBe(1);
  expect(sentDay(c)).toBe(A_TURN);
});

test("while they speak their day waits, and it goes first once they have finished", async () => {
  const c = await call(ownersLine);
  giveLine(c);
  await allIn(c);
  c.says("Hey, when is");
  tellDay(c);
  // A rule that they change meanwhile makes no difference to it.
  c.gateway.updateSessionInstructions("session", NEWER);
  await Bun.sleep(500);
  c.says(" my ferry?");
  await Bun.sleep(100);
  expect(sentDay(c)).toBe(-1);
  const before = c.sent.length;
  c.handsOver("ferry");
  await until(() => sentDay(c) >= 0, "their day");
  expect(sentDay(c)).toBe(before);
});

/** What the judge of a turn is told that she has, at each look. */
function judged() {
  const looks: (readonly string[])[] = [];
  const classify: LiveGatewayOptions["classify"] = async ({
    ownerBriefingCovers,
    onKnownPlans,
  }) => {
    looks.push(ownerBriefingCovers ?? []);
    return onKnownPlans?.() ? "none" : "delegate";
  };
  const started: string[] = [];
  const onFunctionCall: LiveGatewayOptions["onFunctionCall"] = async ({ name }) =>
    void started.push(name);
  return { looks, started, options: { ...ownersLine, classify, onFunctionCall } };
}

test("a question that she hands over while she is read their day is hers to answer", async () => {
  const { looks, started, options } = judged();
  const c = await call(options);
  giveLine(c);
  tellDay(c);
  await Bun.sleep(READ_MS + 100);
  c.says("What do I have today?");
  c.handsOver("today");
  await until(() => got(c, PROMPTS.knownPlans), "word that she has it");
  expect(looks).toEqual([["calendar"]]);
  expect(started).toEqual([]);
});

test.each([
  { knew: false, title: "an answer from before she had their day is looked up after all" },
  { knew: true, title: "an answer from their day is left at that" },
])("$title", async ({ knew }) => {
  const { looks, started, options } = judged();
  const c = await call(options);
  giveLine(c);
  if (knew) tellDay(c);
  await Bun.sleep(ANSWER_MS);
  c.says("What do I have today?");
  await Bun.sleep(500);
  c.replies("Nothing at all today.");
  await Bun.sleep(100);
  if (!knew) tellDay(c);
  await until(() => got(c, DAY), "their day");
  // Their reminders come by themselves, right after it.
  const on = { voiceSessionId: "session", providerSessionId: "provider" };
  await Bun.sleep(READ_MS);
  c.gateway.setOwnerBriefingCoverage(on, ["calendar", "reminders"]);
  await Bun.sleep(ANSWER_MS);
  expect(got(c, DAY)).toBe(1);
  expect(looks).toEqual([knew ? ["calendar"] : []]);
  expect(started).toEqual(knew ? [] : ["delegate_to_operator"]);
});

test("words that trail in after a handover bring no further part into her answer", async () => {
  const c = await call(ownersLine);
  giveLine(c);
  await Bun.sleep(ANSWER_MS);
  c.says("What do I have");
  c.handsOver("today");
  c.says(" today?");
  await Bun.sleep(ANSWER_MS);
  expect(ruleCount(c)).toBe(2 * A_TURN);
});
