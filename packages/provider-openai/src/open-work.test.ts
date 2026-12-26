/**
 * When a handoff needs no work, she answers it herself, and then she reads how things stand with what
 * the owner asked for. She may be asked just that. These say what she reads, and when.
 */
import { describe, expect, jest, test } from "bun:test";
import type { Sources } from "@overseer/protocol";
import { ownClock } from "@overseer/test-support/clock";
import { FakeSocket } from "./gateway-fixture.ts";
import {
  type FunctionCall,
  type LiveGatewayOptions,
  type LiveTurn,
  OpenAiLiveGateway,
  type OpenWork,
} from "./index.ts";
import { openAiPrompts } from "./prompts/index.ts";

ownClock();

const { notWork } = openAiPrompts("en");
const FERRY = "Find a ferry to the island";
const NOTHING = "nothing she asked for is running";
const UNKNOWN = "could not be looked up just now";

/** So long before the moment at which it is asked how things stand. */
const ago = (seconds: number) => Date.now() - seconds * 1_000;
const work = (more: Partial<OpenWork> = {}): OpenWork => ({
  what: FERRY,
  state: "running",
  at: ago(120),
  sources: [],
  ...more,
});

/** A call on which each handoff is judged to need no work, unless `options` say otherwise. */
async function call(
  options: Partial<LiveGatewayOptions> & { language?: "es-ES"; channel?: "phone_call" } = {},
) {
  const calls: FunctionCall[] = [];
  const turns: LiveTurn[] = [];
  const errors: unknown[] = [];
  let socket = new FakeSocket();
  const sent: Record<string, unknown>[] = [];
  let isReachable = true;
  const { language, channel, ...rest } = options;
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    fetch: async () =>
      Response.json({ session: { id: "provider" }, transport: { sdp: "v=0\r\n" } }),
    socketFactory: async () => {
      socket = new FakeSocket();
      socket.send = (raw) => void sent.push(JSON.parse(raw));
      if (isReachable) setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
    classify: async () => "none",
    judgeHeard: async ({ results }) => ({
      verdicts: results.map(() => "awaited" as const),
      mayBegin: false,
    }),
    onFunctionCall: async (input) => void calls.push(input),
    onTurn: (turn) => void turns.push(turn),
    onError: (error) => errors.push(error),
    workingNudges: "off",
    ...rest,
  });
  await gateway.createCall({
    voiceSessionId: "session",
    sdp: "v=0\r\n",
    ...(channel && { sessionChannel: channel }),
    persona: {
      effectiveLiveInstructions: "Be Kate.",
      assistantName: "Kate",
      voice: "marin",
      language,
    },
  });
  const push = (type: string, data: object = {}) =>
    socket.emit({ type, event_id: crypto.randomUUID(), ...data });
  let atMs = 0;
  const speaks = (side: "input" | "output", delta: string) => {
    atMs += 5_000;
    push(`session.${side}_transcript.delta`, { delta, start_ms: atMs, end_ms: atMs + 500 });
  };
  const live = {
    gateway,
    calls,
    turns,
    errors,
    she: (words: string) => speaks("output", words),
    handsOff: (...ids: string[]) => {
      for (const id of ids)
        push("session.delegation.created", {
          delegation: { id, type: "delegation", target: "client" },
        });
    },
    /** What each handoff came back with, by its ID. */
    told: (id: string) =>
      sent.flatMap(({ type, delegation_id, content }) =>
        type === "session.commentary.append" && delegation_id === id ? [String(content)] : [],
      ),
    async asks(words = "And, how is it going?", ...ids: string[]) {
      speaks("input", words);
      live.handsOff(...(ids.length ? ids : ["item"]));
      await Bun.sleep(3_000);
      return live.told(ids[0] ?? "item").at(-1)!;
    },
    /** It is given to her, and Live says where it came in, unless that is still to come. */
    async result(
      input: Partial<Parameters<typeof gateway.sendFunctionOutput>[0]> = {},
      isOnItsWay = false,
    ) {
      await gateway.sendFunctionOutput({
        voiceSessionId: "session",
        providerSessionId: "provider",
        providerCallId: "earlier",
        output: { status: "completed", summary: "The ferry leaves at nine." },
        sources: [],
        ...input,
      });
      const { event_id: client_event_id } = sent.at(-1)!;
      if (!isOnItsWay)
        push("session.commentary.appended", { client_event_id, start_ms: (atMs += 1_000) });
    },
    async drop() {
      isReachable = false;
      socket.onclose?.();
      await Bun.sleep(100);
    },
    async returns() {
      isReachable = true;
      socket.onopen?.();
      await Bun.sleep(100);
    },
  };
  return live;
}

const EN = [
  [{}, `- "${FERRY}": started 2 minutes ago, no result yet.\n`],
  [{ step: 30 }, 'no result yet. Latest step, begun 30 seconds ago: "Reading the timetable".'],
  [
    { state: "waits_for_answer", question: "Which day?" },
    'started 2 minutes ago, waiting for her answer to: "Which day?".',
  ],
  [{ state: "waits_for_approval" }, "waiting for her to approve or decline something."],
  [{ state: "starting" }, "asked for 2 minutes ago, being handed over now."],
  [{ state: "unconfirmed" }, "not known whether it is being worked on."],
  [{ state: "stopping" }, "being cancelled, not confirmed as stopped."],
  [{ state: "held" }, "asked for 2 minutes ago, held for later, not started."],
  [{ state: "offered", at: undefined }, "she has not said yes."],
  [{ state: "waits", by: "phone" }, "(a phone call): started 2 minutes ago, waiting to go on"],
  [{ by: "helper" }, "(a helper): started"],
  [{ state: "ended" }, "ended 2 minutes ago, its result has not reached you yet."],
  [{ what: undefined }, "- Something private: started 2 minutes ago"],
] as const;
const ES = [
  [{}, `- "${FERRY}": iniciado hace 2 minutos, todavía sin resultado.\n`],
  [{ step: 30 }, 'Último paso, iniciado hace 30 segundos: "Reading the timetable".'],
  [{ state: "waits_for_answer", question: "¿Qué día?" }, 'su respuesta a: "¿Qué día?".'],
  [{ state: "ended" }, "terminado hace 2 minutos, el resultado todavía no te ha llegado."],
] as const;

describe("when she answers herself", () => {
  test.each([
    ...EN.map(([more, line]) => ["en", more, line] as const),
    ...ES.map(([more, line]) => ["es-ES", more, line] as const),
  ])("she reads how it stands and since when, in %s: %j", async (language, more, line) => {
    const { step, ...rest } = { step: undefined, ...more };
    const c = await call({
      ...(language === "es-ES" && { language }),
      openWork: () => [
        work({ ...rest, ...(step && { step: { text: "Reading the timetable", at: ago(step) } }) }),
      ],
    });
    const told = await c.asks();
    expect(told).toStartWith(`${openAiPrompts(language).notWork}\n`);
    expect(told).toContain(line);
    // It starts nothing.
    expect(c.calls).toEqual([]);
  });

  test("she reads of all of it, not only the newest", async () => {
    const c = await call({
      openWork: () => [
        work({ what: "Ferry" }),
        work({ what: "Visa", state: "waits_for_approval" }),
        work({ what: "Hotel", state: "held" }),
      ],
    });
    const told = await c.asks();
    expect(told.match(/^- "\w+"/gmu)).toEqual(['- "Ferry"', '- "Visa"', '- "Hotel"']);
  });

  test("nothing open is said as that, and what is not known as not known", async () => {
    const openWork = jest.fn((): OpenWork[] | undefined => []);
    const c = await call({ openWork });
    expect(await c.asks("Morning!", "none")).toContain(NOTHING);
    openWork.mockReturnValueOnce(undefined);
    const unknown = await c.asks("Morning!", "unknown");
    openWork.mockImplementationOnce(() => {
      throw new Error("The ledger is busy");
    });
    const failed = await c.asks("Morning!", "failed");
    for (const told of [unknown, failed]) {
      expect(told).toContain(UNKNOWN);
      expect(told).not.toContain(NOTHING);
    }
    expect(c.errors).toEqual([new Error("The ledger is busy")]);
  });

  test("she reads it once for the same words, however many handoffs they had", async () => {
    const c = await call({ openWork: () => [work()] });
    expect(await c.asks("How is it going?", "first", "second")).toContain(FERRY);
    expect(c.told("second")).toEqual([notWork]);
    c.handsOff("late");
    await Bun.sleep(3_000);
    expect(c.told("late")).toEqual([notWork]);
    // What they say next is asked anew.
    expect(await c.asks("And now?", "next")).toContain(FERRY);
  });

  test("it is as of when it reaches her, also if the line was gone meanwhile", async () => {
    let state: OpenWork["state"] = "running";
    const judged = Promise.withResolvers<void>();
    const c = await call({
      openWork: () => [work({ state })],
      // With an offer open, a turn that needs no work is held back though the line is gone.
      waitingTask: () => ({ state: "offered", instruction: FERRY, offerId: "offer" }),
      classify: async () => {
        await judged.promise;
        return "none";
      },
    });
    const asked = c.asks();
    await Bun.sleep(1_000);
    await c.drop();
    judged.resolve();
    expect(await asked).toBeUndefined();
    state = "waits_for_approval";
    await c.returns();
    expect(c.told("item")).toEqual([expect.stringContaining("approve or decline")]);
  });

  test("a result she was given and they have not heard is among it", async () => {
    const c = await call({ openWork: () => [work()] });
    await c.result({ request: "When does it leave?" });
    await Bun.sleep(60_000);
    const told = await c.asks();
    expect(told).toMatch(
      /"When does it leave\?": you were given word on this 6\d seconds ago, and as far as is known she has not heard it/u,
    );
    expect(told).toContain(FERRY);
  });

  test("a result is not said to have been given before she has it", async () => {
    const c = await call({ openWork: () => [] });
    await c.result({ request: "When does it leave?" }, true);
    const told = await c.asks();
    expect(told).toContain('"When does it leave?": word on this is reaching you now');
    expect(told).not.toContain("you were given");
  });

  test("the words of a private result stay out of it", async () => {
    const c = await call({ openWork: () => [] });
    const output = { status: "completed", summary: "The code is 4711." };
    await c.result({ output, sources: "kept-out", request: "What is the code?" });
    await c.result({ output, sources: "kept-out", providerCallId: "other" });
    const told = await c.asks();
    expect(told).toContain('- "What is the code?": you were given word');
    expect(told).toContain("- Something private: you were given word");
    expect(told).not.toContain("4711");
  });

  test("a result they have heard, or a question they have answered, is not", async () => {
    const c = await call({
      openWork: () => [],
      judgeHeard: async ({ results }) => ({
        verdicts: results.map(({ text }) => (text.includes("day") ? "awaited" : "likely_told")),
        mayBegin: false,
      }),
    });
    await c.result();
    let isPending = true;
    await c.result({
      providerCallId: "question",
      output: { status: "partial", summary: "Which day?" },
      isPending: () => isPending,
    });
    await c.asks("Nine, then.", "first");
    c.she("Yes, at nine.");
    await Bun.sleep(3_000);
    const told = await c.asks("Good.", "second");
    expect(told).toContain('- "Which day?": you were given word');
    expect(told).not.toContain("The ferry leaves");
    isPending = false;
    expect(await c.asks("Good.", "third")).toContain(NOTHING);
  });

  test("what does not fit is counted, and never passes for nothing", async () => {
    const c = await call({
      openWork: () =>
        Array.from({ length: 40 }, (_, at) => work({ what: `Job ${at} ${"x".repeat(300)}` })),
    });
    const told = await c.asks();
    expect(Buffer.byteLength(told)).toBeLessThanOrEqual(1_600);
    const listed = told.match(/^- "Job/gmu)!.length;
    expect(listed).toBeGreaterThan(5);
    expect(told).toContain(`(${40 - listed} more left out, for lack of room.)`);
    expect(told).toEndWith("work>>>");
  });

  test("what she says from then on draws on what she read of", async () => {
    const mail: Sources = [{ kind: "connector", ref: "mail" }];
    const c = await call({
      openWork: () => [work({ step: { text: "Reading a mail", at: ago(5) }, sources: mail })],
    });
    const said = async () => {
      c.she("Hm, right.");
      await Bun.sleep(3_000);
      return c.turns.findLast(({ role }) => role === "assistant")!.sources;
    };
    expect(await said()).toEqual([]);
    await c.asks();
    expect(await said()).toEqual(mail);
  });

  test.each([
    ["a locked phone", { isPhoneAuthLocked: () => true, channel: "phone_call" }],
    [
      "somebody else on the phone",
      { isExternalPhoneSession: () => true, channel: "phone_call", activeTask: () => FERRY },
    ],
    ["a request that is only wished for", { classify: async () => "offer" as const }],
  ] as const)("%s gets none of it", async (_name, options) => {
    let looked = 0;
    const c = await call({
      openWork: () => {
        looked += 1;
        return [work()];
      },
      ...options,
    });
    const told = await c.asks();
    expect(String(told)).not.toContain(FERRY);
    expect(looked).toBe(0);
  });
});
