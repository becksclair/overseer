/**
 * Several things can be at work for the owner at once. A stop goes to the one that is meant, and if
 * the words leave that open nothing is stopped and she asks.
 */
import { describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { FakeSocket } from "./gateway-fixture.ts";
import {
  AcknowledgementFailed,
  type FunctionCall,
  HeldByWork,
  type LiveGatewayOptions,
  OpenAiLiveGateway,
  type OpenWork,
} from "./index.ts";
import { createDecisionsClassifier, settleStop } from "./intent.ts";
import { openAiPrompts } from "./prompts/index.ts";

ownClock();

const {
  stopUnclear,
  stopElsewhere,
  heldWords,
  notWork,
  acknowledged,
  functionOutput,
  busySound,
  delegateFailed,
} = openAiPrompts("en");

const FERNS: OpenWork = {
  what: "Look up how to water the ferns",
  state: "running",
  job: { id: "ferns", request: "Look up how to water the ferns", isCalls: true },
  sources: [],
};
const CALLS_OWN: OpenWork = {
  what: "Check the weather",
  state: "running",
  job: { id: "weather", request: "Check the weather", isCalls: true },
  sources: [],
};
const CAT: OpenWork = {
  what: "Find a sitter for the cat",
  state: "running",
  job: { id: "cat", request: "Find a sitter for the cat" },
  sources: [],
};
const HELPER: OpenWork = {
  what: "Boat",
  by: "helper",
  state: "running",
  job: { id: "agent-1", request: "Boat", by: "helper" },
  sources: [],
};

const FERRY: OpenWork = {
  what: "Find the ferry",
  state: "running",
  askedOn: { kind: "desktop" },
  job: { id: "ferry", request: "Find the ferry", askedOn: { kind: "desktop" } },
  sources: [],
};
const FAR: OpenWork = { ...FERRY, job: { ...FERRY.job!, isOutOfReach: true } };

/** `or` is as likely as the choice. */
type Verdict = [choice: string, confidence?: number, or?: string];
type Verdicts = {
  intent: Verdict;
  reply?: Verdict;
  what_remains?: Verdict;
  dropped?: Verdict;
  /** A job, "all", "unclear" for a stop of nobody knows what, or "nothing". */
  stops?: Verdict;
  /** How likely the words are to stop anything, if not for certain. */
  chance?: number;
  asks_more?: Verdict;
  called_off?: Verdict;
  changes_kept?: Verdict;
  puts_right?: Verdict;
  needs_screen?: Verdict;
  lasting_wish?: Verdict;
  about_talk?: Verdict;
  /** It is not there before this. */
  after?: Promise<unknown>;
  /** What is made of a second try by a judge who knows what was handed over since the stop. */
  since?: Verdict;
  /** What the judge of the jobs makes of it once told what is saved, if not the same. */
  told?: Pick<Verdicts, "stops" | "chance" | "asks_more">;
};
/** What the judge of the jobs makes of it. */
const aboutJobs = ({ stops = ["nothing"], chance = 0.9 }: Verdicts) => ({
  stops: {
    choice: "job",
    confidence: 0.9,
    probabilities: [
      {
        value: stops[0] === "nothing" ? "nothing" : stops[0] === "unclear" ? "unsaid" : "job",
        probability: chance,
      },
    ],
  },
  which_job: {
    choice: stops[0] === "unclear" || stops[0] === "nothing" ? "open" : stops[0],
    confidence: stops[1] ?? 0.9,
    probabilities: [],
  },
});

/** Said to the judge of the jobs only for a turn that changes what is saved. */
const TOLD = "none of the jobs: [";
/** Said to the judge of a second try if there is any. */
const SINCE_STOP = "Work handed over since that stop";

async function call(
  open: OpenWork[],
  {
    onFunctionCall,
    language,
    ...options
  }: Partial<LiveGatewayOptions> & { language?: "en" | "es-ES" } = {},
) {
  const calls: FunctionCall[] = [];
  const dropped: string[] = [];
  const sent: Record<string, unknown>[] = [];
  const asked: { names: string[]; input: string; stops: string[]; scope?: string }[] = [];
  let latest: Verdicts = { intent: ["none"] };
  /** Several can be judged at once as the call ends. */
  const byWords = new Map<string, Verdicts>();
  let isDownForJobs: boolean | "once told" = false;
  let isDownFor: string | undefined;
  let whileJudged: (() => void) | undefined;
  const socket = new FakeSocket();
  let atMs = 0;
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    fetch: async () =>
      Response.json({ session: { id: "provider" }, transport: { sdp: "v=0\r\n" } }),
    socketFactory: async () => {
      socket.send = (raw) => void sent.push(JSON.parse(raw));
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
    classify: createDecisionsClassifier({
      apiKey: "fixture",
      fetch: (async (_url: string, init: RequestInit) => {
        const { questions, input } = JSON.parse(String(init.body)) as {
          questions: { name: string; instructions: string; choices: { value: string }[] }[];
          input: { role: string; content: string | { text: string }[] }[];
        };
        const words = input.findLast(({ role }) => role === "user")?.content[0];
        const heard = (typeof words === "object" && byWords.get(words.text.trim())) || latest;
        const isTold = JSON.stringify(input).includes(TOLD);
        const knowsWork = JSON.stringify(input).includes(SINCE_STOP);
        const verdicts = {
          ...heard,
          ...(isTold && heard.told),
          ...(knowsWork && heard.since && { reply: heard.since }),
        };
        asked.push({
          names: questions.map(({ name }) => name),
          input: JSON.stringify(input),
          scope: questions.find(({ name }) => name === "what_remains")?.instructions,
          stops:
            questions.find(({ name }) => name === "which_job")?.choices.map(({ value }) => value) ??
            [],
        });
        if (questions.some(({ name }) => name === "stops")) whileJudged?.();
        await verdicts.after;
        if (questions.some(({ name }) => name === isDownFor))
          return new Response(null, { status: 503 });
        if (
          (isDownForJobs === true || (isDownForJobs && isTold)) &&
          questions.some(({ name }) => name === "stops")
        )
          return new Response(null, { status: 503 });
        return Response.json({
          answers: questions.map(({ name }) => {
            const [choice, confidence = 0.9, or] = verdicts[name as "intent"] ?? ["nothing"];
            return (
              { ...aboutJobs(verdicts) }[name as "stops"] ?? {
                choice,
                confidence,
                probabilities: [choice, or ?? []]
                  .flat()
                  .map((value) => ({ value, probability: confidence })),
              }
            );
          }),
        });
      }) as unknown as typeof fetch,
    }),
    activeTask: () => open.find(({ job }) => job?.isCalls)?.job!.request,
    openWork: () => open,
    onFunctionCall: async (input) => {
      calls.push(input);
      await onFunctionCall?.(input);
    },
    onRequestDropped: ({ text }) => void dropped.push(text),
    workingNudges: "off",
    ...options,
  });
  await gateway.createCall({
    voiceSessionId: "session",
    sdp: "v=0\r\n",
    persona: {
      effectiveLiveInstructions: "Be Kate.",
      assistantName: "Kate",
      voice: "marin",
      language,
    },
  });
  const push = (type: string, data: object) =>
    socket.emit({ type, event_id: crypto.randomUUID(), ...data });
  const speaks = (who: "input" | "output", delta: string) =>
    push(`session.${who}_transcript.delta`, {
      delta,
      start_ms: (atMs += 5_000),
      end_ms: atMs + 500,
    });
  const say = (text: string, next: Verdicts) => {
    latest = next;
    byWords.set(text, next);
    speaks("input", text);
  };
  return {
    calls,
    dropped,
    asked,
    askedOfJobs: () => asked.filter(({ names }) => names.includes("stops")),
    gateway,
    failsOnJobs: (when: typeof isDownForJobs = true) => void (isDownForJobs = when),
    failsOnAsked: (question: string) => void (isDownFor = question),
    /** Runs while the judge of the jobs still has the words. */
    whileJudged: (run: () => void) => void (whileJudged = run),
    sheSays: (text: string) => speaks("output", text),
    say,
    async handsOver(id: string) {
      push("session.delegation.created", {
        delegation: { id, type: "delegation", target: "client" },
      });
      await Bun.sleep(4_000);
    },
    /** Says it, and she may hand it over. Returns once it has been dealt with. */
    async hears(text: string, next: Verdicts, handoff?: string) {
      say(text, next);
      if (handoff)
        push("session.delegation.created", {
          delegation: { id: handoff, type: "delegation", target: "client" },
        });
      await Bun.sleep(4_000);
    },
    stopped: () =>
      calls.flatMap(({ name, taskId }) => (name === "cancel_operator_task" ? [taskId] : [])),
    /** What she was given, on its own or for a handoff. */
    given: (id?: string) =>
      sent.flatMap(({ type, delegation_id, content }) =>
        type === "session.commentary.append" && (delegation_id ?? undefined) === id
          ? [String(content)]
          : [],
      ),
  };
}

const STOP = "Stop that one, please.";

// Recorded: she was told that "that request" could not be started, took it for the message that was
// on its way, and said that this had failed.
test.each([
  [
    "en",
    "I've put the pen down, and I'm tapping send now.",
    "About her words “I've put the pen down, and I'm tapping send now.”. This was taken for a new request, and nothing was started for it, because other work was still going on. It is not kept and will not be tried later.\n",
  ],
  [
    "es-ES",
    "He soltado el boli y le doy a enviar.",
    "Sobre sus palabras «He soltado el boli y le doy a enviar.». Esto se ha tomado por una petición nueva y no se ha iniciado nada para ello, porque aún había otro trabajo en marcha. No queda guardado ni se intentará más tarde.\n",
  ],
] as const)(
  "words that nothing was started for are named, beside the message that is on its way (%s)",
  async (language, words, note) => {
    const c = await call([FERRY], {
      language,
      onFunctionCall: () => Promise.reject(new HeldByWork("Operator is already handling a task")),
    });
    await c.hears(words, { intent: ["delegate", 0.56] }, "item");
    expect(c.calls).toMatchObject([{ name: "delegate_to_operator", instruction: words }]);
    const [given, ...more] = c.given("item");
    expect(more).toEqual([]);
    expect(given).toStartWith(note);
    const { states } = openAiPrompts(language).openWork;
    const running = states({ since: "", when: "", question: "" }).running;
    expect(given).toMatch(new RegExp(`- "${FERRY.what}".*${running}`, "u"));
  },
);

describe("several requests in one job", () => {
  const request = "Check the ferry times, set a reminder and find a hotel";
  const combined = { ...FERNS, what: request, job: { ...FERNS.job!, request } };
  const partial = {
    intent: ["cancel"],
    stops: ["job_1"],
    what_remains: ["part"],
    dropped: ["some"],
  } satisfies Verdicts;

  test.each([
    "Skip the ferry.",
    "Olvida lo del aviso.",
    "I'll find a hotel myself.",
    "Deja el hotel y el barco.",
  ])("passes on a withdrawal in the owner's words: %s", async (words) => {
    const c = await call([combined]);
    await c.hears(words, partial);
    expect(c.askedOfJobs()[0]?.names).toContain("what_remains");
    expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: words }]);
  });

  test.each([
    [FERNS, "Forget the ferns."],
    [combined, "Para todo."],
  ] as const)("a whole stop still interrupts immediately: %s", async (job, words) => {
    const c = await call([job]);
    await c.hears(words, { intent: ["cancel"], stops: ["job_1"] });
    expect(c.calls).toMatchObject([{ name: "cancel_operator_task" }]);
  });

  test("naming every request stops the job even when each withdrawal sounds partial", async () => {
    const c = await call([combined, HELPER]);
    await c.hears("Drop the ferry, hotel and reminder.", { ...partial, dropped: ["all"] });
    expect(c.calls).toMatchObject([{ name: "cancel_operator_task", taskId: combined.job.id }]);
  });

  test("a partial verdict cannot change which jobs stop", async () => {
    const c = await call([combined, CAT, HELPER]);
    await c.hears("Stop the hotel and cat searches.", { ...partial, stops: ["open"] }, "which");
    expect(c.calls).toEqual([]);
    expect(c.given("which")[0]).toContain(stopUnclear);
    await c.hears("Stop everything.", { ...partial, stops: ["all"] }, "all");
    expect(c.stopped()).toEqual(["ferns", "cat", "agent-1"]);
  });

  test("dropping the last request stops the job, including beside a helper", async () => {
    const first = "Email the hosts and find me a hotel.";
    const drop = "Leave the hotel.";
    let active = first;
    const c = await call([{ ...combined, job: { ...combined.job, request: first } }, HELPER], {
      activeTask: () => active,
    });
    await c.hears(drop, partial);
    active += "\n" + drop;
    await c.hears("Don't send the email either.", { ...partial, what_remains: ["whole"] });
    expect(c.calls.map(({ name }) => name)).toEqual(["steer_operator", "cancel_operator_task"]);
    expect(c.stopped()).toEqual(["ferns"]);
  });

  test.each(["Forget the boat, I've got a ride.", "Lo del barco déjalo, que me llevan."])(
    "the remaining helper is named beside a withdrawal amid chat: %s",
    async (words) => {
      const c = await call([HELPER]);
      c.sheSays("Ha!");
      await c.hears(words, { intent: ["none"], stops: ["job_1"] }, "withdraw");
      const { input, stops } = c.askedOfJobs().at(-1)!;
      expect(input.lastIndexOf("Boat")).toBeGreaterThan(input.indexOf("Ha!"));
      expect(stops).toEqual(["job_1", "open"]);
      expect(c.calls).toMatchObject([{ name: "cancel_operator_task", taskId: "agent-1" }]);
    },
  );

  test.each(["pending", "saved"])(
    "a withdrawal with a %s edit leaves the result with the original job",
    async (state) => {
      const open: OpenWork[] = [];
      const edit = "Move the reminder to 15:30.";
      const c = await call(open, {
        activeTask: () => (open.length ? [request, edit].join("\n") : undefined),
        kept: () => [state === "saved" ? "Reminder: boarding, 15:30" : "Reminder: boarding, 15:00"],
      });
      await c.hears(request, { intent: ["delegate"] }, "first");
      open.push(combined, CAT);
      const report = (status: string, summary: string) =>
        c.gateway.sendFunctionOutput({
          voiceSessionId: "session",
          providerSessionId: "provider",
          providerCallId: "first",
          request,
          output: { status, summary },
          sources: [],
        });
      if (state === "saved") await report("partial", "Saved for 15:30.");
      await c.hears("Leave the ferry out.", partial, "change");
      expect(c.calls.map(({ name }) => name)).toEqual(["delegate_to_operator", "steer_operator"]);
      expect(c.askedOfJobs().at(-1)?.scope).toContain(edit);
      await report("completed", "Hotel found. The reminder stands at 15:30.");
      expect(c.given("first").join()).toContain("Hotel found.");
    },
  );

  // Replays of the two failed handoffs, with invented details. The first job was interrupted
  // before the edit landed. Her reply can still be in progress when she hands it over again.
  test.each([
    [
      "en",
      "Find the tide table and remind me at two to clean the boat.",
      "Make that two thirty.",
      "Leave the tides.",
      "Fine.",
      "I'm fixing that time.",
    ],
    [
      "es-ES",
      "Busca la tabla de mareas y avísame a las dos de que limpie el barco.",
      "Mejor a las dos y media.",
      "Deja lo de las mareas.",
      "Ah.",
      "Cambio la hora ahora.",
    ],
  ] as const)(
    "a handoff for an unfinished edit in %s",
    async (language, ask, change, stop, aside, reply) => {
      const open: OpenWork[] = [];
      const c = await call(open, {
        language,
        kept: () => ["Reminder: boat, 14:00"],
        onFunctionCall: async ({ providerCallId }) => {
          if (providerCallId === "again") throw new Error("Worker unavailable");
          if (providerCallId === "once-more") throw new AcknowledgementFailed("queued");
        },
      });
      await c.hears(ask, { intent: ["delegate"] }, "first");
      open.push({ ...combined, job: { ...combined.job, request: ask } });
      await c.hears(change, { intent: ["steer"] }, "edit");
      await c.hears(stop, { intent: ["cancel"], stops: ["job_1"] });
      open.pop();
      await c.gateway.sendFunctionOutput({
        voiceSessionId: "session",
        providerSessionId: "provider",
        providerCallId: "first",
        request: [ask, change].join("\n"),
        output: { status: "cancelled" },
        sources: [],
      });
      c.say(aside, { intent: ["none"], reply: ["retry"] });
      c.sheSays(reply);
      await c.handsOver("again");
      const judged = c.asked.findLast(({ names }) => names.includes("reply"))!;
      for (const words of [ask, change, stop, reply, "14:00"])
        expect(judged.input).toContain(words);
      expect(c.calls.at(-1)).toMatchObject({
        name: "delegate_to_operator",
        providerCallId: "again",
      });
      expect(c.calls.at(-1)?.instruction).toContain(change);
      expect(c.calls.at(-1)?.instruction).toContain(stop);
      expect(c.calls.at(-1)?.promised).toMatchObject([{ reply }]);
      expect(c.given("again").join()).toContain(openAiPrompts(language).delegateFailed(false));
      await c.hears("Mm.", { intent: ["none"] }, "talk");
      expect(c.calls.at(-1)?.providerCallId).toBe("again");
      c.say(aside, { intent: ["none"], reply: ["retry"] });
      c.sheSays(reply);
      await c.handsOver("once-more");
      expect(c.calls.at(-1)?.providerCallId).toBe("once-more");
      expect(c.calls.at(-1)?.instruction).toContain(change);

      // The retry was saved. Losing its receipt must not invite a second retry.
      await c.hears("Hmm.", { intent: ["none"], reply: ["retry"] }, "stray");
      expect(c.calls.at(-1)?.providerCallId).toBe("once-more");
    },
  );

  describe("a handoff after a stop, and the verdict on it is slow:", () => {
    const wanted = { intent: ["none"], reply: ["retry"] } satisfies Verdicts;
    const withdrawn = { intent: ["none"], reply: ["other"] } satisfies Verdicts;

    /** She hands it over again as "again". The verdict on that comes with `isRead`. */
    const handedOver = async (
      options: Partial<LiveGatewayOptions> = {},
      verdict: Verdicts = wanted,
    ) => {
      const open: OpenWork[] = [];
      const c = await call(open, options);
      await c.hears(request, { intent: ["delegate"] }, "first");
      open.push(combined);
      await c.hears("Wait, the cat.", { intent: ["cancel"], stops: ["job_1"] });
      open.pop();
      await c.gateway.sendFunctionOutput({
        voiceSessionId: "session",
        providerSessionId: "provider",
        providerCallId: "first",
        request,
        output: { status: "cancelled" },
        sources: [],
      });
      const { promise: after, resolve: isRead } = Promise.withResolvers<void>();
      c.say("She's off the table.", { ...verdict, after });
      c.sheSays("Good. Ferry times, then.");
      await c.handsOver("again");
      const before = c.calls.length;
      return { ...c, open, after, isRead, started: () => c.calls.slice(before) };
    };
    const lastRead = ({ asked }: Awaited<ReturnType<typeof handedOver>>) =>
      asked.findLast(({ names }) => names.includes("reply"))!.input;

    test("nothing starts if they called it off meanwhile", async () => {
      const c = await handedOver();
      const words = "Actually don't bother, I've found it.";
      await c.hears(words, withdrawn);
      c.isRead();
      await Bun.sleep(4_000);
      expect(c.started()).toEqual([]);
      expect(lastRead(c)).toContain(words);
      expect(c.given("again")).toHaveLength(1);
    });

    test("it starts once if they went on about something else", async () => {
      const c = await handedOver();
      await c.hears("Look at her, all proud.", wanted);
      c.isRead();
      await Bun.sleep(4_000);
      expect(c.started()).toMatchObject([
        { name: "delegate_to_operator", providerCallId: "again" },
      ]);
      expect(c.started()[0]!.instruction).toContain(request);
    });

    test.each([
      ["runs", true],
      ["is over already", false],
    ])("a second handoff that was read faster is the only one, if its work %s", async (_, isOn) => {
      const c = await handedOver({
        onFunctionCall: async ({ providerCallId }) => {
          if (isOn && providerCallId === "second") c.open.push(combined);
        },
      });
      c.say("So, where were we?", wanted);
      await c.handsOver("second");
      expect(c.started()).toMatchObject([
        { name: "delegate_to_operator", providerCallId: "second" },
      ]);
      c.isRead();
      await Bun.sleep(4_000);
      expect(c.started()).toHaveLength(1);
      await c.gateway.sendFunctionOutput({
        voiceSessionId: "session",
        providerSessionId: "provider",
        providerCallId: "second",
        request,
        output: { status: "completed", summary: "The ferry leaves at nine." },
        sources: [],
      });
      // Nothing of hers stays open.
      expect(c.given("again")).toHaveLength(1);
      expect(c.given("second").join()).toContain("The ferry leaves at nine.");
    });

    test.each([
      ["still runs", "steer_operator"],
      ["is over already", "delegate_to_operator"],
    ] as const)("it starts beside what else they ask for, if that %s", async (state, name) => {
      const c = await handedOver({
        onFunctionCall: async ({ providerCallId }) => {
          if (state === "still runs" && providerCallId === "weather") c.open.push(CALLS_OWN);
        },
      });
      const words = "Also check the weather.";
      await c.hears(words, { intent: ["delegate"], reply: ["retry"] }, "weather");
      c.isRead();
      await Bun.sleep(4_000);
      expect(c.started()).toMatchObject([
        { name: "delegate_to_operator", providerCallId: "weather", instruction: words },
        { name, providerCallId: "again" },
      ]);
      expect(c.started()[1]!.instruction).toContain(request);
    });

    test.each([
      ["takes it", 1],
      ["does not get it", 2],
    ])("two handoffs add it once to other work, if that %s", async (state, times) => {
      const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
      const c = await handedOver({
        onFunctionCall: async ({ name }) => {
          if (name !== "steer_operator") return;
          const isFirst = c.started().length === 1;
          await answered;
          if (isFirst && state === "does not get it") throw new Error("Worker unavailable");
        },
      });
      c.say("So, where were we?", { ...wanted, after: c.after });
      await c.handsOver("second");
      c.open.push(CALLS_OWN);
      c.isRead();
      await Bun.sleep(4_000);
      expect(c.started()).toMatchObject([{ name: "steer_operator" }]);
      answer();
      await Bun.sleep(4_000);
      expect(c.started().map(({ name }) => name)).toEqual(Array(times).fill("steer_operator"));
      for (const { instruction } of c.started()) expect(instruction).toContain(request);
      expect(new Set(c.started().map((started) => started.providerCallId)).size).toBe(times);
    });

    test.each([
      ["runs", "running", wanted],
      ["is over already", "completed", wanted],
      ["runs", "running", withdrawn],
      ["is over already", "completed", withdrawn],
    ])("what they ask for again by themselves starts once, if it %s", async (_, state, verdict) => {
      const c = await handedOver(
        {
          onFunctionCall: async ({ providerCallId }) => {
            if (providerCallId === "asked") c.open.push(combined);
          },
        },
        verdict,
      );
      await c.hears(request, { intent: ["delegate"], reply: ["retry"], since: ["other"] }, "asked");
      if (state === "completed") {
        c.open.pop();
        await c.gateway.sendFunctionOutput({
          voiceSessionId: "session",
          providerSessionId: "provider",
          providerCallId: "asked",
          request,
          output: { status: "completed", summary: "The ferry leaves at nine." },
          sources: [],
        });
      }
      c.isRead();
      await Bun.sleep(4_000);
      expect(c.started()).toMatchObject([
        { name: "delegate_to_operator", providerCallId: "asked", instruction: request },
      ]);
      // The judge goes by what became of it.
      const [told] = JSON.parse(lastRead(c)) as { content: string }[];
      const handed = JSON.stringify([{ request, state }]);
      expect(told!.content).toContain(`${SINCE_STOP}, and what became of it: ${handed}`);
      expect(c.given("again")).toHaveLength(1);
    });

    test("another handoff adds it if the first was refused", async () => {
      const c = await handedOver({
        onFunctionCall: async ({ name, providerCallId }) => {
          if (name !== "steer_operator" || c.started().length > 1) return;
          // As the app tells it: by a receipt, and nothing is thrown.
          await c.gateway.sendFunctionOutput({
            voiceSessionId: "session",
            providerSessionId: "provider",
            providerCallId,
            output: { status: "steer_refused" },
            sources: [],
          });
        },
      });
      c.say("So, where were we?", { ...wanted, after: c.after });
      await c.handsOver("second");
      c.open.push(CALLS_OWN);
      c.isRead();
      await Bun.sleep(4_000);
      expect(c.started().map(({ name }) => name)).toEqual(["steer_operator", "steer_operator"]);
      expect(lastRead(c)).toContain("refused");
      for (const { instruction } of c.started()) expect(instruction).toContain(request);
    });

    test.each([
      ["called it off", wanted],
      ["went on about something else", withdrawn],
    ])("it starts if they %s and then want it after all", async (_, verdict) => {
      const c = await handedOver({}, verdict);
      const { promise: after, resolve: isReadToo } = Promise.withResolvers<void>();
      await c.hears("Actually don't bother.", { ...withdrawn, after });
      c.isRead();
      await Bun.sleep(4_000);
      expect(c.started()).toEqual([]);
      const words = "No, do look it up.";
      await c.hears(words, wanted);
      isReadToo();
      await Bun.sleep(4_000);
      expect(c.started()).toMatchObject([
        { name: "delegate_to_operator", providerCallId: "again" },
      ]);
      expect(lastRead(c)).toContain(words);
    });
  });
});

describe("with two at work, a stop", () => {
  test.each([
    ["the call's own", "job_1", ["ferns"]],
    ["the other", "job_2", ["cat"]],
    ["both", "all", ["ferns", "cat"]],
  ] as const)("goes to %s", async (_, choice, ids) => {
    const c = await call([FERNS, CAT]);
    await c.hears(STOP, { intent: ["cancel"], stops: [choice] }, "item");
    expect(c.stopped().toSorted()).toEqual([...ids].toSorted());
    expect(c.calls).toHaveLength(ids.length);
    // She hears of it once for what she handed over.
    expect(c.calls.filter(({ providerCallId }) => providerCallId === "item")).toHaveLength(1);
    expect(c.askedOfJobs()[0]!.stops).toEqual(["job_1", "job_2", "all", "open"]);
  });

  test.each([
    ["she hands it over", "item"],
    ["she does not", undefined],
  ])("that does not tell which stops nothing, and she is to ask, if %s", async (_, handoff) => {
    const c = await call([FERNS, CAT]);
    await c.hears("Stop it.", { intent: ["cancel"], stops: ["unclear"] }, handoff);
    expect(c.calls).toEqual([]);
    const [note, ...more] = c.given(handoff);
    expect(more).toEqual([]);
    expect(note).toStartWith(`${heldWords("Stop it.")} ${stopUnclear}\n`);
    for (const { what } of [FERNS, CAT]) expect(note).toContain(what!);
  });

  test("on a mere guess stops nothing either", async () => {
    const c = await call([FERNS, CAT]);
    await c.hears("Stop it.", { intent: ["cancel"], stops: ["job_1", 0.45] }, "item");
    expect(c.calls).toEqual([]);
    expect(c.given("item")[0]).toContain(stopUnclear);
  });

  test("is settled by the answer to her question, though that is only a name", async () => {
    const c = await call([FERNS, CAT]);
    await c.hears("Stop it.", { intent: ["cancel"], stops: ["unclear"] });
    c.sheSays("Which one, the ferns or the cat?");
    await c.hears("The cat.", { intent: ["none"], stops: ["job_2"] });
    expect(c.stopped()).toEqual(["cat"]);
    // The judge reads both what was to stop and her question.
    const { input } = c.askedOfJobs().at(-1)!;
    expect(input).toContain("Stop it.");
    expect(input).toContain("the ferns or the cat?");
    // From then on a name is only a name.
    await c.hears("The cat is so sweet.", { intent: ["none"], stops: ["job_2"], chance: 0.1 });
    expect(c.stopped()).toEqual(["cat"]);
    expect(c.askedOfJobs().at(-1)!.input).not.toContain("nothing was stopped");
  });

  test("of something else leaves both at work", async () => {
    const c = await call([FERNS, CAT]);
    await c.hears("Cancel the dentist.", { intent: ["cancel"], stops: ["nothing"] }, "item");
    expect(c.calls).toEqual([]);
    expect(c.given("item")[0]).toContain(notWork);
  });
});

describe("which job is meant counts for more than what the words are taken for", () => {
  test.each(["steer", "none", "unsure", "status"])(
    "one that is named with certainty stops, though they are taken for %p",
    async (intent) => {
      const c = await call([FERNS, CAT]);
      await c.hears("Not the sitter after all.", { intent: [intent], stops: ["job_2"] }, "item");
      expect(c.stopped()).toEqual(["cat"]);
      expect(c.calls).toHaveLength(1);
    },
  );

  test.each(["job_2", "unclear"])(
    "words that may well stop nothing are an addition, with %p",
    async (which) => {
      const c = await call([FERNS, CAT]);
      const words = "Not so much on that.";
      await c.hears(words, { intent: ["steer"], stops: [which], chance: 0.55 }, "item");
      expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: words }]);
    },
  );

  test("a stop that says nothing of what is asked about, though it is taken for talk", async () => {
    const c = await call([CAT]);
    await c.hears("Stop it.", { intent: ["none"], stops: ["unclear"], chance: 0.55 }, "item");
    expect(c.calls).toEqual([]);
    expect(c.given("item")[0]).toContain(stopUnclear);
    // Also with only one that it can be, the judge may leave it open.
    expect(c.askedOfJobs()[0]!.stops).toEqual(["job_1", "open"]);
  });

  test("her goodbye stays one", async () => {
    const c = await call([FERNS, CAT]);
    await c.hears("Bye, forget the cat.", { intent: ["hangup"], stops: ["job_2"] }, "item");
    expect(c.stopped()).toEqual([]);
    expect(c.calls).toMatchObject([{ name: "end_voice_call" }]);
  });

  test("a bare no to her offer is for the offer", async () => {
    const c = await call([CAT], {
      waitingTask: () => ({ state: "offered", instruction: "Call the vet", offerId: "offer" }),
    });
    await c.hears("Forget it.", { intent: ["cancel"], stops: ["unclear"] }, "item");
    expect(c.calls).toMatchObject([{ name: "cancel_operator_task", offerId: "offer" }]);
    expect(c.askedOfJobs()[0]!.input).toContain("Call the vet");
  });

  test("if that cannot be judged, a stop is asked about and all else goes on as it was", async () => {
    const c = await call([FERNS, CAT]);
    c.failsOnJobs();
    await c.hears(STOP, { intent: ["cancel"], stops: ["job_2"] }, "first");
    expect(c.calls).toEqual([]);
    expect(c.given("first")[0]).toContain(stopUnclear);
    await c.hears("And the cactus.", { intent: ["steer"], stops: ["job_2"] }, "second");
    expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: "And the cactus." }]);
  });

  test("what the call shows of the Mac is not put before that judge, and her name is", async () => {
    const c = await call([FERNS, CAT], {
      desktopMode: () => "on",
      snapshotConnectionEpoch: () => 1,
    });
    await c.hears("Thanks.", { intent: ["none"] });
    const { input, names } = c.askedOfJobs()[0]!;
    expect(names).toEqual(["stops", "which_job", "asks_more", "what_remains", "dropped"]);
    expect(input).not.toContain("Mac");
    expect(input).toContain("Kate");
  });
});

describe("words that stop something and ask for something else", () => {
  const more = { asks_more: ["yes"] } satisfies Partial<Verdicts>;

  test.each([
    ["she hands it over", "item"],
    ["she does not", undefined],
  ])("stop the other job, and go on to the work of the call, if %s", async (_, handoff) => {
    const c = await call([FERNS, CAT]);
    const words = "Drop the sitter and find me a vet.";
    await c.hears(words, { intent: ["cancel"], stops: ["job_2"], ...more }, handoff);
    expect(c.stopped()).toEqual(["cat"]);
    const [other, ...rest] = c.calls.filter(({ name }) => name !== "cancel_operator_task");
    expect(rest).toEqual([]);
    expect(other).toMatchObject({ name: "steer_operator", instruction: words });
    // What she handed over is answered by the work that goes on.
    if (handoff) expect(other!.providerCallId).toBe(handoff);
  });

  test("leave it to the work of the call to drop its own", async () => {
    const c = await call([FERNS, CAT]);
    const words = "Forget the ferns, look up the cactus instead.";
    await c.hears(words, { intent: ["cancel"], stops: ["job_1"], ...more }, "item");
    expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: words }]);
    expect(c.calls).toHaveLength(1);
  });

  test.each([
    ["she hands it over", "item"],
    ["she does not", undefined],
  ])("begin new work where the call has none, if %s", async (_, handoff) => {
    const c = await call([CAT]);
    const words = "Drop the sitter and find me a vet.";
    await c.hears(words, { intent: ["cancel"], stops: ["job_1"], ...more }, handoff);
    // Without a handoff it is first waited for.
    await Bun.sleep(4_000);
    expect(c.stopped()).toEqual(["cat"]);
    expect(c.calls.at(-1)).toMatchObject({ name: "delegate_to_operator", instruction: words });
  });

  test("do both as well if said as they hang up", async () => {
    const c = await call([CAT]);
    const words = "Drop the sitter and find me a vet.";
    c.say(words, { intent: ["cancel"], stops: ["job_1"], ...more });
    c.gateway.closeCall("session", { hungUp: true });
    await Bun.sleep(4_000);
    expect(c.stopped()).toEqual(["cat"]);
    expect(c.calls.at(-1)).toMatchObject({ name: "delegate_to_operator", instruction: words });
  });

  test("she says of one that is not in reach that it goes on, and the rest is done", async () => {
    const c = await call([FERNS, FAR]);
    const words = "Forget the ferry and look up trains.";
    await c.hears(words, { intent: ["cancel"], stops: ["job_2"], ...more });
    expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: words }]);
    expect(c.given().join()).toContain(stopElsewhere(true));
    // Handed over late, the words belong to what is being done, not to what was not stopped.
    await c.handsOver("late");
    expect(c.given("late").join()).not.toContain(stopElsewhere(true));
  });
});

describe("a rule or a reminder that is changed", () => {
  const options = { kept: () => ["When you call about the cat, ask for Nora."] };
  const CORRECTION = "No, not Nora. Ask for Tom about the cat.";
  const BOTH = "Stop the cat, and from now on ask for Tom.";
  const corrects = { changes_kept: ["yes"] } satisfies Partial<Verdicts>;

  test("stops no job that is about the same, though its words sound like a stop", async () => {
    const c = await call([FERNS, CAT], options);
    const told = { stops: ["nothing"], chance: 0.1 } satisfies Verdicts["told"];
    await c.hears(CORRECTION, { intent: ["cancel"], stops: ["job_2"], ...corrects, told }, "item");
    expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: CORRECTION }]);
    expect(c.calls).toHaveLength(1);
    expect(c.given().join()).not.toContain(stopUnclear);
    // The judge that had not been told is asked again.
    expect(c.askedOfJobs().map(({ input }) => input.includes(TOLD))).toEqual([false, true]);
  });

  test("stops none either if it is new and nothing is saved yet", async () => {
    const c = await call([FERNS, CAT], { kept: () => [] });
    const words = "From now on, never call about the cat before noon.";
    const told = { stops: ["nothing"], chance: 0.1 } satisfies Verdicts["told"];
    await c.hears(words, { intent: ["standing_instructions"], stops: ["job_2"], told }, "item");
    expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: words }]);
    expect(c.calls).toHaveLength(1);
  });

  test("nor does a wish for the future that the judge took for talk or for a stop", async () => {
    const words = "Oh, and never before noon, if you call about a cat.";
    const told = { stops: ["nothing"], chance: 0.1 } satisfies Verdicts["told"];
    for (const intent of ["none", "cancel"]) {
      const c = await call([FERNS, CAT], options);
      const heard: Verdicts = { intent: [intent], stops: ["job_2"], told };
      await c.hears(words, { ...heard, lasting_wish: ["yes"] }, "item");
      expect(c.calls).toMatchObject([
        { name: "steer_operator", instruction: words, isLasting: true },
      ]);
      expect(c.calls).toHaveLength(1);
    }
  });

  test("a wish for the future is seen to beside a stop", async () => {
    const c = await call([FERNS, CAT], options);
    const heard: Verdicts = { intent: ["cancel"], stops: ["job_2"] };
    await c.hears(BOTH, { ...heard, lasting_wish: ["yes"] }, "item");
    expect(c.stopped()).toEqual(["cat"]);
    const rest = c.calls.filter(({ name }) => name !== "cancel_operator_task");
    expect(rest).toMatchObject([{ name: "steer_operator", instruction: BOTH, isLasting: true }]);
    expect(rest).toHaveLength(1);
  });

  test.each([
    ["she hands it over", "item"],
    ["she does not", undefined],
  ])("goes to the work, and a stop beside it is carried out, if %s", async (_, handoff) => {
    const c = await call([FERNS, CAT], options);
    await c.hears(BOTH, { intent: ["cancel"], stops: ["job_2"], ...corrects }, handoff);
    expect(c.stopped()).toEqual(["cat"]);
    const rest = c.calls.filter(({ name }) => name !== "cancel_operator_task");
    expect(rest).toMatchObject([{ name: "steer_operator", instruction: BOTH }]);
    expect(rest).toHaveLength(1);
  });

  test("both also happen on the Mac if only the question of what they put right tells", async () => {
    const onMac = { desktopMode: () => "on" as const, snapshotConnectionEpoch: () => 1 };
    const c = await call([FERNS, CAT], { ...options, ...onMac });
    const words = "Stop one of those two, and from now on it's Tom before Nora.";
    const heard: Verdicts = { intent: ["cancel"], stops: ["job_2"], needs_screen: ["no"] };
    await c.hears(words, { ...heard, puts_right: ["arrangement", 0.7] }, "item");
    expect(c.stopped()).toEqual(["cat"]);
    const rest = c.calls.filter(({ name }) => name !== "cancel_operator_task");
    expect(rest).toMatchObject([{ name: "steer_operator", instruction: words, isLasting: true }]);
    expect(rest).toHaveLength(1);
    // The jobs are judged again by somebody who knows what is saved.
    expect(c.askedOfJobs().map(({ input }) => input.includes(TOLD))).toEqual([false, true]);
  });

  describe("on the Mac, with the answers that were counted", () => {
    const onMac = { desktopMode: () => "on" as const, snapshotConnectionEpoch: () => 1 };

    // The other questions say no here, if hardly, and the judge of the jobs hears nothing more in it. So
    // a stop is not taken for one alone, though now and then a mere stop goes to the work as well.
    test("both also happen if the reason for the stop is what replaces the rule", async () => {
      const c = await call([FERNS, CAT], { ...options, ...onMac });
      const words = "Drop the cat sitter, Tom's our person for that now.";
      await c.hears(
        words,
        {
          intent: ["cancel", 0.28],
          stops: ["job_2"],
          chance: 0.97,
          needs_screen: ["no"],
          asks_more: ["no", 0.66],
          changes_kept: ["no", 0.12],
          lasting_wish: ["no", 0.9],
          puts_right: ["arrangement", 0.6],
        },
        "item",
      );
      expect(c.stopped()).toEqual(["cat"]);
      const rest = c.calls.filter(({ name }) => name !== "cancel_operator_task");
      expect(rest).toMatchObject([{ name: "steer_operator", instruction: words, isLasting: true }]);
      expect(rest).toHaveLength(1);
    });

    test("she asks which one is to stop, and the correction is not lost", async () => {
      const c = await call([CAT, FERRY], { ...options, ...onMac });
      const words = "Stop one of those two, and from now on it's Tom before Nora.";
      await c.hears(
        words,
        {
          intent: ["cancel", 0.19],
          stops: ["unclear"],
          chance: 0.83,
          needs_screen: ["no"],
          asks_more: ["yes", 0.94],
          changes_kept: ["no", 0],
          puts_right: ["arrangement", 0.46],
        },
        "item",
      );
      expect(c.calls).toMatchObject([
        { name: "delegate_to_operator", instruction: words, isLasting: true },
      ]);
      expect(c.calls).toHaveLength(1);
      expect(c.given().join()).toContain(stopUnclear);
    });
  });

  test("both also happen if other words have started work meanwhile", async () => {
    const open = [CAT];
    const c = await call(open, options);
    c.whileJudged(() => void (open.length === 1 && open.push(FERNS)));
    await c.hears(BOTH, { intent: ["cancel"], stops: ["job_1"], ...corrects });
    // Without a handoff it takes a while until the words are judged at all.
    await Bun.sleep(10_000);
    expect(c.calls).toMatchObject([
      { name: "cancel_operator_task", taskId: "cat" },
      { name: "steer_operator", instruction: BOTH },
    ]);
    expect(c.calls).toHaveLength(2);
  });

  test("both also happen with nothing of the call at work", async () => {
    const c = await call([CAT], options);
    await c.hears(BOTH, { intent: ["cancel"], stops: ["job_1"], ...corrects }, "item");
    expect(c.stopped()).toEqual(["cat"]);
    expect(c.calls.at(-1)).toMatchObject({ name: "delegate_to_operator", instruction: BOTH });
  });

  test.each<[string, Omit<Verdicts, "intent">, string | undefined]>([
    ["which one is to stop", { stops: ["unclear"] }, "item"],
    ["which one is to stop, and she does not hand it over", { stops: ["unclear"] }, undefined],
    ["whether anything is", { stops: ["job_2"], chance: 0.55, asks_more: ["yes"] }, "item"],
  ])("goes to the work, and she asks once if it is open %s", async (_, open, handoff) => {
    const c = await call([FERNS, CAT], options);
    await c.hears(BOTH, { intent: ["cancel"], ...open, ...corrects }, handoff);
    expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: BOTH }]);
    expect(c.calls).toHaveLength(1);
    expect(c.given().filter((note) => note.includes(stopUnclear))).toHaveLength(1);
    c.sheSays("Which one, the ferns or the cat?");
    await c.hears("The cat.", { intent: ["none"], stops: ["job_2"] });
    expect(c.stopped()).toEqual(["cat"]);
  });

  test("she asks as well if the jobs cannot be judged", async () => {
    const c = await call([FERNS, CAT], options);
    c.failsOnJobs();
    await c.hears(BOTH, { intent: ["cancel"], ...corrects }, "item");
    expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: BOTH }]);
    expect(c.given().join()).toContain(stopUnclear);
  });

  test.each([
    ["the judge who is told of it", "once told"],
    ["either judge", true],
  ] as const)("stops nothing, and she asks, if %s cannot be reached", async (_, when) => {
    const c = await call([FERNS, CAT], options);
    c.failsOnJobs(when);
    await c.hears(CORRECTION, { intent: ["steer"], stops: ["job_2"], ...corrects }, "item");
    expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: CORRECTION }]);
    expect(c.calls).toHaveLength(1);
    expect(c.given().join()).toContain(stopUnclear);
  });

  test.each([
    ["intent", "steer", "item"],
    ["intent", "steer", undefined],
    ["changes_kept", "cancel", "item"],
    ["changes_kept", "cancel", undefined],
    ["changes_kept", "none", "item"],
    ["changes_kept", "none", undefined],
  ])(
    "stops nothing, goes on, and she asks, if nobody can tell that it is one (%s, %s, %p)",
    async (question, intent, handoff) => {
      const c = await call([FERNS, CAT], options);
      c.failsOnAsked(question);
      await c.hears(CORRECTION, { intent: [intent], stops: ["job_2"], ...corrects }, handoff);
      expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: CORRECTION }]);
      expect(c.calls).toHaveLength(1);
      expect(c.given().join()).toContain(stopUnclear);
    },
  );

  test.each([
    ["the job can be judged", false],
    ["neither can the job", true],
  ])(
    "does not stop the only job unasked if nobody can tell that it is one, and %s",
    async (_, isDown) => {
      const c = await call([{ ...FERNS, takesWordsOf: "provider" }], options);
      c.failsOnAsked("changes_kept");
      c.failsOnJobs(isDown);
      const words = "Actually, drop the rule about Nora.";
      await c.hears(words, { intent: ["cancel"], stops: ["job_1"] }, "item");
      expect(c.stopped()).toEqual([]);
      expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: words }]);
      expect(c.given().join()).toContain(stopUnclear);
    },
  );

  test("what it starts is no answer to her question which one is to stop", async () => {
    const open = [CAT, HELPER];
    const words = "Stop it, and from now on ask for Tom.";
    const c = await call(open, {
      ...options,
      onFunctionCall: ({ name, instruction }) => {
        if (name !== "delegate_to_operator") return;
        const job = { id: "rule", request: instruction!, isCalls: true as const };
        open.unshift({ what: instruction!, state: "running", job, sources: [] });
      },
    });
    await c.hears(words, { intent: ["cancel"], stops: ["unclear"], ...corrects }, "item");
    expect(c.calls).toMatchObject([{ name: "delegate_to_operator", instruction: words }]);
    c.sheSays("Which one, the cat or the boat?");
    await c.hears("The cat.", { intent: ["none"], stops: ["job_2"] });
    expect(c.askedOfJobs().at(-1)!.input).toContain("nothing was stopped");
    expect(c.stopped()).toEqual(["cat"]);
  });

  test.each([
    ["the stop is clear and she hands it over", "job_2", "item"],
    ["the stop is clear and she does not", "job_2", undefined],
    ["the stop is unclear and she hands it over", "unclear", "item"],
    ["the stop is unclear and she does not", "unclear", undefined],
  ])("is judged once though the call's own work ends then, if %s", async (_, stops, handoff) => {
    const open = [FERNS, CAT];
    const c = await call(open, options);
    c.whileJudged(() => void (open[0] === FERNS && open.shift()));
    await c.hears(BOTH, { intent: ["cancel"], stops: [stops], ...corrects }, handoff);
    expect(open).toEqual([CAT]);
    expect(c.askedOfJobs()).toHaveLength(2);
    expect(c.stopped()).toEqual(stops === "unclear" ? [] : ["cat"]);
    const rest = c.calls.filter(({ name }) => name !== "cancel_operator_task");
    expect(rest).toMatchObject([{ name: "delegate_to_operator", instruction: BOTH }]);
    expect(rest).toHaveLength(1);
    expect(c.given().filter((note) => note.includes(stopUnclear))).toHaveLength(
      stops === "unclear" ? 1 : 0,
    );
  });

  test.each([true, false])(
    "goes on though the call ends right after the stop (its own work still runs: %p)",
    async (isRunning) => {
      const open = [FERNS, CAT];
      const c = await call(open, {
        ...options,
        onFunctionCall: ({ name }) => {
          if (name === "cancel_operator_task") c.gateway.closeCall("session", { hungUp: true });
        },
      });
      if (!isRunning) c.whileJudged(() => void (open[0] === FERNS && open.shift()));
      await c.hears(BOTH, { intent: ["cancel"], stops: ["job_2"], ...corrects }, "item");
      expect(c.calls).toMatchObject([
        { name: "cancel_operator_task", taskId: "cat" },
        {
          name: isRunning ? "steer_operator" : "delegate_to_operator",
          instruction: BOTH,
          afterHangUp: true,
        },
      ]);
      expect(c.calls).toHaveLength(2);
    },
  );

  test("what it asks for is none either while that still waits for the work of an earlier call", async () => {
    const open: OpenWork[] = [{ ...FERNS, takesWordsOf: "earlier" }, CAT];
    const words = "Stop one of them, and from now on ask for Tom.";
    const starts = Promise.withResolvers<void>();
    const c = await call(open, {
      ...options,
      onFunctionCall: async ({ name, instruction }) => {
        if (name !== "steer_operator") return;
        const job = { id: "rule", request: instruction!, isHeld: true as const };
        open.push({ what: instruction!, state: "held", job, sources: [] });
        await starts.promise;
      },
    });
    await c.hears(words, { intent: ["cancel"], stops: ["unclear"], ...corrects }, "item");
    c.sheSays("Which one, the ferns or the cat?");
    await c.hears("The cat.", { intent: ["none"], stops: ["job_2"] });
    expect(c.askedOfJobs().at(-1)!.input).toContain("nothing was stopped");
    expect(c.stopped()).toEqual(["cat"]);
    starts.resolve();
  });

  test("her question is over though it still starts, once they hang up with a promise open", async () => {
    const starts = Promise.withResolvers<void>();
    const c = await call([CAT, HELPER], {
      ...options,
      judgePromise: async ({ reply }) => reply.includes("remind you"),
      onFunctionCall: () => starts.promise,
    });
    const words = "Stop it, and from now on ask for Tom.";
    await c.hears(words, { intent: ["cancel"], stops: ["unclear"], ...corrects }, "item");
    await c.hears("I still have to book the hotel.", { intent: ["none"], chance: 0 });
    c.sheSays("I'll remind you about the hotel.");
    await Bun.sleep(1_000);
    c.say("All right, that one.", { intent: ["none"], chance: 0 });
    await ends(c);
    expect(c.askedOfJobs().at(-1)!.stops).toEqual(["job_1", "job_2", "job_3", "all", "open"]);
    expect(c.askedOfJobs().at(-1)!.input).not.toContain("nothing was stopped");
    starts.resolve();
  });

  test("goes on by itself beside a stop of the work that an earlier call asked for", async () => {
    const c = await call([{ ...FERNS, takesWordsOf: "earlier" }], options);
    const words = "Stop the ferns, and from now on ask for Tom.";
    await c.hears(words, { intent: ["cancel"], stops: ["job_1"], ...corrects }, "item");
    expect(c.stopped()).toEqual(["ferns"]);
    const rest = c.calls.filter(({ name }) => name !== "cancel_operator_task");
    expect(rest).toMatchObject([{ instruction: words }]);
    expect(rest).toHaveLength(1);
  });

  test("said to somebody else it changes and stops nothing", async () => {
    const onMac = { desktopMode: (): "on" => "on", snapshotConnectionEpoch: () => 1 };
    const c = await call([FERNS, CAT], { ...options, ...onMac });
    await c.hears(BOTH, { intent: ["ambient"], stops: ["job_2"], ...corrects });
    expect(c.calls).toEqual([]);
  });

  test("stops no job either while it is open whether the words are about the screen", async () => {
    const onMac = { desktopMode: (): "on" => "on", snapshotConnectionEpoch: () => 1 };
    const told = { stops: ["nothing"], chance: 0.1 } satisfies Verdicts["told"];
    for (const needs_screen of [["no", 0.3], ["yes"]] satisfies Verdict[]) {
      const c = await call([FERNS, CAT], { ...options, ...onMac });
      const heard: Verdicts = { intent: ["none"], stops: ["job_2"], needs_screen, told };
      await c.hears(CORRECTION, { ...heard, ...corrects });
      expect(c.stopped()).toEqual([]);
      expect(c.askedOfJobs().map(({ input }) => input.includes(TOLD))).toEqual([false, true]);
    }
  });

  describe("with a single job of the call, while it is open whether the words are about the screen", () => {
    const words = "No, stop asking at that garden centre when you look up the ferns.";
    const onMac = {
      kept: () => ["When you look something up about plants, ask at the garden centre."],
      desktopMode: (): "on" => "on",
      snapshotConnectionEpoch: () => 1,
    };
    const cases = ([["no", 0.3], ["yes"]] satisfies Verdict[]).flatMap((needs_screen) =>
      ["item", undefined].map((handoff) => ({ needs_screen, handoff })),
    );
    const heard = { intent: ["cancel"], stops: ["job_1"], ...corrects } satisfies Verdicts;

    test.each(cases)("a correction stops nothing: $needs_screen, $handoff", async (given) => {
      const c = await call([FERNS], onMac);
      const told = { stops: ["nothing"], chance: 0.1 } satisfies Verdicts["told"];
      await c.hears(words, { ...heard, needs_screen: given.needs_screen, told }, given.handoff);
      expect(c.stopped()).toEqual([]);
      // Nobody is asked again who does not know what is saved.
      expect(c.askedOfJobs().map(({ input }) => input.includes(TOLD))).toEqual([true]);
    });

    test.each(cases)("she asks if it cannot be judged: $needs_screen, $handoff", async (given) => {
      const c = await call([FERNS], onMac);
      c.failsOnJobs("once told");
      await c.hears(words, { ...heard, needs_screen: given.needs_screen }, given.handoff);
      expect(c.stopped()).toEqual([]);
      expect(c.askedOfJobs()).toHaveLength(1);
      expect(c.given().join()).toContain(stopUnclear);
    });

    test.each(cases)("she asks if it can be about both: $needs_screen, $handoff", async (given) => {
      const c = await call([FERNS], onMac);
      const both = "Stop the ferns, and never ask at that garden centre again.";
      await c.hears(both, { ...heard, needs_screen: given.needs_screen }, given.handoff);
      expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: both }]);
      expect(c.calls).toHaveLength(1);
      expect(c.askedOfJobs()).toHaveLength(1);
      expect(c.given().join()).toContain(stopUnclear);
    });
  });

  test("a reminder called off beside a stop is, and she asks what is to stop", async () => {
    const c = await call([FERNS, CAT], options);
    const words = "Forget the reminder about the ferns, and stop the cat.";
    await c.hears(words, { intent: ["cancel"], stops: ["job_2"], called_off: ["reminder"] });
    expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: words }]);
    expect(c.stopped()).toEqual([]);
    expect(c.given().join()).toContain(stopUnclear);
  });

  test("a reminder called off alone stops nothing, and she asks nothing", async () => {
    const c = await call([FERNS, CAT], options);
    const told = { stops: ["nothing"], chance: 0.02 } satisfies Verdicts["told"];
    await c.hears("Forget the reminder about the cat.", {
      intent: ["cancel"],
      stops: ["job_2"],
      chance: 0.6,
      called_off: ["reminder"],
      told,
    });
    expect(c.calls).toMatchObject([{ name: "steer_operator" }]);
    expect(c.given().join()).not.toContain(stopUnclear);
  });

  test("where the words can also give up the only work, that hears them and she asks", async () => {
    const c = await call([FERNS], options);
    const words = "Stop, my neighbour waters them now.";
    await c.hears(words, { intent: ["cancel"], stops: ["job_1"], ...corrects }, "item");
    expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: words }]);
    expect(c.given().join()).toContain(stopUnclear);
    c.sheSays("Shall I stop looking up the ferns?");
    await c.hears("Yes.", { intent: ["cancel"], stops: ["job_1"] }, "answer");
    expect(c.stopped()).toEqual(["ferns"]);
  });

  test("as they hang up both are done, and a stop that is unclear is reported", async () => {
    const c = await call([CAT], options);
    c.say(BOTH, { intent: ["cancel"], stops: ["unclear"], ...corrects });
    c.gateway.closeCall("session", { hungUp: true });
    await Bun.sleep(4_000);
    expect(c.calls).toMatchObject([{ name: "delegate_to_operator", instruction: BOTH }]);
    expect(c.dropped).toEqual([BOTH]);
  });

  test("nobody is told what is saved with any other turn", async () => {
    const c = await call([FERNS, CAT], options);
    await c.hears(STOP, { intent: ["cancel"], stops: ["job_2"] }, "item");
    expect(c.askedOfJobs().map(({ input }) => input.includes(TOLD))).toEqual([false]);
  });
});

test("a request beside a stop goes on, and she asks if it is open what is to stop", async () => {
  const c = await call([FERNS, CAT]);
  const words = "Stop one of them and look up trains.";
  await c.hears(words, { intent: ["steer"], stops: ["unclear"], asks_more: ["yes"] }, "item");
  expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: words }]);
  expect(c.given().join()).toContain(stopUnclear);
});

test("she does not ask if it is likely to be the work that is given the words", async () => {
  const c = await call([FERNS, CAT]);
  const words = "Forget the ferns, look up the cactus instead.";
  await c.hears(words, { intent: ["steer"], stops: ["job_1", 0.4], asks_more: ["yes"] }, "item");
  expect(c.calls).toMatchObject([{ name: "steer_operator", instruction: words }]);
  expect(c.given().join()).not.toContain(stopUnclear);
});

describe("beside the work of an earlier call, to which nothing said here is added", () => {
  const EARLIER: OpenWork = { ...FERNS, takesWordsOf: "earlier" };
  const words = "Forget the ferns, look up the cactus instead.";

  test("a new request goes on, and the stop said with it is carried out", async () => {
    const c = await call([EARLIER]);
    await c.hears(words, { intent: ["steer"], stops: ["job_1"], asks_more: ["yes"] }, "item");
    expect(c.stopped()).toEqual(["ferns"]);
    expect(c.calls.at(-1)).toMatchObject({ name: "steer_operator", instruction: words });
    expect(c.calls).toHaveLength(2);
  });

  const CACTUS = "Look up the cactus.";
  const cued = (options: Partial<LiveGatewayOptions> = {}) =>
    call([EARLIER], {
      workingNudges: "commentary",
      timing: { workingNudgeMs: [6_000, 6_000] },
      ...options,
    });

  test.each([
    ["she hands it over", "item"],
    ["she does not", undefined],
  ])("a new request has cues while it waits, until its result, if %s", async (_, handoff) => {
    const c = await cued();
    await c.hears(CACTUS, { intent: ["steer"], chance: 0 }, handoff);
    const { providerCallId } = c.calls[0]!;
    expect(c.given()).toEqual([]);
    await Bun.sleep(6_000);
    expect(c.given()).toEqual([busySound]);
    await c.gateway.sendFunctionOutput({
      voiceSessionId: "session",
      providerSessionId: "provider",
      providerCallId,
      output: { status: "completed", summary: "Water it once a month." },
    });
    // Only what she handed over herself is answered by its ID.
    const result = expect.stringContaining("once a month");
    expect(c.given(handoff)).toEqual(handoff ? [result] : [busySound, result]);
    await Bun.sleep(20_000);
    expect(c.given()).toHaveLength(handoff ? 1 : 2);
  });

  test("one that could not be saved has none, and she says that it was not begun", async () => {
    const c = await cued({ onFunctionCall: () => Promise.reject(new Error("closed")) });
    await c.hears(CACTUS, { intent: ["steer"], chance: 0 }, "item");
    await Bun.sleep(10_000);
    const [note, ...more] = c.given("item");
    expect(more).toEqual([]);
    expect(note).toStartWith(`${heldWords(CACTUS)} ${delegateFailed(false)}\n`);
    expect(note).toContain(FERNS.what!);
  });

  test("she asks what is to stop, though it is likely to be that", async () => {
    const c = await call([EARLIER, CAT]);
    await c.hears(words, { intent: ["steer"], stops: ["job_1", 0.4], asks_more: ["yes"] }, "item");
    expect(c.stopped()).toEqual([]);
    expect(c.given().join()).toContain(stopUnclear);
  });

  test("a stop without a name is for it", async () => {
    const c = await call([EARLIER]);
    await c.hears("Stop.", { intent: ["cancel"], stops: ["unclear"] });
    expect(c.stopped()).toEqual(["ferns"]);
  });
});

test("what she hands over is answered though the work of the call ends as it is judged", async () => {
  const open = [FERNS, CAT];
  const c = await call(open, { desktopMode: () => "read", snapshotConnectionEpoch: () => 1 });
  c.whileJudged(() => void (open[0] === FERNS && open.shift()));
  const words = "Stop the cat. How far are the ferns?";
  await c.hears(words, { intent: ["status"], stops: ["job_2"], asks_more: ["yes"] }, "item");
  expect(c.stopped()).toEqual(["cat"]);
  expect(c.calls.at(-1)).toMatchObject({
    name: "delegate_to_operator",
    providerCallId: "item",
    instruction: words,
  });
});

const ends = async (c: Awaited<ReturnType<typeof call>>) => {
  c.gateway.closeCall("session", { hungUp: true });
  await Bun.sleep(4_000);
};

describe("what she promised earlier and nobody has begun", () => {
  const HOTEL = "Remind me to book the hotel.";
  /** Long enough for a turn to be over, and too short for it to be acted on. */
  const MOMENT = 700;
  const promised = async (open: OpenWork[], more: Partial<LiveGatewayOptions> = {}) => {
    const c = await call(open, {
      judgePromise: async ({ reply }) => reply.includes("remind you"),
      ...more,
    });
    await c.hears(HOTEL, { intent: ["none"], stops: ["nothing"], chance: 0 });
    c.sheSays("Will do, I'll remind you about the hotel.");
    await Bun.sleep(1_000);
    return c;
  };

  test("is done though they stop another job as they hang up", async () => {
    const c = await promised([CAT]);
    c.say("Stop the cat job.", { intent: ["cancel"], stops: ["job_1"] });
    await Bun.sleep(MOMENT);
    await ends(c);
    expect(c.stopped()).toEqual(["cat"]);
    const rest = c.calls.filter(({ name }) => name !== "cancel_operator_task");
    expect(rest).toMatchObject([
      { name: "delegate_to_operator", promised: [{ reply: expect.stringContaining("hotel") }] },
    ]);
    expect(rest[0]!.instruction).toBe(
      `${HOTEL}\n(Said later and already seen to: Stop the cat job.)`,
    );
    // It is told of the promise without the words that it is asked about.
    const { input, stops } = c.askedOfJobs().at(-1)!;
    expect(stops).toEqual(["job_1", "job_2", "all", "open"]);
    expect(input).not.toContain(String.raw`hotel.\\nStop`);
  });

  test("is not if that is what they take back, and the job goes on", async () => {
    const c = await promised([CAT]);
    c.say("Forget the hotel.", { intent: ["cancel"], stops: ["job_2"] });
    await ends(c);
    expect(c.calls).toEqual([]);
    expect(c.dropped).toEqual([]);
  });

  test("is done if it stays open which of them is to stop, and that is reported", async () => {
    const c = await promised([CAT]);
    c.say("Stop it.", { intent: ["cancel"], stops: ["unclear"] });
    await ends(c);
    expect(c.calls).toMatchObject([{ name: "delegate_to_operator" }]);
    expect(c.dropped).toEqual(["Stop it."]);
  });

  test("is not with nothing else at work once they stop it without a name", async () => {
    const c = await promised([]);
    c.say("Never mind.", { intent: ["cancel"], stops: ["unclear"] });
    await ends(c);
    expect([c.calls, c.dropped]).toEqual([[], []]);
  });

  test("leaves no empty promise with what they ask for after taking it back", async () => {
    const c = await promised([CAT]);
    c.say("Forget the hotel.", { intent: ["cancel"], stops: ["job_2"] });
    await Bun.sleep(MOMENT);
    c.sheSays("Okay.");
    await Bun.sleep(2 * MOMENT);
    c.say("Check my mail.", { intent: ["delegate"], stops: ["nothing"], chance: 0 });
    await ends(c);
    expect(c.calls).toMatchObject([
      { name: "delegate_to_operator", instruction: "Check my mail." },
    ]);
    expect(c.calls[0]).not.toHaveProperty("promised");
    expect(c.calls[0]!.said).toHaveLength(1);
  });
});

describe("her question which one is to stop", () => {
  const MAIL: OpenWork = {
    ...FERNS,
    what: "Check the mail",
    job: { id: "mail", request: "Check the mail", isCalls: true },
  };
  const LATER = "Check the mail later.";

  test.each([
    ["everything has ended meanwhile", true],
    ["another has begun beside them", false],
  ])("is over once %s", async (_, hasEnded) => {
    const open = [FERNS, CAT];
    const c = await call(open);
    await c.hears("Stop it.", { intent: ["cancel"], stops: ["unclear"] });
    if (hasEnded) {
      open.length = 0;
      await c.hears("How is the weather?", { intent: ["none"], stops: ["nothing"], chance: 0 });
    }
    open.push(MAIL);
    await c.hears(LATER, { intent: ["none"], stops: ["nothing"], chance: 0 });
    expect(c.asked.at(-1)!.input).toContain(LATER);
    expect(c.asked.at(-1)!.input).not.toContain("nothing was stopped");
    expect(c.stopped()).toEqual([]);
  });

  test("is over once she has promised something since that nobody has begun", async () => {
    const c = await call([FERNS, CAT], {
      judgePromise: async ({ reply }) => reply.includes("remind you"),
    });
    await c.hears("Stop it.", { intent: ["cancel"], stops: ["unclear"] });
    await c.hears("I still have to book the hotel.", {
      intent: ["none"],
      stops: ["nothing"],
      chance: 0,
    });
    c.sheSays("I'll remind you about the hotel.");
    await Bun.sleep(1_000);
    c.say("All right, that one.", { intent: ["none"], stops: ["nothing"], chance: 0 });
    await ends(c);
    const { input, stops } = c.askedOfJobs().at(-1)!;
    expect(stops).toEqual(["job_1", "job_2", "job_3", "all", "open"]);
    expect(input).not.toContain("nothing was stopped");
    expect(c.calls).toMatchObject([{ promised: [{}] }]);
  });

  test("is still open while only some of them have ended", async () => {
    const open = [FERNS, CAT];
    const c = await call(open);
    await c.hears("Stop it.", { intent: ["cancel"], stops: ["unclear"] });
    c.sheSays("Which one, the ferns or the cat?");
    open.pop();
    await c.hears("The ferns.", { intent: ["none"], stops: ["job_1"] });
    expect(c.stopped()).toEqual(["ferns"]);
  });
});

describe.each(["read", "on"] as const)("with Computer Use %p and nothing running there", (mode) => {
  const options = { desktopMode: () => mode, snapshotConnectionEpoch: () => 1 };

  test.each([
    ["she hands it over", "item"],
    ["she does not", undefined],
  ])("words that stop none of the jobs leave them at work, if %s", async (_, handoff) => {
    const c = await call([FERNS, CAT], options);
    await c.hears("Max, stop!", { intent: ["cancel"], stops: ["nothing"] }, handoff);
    expect(c.calls).toEqual([]);
  });

  test("so do those said as they hang up", async () => {
    const c = await call([FERNS, CAT], options);
    c.say("Max, stop!", { intent: ["cancel"], stops: ["nothing"] });
    c.gateway.closeCall("session", { hungUp: true });
    await Bun.sleep(4_000);
    expect(c.askedOfJobs()).toHaveLength(1);
    expect(c.calls).toEqual([]);
  });

  test("a stop still reaches the job that is meant", async () => {
    const c = await call([FERNS, CAT], options);
    await c.hears(STOP, { intent: ["cancel"], stops: ["job_1"] }, "item");
    expect(c.stopped()).toEqual(["ferns"]);
  });
});

test.each([
  ["with another job beside it", [FERNS, CAT]],
  ["with only the work of the call", [FERNS]],
])(
  "what runs on the Mac is stopped by words that are for none of the jobs, %s",
  async (_, open) => {
    const onMac: string[] = [];
    const c = await call(open, {
      desktopMode: () => "on",
      snapshotConnectionEpoch: () => 1,
      onDesktopRequest: ({ question }) => void onMac.push(question),
      onDesktopSpeech: ({ phase }) => void onMac.push(phase),
    });
    await c.hears("Open the garden folder.", { intent: ["desktop"], stops: ["nothing"] }, "folder");
    expect(onMac).toContain("Open the garden folder.");
    onMac.length = 0;
    await c.hears("Stop.", { intent: ["cancel"], stops: ["nothing"] }, "item");
    expect(onMac).toContain("cancel");
    expect(c.calls).toEqual([]);
  },
);

describe("of a job of another device", () => {
  test("it is stopped like any other, and the judge is told of the device", async () => {
    const c = await call([FERNS, FERRY]);
    await c.hears("Forget the ferry.", { intent: ["cancel"], stops: ["job_2"] }, "item");
    expect(c.stopped()).toEqual(["ferry"]);
    expect(c.askedOfJobs().at(-1)!.input).toContain("(begun on the user's computer)");
  });

  test("a phone is told apart by its name", async () => {
    const askedOn = { kind: "phone", name: "Pocket" } as const;
    const c = await call([FERNS, { ...FERRY, askedOn, job: { ...FERRY.job!, askedOn } }]);
    await c.hears("Thanks.", { intent: ["none"], stops: ["nothing"] });
    expect(c.askedOfJobs().at(-1)!.input).toContain(
      String.raw`(begun on the user's phone \"Pocket\")`,
    );
  });

  test("a doubt stops nothing, also with nothing else at work", async () => {
    const c = await call([FERRY]);
    await c.hears("Stop it.", { intent: ["cancel"], stops: ["job_1", 0.4] }, "item");
    expect(c.calls).toEqual([]);
    expect(c.given("item")[0]).toContain(stopUnclear);
  });

  test("a stop said as they hang up reaches it, and what is not in reach is reported", async () => {
    const c = await call([FERRY, { ...FAR, job: { ...FAR.job!, id: "far" } }]);
    c.say("Stop everything.", { intent: ["cancel"], stops: ["all"] });
    c.gateway.closeCall("session", { hungUp: true });
    await Bun.sleep(4_000);
    expect(c.stopped()).toEqual(["ferry"]);
    expect(c.dropped).toEqual(["Stop everything."]);
  });
});

describe("of a job of another device that is not in reach", () => {
  test.each([
    ["she hands it over", "item"],
    ["she does not", undefined],
  ])("a stop sends nothing, and she is to say that and where, if %s", async (_, handoff) => {
    const c = await call([FERNS, FAR]);
    await c.hears("Forget the ferry.", { intent: ["cancel"], stops: ["job_2"] }, handoff);
    expect(c.calls).toEqual([]);
    const [note, ...more] = c.given(handoff);
    expect(more).toEqual([]);
    expect(note).toStartWith(`${heldWords("Forget the ferry.")} ${stopElsewhere(true)}\n`);
    expect(note).toContain('"Find the ferry" (from her computer)');
  });

  test("and one of this call, a stop reaches this one, and she says that the other goes on", async () => {
    const c = await call([FERNS, FAR]);
    await c.hears("Stop everything.", { intent: ["cancel"], stops: ["all"] }, "item");
    expect(c.stopped()).toEqual(["ferns"]);
    expect(c.given()[0]).toContain(stopElsewhere(true));
  });

  test("with nothing else at work, a stop is no more than that", async () => {
    const c = await call([FAR]);
    await c.hears("Stop it.", { intent: ["cancel"], stops: ["job_1"] }, "item");
    expect(c.calls).toEqual([]);
    expect(c.given("item")[0]).toContain(stopElsewhere(true));
  });

  test("she names no Cancel for a helper, as the app has none", async () => {
    const helper = { ...HELPER.job!, isOutOfReach: true as const };
    const c = await call([{ ...HELPER, askedOn: {}, job: helper }]);
    await c.hears("Stop it.", { intent: ["cancel"], stops: ["job_1"] }, "item");
    expect(c.given("item")[0]).toContain(stopElsewhere(false));
    expect(stopElsewhere(false)).not.toContain("Cancel");
  });

  test("a stop said as they hang up is reported as not done", async () => {
    const c = await call([FERNS, FAR]);
    c.say("Forget the ferry.", { intent: ["cancel"], stops: ["job_2"] });
    c.gateway.closeCall("session", { hungUp: true });
    await Bun.sleep(4_000);
    expect(c.calls).toEqual([]);
    expect(c.dropped).toEqual(["Forget the ferry."]);
  });
});

test("an addition goes to the work of the call, whatever else runs", async () => {
  const c = await call([FERNS, CAT]);
  await c.hears("And look up the cactus.", { intent: ["steer"], stops: ["nothing"] }, "item");
  expect(c.calls).toMatchObject([
    { name: "steer_operator", instruction: "And look up the cactus." },
  ]);
  expect(c.calls[0]!.taskId).toBeUndefined();
});

describe("with nothing of the call at work", () => {
  test.each([
    ["a typed request", CAT, "cat"],
    ["a helper that outlived its request", HELPER, "agent-1"],
  ])("%s can be stopped", async (_, work, id) => {
    const c = await call([work]);
    await c.hears(STOP, { intent: ["cancel"], stops: ["job_1"] }, "item");
    expect(c.calls).toMatchObject([
      { name: "cancel_operator_task", taskId: id, providerCallId: "item" },
    ]);
  });

  test.each([
    ["a typed request", CAT],
    ["a helper that outlived its request", HELPER],
  ])("%s goes on if it is doubtful that it is meant, and she is to ask", async (_, work) => {
    const c = await call([work]);
    await c.hears("Stop it.", { intent: ["cancel"], stops: ["job_1", 0.45] }, "item");
    expect(c.calls).toEqual([]);
    expect(c.given("item")[0]).toContain(stopUnclear);
  });

  test("a new request is begun beside it", async () => {
    const c = await call([CAT]);
    await c.hears("Look up the cactus.", { intent: ["delegate"], stops: ["nothing"] }, "item");
    expect(c.calls).toMatchObject([
      { name: "delegate_to_operator", instruction: "Look up the cactus." },
    ]);
  });
});

describe("while only the work of the call can be meant", () => {
  const own = [FERNS, { ...CAT, job: undefined, askedOn: {} }];
  const QUIET: Verdicts = { intent: ["cancel"], stops: ["nothing"], about_talk: ["quiet"] };
  const DOUBTFUL: Verdicts = { ...QUIET, about_talk: ["neither"] };

  test.each(["item", undefined])(
    "a request to end a watch reaches the worker editing it once (%p)",
    async (handoff) => {
      const edit = "Raise the car limit to €210";
      const instruction = "My sister can lend me hers. Drop the search.";
      const c = await call(
        [{ ...FERNS, what: edit, job: { id: "edit", request: edit, isCalls: true } }],
        {
          kept: () => ["Ongoing objective: car under €200, every morning."],
        },
      );
      await c.hears(
        instruction,
        { intent: ["cancel"], stops: ["job_1"], changes_kept: ["work"] },
        handoff,
      );
      expect(c.calls).toMatchObject([{ name: "steer_operator", instruction }]);
      expect(c.calls).toHaveLength(1);
      expect(c.given().join()).not.toContain(stopUnclear);
    },
  );

  test("what is no stop is asked nothing more about, and no job is listed", async () => {
    const c = await call(own);
    await c.hears("And the cactus.", { intent: ["steer"], stops: ["job_1"] }, "item");
    expect(c.askedOfJobs()).toEqual([]);
    expect(c.asked).toHaveLength(1);
    expect(c.asked[0]!.input).not.toContain("These jobs");
    expect(c.calls).toMatchObject([{ name: "steer_operator" }]);
  });

  test("a stop is checked once, and stops it without a name", async () => {
    const c = await call(own);
    await c.hears("Stop it.", { intent: ["cancel"], stops: ["unclear"], chance: 0.55 }, "item");
    expect(c.askedOfJobs()).toHaveLength(1);
    expect(c.calls).toMatchObject([{ name: "cancel_operator_task", providerCallId: "item" }]);
    expect(c.calls[0]!.taskId).toBeUndefined();
  });

  test.each([
    ["to be quiet, handed over", "quiet", "item"],
    ["to be quiet", "quiet", undefined],
    ["to wait a moment, handed over", "moment", "item"],
    ["to wait a moment", "moment", undefined],
    ["somebody else, handed over", "somebody_else", "item"],
  ])("words that only tell %s leave it at work without a word", async (_, talk, handoff) => {
    const c = await call(own);
    await c.hears("Stop talking.", { ...QUIET, about_talk: [talk] }, handoff);
    expect(c.askedOfJobs()).toHaveLength(1);
    expect(c.calls).toEqual([]);
    expect(c.given(handoff).join()).not.toContain(stopUnclear);
  });

  test.each([
    ["she hands it over", "item"],
    ["she does not", undefined],
  ])("a doubtful stop is asked about while it goes on, if %s", async (_, handoff) => {
    const c = await call(own);
    await c.hears("Never mind, I found it.", DOUBTFUL, handoff);
    expect(c.askedOfJobs()).toHaveLength(1);
    expect(c.calls).toEqual([]);
    const [note] = c.given(handoff);
    expect(note).toContain(stopUnclear);
    expect(note).toContain("ferns");
    c.sheSays("Shall I stop looking up the ferns?");
    await c.hears("Yes.", { intent: ["cancel"], stops: ["job_1"] }, "answer");
    expect(c.stopped()).toEqual(["ferns"]);
  });

  test("to be quiet and to wait come to the same, so the judge may be torn between them", async () => {
    const c = await call(own);
    await c.hears("Shush a minute.", { ...QUIET, about_talk: ["quiet", 0.4, "moment"] }, "item");
    expect(c.calls).toEqual([]);
    expect(c.given("item").join()).not.toContain(stopUnclear);
  });

  test("being quiet has to be clear, or she asks", async () => {
    const c = await call(own);
    await c.hears("Leave it.", { ...QUIET, about_talk: ["quiet", 0.4] }, "item");
    expect(c.calls).toEqual([]);
    expect(c.given("item")[0]).toContain(stopUnclear);
  });

  test("a doubtful stop as they hang up is reported as not done", async () => {
    const c = await call(own);
    c.say("Never mind, I found it.", DOUBTFUL);
    c.gateway.closeCall("session", { hungUp: true });
    await Bun.sleep(4_000);
    expect(c.calls).toEqual([]);
    expect(c.dropped).toEqual(["Never mind, I found it."]);
  });

  test("words that only tell her to be quiet do so as they hang up too", async () => {
    const c = await call(own);
    c.say("Stop talking.", QUIET);
    c.gateway.closeCall("session", { hungUp: true });
    await Bun.sleep(4_000);
    expect(c.askedOfJobs()).toHaveLength(1);
    expect(c.calls).toEqual([]);
    expect(c.dropped).toEqual([]);
  });

  test.each([true, false])(
    "a doubtful stop stops what runs on the Mac (about talk: %s)",
    (talk) => {
      const about = { chance: 0.1, which: "unclear", asksMore: false, isAboutTalk: talk } as const;
      const now = { isWorking: true, isOffered: false, isForMac: true, isOwnOnly: true };
      expect(settleStop("cancel", about, now)).toEqual({ intent: "cancel" });
    },
  );

  test("a stop that cannot be checked is one", async () => {
    const c = await call(own);
    c.failsOnJobs();
    await c.hears("Stop it.", { intent: ["cancel"], stops: ["nothing"] }, "item");
    expect(c.askedOfJobs()).toHaveLength(1);
    expect(c.calls).toMatchObject([{ name: "cancel_operator_task", providerCallId: "item" }]);
  });

  test("a request that is held for the call is treated the same", async () => {
    const held = { ...CAT, state: "held", job: { ...CAT.job!, isHeld: true } } as const;
    const c = await call([held], {
      waitingTask: () => ({ state: "queued", instruction: "Find a sitter", taskId: "cat" }),
    });
    await c.hears("Stop talking.", QUIET, "first");
    expect(c.calls).toEqual([]);
    await c.hears("Stop it.", { intent: ["cancel"], stops: ["unclear"] }, "second");
    expect(c.calls).toMatchObject([{ name: "cancel_operator_task", taskId: "cat" }]);
  });
});

test("what is being stopped already is not among them", async () => {
  const c = await call([FERNS, { ...CAT, state: "stopping" }]);
  await c.hears(STOP, { intent: ["cancel"], stops: ["job_1"] }, "item");
  expect(c.askedOfJobs()[0]!.stops).toEqual(["job_1", "open"]);
});

/** What she is given once the job has stopped. */
const wordOfStop = async (output: object, more: { sources?: OpenWork["sources"] } = {}) => {
  const c = await call([CAT]);
  await c.gateway.sendFunctionOutput({
    voiceSessionId: "session",
    providerSessionId: "provider",
    providerCallId: "none-of-hers",
    output: { status: "stopped", ...output },
    ...more,
  });
  return c.given();
};

describe("once one has stopped that has no result to tell of here", () => {
  test("she is given it to say, also if she had handed nothing over", async () => {
    expect(await wordOfStop({ what: "Find a sitter for the cat" }, { sources: [] })).toEqual([
      functionOutput.stopped("Find a sitter for the cat"),
    ]);
    expect(functionOutput.stopped("Find a sitter for the cat")).toContain("sitter for the cat");
  });

  test("one of several lines is named whole", async () => {
    const [note] = await wordOfStop({ what: "Find a sitter\nfor the cat" }, { sources: [] });
    expect(note).toContain("Find a sitter for the cat");
  });

  test("she is not told which if the call may not know", async () => {
    expect(await wordOfStop({})).toEqual([acknowledged.stopped]);
  });

  test("she is given it as well if word of it failed the first time", async () => {
    const c = await call([FERNS, CAT], {
      onFunctionCall: async () => {
        throw new AcknowledgementFailed("stopped");
      },
    });
    await c.hears(STOP, { intent: ["cancel"], stops: ["job_2"] });
    expect(c.given()).toEqual([acknowledged.stopped]);
  });
});

describe("said as they hang up, a stop", () => {
  test("goes to the one that is meant", async () => {
    const c = await call([FERNS, CAT]);
    c.say(STOP, { intent: ["cancel"], stops: ["job_2"] });
    c.gateway.closeCall("session", { hungUp: true });
    await Bun.sleep(4_000);
    expect(c.stopped()).toEqual(["cat"]);
    expect(c.dropped).toEqual([]);
  });

  test("that does not tell which is reported as not done", async () => {
    const c = await call([FERNS, CAT]);
    c.say("Stop it.", { intent: ["cancel"], stops: ["unclear"] });
    c.gateway.closeCall("session", { hungUp: true });
    await Bun.sleep(4_000);
    expect(c.calls).toEqual([]);
    expect(c.dropped).toEqual(["Stop it."]);
  });
});
