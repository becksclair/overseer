import { afterEach, describe, expect, test } from "bun:test";
import { type EventEnvelope, voiceTurnId } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import type { CallBack, CallBackReader, CallBackReading } from "./callback-reader.ts";
import { Ledger } from "./ledger.ts";
import { makeSettings, ringsAbout } from "./outbound-errand-fixture.ts";
import {
  matchPendingCallbackToolName,
  OutboundErrandOrchestrator,
  type OutboundErrandOrchestratorOptions,
} from "./outbound-errand.ts";
import { paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";

const NOW = new Date("2026-12-30T10:00:00.000Z");
const STRANGE_NUMBER = "+34900555666";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
});

const VENUES = {
  optician: {
    venueName: "Harbour Lane Opticians",
    normalizedPhone: "+442000000001",
    goal: "Book an eye test for Tuesday.",
  },
  tuner: {
    venueName: "Pemberton Pianos",
    normalizedPhone: "+442000000002",
    goal: "Ask when somebody can tune the upright piano.",
  },
  cerrajero: {
    venueName: "Cerrajería Lumbreras",
    normalizedPhone: "+34900111222",
    goal: "Pregunta cuánto cuesta cambiar el bombín.",
  },
  sarta: {
    venueName: "Sartoria Quintilia",
    normalizedPhone: "+390550000001",
    goal: "Chiedi quanto costa accorciare un cappotto.",
  },
} as const;
type Venue = keyof typeof VENUES;

let sequence = 0;
function turn(line: string): EventEnvelope {
  const isCaller = line.startsWith("C:");
  sequence += 1;
  return {
    protocolVersion: 1,
    sessionId: "line",
    provider: "openai",
    connectionEpoch: 1,
    sequence,
    eventId: `evt-${sequence}`,
    source: isCaller ? "user" : "openai",
    ingestionPolicy: "exclude",
    createdAt: NOW.toISOString(),
    type: isCaller ? "UserTurnFinal" : "AssistantTurnFinal",
    payload: {
      turnId: voiceTurnId("line", isCaller ? "user" : "assistant", sequence),
      text: line.slice(2).trim(),
      ...(!isCaller && { displayed: true }),
    },
  } as EventEnvelope;
}

/** A call that comes in while these venues still have to ring back. */
function ring(
  open: readonly Venue[],
  {
    number = STRANGE_NUMBER,
    locale = "en",
    ...options
  }: Partial<OutboundErrandOrchestratorOptions> & {
    number?: string | null;
    locale?: "en" | "es-ES" | "it-IT";
  },
  ...said: string[]
) {
  const events = said.map(turn);
  const read: CallBack[] = [];
  const errors: unknown[] = [];
  const saved: unknown[] = [];
  let calendarAnswers: Promise<void> | undefined;
  const { readCallBack } = options;
  const orch = new OutboundErrandOrchestrator({
    getPhoneLineSettings: () => makeSettings(),
    readSessionEvents: () => events,
    schedulerIntervalMs: 0,
    now: () => NOW,
    onError: (error) => errors.push(error),
    judgeCallback: async ({ turns }) => ({
      verdict: "answered",
      evidence: turns.findLastIndex(({ speaker }) => speaker === "venue"),
      commitment: "none",
    }),
    ...options,
    ...(readCallBack && {
      readCallBack: (call, ...rest) => {
        read.push(call);
        return readCallBack(call, ...rest);
      },
    }),
  });
  cleanups.push(() => orch.close());
  for (const venue of open)
    orch.store.createErrand({
      ...VENUES[venue],
      errandId: venue,
      originatingSessionId: "owner",
      state: "awaiting_venue_callback",
      brief: {
        goal: VENUES[venue].goal,
        venueName: VENUES[venue].venueName,
        phoneNumber: VENUES[venue].normalizedPhone,
        targetLanguage: locale,
        personaId: "kate-public",
        personaDisplayName: "Kate",
        orderOrDetails: VENUES[venue].goal,
        officialBusiness: false,
        clientNameForExternalParty: "Alex",
        mandate: { action: "transaction" },
      },
      acceptedTerms: { confirmationReference: `REF-${venue}`, summary: "They will ring back" },
      createdAt: NOW.toISOString(),
    });
  const call = { phoneSessionId: "line", callerNumber: number };
  orch.matchInboundCallbackContext({ ...call, locale });
  const tool = orch.bindPendingCallbackTool({ sessionId: "line", isCurrent: () => true })!;
  const calendar = orch.wrapPhoneCalendarBinding("line", {
    tools: [],
    invoke: async (_name, args) => {
      saved.push(args);
      await calendarAnswers;
      return { kind: "untrusted", source: "pa_calendar", data: { eventId: "saved" } };
    },
  });
  return {
    orch,
    read,
    errors,
    saved,
    /** The calendar keeps its answer back until the returned function runs. */
    holdCalendar() {
      const { promise, resolve } = Promise.withResolvers<void>();
      calendarAnswers = promise;
      return resolve;
    },
    says: (line: string) => void events.push(turn(line)),
    match: (args: object = { topic: "their call" }) =>
      tool.invoke(matchPendingCallbackToolName, args, { toolCallId: "match" }),
    save: (slot = { start: "2027-01-07T16:00:00Z", end: "2027-01-07T16:30:00Z" }) =>
      calendar.invoke(
        paCalendarCreateEventToolName,
        { title: "Visit", ...slot },
        { toolCallId: "save" },
      ),
    end: () => orch.handleInboundCallEnded({ ...call, events }),
  };
}

/**
 * What was agreed with the optician and the tuner is to be changed. The function it returns tells for
 * whom that is in doubt.
 */
const toChange = ({ orch: { store } }: Pick<ReturnType<typeof ring>, "orch">) => {
  const venues: Venue[] = ["optician", "tuner"];
  for (const venue of venues)
    store.updateErrand(venue, {
      brief: { ...store.getErrand(venue)!.brief!, toPutRight: "That day does not suit her." },
    });
  return () => venues.filter((venue) => store.getErrand(venue)?.brief?.checkStatusFirst);
};

/** Tomorrow from 17:00 to 17:30. */
const SLOT = {
  start: new Date(2026, 11, 31, 17).toISOString(),
  end: new Date(2026, 11, 31, 17, 30).toISOString(),
};
const HELLO = "A: Hello, who's calling?";
const EYE_TEST = "C: It's Dan from Harbour Lane Opticians, ringing back about the eye test.";

describe("a caller whose words show which errand they ring about", () => {
  test.each([
    ["en", "optician", EYE_TEST],
    ["en", "tuner", "C: You asked us about tuning an upright. Thursday would work."],
    ["es-ES", "cerrajero", "C: Llamo de Lumbreras, por el bombín que hay que cambiar."],
    ["it-IT", "sarta", "C: Mi avevate chiesto per accorciare un cappotto."],
  ] as const)("is matched in %s (%s), also from an unknown number", async (locale, venue, said) => {
    const line = ring(
      ["optician", "tuner", "cerrajero", "sarta"],
      { locale, readCallBack: ringsAbout(VENUES[venue].venueName) },
      HELLO,
      said,
    );
    const matched = await line.match();
    expect(matched).toMatchObject({ data: { matched: true, matchStatus: "corroborated" } });
    for (const { venueName, goal } of Object.values(VENUES))
      for (const secret of [venueName, goal, venue])
        expect(JSON.stringify(matched)).not.toContain(secret);
    expect(await line.end()).toMatchObject({
      errandId: venue,
      matchConfidence: "corroborated_tool",
    });
  });

  test("the reader gets what each of them said, whose number it is, and nothing the tool was told", async () => {
    const line = ring(
      ["optician", "tuner"],
      { number: VENUES.optician.normalizedPhone, readCallBack: async () => null },
      "A: Is that Harbour Lane Opticians, about the eye test?",
      "C: Yes, that's right.",
    );
    await line.match({ venueName: "Harbour Lane Opticians", reference: "GUESSED-1" });
    expect(line.read).toHaveLength(1);
    const { errands, turns } = line.read[0]!;
    expect(turns).toEqual([
      { speaker: "assistant", text: "Is that Harbour Lane Opticians, about the eye test?" },
      { speaker: "venue", text: "Yes, that's right." },
    ]);
    expect(errands.map((errand) => [errand.venueName, errand.isItsNumber])).toEqual(
      expect.arrayContaining([
        ["Harbour Lane Opticians", true],
        ["Pemberton Pianos", false],
      ]),
    );
    expect(errands.flatMap(({ references }) => references)).toEqual(
      expect.arrayContaining(["REF-optician", "REF-tuner"]),
    );
    expect(JSON.stringify(line.read)).not.toContain("GUESSED-1");
  });

  test("is read again only once they have said more", async () => {
    const line = ring(["optician"], { readCallBack: ringsAbout("", "eye test") }, "C: Hello?");
    for (let ask = 0; ask < 2; ask++)
      expect(await line.match()).toMatchObject({ data: { matched: false } });
    expect(line.read).toHaveLength(1);
    line.says(EYE_TEST);
    for (let ask = 0; ask < 2; ask++)
      expect(await line.match()).toMatchObject({ data: { matched: true } });
    expect(line.read).toHaveLength(2);
  });

  test("may be told in any language what the owner still wants to know, and nothing else", async () => {
    const cues = await Promise.all(
      (["optician", "cerrajero", "sarta"] as const).map(async (venue) => {
        const locale = ({ optician: "en", cerrajero: "es-ES", sarta: "it-IT" } as const)[venue];
        const line = ring(
          [venue],
          { locale, readCallBack: ringsAbout() },
          "C: About your request.",
        );
        line.orch.store.updateErrand(venue, {
          acceptedTerms: { price: "35 euros" },
          brief: {
            ...line.orch.getErrand(venue)!.brief!,
            mandate: {
              action: "transaction",
              requested: ["price", "date", "etaOrTime", "confirmationReference"],
            },
          },
        });
        const { data } = (await line.match()) as { data: { safePendingQuestion: string } };
        return data.safePendingQuestion;
      }),
    );
    expect(new Set(cues).size).toBe(1);
    expect(cues[0]).toContain(
      "the appointment date and the appointment time and the confirmation code.",
    );
    // An earlier call had that.
    expect(cues[0]).not.toMatch(/price|35/u);
  });
});

describe("a caller whose words do not show it", () => {
  test.each([
    ["only its number", "C: I had a missed call from this number."],
    ["only a yes to what she said first", "C: Yes, that's right, that's me."],
  ])("is not matched and settles nothing: %s", async (_, said) => {
    const line = ring(
      ["optician"],
      { number: VENUES.optician.normalizedPhone, readCallBack: async () => null },
      "A: Is that about the eye test?",
      said,
    );
    expect(await line.match()).toMatchObject({
      data: { matched: false, matchStatus: "insufficient_corroboration" },
    });
    expect(await line.end()).toBeUndefined();
    expect(line.orch.getErrand("optician")?.state).toBe("awaiting_venue_callback");
  });

  test.each<[string, CallBackReading, string]>([
    ["none fits", null, "insufficient_corroboration"],
    ["several fit", "several", "ambiguous"],
  ])("learns neither how many errands wait nor of whom if %s", async (_, answer, matchStatus) => {
    const pools: Venue[][] = [["optician"], ["optician", "tuner"], ["cerrajero", "sarta", "tuner"]];
    const results = await Promise.all(
      pools.map(async (open) => {
        const line = ring(open, { readCallBack: async () => answer }, HELLO, "C: About your call.");
        const result = await line.match();
        expect(await line.end()).toBeUndefined();
        return result;
      }),
    );
    expect(results[0]).toMatchObject({ data: { matched: false, matchStatus } });
    expect(new Set(results.map((result) => JSON.stringify(result))).size).toBe(1);
    for (const { venueName } of Object.values(VENUES))
      expect(JSON.stringify(results[0])).not.toContain(venueName);
  });

  test("has nothing to be read before they have spoken", async () => {
    const line = ring(["optician"], { readCallBack: ringsAbout() }, HELLO);
    expect(await line.match({ venueName: "Harbour Lane Opticians" })).toMatchObject({
      data: { matched: false },
    });
    expect(line.read).toEqual([]);
  });
});

describe("if nobody can tell while they are on the line", () => {
  const notChecked = {
    data: {
      matched: false,
      matchStatus: "not_checked",
      note: expect.stringMatching(/could not be checked.*report of the call.*check again/su),
    },
  };

  test("a reader that fails is said to have failed, and is asked again", async () => {
    const answers: CallBackReader[] = [
      () => Promise.reject(new Error("No answer")),
      async () => undefined,
      ringsAbout(),
    ];
    const line = ring(
      ["optician"],
      { readCallBack: (...call) => answers.shift()!(...call) },
      EYE_TEST,
    );
    expect(await line.match()).toMatchObject(notChecked);
    expect(line.errors).toHaveLength(1);
    expect(await line.match()).toMatchObject(notChecked);
    expect(await line.match()).toMatchObject({ data: { matched: true } });
  });

  test("a slow reader does not hold the call up, and its answer is there for the next question", async () => {
    const slow = Promise.withResolvers<CallBackReading>();
    const line = ring(
      ["optician"],
      { callBackWaitMs: 1, readCallBack: () => slow.promise },
      EYE_TEST,
    );
    expect(await line.match()).toMatchObject(notChecked);
    slow.resolve(1);
    await slow.promise;
    expect(await line.match()).toMatchObject({ data: { matched: true } });
    expect(line.read).toHaveLength(1);
  });

  test("the errand is still found after the call", async () => {
    let isOver = false;
    const line = ring(
      ["optician", "tuner"],
      {
        callBackWaitMs: 1,
        readCallBack: (...call) =>
          isOver ? ringsAbout("Opticians")(...call) : new Promise(() => {}),
      },
      EYE_TEST,
    );
    expect(await line.match()).toMatchObject(notChecked);
    isOver = true;
    expect(await line.end()).toMatchObject({
      errandId: "optician",
      matchConfidence: "corroborated_transcript",
    });
  });
});

test.each<[string, CallBackReading, string | undefined]>([
  ["nobody can read it then", undefined, "optician"],
  ["it was about another errand after all", 2, undefined],
  ["it was about none of them after all", null, undefined],
])(
  "the whole call has the last word on what was found during it: %s",
  async (_, after, errandId) => {
    let isOver = false;
    const line = ring(
      ["optician", "tuner"],
      {
        readCallBack: async (call, id) => {
          const during = await ringsAbout("Opticians")(call, id);
          if (!isOver || typeof after !== "number") return isOver ? after : during;
          return call.errands.find(({ errand }) => errand !== during)!.errand;
        },
      },
      EYE_TEST,
    );
    expect(await line.match()).toMatchObject({ data: { matched: true } });
    isOver = true;
    expect((await line.end())?.errandId).toBe(errandId);
  },
);

test("a later question that nobody could answer does not lose what was found before", async () => {
  const answers: CallBackReader[] = [ringsAbout()];
  const line = ring(
    ["optician"],
    { readCallBack: async (...call) => answers.shift()?.(...call) },
    EYE_TEST,
  );
  expect(await line.match()).toMatchObject({ data: { matched: true } });
  line.says("C: We have Thursday at five.");
  expect(await line.match()).toMatchObject({ data: { matchStatus: "not_checked" } });
  expect(await line.end()).toMatchObject({ errandId: "optician" });
});

describe("a reading that comes after its time", () => {
  const WRONG_NUMBER = "C: Oh, sorry, I have the wrong number.";
  const PIANO = "C: No, it's Pemberton Pianos, about tuning the upright.";
  /**
   * Each reading waits until the test answers it with a venue, or with whatever a reader gives. The
   * time to wait for one goes by only in `tooLate`.
   */
  function answersByHand(...said: string[]) {
    const clock = stoppedClock();
    cleanups.push(() => clock[Symbol.dispose]());
    const asked: ((answer: Venue | "several" | null | undefined) => Promise<unknown>)[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    const line = ring(
      ["optician", "tuner"],
      {
        callBackWaitMs: 1,
        readCallBack: ({ errands }, _id, signal) => {
          const reading = Promise.withResolvers<CallBackReading>();
          signals.push(signal);
          asked.push((answer) => {
            if (!answer || answer === "several") reading.resolve(answer);
            else {
              const { venueName } = VENUES[answer];
              reading.resolve(errands.find((errand) => errand.venueName === venueName)?.errand);
            }
            return reading.promise;
          });
          return reading.promise;
        },
      },
      ...said,
    );
    const nth = async (index: number) => {
      await until(() => asked.length > index);
      return asked[index]!;
    };
    return {
      ...line,
      signals,
      /** Has the match tool look, and lets the caller wait for it in vain. */
      tooLate: async () => {
        const next = asked.length;
        const matched = line.match();
        await nth(next);
        await clock.pass(1);
        expect(await matched).toMatchObject({ data: { matchStatus: "not_checked" } });
      },
      answer: async (index: number, answer: Venue | "several" | null | undefined) =>
        (await nth(index))(answer),
      isAsked: (index: number) => nth(index),
    };
  }
  const isWaiting = ({ orch }: ReturnType<typeof answersByHand>, ...venues: Venue[]) => {
    for (const venue of venues)
      expect(orch.getErrand(venue)).toMatchObject({
        state: "awaiting_venue_callback",
        alternatePhones: [],
      });
  };

  /** The optician is matched and confirms the appointment. */
  const matchesEyeTest = async (line: ReturnType<typeof answersByHand>) => {
    const confirmed = "C: Yes, tomorrow from 17:00 to 17:30 it is.";
    line.says(confirmed);
    const matched = line.match({
      topic: "their call",
      confirmedAppointmentStatement: confirmed.slice(3),
    });
    await line.answer(0, "optician");
    expect(await matched).toMatchObject({ data: { matched: true } });
  };
  /** The clock of these calls stands still. */
  const DURING = [NOW.toISOString(), NOW.toISOString()] as const;
  const savesEyeTest = async (line: ReturnType<typeof answersByHand>) => {
    await matchesEyeTest(line);
    expect(await line.save(SLOT)).toMatchObject({ data: { eventId: "saved" } });
    expect(line.orch.getErrand("optician")?.calendarEventId).toBe("saved");
  };

  test("does not make a wrong number the call back if nobody can read the whole call", async () => {
    const line = answersByHand(EYE_TEST);
    await line.tooLate();
    line.says(WRONG_NUMBER);
    const ended = line.end();
    await line.isAsked(1);
    await line.answer(0, "optician");
    await line.answer(1, undefined);
    expect(await ended).toBeUndefined();
    isWaiting(line, "optician", "tuner");
  });

  test("does not speak against what the whole call shows", async () => {
    const line = answersByHand(EYE_TEST);
    await line.tooLate();
    line.says(PIANO);
    const ended = line.end();
    await line.isAsked(1);
    await line.answer(0, "optician");
    await line.answer(1, "tuner");
    expect(await ended).toMatchObject({ errandId: "tuner" });
    isWaiting(line, "optician");
  });

  test.each<[string, Venue | undefined, Venue | undefined]>([
    ["and the whole call shows another errand", "tuner", undefined],
    ["and nobody can read the whole call", undefined, "optician"],
  ])("leaves the match from before it, %s", async (_, after, settled) => {
    const line = answersByHand(EYE_TEST, "C: Shall we say tomorrow from 17:00 to 17:30?");
    await savesEyeTest(line);

    line.says(PIANO);
    await line.tooLate();
    const ended = line.end();
    await line.answer(2, after);
    expect((await ended)?.errandId).toBe(settled);
    isWaiting(line, "tuner");
    if (!settled) isWaiting(line, "optician");
  });

  test.each<Venue | undefined>(["tuner", undefined])(
    "leaves both errands open if an appointment was saved for the one before (whole call: %s)",
    async (after) => {
      const line = answersByHand(EYE_TEST);
      await savesEyeTest(line);

      line.says(PIANO);
      const other = line.match();
      await line.answer(1, "tuner");
      expect(await other).toMatchObject({ data: { matched: true } });
      const ended = line.end();
      await line.answer(2, after);
      // The call is reported by itself then, and the report names the appointment.
      expect(await ended).toBeUndefined();
      isWaiting(line, "optician", "tuner");
      expect(line.orch.store.openWithEventFrom(...DURING)).toMatchObject([
        { errand: { errandId: "optician" }, isConfirmed: true },
      ]);
    },
  );

  test("waits for an appointment that is still being saved for the one before", async () => {
    const line = answersByHand(EYE_TEST);
    const release = line.holdCalendar();
    await matchesEyeTest(line);
    const saving = line.save(SLOT);
    await until(() => !!line.saved.length);

    line.says(PIANO);
    const other = line.match();
    await line.answer(1, "tuner");
    await other;
    const ended = line.end();
    // What the report of the call can name, which is written then.
    const named = ended.then(() => line.orch.store.openWithEventFrom(...DURING));
    await line.answer(2, "tuner");
    await Bun.sleep(0);
    release();
    expect(await ended).toBeUndefined();
    expect(await named).toMatchObject([{ errand: { errandId: "optician" }, isConfirmed: true }]);
    await saving;
    isWaiting(line, "optician", "tuner");
    expect(line.orch.getErrand("tuner")?.brief?.earlierCommitment).toBeUndefined();
  });

  test.each<[string, Venue | null | "several", Venue[]]>([
    ["is about nothing after all", null, ["optician"]],
    ["may be about any of them", "several", ["optician", "tuner"]],
  ])("leaves in doubt what it may have changed if the whole call %s", async (_, whole, left) => {
    const line = answersByHand(EYE_TEST);
    const doubted = toChange(line);
    await matchesEyeTest(line);
    line.says(PIANO);
    const ended = line.end();
    await line.answer(1, whole);
    expect(await ended).toBeUndefined();
    expect(doubted()).toEqual(left);
  });

  test("leaves in doubt what an appointment was saved for as well", async () => {
    const line = answersByHand(EYE_TEST);
    const doubted = toChange(line);
    await savesEyeTest(line);
    line.says(PIANO);
    const other = line.match();
    await line.answer(1, "tuner");
    await other;
    const ended = line.end();
    await line.answer(2, "tuner");
    await ended;
    expect(doubted()).toEqual(["optician", "tuner"]);
  });

  test.each<[string, Venue[]]>([
    ["was matched to", ["optician"]],
    ["has not been matched to", []],
  ])("leaves in doubt what it %s if Overseer stops meanwhile", async (_, left) => {
    const ledger = new Ledger(":memory:");
    cleanups.push(() => ledger.close());
    const readCallBack = ringsAbout(VENUES.optician.venueName);
    const line = ring(
      ["optician", "tuner"],
      { store: ledger.phoneErrands, readCallBack },
      EYE_TEST,
    );
    const doubted = toChange(line);
    if (left.length) await line.match();
    line.orch.close();
    expect(doubted()).toEqual(left);
  });

  test("counts for nobody once they have said more, and is stopped then", async () => {
    const line = answersByHand(EYE_TEST);
    const first = line.match();
    await line.isAsked(0);
    line.says(PIANO);
    const second = line.match();
    await line.answer(1, "tuner");
    await line.answer(0, "optician");
    expect(await second).toMatchObject({ data: { matched: true } });
    expect(await first).toMatchObject({ data: { matchStatus: "not_checked" } });
    expect(line.signals.map((signal) => signal?.aborted)).toEqual([true, false]);
    const ended = line.end();
    expect(line.signals[1]?.aborted).toBe(true);
    await line.answer(2, undefined);
    expect(await ended).toMatchObject({ errandId: "tuner" });
  });
});

describe("an appointment that a caller wants saved", () => {
  test.each([
    ["en", "optician", "Yes, tomorrow from 17:00 to 17:30."],
    ["es-ES", "cerrajero", "Sí, mañana de 17:00 a 17:30."],
    ["it-IT", "sarta", "Sì, domani dalle 17:00 alle 17:30."],
  ] as const)("is saved for the errand they ring about, in %s", async (locale, venue, said) => {
    const line = ring([venue], { locale, readCallBack: ringsAbout() }, `C: ${said}`);
    const args = { topic: "their call", confirmedAppointmentStatement: said };
    expect(await line.match(args)).toMatchObject({ data: { matched: true } });
    // Only at the time that they said.
    expect(
      await line.save({ ...SLOT, end: new Date(2026, 11, 31, 19).toISOString() }),
    ).toMatchObject({ kind: "denied" });
    expect(await line.save(SLOT)).toMatchObject({ data: { eventId: "saved" } });
    expect(line.orch.getErrand(venue)?.calendarEventId).toBe("saved");
  });

  test.each([STRANGE_NUMBER, "+390550000009"])(
    "is saved like any other if they ring about no errand (%s)",
    async (number) => {
      const line = ring(
        ["optician"],
        { number, readCallBack: async () => null },
        "C: Can I see the flat on Thursday at five?",
      );
      expect(await line.save()).toMatchObject({ data: { eventId: "saved" } });
      expect(line.saved).toHaveLength(1);
      expect(line.orch.getErrand("optician")?.calendarEventId).toBeFalsy();
    },
  );

  test.each<[string, CallBackReader, string]>([
    ["they ring about one", ringsAbout(), "Verify the callback"],
    ["it could be several", async () => "several", "Verify the callback"],
    ["nobody could tell", async () => undefined, "could not be checked"],
    ["it takes too long to tell", () => new Promise(() => {}), "could not be checked"],
  ])("is not saved past the errands that wait if %s", async (what, readCallBack, reason) => {
    const isSlow = what === "it takes too long to tell";
    const line = ring(
      ["optician"],
      { ...(isSlow && { callBackWaitMs: 1 }), readCallBack },
      EYE_TEST,
    );
    expect(await line.save()).toMatchObject({
      kind: "denied",
      reason: expect.stringContaining(reason),
    });
    expect(line.saved).toEqual([]);
  });
});
