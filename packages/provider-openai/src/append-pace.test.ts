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
  OpenAiLiveGateway,
  openAiPrompts,
  type OpenWork,
} from "./index.ts";

ownClock();

const READ_MS = 600;
const REFUSED_AFTER_MS = 5_400;
const ANSWER_MS = 6_000;
/** Words that she did not hand over herself are acted on about this long after them. */
const SETTLES_MS = 4_300;
const PROMPTS = openAiPrompts("en");

type Append = { type: string; event_id: string; content: string; delegation_id: string | null };
type Answer = "takes" | "refuses" | "is silent";

/** `answers` says what the service does with an append once it is its turn. */
async function call(
  options: Partial<LiveGatewayOptions> & { answers?: (append: Append) => Answer } = {},
) {
  const { answers = () => "takes", ...rest } = options;
  /** In the order in which they were sent, with when that was. */
  const sent: (Append & { atMs: number })[] = [];
  /** What has reached her, in its order. */
  const taken: Append[] = [];
  const refused: Append[] = [];
  const diagnostics: LiveDiagnostic[] = [];
  const errors: string[] = [];
  let socket!: FakeSocket;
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
      const giveUp = setTimeout(() => void awake.then(() => answer(false)), REFUSED_AFTER_MS);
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
    setTimeout(() => own.onopen?.(), 0);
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
    handsOver: (id: string) =>
      push("session.delegation.created", { delegation: { id }, delegation_id: id }),
    disconnects: () => socket.close(),
    sleeps: () => {
      ({ promise: awake, resolve: wake } = Promise.withResolvers<void>());
      push("session.paused");
    },
    wakes: () => {
      wake?.();
      push("session.resumed");
    },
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

test("long instructions go one part at a time, and what comes meanwhile goes in between", async () => {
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
  // Only the part that was on its way was ahead of it.
  const meanwhile = c.taken.slice(before);
  const ahead = meanwhile.findIndex(({ content }) => content.includes("The ferry leaves at nine."));
  expect(meanwhile.slice(0, ahead).filter(isRule)).toHaveLength(1);
  expect(textOf(c.taken)).not.toContain(LAST_RULE);
  await allIn(c);
  expect(textOf(c.taken)).toBe(PERSONA);
  expect(c.sent.filter(isRule).length).toBeGreaterThan(5);
  expect(c.instructionsAhead.every((count) => count === 0)).toBe(true);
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

test("without an answer to one part the others go on, and nothing is given twice", async () => {
  let part = 0;
  const c = await call({ answers: () => (++part === 2 ? "is silent" : "takes") });
  give(c);
  await allIn(c);
  expect(textOf(c.sent)).toBe(PERSONA);
  const [, second, third, fourth] = c.sent;
  expect(third!.atMs - second!.atMs).toBeWithin(ANSWER_MS, ANSWER_MS + 20);
  expect(fourth!.atMs - third!.atMs).toBeLessThan(2 * READ_MS);
});

test("while Live sleeps, nothing more is sent, and it goes on from there", async () => {
  const c = await call();
  give(c);
  await Bun.sleep(READ_MS + 100);
  c.sleeps();
  await Bun.sleep(3 * ANSWER_MS);
  expect(c.sent).toHaveLength(2);
  c.wakes();
  await allIn(c);
  expect(textOf(c.sent)).toBe(PERSONA);
});

test("a refused part is given again in its place", async () => {
  const c = await call();
  c.isBusyFor(REFUSED_AFTER_MS + 1_000);
  give(c);
  await allIn(c);
  expect(c.refused).toHaveLength(1);
  expect(textOf(c.taken)).toBe(PERSONA);
  expect(c.diagnostics.filter(({ type }) => type === "append.refused")).toEqual([
    expect.objectContaining({ code: "refused", isGivenAgain: true }),
  ]);
});

test("a part that Live will not have does not hold up the rest", async () => {
  const c = await call({
    answers: ({ content }) => (content.includes("Rule 40:") ? "refuses" : "takes"),
  });
  give(c);
  await allIn(c);
  expect(c.refused).toHaveLength(2);
  expect(textOf([c.refused[0]!])).toContain("Rule 40:");
  expect(c.errors).toHaveLength(2);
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
  c.gateway.noteDesktopMode("session");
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
