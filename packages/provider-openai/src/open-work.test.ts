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
import { createDecisionsClassifier } from "./intent.ts";
import { openAiPrompts } from "./prompts/index.ts";

ownClock();

const { notWork, answerHer, restStands } = openAiPrompts("en");
const ASKS = "And, how is it going?";
/** The note on held words says which they are. */
const held = (words: string, language: "en" | "es-ES" = "en") => {
  const prompts = openAiPrompts(language);
  return `${prompts.heldWords(words)} ${prompts.notWork}`;
};
const FERRY = "Find a ferry to the island";
const NOTHING = "nothing she asked for is running";
const RUNNING = "asked for 2 minutes ago, running now, not finished yet";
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
  const connect = (swap?: { analysisSwap: "enter" | "exit"; swapGeneration: number }) =>
    gateway.createCall({
      voiceSessionId: "session",
      sdp: "v=0\r\n",
      ...(channel && { sessionChannel: channel }),
      persona: {
        effectiveLiveInstructions: "Be Kate.",
        assistantName: "Kate",
        voice: "marin",
        language,
      },
      ...(swap && { ...swap, supportsAnalysisSwap: true }),
    });
  await connect();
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
    they: (words: string) => speaks("input", words),
    handsOff: (...ids: string[]) => {
      for (const id of ids)
        push("session.delegation.created", {
          delegation: { id, type: "delegation", target: "client" },
        });
    },
    /** All that she was given, in that order. */
    given: () =>
      sent.flatMap(({ type, content }) =>
        type === "session.thinking.append" || type === "session.commentary.append"
          ? [String(content)]
          : [],
      ),
    /** What she was told without a word that she could say. */
    silently: () =>
      sent.flatMap(({ type, content }) =>
        type === "session.thinking.append" ? [String(content)] : [],
      ),
    /** What each handoff came back with, by its ID. */
    told: (id: string) =>
      sent.flatMap(({ type, delegation_id, content }) =>
        type === "session.commentary.append" && delegation_id === id ? [String(content)] : [],
      ),
    async asks(words = ASKS, ...ids: string[]) {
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
    /** Into Analysis Mode and out again. Each connection counts its times from its own start. */
    async analyses() {
      for (const [index, analysisSwap] of (["enter", "exit"] as const).entries()) {
        gateway.setAnalysisMode("session", !index);
        await connect({ analysisSwap, swapGeneration: index + 1 });
        await Bun.sleep(100);
      }
      atMs = 0;
    },
    /** Live says that the last note has reached her. */
    takes: () =>
      push("session.commentary.appended", {
        client_event_id: sent.at(-1)!.event_id,
        start_ms: (atMs += 1_000),
      }),
    async returns() {
      isReachable = true;
      socket.onopen?.();
      await Bun.sleep(100);
    },
  };
  return live;
}

const EN = [
  [{}, `- "${FERRY}": ${RUNNING}.\n`],
  [{ step: 30 }, 'not finished yet. Latest step, begun 30 seconds ago: "Reading the timetable".'],
  [
    { state: "waits_for_answer", question: "Which day?" },
    'asked for 2 minutes ago, waiting for her answer to: "Which day?".',
  ],
  [{ state: "waits_for_approval" }, "waiting for her to approve or decline something."],
  [{ state: "starting" }, "asked for 2 minutes ago, being handed over now."],
  [{ state: "unconfirmed" }, "not known whether it is being worked on."],
  [{ state: "stopping" }, "being cancelled, not confirmed as stopped."],
  [{ state: "held" }, "asked for 2 minutes ago, held for later, not started."],
  [{ state: "offered", at: undefined }, "she has not said yes."],
  [
    { state: "waits", by: "phone", what: undefined },
    "- A phone call: asked for 2 minutes ago, waiting to go on",
  ],
  [{ by: "helper" }, "(a helper): begun 2 minutes ago, running"],
  [{ askedOn: { kind: "desktop" } }, `- "${FERRY}" (from her computer): ${RUNNING}.`],
  [
    { askedOn: { kind: "phone", name: "Pocket" }, by: "helper" },
    '(a helper, from "Pocket"): begun',
  ],
  [{ askedOn: {}, what: undefined }, `- Something (from another device): ${RUNNING}.`],
  [{ state: "ended" }, "ended 2 minutes ago, its result has not reached you yet."],
  [{ state: "cancelled" }, "cancelled 2 minutes ago, so no result of it will come."],
  [
    { state: "over", result: "It waits for you.", hasMoved: true },
    'over 2 minutes ago, and how it went is not known here. Before that, you were told: "It waits for you.".',
  ],
  [
    { state: "settled", saved: "The message to Nora was accepted for sending." },
    'over 2 minutes ago. As it is now: "The message to Nora was accepted for sending.".',
  ],
  [{ what: undefined }, `- Something private: ${RUNNING}.`],
  [{ at: ago(90 * 24 * 60 * 60) }, "asked for 90 days ago"],
] as const;
const ES = [
  [{}, `- "${FERRY}": pedido hace 2 minutos, en marcha ahora, todavía sin terminar.\n`],
  [{ askedOn: { kind: "phone" } }, "(desde su teléfono): pedido hace 2 minutos"],
  [{ by: "helper", what: undefined }, "- Un ayudante: iniciado hace 2 minutos"],
  [{ step: 30 }, 'Último paso, iniciado hace 30 segundos: "Reading the timetable".'],
  [{ state: "waits_for_answer", question: "¿Qué día?" }, 'su respuesta a: "¿Qué día?".'],
  [{ state: "ended" }, "terminado hace 2 minutos, el resultado todavía no te ha llegado."],
  [{ state: "cancelled" }, "cancelado hace 2 minutos, así que no llegará ningún resultado."],
  [
    { state: "over", result: "Te espera.", hasMoved: true },
    'terminado hace 2 minutos, y aquí no se sabe cómo fue. Antes de eso se te dijo: "Te espera.".',
  ],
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
    expect(told).toStartWith(`${held(ASKS, language)}\n`);
    expect(told).toContain(line);
    // It starts nothing.
    expect(c.calls).toEqual([]);
  });

  test("she reads of all of it, and first of what waits for them", async () => {
    const c = await call({
      openWork: () => [
        work({ what: "Ferry" }),
        work({ what: "Visa", state: "waits_for_approval" }),
        work({ what: "Hotel", state: "held" }),
      ],
    });
    const told = await c.asks();
    expect(told.match(/^- "\w+"/gmu)).toEqual(['- "Visa"', '- "Ferry"', '- "Hotel"']);
    expect(told).toContain("Not in it: other reminders, routines, long-running objectives");
  });

  test("jobs of which nobody knows whether they still run share the last line", async () => {
    const unconfirmed = { by: "coding_agent", state: "unconfirmed" } as const;
    const c = await call({
      openWork: () => [
        work({ ...unconfirmed, what: "Fix the clock", at: ago(180) }),
        work({ ...unconfirmed, what: undefined, at: ago(240) }),
        work(),
        work({ what: "Send the map", by: "coding_agent", state: "starting" }),
        work({ ...unconfirmed, what: undefined, at: undefined, fromBeforeToday: 3 }),
        work({ ...unconfirmed, what: undefined, at: undefined, fromBeforeToday: 2 }),
      ],
    });
    const told = await c.asks();
    expect(told.split("\n").slice(-4)).toEqual([
      `- "${FERRY}": ${RUNNING}.`,
      '- "Send the map" (a coding agent): begun 2 minutes ago, being handed over now.',
      '- Handed to a coding agent, and not known whether it is still being worked on: "Fix the clock" 3 minutes ago; something 4 minutes ago; 5 from before today.',
      "work>>>",
    ]);
  });

  test("small talk does not bring it, and what may ask for it does", async () => {
    const answers = [
      { choice: "no", confidence: 0.9 },
      { choice: "no", confidence: 0.6 },
      { choice: "yes", confidence: 0.6 },
      undefined,
    ];
    const questions: string[][] = [];
    const c = await call({
      openWork: () => [work()],
      classify: createDecisionsClassifier({
        apiKey: "fixture",
        fetch: (async (_url: string, init: RequestInit) => {
          const { questions: asked } = JSON.parse(String(init.body));
          // What the list says is a request of its own, and has no say here.
          if (asked[0].name === "listed") return Response.json({ answers: [] });
          questions.push(asked.map(({ name }: { name: string }) => name));
          const state = answers[questions.length - 1];
          return Response.json({
            answers: asked.map(({ name }: { name: string }) =>
              name === "intent"
                ? { choice: "none", confidence: 0.9 }
                : name === "asks_state"
                  ? state
                  : name === "asked"
                    ? { choice: "no", confidence: 0.9 }
                    : { choice: "nothing", confidence: 0.9 },
            ),
          });
        }) as unknown as typeof fetch,
      }),
    });
    // Nothing was asked for, so nothing is claimed about any work.
    expect(await c.asks("Lovely morning.", "talk")).toBe(
      `About her words “Lovely morning.”. ${answerHer} ${restStands}`,
    );
    for (const [index, words] of ["Hm, all good?", "And the ferry?", "Well?"].entries())
      expect(await c.asks(words, `state-${index}`)).toContain(FERRY);
    // Whether they may ask for it is in the one request that every turn makes.
    expect(questions).toEqual(answers.map(() => ["intent", "asked", "asks_state", "called_off"]));
  });

  test("nothing open is said as that, and what is not known as not known", async () => {
    const openWork = jest.fn((): OpenWork[] | undefined => []);
    const c = await call({ openWork });
    expect(await c.asks("Morning!", "none")).toContain(NOTHING);
    // Each time it is looked at for what a stop could mean, and then for what she is told.
    openWork.mockReturnValue(undefined);
    const unknown = await c.asks("Morning!", "unknown");
    openWork.mockImplementation(() => {
      throw new Error("The ledger is busy");
    });
    const failed = await c.asks("Morning!", "failed");
    for (const told of [unknown, failed]) {
      expect(told).toContain(UNKNOWN);
      expect(told).not.toContain(NOTHING);
    }
    expect(new Set(c.errors.map(String))).toEqual(new Set(["Error: The ledger is busy"]));
  });

  test("she reads it once for the same words, however many handoffs they had", async () => {
    const c = await call({ openWork: () => [work()] });
    expect(await c.asks("How is it going?", "first", "second")).toContain(FERRY);
    // Without the list, she is told that what runs is not meant.
    const again = `About her words “How is it going?”. ${notWork} ${restStands}`;
    expect(c.told("second")).toEqual([again]);
    c.handsOff("late");
    await Bun.sleep(3_000);
    expect(c.told("late")).toEqual([again]);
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

  test("a result of which she may have spoken is not called unheard", async () => {
    let verdict: "awaited" | "told" = "awaited";
    const judged = Promise.withResolvers<void>();
    const c = await call({
      openWork: () => [],
      judgeHeard: async ({ results }) => {
        await judged.promise;
        return { verdicts: results.map(() => verdict), mayBegin: false };
      },
    });
    await c.result({ request: "When does it leave?" });
    c.she("Nine, it leaves at nine.");
    await Bun.sleep(2_000);
    expect(await c.asks("So how is it going?", "first")).toContain(
      '"When does it leave?": you were given word on this 3 seconds ago, and you may have told her already',
    );
    // A judge has read what she said, and it was not that.
    judged.resolve();
    await Bun.sleep(3_000);
    expect(await c.asks("And now?", "second")).toContain("she has not heard it.");
    verdict = "told";
    await c.asks("Fine.", "third");
    expect(await c.asks("And now?", "fourth")).toContain(NOTHING);
  });

  test("of a result that they have heard in part, the rest is among it on one line", async () => {
    const c = await call({
      openWork: () => [],
      judgeHeard: async ({ results }) => ({
        verdicts: results.map(({ text }) => (text.includes("nine") ? "told" : "awaited")),
        mayBegin: false,
      }),
    });
    const summary = "The ferry leaves at nine.\n\nThe cabin costs €80.\n\nDogs may come along.";
    const given = {
      output: { status: "completed", summary },
      request: "Everything about the ferry",
    } as const;
    await c.result(given);
    c.she("It leaves at nine.");
    await c.asks("Right.", "first");
    const told = await c.asks("And now?", "second");
    expect(told).toContain(
      '- "About “Everything about the ferry”: The cabin costs €80.\\n\\nDogs may come along.": you were given word',
    );
    expect(told).not.toContain("nine");

    // Its request names it if its words draw on what cannot be named.
    const other = await call({ openWork: () => [] });
    await other.result({ ...given, sources: "unknown" });
    expect(await other.asks()).toContain('- "Everything about the ferry": you were given word');
  });

  test("a question she was given has one line, with whether they have heard it", async () => {
    const c = await call({
      openWork: () => [work({ state: "waits_for_answer", question: "Which day?" })],
    });
    const output = { status: "question", prompt: "Which day?", choices: [] } as const;
    await c.result({ output, isPending: () => true });
    await Bun.sleep(3_000);
    const told = await c.asks();
    expect(told.match(/Which day\?/gu)).toHaveLength(1);
    expect(told).toContain(
      'waiting for her answer to: "Which day?". As far as is known, she has not heard the question from you.',
    );
  });

  test("an early result does not pass for the question that the work waits on", async () => {
    const c = await call({
      openWork: () => [work({ state: "waits_for_answer", question: "Which day?" })],
    });
    const output = { status: "partial", summary: "The ferry leaves at nine." } as const;
    await c.result({ output, isPending: () => true });
    await Bun.sleep(3_000);
    const told = await c.asks();
    expect(told).toContain('waiting for her answer to: "Which day?"');
    expect(told).not.toContain("she has not heard the question");
    expect(told).toContain('- "The ferry leaves at nine.": you were given word');
  });

  test("what runs keeps its name, however many results they have not heard", async () => {
    const c = await call({
      openWork: () => [
        work({ what: "Sort the photos from the garden", state: "running" }),
        work({ what: "Call the framer", state: "waits_for_answer", question: "Which day?" }),
      ],
    });
    for (let shop = 0; shop < 14; shop += 1)
      await c.result({
        output: {
          status: "completed",
          summary: `Shop ${shop} ${"has no tulips today ".repeat(9)}.`,
        },
      });
    await Bun.sleep(3_000);
    const told = await c.asks();
    expect(told).toContain("Sort the photos from the garden");
    expect(told).toContain("Which day?");
    expect(told).toMatch(/Left out for lack of room: \d+ with word that she has not heard/u);
    expect(Buffer.byteLength(told)).toBeLessThanOrEqual(1_600);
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
    await c.result({ output, sources: "unknown", providerCallId: "third" });
    const told = await c.asks();
    expect(told).toContain('- "What is the code?": you were given word');
    expect(told.match(/- Something private: you were given word/gu)).toHaveLength(2);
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

  test("a result that she tells after Analysis Mode does not pass for unheard before that is judged", async () => {
    let isOut = false;
    const c = await call({
      openWork: () => [],
      judgeHeard: async ({ results }) => {
        if (isOut) await new Promise(() => {});
        return { verdicts: results.map(() => "awaited" as const), mayBegin: false };
      },
    });
    for (let turn = 0; turn < 5; turn += 1) c.she("Let me see.");
    await c.result();
    c.she("Something else first.");
    await c.asks("Right.", "first");
    expect(await c.asks("Right.", "before")).toContain("she has not heard it");
    isOut = true;
    await c.analyses();
    c.she("Your ferry leaves at nine.");
    expect(await c.asks("Right.", "after")).toContain("you may have told her already");
  });

  test("what does not fit is counted, and never passes for nothing", async () => {
    const c = await call({
      openWork: () => [
        ...Array.from({ length: 40 }, (_, at) =>
          work({
            what: `Job ${at} ${"x".repeat(300)}`,
            state: at === 39 ? "waits_for_approval" : at % 2 ? "held" : "running",
          }),
        ),
        work({ what: undefined, by: "coding_agent", state: "unconfirmed", fromBeforeToday: 7 }),
      ],
    });
    const told = await c.asks();
    expect(Buffer.byteLength(told)).toBeLessThanOrEqual(1_600);
    const listed = told.match(/^- "Job/gmu)!.length;
    expect(listed).toBeGreaterThan(5);
    // What waits for them is never the one left out.
    expect(told.match(/^- "Job \d+/mu)![0]).toBe('- "Job 39');
    const [, left] = told.match(/\(Left out for lack of room: (.+)\.\)/u)!;
    const count = (kind: string) => Number(left!.match(`(\\d+) ${kind}`)![1]);
    expect(count("running") + count("held for later")).toBe(40 - listed);
    expect(count("not known whether it is being worked on")).toBe(7);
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
    ["a locked phone", { isPhoneAuthLocked: () => true, channel: "phone_call" }, 0],
    [
      "somebody else on the phone",
      { isExternalPhoneSession: () => true, channel: "phone_call", activeTask: () => FERRY },
      0,
    ],
    // Looked at only for what a stop could mean, for what the judge is told, and for whether anything
    // is open, so that the note is not taken for it.
    ["a request that is only wished for", { classify: async () => "offer" as const }, 3],
  ] as const)("%s gets none of it", async (_name, options, looks) => {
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
    expect(looked).toBe(looks);
  });
});

describe("what may only ask how things stand", () => {
  const SORTED = "So is that all sorted now?";
  const { knownWork, handOverAgain, handOverRest } = openAiPrompts("en");
  const REMINDER = "Your reminder “Vet” is set for Thursday at nine.";
  const done = (): OpenWork =>
    work({ what: "Remind me of the vet", state: "done", saved: REMINDER, result: "All set." });
  const LISTED = { choice: "how_requests_stand", confidence: 0.6 };

  const DOOR = "Hold on, the door.";
  const BACK = "Here I am.";
  const YES = "Yes.";

  /** A call on which the judge hears work in what is no talk, and can be asked what the list says. */
  async function judged(
    listed: object | ((signal: AbortSignal) => Promise<never>),
    options: Partial<LiveGatewayOptions> = {},
    state: object = { choice: "yes", confidence: 0.9 },
  ) {
    const lists: string[] = [];
    let startedAt = 0;
    const classify = createDecisionsClassifier({
      apiKey: "fixture",
      fetch: (async (_url: string, init: RequestInit) => {
        const { questions, input } = JSON.parse(String(init.body));
        const names = questions.map(({ name }: { name: string }) => name);
        if (names.includes("listed")) {
          lists.push(JSON.parse(input.at(-1).content[0].text).list);
          if (typeof listed === "function") return await listed(init.signal!);
        }
        const answers: Record<string, object> = {
          intent: {
            choice: options.activeTask?.("session") ? "steer" : "delegate",
            confidence: 0.6,
          },
          asked: { choice: "yes", confidence: 0.9 },
          asks_state: state,
          listed,
        };
        return Response.json({
          answers: names.map(
            (name: string) => answers[name] ?? { choice: "nothing", confidence: 0.9 },
          ),
        });
      }) as unknown as typeof fetch,
    });
    const live = await call({
      openWork: () => [],
      finishedWork: () => [done()],
      classify: async (request) => {
        const { text } = request.dialogue.at(-1)!;
        if ([DOOR, BACK].includes(text)) return "none";
        if (text !== YES) return classify(request);
        return request.waitingTask ? "queue" : "delegate";
      },
      onFunctionCall: async (input) => {
        startedAt = Date.now();
        live.calls.push(input);
      },
      ...options,
    });
    return {
      ...live,
      lists,
      /** How long after the words it took until work started for them. */
      async startsAfter(words = SORTED) {
        const from = Date.now();
        await live.asks(words);
        return live.calls.length ? startedAt - from : undefined;
      },
    };
  }

  test("starts no work if the list answers it, and she reads the list, what was saved included", async () => {
    const c = await judged(LISTED);
    const told = await c.asks(SORTED);
    expect(c.calls).toEqual([]);
    expect(told).toStartWith(`About her words “${SORTED}”. ${knownWork}\n`);
    const line = `- "Remind me of the vet": done 2 minutes ago. As it is now: "${REMINDER}". What came of it: "All set.".`;
    expect(told).toContain(line);
    // The judge had the same.
    expect(c.lists).toEqual([expect.stringContaining(line)]);
    expect(c.silently()).toEqual([handOverAgain]);
  });

  test("the list also comes if she did not hand the words over, and then speaks of no handoff", async () => {
    const c = await judged(LISTED);
    c.they(SORTED);
    c.she("Let me think.");
    await Bun.sleep(10_000);
    expect(c.calls).toEqual([]);
    expect(c.silently()).toEqual([expect.stringContaining(knownWork)]);
    expect(c.silently()[0]).toContain(REMINDER);
  });

  test("handed over once more, it is work", async () => {
    const c = await judged(LISTED);
    await c.asks(SORTED, "first");
    c.takes();
    c.handsOff("second");
    await Bun.sleep(3_000);
    expect(c.calls).toMatchObject([{ name: "delegate_to_operator", instruction: SORTED }]);
  });

  test.each([
    ["", undefined, "delegate_to_operator"],
    [" while other work runs", FERRY, "steer_operator"],
  ] as const)(
    "so it is if she did not hand it over before and does once she has the list%s",
    async (_, runs, name) => {
      const c = await judged(LISTED, { activeTask: () => runs });
      c.they(SORTED);
      c.she("Let me think.");
      await Bun.sleep(10_000);
      expect(c.silently()).toEqual([expect.stringContaining(handOverRest)]);
      c.takes();
      c.handsOff("late");
      await Bun.sleep(3_000);
      expect(c.calls).toMatchObject([{ name, instruction: SORTED }]);
    },
  );

  /** She has offered to hold something, which the daemon forgets once they speak of something else. */
  const offering = async (options: Partial<LiveGatewayOptions> = {}) => {
    const passed: string[] = [];
    const c = await judged(LISTED, {
      waitingTask: () =>
        passed.length ? undefined : { state: "offered", instruction: FERRY, offerId: "offer" },
      offerPassed: (_, id) => void passed.push(id),
      openWork: () => (passed.length ? [] : [work({ state: "offered", at: undefined })]),
      ...options,
    });
    return { ...c, passed };
  };
  const OFFERED = `- "${FERRY}": not started, you offered to hold it for later and she has not said yes.`;

  test.each(["with", "without"])(
    "she still reads of an offer that these words end, %s a handoff, and a yes is a new request",
    async (how) => {
      const c = await offering();
      c.they(SORTED);
      if (how === "with") c.handsOff("first");
      else c.she("Let me think.");
      await Bun.sleep(10_000);
      expect(c.given().at(-1)).toContain(OFFERED);
      expect([c.passed, c.calls]).toEqual([["offer"], []]);

      c.takes();
      c.they(YES);
      c.handsOff("yes");
      await Bun.sleep(3_000);
      expect(c.calls).toMatchObject([{ name: "delegate_to_operator", instruction: YES }]);
    },
  );

  test.each([
    ["is still there after a quiet", "", true],
    ["is gone if something was started in that quiet", YES, false],
  ])("the offer that such words end %s", async (_, asks, isThere) => {
    let isOpen = false;
    const c = await judged(LISTED, {
      judgeQuiet: async (dialogue) => dialogue.at(-1)!.text !== BACK,
      waitingTask: () =>
        isOpen ? { state: "offered", instruction: FERRY, offerId: "offer" } : undefined,
      offerPassed: () => void (isOpen = false),
      openWork: () => [
        ...(isOpen ? [work({ state: "offered", at: undefined })] : []),
        ...c.calls.map(() => work()),
      ],
    });
    c.they(DOOR);
    await Bun.sleep(5_000);
    isOpen = true;
    c.they(SORTED);
    await Bun.sleep(10_000);
    if (asks) c.they(asks);
    await Bun.sleep(20_000);
    expect([isOpen, c.calls.length]).toEqual([false, asks ? 1 : 0]);
    expect(c.given().join()).not.toContain(knownWork);
    c.they(BACK);
    await Bun.sleep(5_000);
    const told = c.given().join("\n");
    expect(told).toContain(knownWork);
    expect(told.includes(OFFERED)).toBe(isThere);
  });

  test("what she promises on such words is not lost", async () => {
    const promises: unknown[] = [];
    const c = await offering({
      judgePromise: async (asked) => (promises.push(asked), true),
    });
    c.they("Did the vet reminder go in, and move it to six?");
    c.she("It's in for five, and I'll move it to six for you right now.");
    await Bun.sleep(20_000);
    expect(promises).toHaveLength(1);
    expect(c.calls).toMatchObject([{ name: "delegate_to_operator" }]);
  });

  test.each([
    ["it cannot be read whether they are back", false],
    ["they are back with that", true],
  ])("if %s, she has what was held for them before the list", async (_, isRead) => {
    let isGiven = false;
    const c = await judged(LISTED, {
      judgeQuiet: async (dialogue) => {
        if (dialogue.at(-1)!.text === DOOR) return true;
        // The judge of the turns has long answered then.
        await Bun.sleep(500);
        if (isRead) return false;
        throw new Error("Busy");
      },
      openWork: () => (isGiven ? [] : [work({ state: "ended" })]),
      onOwnerBack: async () => {
        await Bun.sleep(1_000);
        await c.result({ request: FERRY }, true);
        isGiven = true;
      },
    });
    c.they(DOOR);
    await Bun.sleep(5_000);
    expect(c.gateway.holdsResults("session")).toBe(true);

    const told = await c.asks(SORTED);
    expect(c.calls).toEqual([]);
    expect(told).toStartWith(`About her words “${SORTED}”. ${knownWork}\n`);
    expect(told).toContain(`- "${FERRY}": word on this is reaching you now`);
    const given = c.given();
    const result = given.findIndex((text) => text.includes("The ferry leaves at nine."));
    expect(result).toBeGreaterThanOrEqual(0);
    expect(result).toBeLessThan(given.indexOf(told));
  });

  /** They want quiet, and ask it into the room without her handing it over. */
  async function askedAside() {
    let state = done();
    const c = await judged(LISTED, {
      judgeQuiet: async (dialogue) => {
        await Bun.sleep(1_000);
        return dialogue.at(-1)!.text !== BACK;
      },
      finishedWork: () => [state],
    });
    c.they(DOOR);
    await Bun.sleep(5_000);
    c.they(SORTED);
    await Bun.sleep(10_000);
    expect(c.given()).toEqual([]);
    return { ...c, becomes: (now: OpenWork) => void (state = now) };
  }

  test("what she did not hand over waits for the end of a quiet, and is then as things stand", async () => {
    const c = await askedAside();
    c.becomes({ ...done(), saved: "Your reminder “Vet” is off." });
    c.they(BACK);
    await Bun.sleep(5_000);
    expect(c.silently()).toEqual([expect.stringContaining("Your reminder “Vet” is off.")]);
    expect(c.silently()[0]).toStartWith(`About her words “${SORTED}”.`);
    c.they(DOOR);
    await Bun.sleep(5_000);
    c.they(BACK);
    await Bun.sleep(5_000);
    expect(c.silently().filter((text) => text.includes(knownWork))).toHaveLength(1);
  });

  test.each([
    ["a Reset", (gateway: OpenAiLiveGateway) => gateway.forgetConversation("session")],
    ["Analysis Mode", (gateway: OpenAiLiveGateway) => gateway.setAnalysisMode("session", true)],
  ])("%s in that quiet takes it", async (_, happens) => {
    const c = await askedAside();
    c.they(BACK);
    // Their words are over, and it is being read what they say about the quiet.
    await Bun.sleep(2_000);
    expect(c.given()).toEqual([]);
    happens(c.gateway);
    await Bun.sleep(5_000);
    expect(c.given().join()).not.toContain(knownWork);
  });

  test.each(["with", "without"])(
    "a Reset while it is being read whether the quiet is over leaves nothing to say, %s a handoff",
    async (how) => {
      const c = await judged(LISTED, {
        judgeQuiet: async (dialogue) => {
          await Bun.sleep(5_000);
          return dialogue.at(-1)!.text === DOOR;
        },
      });
      c.they(DOOR);
      await Bun.sleep(10_000);
      c.they(SORTED);
      if (how === "with") c.handsOff("first");
      while (!c.lists.length) await Bun.sleep(100);
      expect(c.given()).toEqual([]);
      c.gateway.forgetConversation("session");
      await Bun.sleep(20_000);
      expect(c.given().join()).not.toContain(knownWork);
      expect(c.given().join()).not.toContain(REMINDER);
      expect(c.calls).toEqual([]);
    },
  );

  test("handed over in that quiet after all, she has it at once and not again after it", async () => {
    const c = await askedAside();
    c.handsOff("late");
    await Bun.sleep(5_000);
    expect(c.told("late")).toEqual([expect.stringContaining(REMINDER)]);
    c.they(BACK);
    await Bun.sleep(5_000);
    expect(c.silently().filter((text) => text.includes(knownWork))).toEqual([]);
  });

  test("with nothing open or over, no question is asked and work starts", async () => {
    const c = await judged(LISTED, { finishedWork: () => [] });
    await c.asks(SORTED);
    expect(c.lists).toEqual([]);
    expect(c.calls).toHaveLength(1);
  });

  test("what the list answers is not work either if the judge of the turns doubts that it asks for a state", async () => {
    const c = await judged(LISTED, {}, { choice: "no", confidence: 0.6 });
    expect(await c.asks(SORTED)).toContain(knownWork);
    expect(c.calls).toEqual([]);
  });

  test("words that surely ask for no state are work, whatever the list says", async () => {
    const c = await judged(LISTED, {}, { choice: "no", confidence: 0.9 });
    await c.asks("Move it to six.");
    expect(c.calls).toHaveLength(1);
  });

  test.each([
    ["it does not answer it", { choice: "something_else", confidence: 0.9 }],
    ["nobody is sure enough", { choice: "how_requests_stand", confidence: 0.2 }],
    [
      "that question fails",
      async () => {
        throw new Error("Busy");
      },
    ],
  ])("work starts at once if %s", async (_name, listed) => {
    const plain = await judged(LISTED, { finishedWork: () => [] });
    const c = await judged(listed);
    expect(await c.startsAfter()).toBe((await plain.startsAfter())!);
  });

  test("work starts a second later if nobody answers that question", async () => {
    const plain = await judged(LISTED, { finishedWork: () => [] });
    const c = await judged(
      (signal) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        ),
    );
    expect(await c.startsAfter()).toBe((await plain.startsAfter())! + 1_000);
  });

  test.each([
    [
      "a change of a saved rule does not wait for the list",
      { kept: ["Order oat milk."] },
      "delegate",
    ],
    ["on the computer the list is not asked", { desktopMode: "on" }, "unsure"],
  ] as const)("%s", async (_name, input, expected) => {
    const asked: string[] = [];
    const judge = createDecisionsClassifier({
      apiKey: "fixture",
      fetch: (async (_url: string, init: RequestInit) => {
        const names = JSON.parse(String(init.body)).questions.map(
          ({ name }: { name: string }) => name,
        );
        asked.push(...names);
        const answers: Record<string, string> = {
          intent: "delegate",
          asks_state: "yes",
          listed: "how_requests_stand",
        };
        if (names.includes("listed")) await Bun.sleep(500);
        return Response.json({
          answers: names.map((name: string) => ({
            choice: answers[name] ?? (name === "changes_kept" ? "yes" : "nothing"),
            confidence: 0.9,
          })),
        });
      }) as unknown as typeof fetch,
    });
    const from = Date.now();
    const verdict = await judge({
      ...input,
      dialogue: [{ role: "user", text: "Is that saved? Make it soy, please." }],
      onAsksNoState: () => {},
      standing: "The vet is booked.",
    });
    expect([verdict, Date.now() - from]).toEqual([expected, 0]);
    expect(asked.includes("listed")).toBe(!("desktopMode" in input));
  });

  test("what is over comes last and goes first, and what was saved is whole", async () => {
    const long = `${"Remember the blue folder. ".repeat(20)}End.`;
    const c = await judged(LISTED, {
      openWork: () => [work()],
      finishedWork: () => [{ ...done(), saved: long }],
    });
    const told = await c.asks(SORTED);
    expect(told.match(/^- "[^"]+"/gmu)).toEqual([`- "${FERRY}"`, '- "Remind me of the vet"']);
    expect(told).toContain(`As it is now: "${long}".`);

    const full = await judged(LISTED, {
      openWork: () => [work()],
      finishedWork: () => Array.from({ length: 40 }, () => ({ ...done(), saved: long })),
    });
    const rest = await full.asks(SORTED);
    expect(rest).toContain(FERRY);
    expect(rest).toMatch(/\(Left out for lack of room: \d+ done\.\)/u);
  });

  test("once the call is over, nobody is there to answer from the list, and work starts", async () => {
    const c = await judged(LISTED);
    c.they(SORTED);
    c.gateway.closeCall("session", { hungUp: true });
    await Bun.sleep(10_000);
    expect(c.lists).toEqual([]);
    expect(c.calls).toHaveLength(1);
  });

  test("the log of a verdict has only the length of the list", async () => {
    const verdicts: { input: { standing?: unknown }; isListed?: unknown }[] = [];
    const c = await judged(LISTED, {
      onDiagnostic: (event) => {
        if (event.type === "turn.verdict") verdicts.push(event as never);
      },
    });
    await c.asks(SORTED);
    expect(verdicts).toMatchObject([{ isListed: LISTED, input: { standing: c.lists[0]!.length } }]);
  });
});
