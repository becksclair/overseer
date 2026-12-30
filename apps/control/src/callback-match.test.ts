import { afterEach, describe, expect, test } from "bun:test";
import { type EventEnvelope, voiceTurnId } from "@overseer/protocol";
import type { CallBack, CallBackReader, CallBackReading } from "./callback-reader.ts";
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
      readCallBack: (call, id) => {
        read.push(call);
        return readCallBack(call, id);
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
      return { kind: "untrusted", source: "pa_calendar", data: { eventId: "saved" } };
    },
  });
  return {
    orch,
    read,
    errors,
    saved,
    says: (line: string) => void events.push(turn(line)),
    match: (args: object = { topic: "their call" }) =>
      tool.invoke(matchPendingCallbackToolName, args, { toolCallId: "match" }),
    save: () =>
      calendar.invoke(
        paCalendarCreateEventToolName,
        { title: "Visit", start: "2027-01-07T16:00:00Z", end: "2027-01-07T16:30:00Z" },
        { toolCallId: "save" },
      ),
    end: () => orch.handleInboundCallEnded({ ...call, events }),
  };
}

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

  test("agrees to nothing in Italian, where the answer is only read after the call", async () => {
    const line = ring(
      ["sarta"],
      { locale: "it-IT", readCallBack: ringsAbout() },
      "C: Per il cappotto sono trentacinque euro.",
    );
    expect(await line.match()).toMatchObject({
      data: { matched: true, safePendingQuestion: expect.stringContaining("Agree to nothing") },
    });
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

describe("an appointment that a caller wants saved", () => {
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
