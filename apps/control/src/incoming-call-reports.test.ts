import { expect, spyOn, test } from "bun:test";
import { loadBundledPersonas } from "@overseer/personas";
import {
  PHONE_INBOX_SUMMARY_MAX,
  type PhoneErrandBriefSnapshot,
  type PhoneInboxItem,
} from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { z } from "zod";
import type { AppointmentChange, AppointmentReader, AppointmentReading } from "./booking-reader.ts";
import { connect, enrollPhone, onCleanup, useBrainDaemon } from "./brain-driver-daemon.ts";
import { isInCallersReport } from "./caller-messages.ts";
import {
  createIncomingCallReader,
  type IncomingCall,
  type IncomingCallReader,
} from "./call-summary.ts";
import { FakePhoneRealtime, openCall } from "./phone-runtime-fixture.ts";
import { buildPhoneCallContextBlock } from "./phone-call-prompt.ts";
import type { PhoneLinePassphraseStore } from "./phone-line-passphrase.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { startTypedWork } from "./typed-work-fixture.ts";
import { ringsAbout, settlesOn } from "./outbound-errand-fixture.ts";
import { paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";

useBrainDaemon();

const NUMBER = "+390550000001";
const SAID = [
  "caller: Buongiorno, sono Tullio della Bottega dei Limoni.",
  "assistant: Buongiorno, mi dica.",
  "caller: La lampada è pronta, sono quaranta euro. Chiudiamo alle sei.",
];
const REPORT =
  "Tullio of Bottega dei Limoni says the lamp is ready. It costs €40, and they close at 6.";
const readsAs =
  (report: string, isSpam = false): IncomingCallReader =>
  async () => ({ report, isSpam });

/** The owner has a conversation, and other people ring the phone line. */
async function phoneLine(
  readIncomingCall?: IncomingCallReader,
  { persona, ...options }: Partial<OperatorRuntimeOptions> & { persona?: string } = {},
) {
  const voice = new FakePhoneRealtime();
  const work = await startTypedWork({
    openAiRealtime: voice,
    ...(readIncomingCall && { readIncomingCall }),
    ...options,
  });
  enrollPhone(work.ledger, "phone");
  const mac = await work.owner("mac");
  await mac.say("before", "Good morning", [], []);
  if (persona)
    work.ledger.database.run(
      "UPDATE session_persona_snapshots SET snapshot_json = ? WHERE session_id = 'mac'",
      [JSON.stringify(loadBundledPersonas().get(persona))],
    );
  const items = (): PhoneInboxItem[] => work.ledger.phoneErrands.listInboxItems();
  return Object.assign(work, {
    mac,
    voice,
    items,
    async ring({
      id = "phone-line-1",
      number = NUMBER,
      callDirection = "inbound",
      leg = `rtc_${id}`,
      socket,
    }: {
      id?: string;
      number?: string | null;
      callDirection?: "inbound" | "outbound";
      /** The connections to the provider and the phone, if the session had another call. */
      leg?: string;
      socket?: Awaited<ReturnType<typeof connect>>;
    } = {}) {
      const desktopAttemptId = crypto.randomUUID();
      const answered = { answerSdp: "v=0\r\nanswer", providerSessionId: leg };
      const line =
        socket ??
        (await connect(work.runtime.port!, id, {
          type: "start",
          owner: "desktop",
          sessionChannel: "phone_call",
          callerNumber: number,
          callDirection,
        }));
      if (!socket) onCleanup(() => line.close());
      const connects = () =>
        openCall(work.runtime, id, line.epoch, {
          sessionChannel: "phone_call",
          desktopAttemptId,
          ...(socket && { callerNumber: number, callDirection }),
        });
      const create = spyOn(voice, "createCall").mockImplementationOnce(async (input) => {
        voice.created.push(input);
        return answered;
      });
      await connects();
      create.mockRestore();
      const end = async (reason?: string) => {
        const ended = { sessionId: id, connectionEpoch: line.epoch, desktopAttemptId, reason };
        expect((await openAiCall(work.runtime, "DELETE", ended)).ok).toBe(true);
      };
      let startMs = 0;
      return {
        socket: line,
        async say(...turns: string[]) {
          for (const turn of turns) {
            const [role, text] = turn.split(": ", 2) as [string, string];
            await work.runtime.recordPhoneTurn({
              voiceSessionId: id,
              providerSessionId: leg,
              role: role === "caller" ? "user" : "assistant",
              text,
              startMs: (startMs += 1_000),
            });
          }
        },
        hangUp: () => end(),
        loseMedia: () => end("media-recovery"),
        /** Its media is lost, and nothing replaces it. */
        async hangUpAfterReconnectFailed() {
          await end("media-recovery");
          const failing = spyOn(voice, "createCall").mockRejectedValueOnce(new Error("No line"));
          await expect(connects()).rejects.toThrow("OpenAI call failed");
          failing.mockRestore();
          await end();
        },
        /** Its media is lost, and they hang up while it is being replaced. */
        async hangUpWhileReconnecting() {
          await end("media-recovery");
          const isUnderWay = Promise.withResolvers<void>();
          const replacing = spyOn(voice, "createCall").mockImplementationOnce(({ signal }) => {
            isUnderWay.resolve();
            return new Promise((_, reject) =>
              signal!.addEventListener("abort", () => reject(new Error("Aborted"))),
            );
          });
          const isConnected = connects().then(
            () => true,
            () => false,
          );
          await isUnderWay.promise;
          await end();
          expect(await isConnected).toBe(false);
          replacing.mockRestore();
        },
      };
    },
    /** What the chat of the owner says about calls. */
    told: () =>
      work.ledger
        .replay("mac", 0)
        .events.flatMap((event) =>
          event.type === "AssistantTurnFinal" && event.source === "system"
            ? event.payload.text
            : [],
        ),
    reported: () =>
      work.ledger.database
        .query<{ reported: string | null }, []>("SELECT reported FROM incoming_calls")
        .all()
        .map(({ reported }) => reported),
  });
}
const PROMISES = {
  en: "- After this call Rebecca gets a report",
  "es-ES": "- Después de esta llamada, Rebecca recibe un informe",
  "it-IT": "- Dopo questa telefonata Rebecca riceve un resoconto",
} as const;
/** What she offers a caller to pass on. */
const RELAYS = {
  en: ["take a message for Rebecca", "what they have offered along for her"],
  "es-ES": ["tomar un recado para Rebecca", "Apunta eso y lo que ha ofrecido y pásaselo"],
  "it-IT": [
    "prendere un messaggio per Rebecca",
    "Prendi nota di questo e di quello che ha offerto e riferiscilo",
  ],
} as const;
/** What the voice was told as the last call began. */
const liveRulesOf = ({ voice }: Awaited<ReturnType<typeof phoneLine>>) =>
  voice.created.at(-1)!.persona.effectiveLiveInstructions;
const isReported = (line: Awaited<ReturnType<typeof phoneLine>>, count = 1) =>
  until(() => line.reported().length === count && !line.reported().includes(null));

test("the owner gets what a caller wanted, with the conversation below it, and hears of it once", async () => {
  const line = await phoneLine(readsAs(REPORT));
  const call = await line.ring();
  await call.say(...SAID);
  expect(line.told()).toEqual([]);
  await call.hangUp();
  await isReported(line);

  expect(line.told()).toEqual([expect.stringContaining(`Somebody called from ${NUMBER}.`)]);
  expect(line.told()[0]).toEndWith(REPORT);
  const [item, ...others] = line.items();
  expect(others).toEqual([]);
  expect(item).toMatchObject({
    kind: "call_summary",
    sessionId: "mac",
    callSessionId: "phone-line-1",
    title: `Call from ${NUMBER}`,
    summary: REPORT,
    priority: "high",
    state: "unread",
  });
  expect(item!.scrubbedTranscript?.map(({ role, text }) => `${role}: ${text}`)).toEqual(SAID);
  const response = await fetch(`http://127.0.0.1:${line.runtime.port}/v1/phone-inbox`);
  expect(await response.json()).toMatchObject({ unreadCount: 1 });

  const [next] = await line.mac.say("next", "Anything new?", [], []);
  expect(next!.text).toContain(REPORT);
  const [later] = await line.mac.say("later", "And the weather?", [], []);
  expect(later!.text.split("<<<caller")).toHaveLength(2);
  await line.restart();
  expect(line.told()).toHaveLength(1);
});

test("the owner reads the code that a caller gave, with the rest of the line", async () => {
  const said = "PIN = 4471. OTP = 480216, valido fino a giovedì.";
  const line = await phoneLine(readsAs(REPORT));
  const call = await line.ring();
  await call.say(`caller: ${said}`);
  await call.hangUp();
  await isReported(line);
  expect(line.items()[0]!.scrubbedTranscript?.map(({ text }) => text)).toEqual([said]);
});

test.each([
  ["has nothing to say", async () => undefined],
  [
    "fails",
    async () => {
      throw new Error("Out of reach");
    },
  ],
  ["is missing", undefined],
])("the call itself is shown if its reader %s", async (_, read) => {
  const line = await phoneLine(read);
  const call = await line.ring();
  await call.say(...SAID);
  await call.hangUp();
  await isReported(line);
  for (const turn of SAID) expect(line.told()[0]).toContain(turn.split(": ")[1]!);
  expect(line.told()[0]).toContain("> Caller: Buongiorno");
  expect(line.items()[0]!.scrubbedTranscript).toHaveLength(SAID.length);
});

test("a caller who hangs up without a word is told in a line, and alerts nobody", async () => {
  const line = await phoneLine(readsAs(REPORT));
  await (await line.ring({ number: null })).hangUp();
  await isReported(line);
  expect(line.told()).toHaveLength(1);
  expect(line.told()[0]).toContain("Somebody called without showing a number.");
  expect(line.told()[0]).toContain("None of their words were recorded.");
  expect(line.items()).toMatchObject([{ priority: "normal" }]);
});

test("an unwanted call is there to read, but alerts nobody and is not brought up", async () => {
  const line = await phoneLine(readsAs("Someone tried to sell you a boat.", true));
  const call = await line.ring();
  await call.say("caller: You have won a boat.");
  await call.hangUp();
  await isReported(line);
  expect(line.told()[0]).toEndWith("Someone tried to sell you a boat.");
  expect(line.items()).toMatchObject([{ priority: "normal" }]);
  const [next] = await line.mac.say("next", "Anything new?", [], []);
  expect(next!.text).not.toContain("boat");
});

test.each(["during the call", "once its media is lost", "while it is summed up"])(
  "a call is told once if the daemon stops %s",
  async (when) => {
    const [reading, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let isFirst = when === "while it is summed up";
    const line = await phoneLine(async () => {
      if (isFirst) {
        isFirst = false;
        reading.resolve();
        await release.promise;
      }
      return { report: REPORT, isSpam: false };
    });
    const call = await line.ring();
    await call.say(...SAID);
    if (when === "once its media is lost") await call.loseMedia();
    if (isFirst) {
      await call.hangUp();
      await reading.promise;
    }
    await line.restart(() => {
      expect(line.told()).toEqual([]);
      release.resolve();
    });
    await isReported(line);
    expect(line.told()).toEqual([expect.stringContaining(REPORT)]);
    expect(line.items()).toHaveLength(1);
  },
);

test("a call from the number of an open errand says so and settles nothing", async () => {
  const line = await phoneLine(readsAs(REPORT, true));
  const errand = line.ledger.phoneErrands.createErrand({
    errandId: "lamp",
    originatingSessionId: "mac",
    venueName: "Bottega dei Limoni",
    normalizedPhone: NUMBER,
    goal: "Ask when the lamp is ready.",
    state: "awaiting_venue_callback",
    createdAt: new Date().toISOString(),
  });
  const call = await line.ring();
  await call.say(...SAID);
  await call.hangUp();
  await isReported(line);
  expect(line.items()[0]!.summary).toContain("The number belongs to Bottega dei Limoni");
  expect(line.items()[0]!.summary).toContain("Ask when the lamp is ready.");
  // The conversation is also on the phone that carries the line.
  expect(line.told()[0]).toContain("You are still waiting for an answer from this number.");
  expect(line.told()[0]).not.toContain("when the lamp is ready");
  expect(line.ledger.phoneErrands.getErrand("lamp")).toEqual(errand);
  // Whatever the reader made of it, they wait for this one.
  expect(line.items()).toMatchObject([{ priority: "high" }]);
});

const SHOP = "+34910000001";
const REPAIR = [
  "caller: This is Talleres Quebrada about the bicycle repair, ticket Q-7731.",
  "assistant: Go ahead.",
  "caller: The repair is finished. It costs 40 euros, and you can collect it tomorrow at five.",
];
const repair = (line: Awaited<ReturnType<typeof phoneLine>>) =>
  line.ledger.phoneErrands.createErrand({
    errandId: "repair",
    originatingSessionId: "mac",
    venueName: "Talleres Quebrada",
    normalizedPhone: SHOP,
    goal: "Ask when the bicycle repair, ticket Q-7731, is finished.",
    state: "awaiting_venue_callback",
    createdAt: new Date().toISOString(),
  });

test.each(["hangUp", "hangUpWhileReconnecting", "hangUpAfterReconnectFailed"] as const)(
  "a call back that settles an errand is told by that errand alone (%s)",
  async (hangUp) => {
    const line = await phoneLine(readsAs(REPORT), { readCallBack: ringsAbout() });
    repair(line);
    const call = await line.ring({ number: SHOP });
    await call.say(...REPAIR);
    await call[hangUp]();
    await isReported(line);
    expect(line.reported()).toEqual(["errand"]);
    expect(line.items()).toMatchObject([{ kind: "callback_update", errandId: "repair" }]);
    await line.restart();
    expect(line.items()).toHaveLength(1);
  },
);

test.each([
  ["sky", true, "Nobody said when it ends, so the end is an estimate."],
  ["sky", false, ""],
  ["marta", true, "Nadie dijo cuándo termina, así que la hora de fin es una estimación."],
])(
  "an appointment saved on the call for the owner of %s, its end an estimate: %p",
  async (persona, isEndEstimated, says) => {
    const slot = { start: "2099-01-07T17:00:00Z", end: "2099-01-07T18:30:00Z" };
    const line = await phoneLine(readsAs(REPORT), {
      persona,
      phoneTimeZone: "UTC",
      readAppointment: settlesOn(slot, isEndEstimated),
    });
    const call = await line.ring();
    await call.say(...SAID);
    const calendar = line.runtime.outboundErrands.wrapPhoneCalendarBinding("phone-line-1", {
      tools: [],
      invoke: async () => ({
        kind: "untrusted",
        source: "pa_calendar",
        data: { eventId: "event-1", ...slot },
      }),
    });
    // The same times can be written in another way, and are still one appointment.
    for (const [start, end] of [
      [slot.start, slot.end],
      ["2099-01-07T18:00:00+01:00", "2099-01-07T19:30:00+01:00"],
    ])
      expect(
        await calendar.invoke(
          paCalendarCreateEventToolName,
          { start, end },
          { toolCallId: "save" },
        ),
      ).toMatchObject({ data: { eventId: "event-1" } });
    await call.hangUp();
    await isReported(line);
    for (const text of [line.items()[0]!.summary, line.told()[0]!]) {
      expect(text).toContain(REPORT);
      expect(text.split("17:00–18:30")).toHaveLength(2);
      if (isEndEstimated) expect(text).toContain(says);
      else expect(text).not.toContain("estimate");
    }
  },
);

/** What an errand needs so that something may be booked for it. */
const bookable: PhoneErrandBriefSnapshot = {
  goal: "Have the bicycle repaired.",
  orderOrDetails: "Ticket Q-7731",
  venueName: "Talleres Quebrada",
  phoneNumber: SHOP,
  targetLanguage: "en",
  personaId: "kate-public",
  personaDisplayName: "Kate",
  officialBusiness: false,
  clientNameForExternalParty: "Alex",
  mandate: { action: "transaction" },
};
const VISIT = { start: "2099-01-07T17:00:00Z", end: "2099-01-07T18:30:00Z" };
/** A call on which she asks to save `VISIT` and somebody has to read first whether that was agreed. */
async function asksToSave(
  readAppointment: AppointmentReader,
  {
    answer = { kind: "untrusted", data: { eventId: "event-1", ...VISIT } },
    read = readsAs(REPORT),
    number,
    said = SAID,
    errand,
    ...options
  }: Partial<OperatorRuntimeOptions> & {
    persona?: string;
    answer?: object;
    read?: IncomingCallReader;
    number?: string;
    said?: string[];
    errand?: (line: Awaited<ReturnType<typeof phoneLine>>) => void;
  } = {},
) {
  const saves: { args: unknown; id: string | undefined }[] = [];
  const line = await phoneLine(read, {
    phoneTimeZone: "UTC",
    phoneCallControl: { async endCall() {}, async sendDtmf() {} },
    phoneCalendar: () => ({
      tools: [
        {
          name: paCalendarCreateEventToolName,
          description: "Save it",
          inputSchema: z.looseObject({}),
        },
      ],
      invoke: async (_name, args, { calendarEventId }) => {
        saves.push({ args, id: calendarEventId });
        return answer;
      },
    }),
    readAppointment,
    ...options,
  });
  errand?.(line);
  const call = await line.ring({ number });
  await call.say(...said);
  line.voice.active.add("phone-line-1");
  line.follow([[paCalendarCreateEventToolName, { title: "Visit", ...VISIT }], "answers"]);
  await line.runtime.handleOpenAiFunctionCall({
    voiceSessionId: "phone-line-1",
    providerSessionId: "rtc_phone-line-1",
    providerCallId: "ask",
    name: "delegate_to_operator",
    instruction: "Save the visit",
  });
  return { line, call, saves };
}

test.each<[string, object, AppointmentReading | undefined, string]>([
  [
    "sky",
    { kind: "untrusted", data: { eventId: "event-1", calendarName: "Family", ...VISIT } },
    undefined,
    '7 January 2099 at 17:00–18:30 is in your calendar "Family". It was not checked against what was said on the call.',
  ],
  [
    "marta",
    { kind: "untrusted", data: { eventId: "event-1", ...VISIT } },
    undefined,
    "está en tu calendario. No se ha comprobado con lo que se dijo en la llamada.",
  ],
  [
    "sky",
    { kind: "unavailable", unconfirmed: true },
    undefined,
    "the calendar has not confirmed it, so please check whether it is there. It was not checked",
  ],
  ["sky", { kind: "unavailable" }, undefined, "could not be saved to your calendar. It was not"],
  [
    "sky",
    {},
    { appointment: "none" },
    "was not saved to your calendar, because what was said on the call does not settle it.",
  ],
])(
  "an appointment that nobody had read by the end of the call is in the report (%s, %j, %j)",
  async (persona, answer, afterCall, words) => {
    const asked = Promise.withResolvers<void>();
    const isOver = Promise.withResolvers<void>();
    let readings = 0;
    const read: IncomingCall[] = [];
    const { line, call, saves } = await asksToSave(
      async () => {
        if (++readings > 1) return afterCall;
        asked.resolve();
        await isOver.promise;
        return undefined;
      },
      {
        persona,
        answer,
        async read(heard) {
          read.push(heard);
          return { report: REPORT, isSpam: true };
        },
      },
    );
    await asked.promise;
    await call.hangUp();
    isOver.resolve();
    await isReported(line);
    expect(saves).toMatchObject(afterCall ? [] : [{ args: VISIT }]);
    // It alerts them although the reader takes the call for spam.
    expect(line.items()).toMatchObject([{ priority: "high" }]);
    for (const text of [line.items()[0]!.summary, line.told()[0]!]) expect(text).toContain(words);
    expect(read[0]!.appointments).toMatchObject([expect.stringContaining(words)]);
  },
);

test.each(["before", "after"])(
  "an appointment that waits as she hangs up is the errand's, if the line goes %s it is read",
  async (when) => {
    const asked = Promise.withResolvers<void>();
    const isOver = Promise.withResolvers<undefined>();
    let readings = 0;
    const { line, call, saves } = await asksToSave(
      async () => {
        if (++readings > 1) return undefined;
        asked.resolve();
        return isOver.promise;
      },
      {
        readCallBack: ringsAbout(),
        number: SHOP,
        said: REPAIR,
        errand: (to) => {
          repair(to);
          to.ledger.phoneErrands.updateErrand("repair", {
            brief: bookable,
            updatedAt: new Date().toISOString(),
          });
        },
      },
    );
    await asked.promise;
    await line.runtime.invokePhoneCallTool({
      sessionId: "phone-line-1",
      name: "end_phone_call",
      arguments: { reason: "Done" },
    });
    if (when === "before") await call.hangUp();
    isOver.resolve(undefined);
    await until(() => line.items().length > 0);
    if (when === "after") await call.hangUp();
    await isReported(line);

    expect(saves).toMatchObject([{ args: VISIT }]);
    expect(line.ledger.phoneErrands.getErrand("repair")?.calendarEventId).toBe("event-1");
    expect(line.reported()).toEqual(["errand"]);
    expect(line.items()).toMatchObject([{ kind: "callback_update", errandId: "repair" }]);
    const report = line.items()[0]!.summary;
    expect(report).toContain("17:00–18:30. It was not checked against what was said on the call.");
    expect(report).not.toContain("No event was saved");
  },
);

test.each<[string, AppointmentReading | undefined, number, string]>([
  ["nobody can read", undefined, 1, "17:00–18:30 is in your calendar. It was not checked"],
  [
    "was not agreed",
    { appointment: "none" },
    0,
    "was not saved to your calendar, because what was said",
  ],
])(
  "an appointment that waits as the daemon is killed and that %s is dealt with by the next one",
  async (_what, afterwards, count, words) => {
    let isDown = false;
    const { line, saves } = await asksToSave(async () => (isDown ? afterwards : undefined), {
      // What she was at when it was killed is not what the report has to wait for.
      callWorkWaitMs: 1,
    });
    const kept = () =>
      line.ledger.database
        .query<{ appointments: string | null }, []>("SELECT appointments FROM incoming_calls")
        .get()!.appointments;
    await until(() => !!kept()?.includes('"waiting"'));
    expect(saves).toEqual([]);

    await line.kill(undefined, () => (isDown = true));
    await isReported(line);
    expect(saves).toHaveLength(count);
    for (const text of [line.items()[0]!.summary, line.told()[0]!]) expect(text).toContain(words);
    expect(kept()).not.toContain('"args"');
    await line.kill();
    expect(line.items()).toHaveLength(1);
    expect(saves).toHaveLength(count);
  },
);

test.each([
  ["saved during it", NUMBER],
  ["saved during it", null],
  ["saved before it", NUMBER],
  ["turned down", NUMBER],
  ["sent and not answered", NUMBER],
] as const)(
  "an appointment %s for an errand that the call did not settle (%s)",
  async (when, number) => {
    const given: unknown[] = [];
    const read = readsAs(REPORT, true);
    const line = await phoneLine((...call) => (given.push(call[0].hasOpenErrand), read(...call)), {
      readCallBack: async () => null,
    });
    const { phoneErrands } = line.ledger;
    repair(line);
    const effect = "calendar_upsert:repair";
    const save = (at: string) => {
      phoneErrands.claimEffect(effect, "repair", "calendar_upsert", "visit", at);
      // Otherwise the calendar has yet to answer.
      if (when === "turned down") phoneErrands.failEffect(effect);
      else if (when !== "sent and not answered") phoneErrands.completeEffect(effect, "event-1", at);
    };
    if (when === "saved before it") save(new Date(Date.now() - 60_000).toISOString());
    const call = await line.ring({ number });
    await call.say(...SAID);
    if (when !== "saved before it") save(new Date().toISOString());
    await call.hangUp();
    await isReported(line);

    const isSaved = when === "saved during it";
    const isTried = when !== "saved before it";
    expect(given).toEqual([isTried || undefined]);
    const [report] = line.items();
    expect(
      report!.summary.includes("saved to your calendar on this call for Talleres Quebrada"),
    ).toBe(isSaved);
    expect(line.told()[0]!.includes("An appointment was saved to your calendar")).toBe(isSaved);
    const isUnconfirmed = isTried && !isSaved;
    expect(report!.summary.includes("for Talleres Quebrada, but the calendar has not")).toBe(
      isUnconfirmed,
    );
    expect(line.told()[0]!.includes("the calendar has not confirmed it")).toBe(isUnconfirmed);
    expect(line.told()[0]).not.toContain("Quebrada");
    // It alerts them, also if the call itself was unwanted.
    expect(report!.priority === "high").toBe(isTried);
    expect(phoneErrands.getErrand("repair")?.state).toBe("awaiting_venue_callback");
  },
);

/** The owner's phone shares a calendar with one entry in it. */
function sharesCalendar(entry: object) {
  const changed: object[] = [];
  const change = (what: string) => async (asked: object) => {
    changed.push({ what, ...asked });
    return { kind: "untrusted", data: { [what]: true } };
  };
  const data = { readings: [{ events: [entry] }] };
  return {
    changed,
    options: {
      phoneAppointments: { isThere: () => true, save: change("saved"), remove: change("removed") },
      phoneReadings: { bind: () => ({ tools: [], invoke: async () => ({ data }) }) },
    } as unknown as Partial<OperatorRuntimeOptions>,
  };
}

test.each<[string, AppointmentChange, number | "missing" | "unclear", object[], string]>([
  [
    "moves",
    {
      change: "moved",
      earlier: "The check-up on Thursday",
      start: "2099-01-20T09:30:00+01:00",
      end: "2099-01-20T10:15:00+01:00",
    },
    1,
    [{ what: "saved", event: "7@1@abcdef01", which: "this", start: "2099-01-20T09:30:00+01:00" }],
    '"Teeth" has moved in your calendar, from Wednesday, 14 January 2099, 10:00–10:45 to Tuesday, 20 January 2099, 09:30–10:15.',
  ],
  [
    "cancels",
    { change: "cancelled", earlier: "The check-up on Thursday" },
    1,
    [{ what: "removed", event: "7@1@abcdef01", which: "this" }],
    '"Teeth" on Wednesday, 14 January 2099, 10:00–10:45 has been taken out of your calendar.',
  ],
  [
    "cancels something that fits nothing",
    { change: "cancelled", earlier: "A massage" },
    "missing",
    [],
    "no entry in your calendar fits it, so I changed nothing there.",
  ],
  [
    "cancels one of two",
    { change: "cancelled", earlier: "A check-up" },
    "unclear",
    [],
    "it is not clear which entry in your calendar that is, so I changed nothing there.",
  ],
])("somebody who rings and %s has the calendar follow", async (_what, change, found, did, told) => {
  const { changed, options } = sharesCalendar({
    event: "7@1@abcdef01",
    title: "Teeth",
    start: "2099-01-14T10:00:00+01:00",
    endExclusive: "2099-01-14T10:45:00+01:00",
  });
  const line = await phoneLine(readsAs(REPORT), {
    ...options,
    readAppointmentChange: async () => change,
    readEarlierEntry: async () => found,
  });
  const call = await line.ring();
  await call.say(...SAID);
  await call.hangUp();
  await isReported(line);

  expect(changed).toEqual(did);
  expect(line.told()[0]).toContain(told);
  expect(line.items()[0]).toMatchObject({
    priority: "high",
    summary: expect.stringContaining(told),
  });
});

test("an Italian call back is told by the errand it settles, once it has been read", async () => {
  const [reading, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const line = await phoneLine(readsAs(REPORT), {
    readCallBack: async ({ errands, turns }) => {
      expect(turns.map(({ text }) => text)).toEqual(SAID.map((said) => said.split(": ")[1]!));
      reading.resolve();
      await release.promise;
      return errands[0]!.errand;
    },
    judgeCallback: async () => ({ verdict: "answered", evidence: 2, commitment: "none" }),
    summarizeCall: async ({ caller }) => `${caller} heard that the lamp is ready.`,
  });
  line.ledger.phoneErrands.createErrand({
    errandId: "lamp",
    originatingSessionId: "mac",
    venueName: "Bottega dei Limoni",
    normalizedPhone: NUMBER,
    goal: "Ask when the lamp is ready.",
    state: "awaiting_venue_callback",
    createdAt: new Date().toISOString(),
  });
  const call = await line.ring({ number: null });
  await call.say(...SAID);
  await call.hangUp();
  await reading.promise;
  // Until it is known what they rang about, nothing is told.
  expect(line.reported()).toEqual([null]);
  release.resolve();
  await isReported(line);
  expect(line.reported()).toEqual(["errand"]);
  expect(line.ledger.phoneErrands.getErrand("lamp")?.state).toBe("confirmed");
  expect(line.items()).toMatchObject([
    {
      kind: "callback_update",
      errandId: "lamp",
      summary: expect.stringMatching(/^(Kate|Marta) [A-Z]\w+ heard/u),
    },
  ]);
});

test("an errand takes nothing from an earlier call in the same session", async () => {
  const line = await phoneLine(readsAs(REPORT));
  const first = await line.ring({ number: SHOP });
  await first.say(...REPAIR);
  await first.hangUp();
  await isReported(line);
  const errand = repair(line);
  const second = await line.ring({ number: SHOP, leg: "rtc_second", socket: first.socket });
  await second.say("caller: I have a parcel for the third floor.");
  await second.hangUp();
  await isReported(line, 2);
  expect(line.reported()).toEqual(["told", "told"]);
  expect(line.ledger.phoneErrands.getErrand("repair")).toEqual(errand);
});

test("two calls in one session are told apart, also while the first is summed up", async () => {
  const [reading, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const line = await phoneLine(async ({ number, turns }) => {
    if (number === NUMBER) {
      reading.resolve();
      await release.promise;
    }
    return { report: `${number}: ${turns.map(({ text }) => text).join(" ")}`, isSpam: false };
  });
  const first = await line.ring();
  await first.say("caller: The lamp is ready.");
  await first.hangUp();
  await reading.promise;
  const second = await line.ring({ number: SHOP, leg: "rtc_second", socket: first.socket });
  await second.say("caller: The bicycle is ready.");
  release.resolve();
  await until(() => line.told().length === 1);
  expect(line.reported()).toEqual(["told", null]);
  await second.hangUp();
  await isReported(line, 2);
  expect(line.told().map((text) => text.split("\n\n")[1])).toEqual([
    `${NUMBER}: The lamp is ready.`,
    `${SHOP}: The bicycle is ready.`,
  ]);
});

test.each(["hangUpWhileReconnecting", "hangUpAfterReconnectFailed"] as const)(
  "a caller whose line did not come back is told at once (%s)",
  async (hangUp) => {
    const line = await phoneLine(readsAs(REPORT));
    const call = await line.ring();
    await call.say(...SAID);
    await call[hangUp]();
    await isReported(line);
    expect(line.told()).toEqual([expect.stringContaining(REPORT)]);
  },
);

test("a call that the owner had made is not one that came in", async () => {
  const line = await phoneLine(readsAs(REPORT));
  const call = await line.ring({ callDirection: "outbound" });
  await call.say(...SAID);
  await call.hangUp();
  await line.restart();
  expect(line.reported()).toEqual([]);
  expect(line.told()).toEqual([]);
});

test.each(["while they can try", "while no more tries are taken"])(
  "what was tried as the passphrase is neither repeated nor read %s",
  async (when) => {
    const read: unknown[] = [];
    const line = await phoneLine(async (call) => void read.push(call), {
      phoneLinePassphrase: {
        hasPassphrase: async () => true,
        verifySpokenUtterance: async () => false,
        scrubPassphrase: async (text: string) => text,
      } as unknown as PhoneLinePassphraseStore,
    });
    const { revision, ...settings } = line.ledger.phoneLineSettings();
    line.ledger.setPhoneLineSettings(revision, {
      ...settings,
      ownerPhoneNumbers: [NUMBER],
      askOwnerPassphrase: true,
    });
    // An errand that waits on this number does not make it any louder.
    line.ledger.phoneErrands.createErrand({
      errandId: "lamp",
      originatingSessionId: "mac",
      venueName: "Bottega dei Limoni",
      normalizedPhone: NUMBER,
      goal: "Ask when the lamp is ready.",
      state: "awaiting_venue_callback",
      createdAt: new Date().toISOString(),
    });
    let count = 1;
    if (when === "while no more tries are taken")
      for (const tries of [3, 2]) {
        const id = `phone-line-try-${count++}`;
        const earlier = await line.ring({ id });
        for (let nth = 0; nth < tries; nth++)
          await line.runtime.phoneTrustGate(id)!.handleCallerUtterance(`A guess ${nth}`);
        await earlier.hangUp();
      }
    const call = await line.ring();
    expect(line.runtime.phoneTrustGate("phone-line-1")!.snapshot().routeReason).toBe(
      count === 1 ? "owner_passphrase_required" : "owner_auth_cooldown",
    );
    // Neither the report nor the errand that waits on this number is a reason to take a message.
    expect(liveRulesOf(line)).not.toMatch(
      /gets a report|recibe un informe|riceve un resoconto|Pending Callback/iu,
    );
    for (const relay of RELAYS["it-IT"]) expect(liveRulesOf(line)).not.toContain(relay);
    await call.say("caller: Is it the purple teapot?");
    await call.hangUp();
    await isReported(line, count);
    expect(read).toEqual([]);
    const reports = line.items().filter(({ kind }) => kind === "call_summary");
    expect(reports).toHaveLength(count);
    for (const { priority } of reports) expect(priority).toBe("normal");
    for (const told of line.told()) expect(told).toContain("one of your own numbers");
    expect(JSON.stringify([line.told(), line.items()])).not.toContain("teapot");
  },
);

test("she knows that the owner hears of the call of a stranger", async () => {
  const line = await phoneLine(readsAs(REPORT));
  await line.ring();
  expect(liveRulesOf(line)).toContain(PROMISES["it-IT"]);
});

test.each(["en", "es-ES", "it-IT"] as const)(
  "she promises to pass things on only if the report has them (%s)",
  (locale) => {
    const rules = (isWithheld: boolean, callDirection: "inbound" | "outbound" = "inbound") =>
      buildPhoneCallContextBlock({
        callDirection,
        locale,
        allowOwnerEscalation: false,
        isWithheld,
      });
    const promise = PROMISES[locale];
    expect(rules(false)).toContain(promise);
    expect(rules(true)).not.toContain(promise);
    expect(rules(false, "outbound")).not.toContain(promise);
    for (const relay of RELAYS[locale]) {
      expect(rules(false)).toContain(relay);
      expect(rules(true)).not.toContain(relay);
    }
  },
);

test.each(["before the call", "while it is summed up"])(
  "the inbox has it if the owner's conversation is deleted %s",
  async (when) => {
    const forget = () =>
      line.ledger.database.query("DELETE FROM sessions WHERE session_id = 'mac'").run();
    const line = await phoneLine(async () => {
      if (when === "while it is summed up") forget();
      return { report: REPORT, isSpam: false };
    });
    const call = await line.ring();
    await call.say(...SAID);
    if (when === "before the call") forget();
    await call.hangUp();
    await isReported(line);
    expect(line.items()).toMatchObject([{ summary: REPORT, priority: "high" }]);
    // Nothing is written where whoever rang is on the line.
    expect(JSON.stringify(line.ledger.replay("phone-line-1", 0).events)).not.toContain(REPORT);
  },
);

test("a report that has to be cut is saved, wherever the cut falls", async () => {
  const cut = `${"a".repeat(PHONE_INBOX_SUMMARY_MAX - 1)}🍋`;
  const line = await phoneLine(readsAs(cut));
  const call = await line.ring();
  await call.say(...SAID);
  await call.hangUp();
  await isReported(line);
  expect(line.items()[0]!.summary).toBe(cut.slice(0, -2));
});

test("a busy chat does not push an unread report out of the inbox", async () => {
  const line = await phoneLine(readsAs(REPORT));
  const call = await line.ring();
  await call.say(...SAID);
  await call.hangUp();
  await isReported(line);
  const [report] = line.items();
  const later = new Date(Date.now() + 1_000).toISOString();
  for (let nth = 0; nth < 201; nth++)
    line.ledger.phoneErrands.upsertInboxItem({
      ...report!,
      callSessionId: undefined,
      scrubbedTranscript: undefined,
      itemId: `chat-${nth}`,
      kind: "whatsapp",
      createdAt: later,
      updatedAt: later,
      dedupeKey: `chat-${nth}`,
    });
  expect(
    line.ledger.phoneErrands.listInboxItems({ limit: 200 }).map(({ itemId }) => itemId),
  ).toContain(report!.itemId);
});

test("the owner reads it in the language of their conversation", async () => {
  const asked: string[] = [];
  const line = await phoneLine(
    async ({ assistant }, locale) => {
      asked.push(assistant, locale);
      return { report: "La lámpara está lista.", isSpam: false };
    },
    { persona: "marta" },
  );
  const call = await line.ring();
  await call.say(...SAID);
  await call.hangUp();
  await isReported(line);
  expect(asked).toEqual(["Renata Valli", "es-ES"]);
  expect(line.told()[0]).toStartWith(`Ha llamado alguien desde el ${NUMBER}.`);
  expect(line.items()[0]!.title).toBe(`Llamada de ${NUMBER}`);
});

test("what the owner asks for themselves is not put down as asked by a caller", async () => {
  const { ledger } = await phoneLine();
  const own = ledger.database
    .query<{ id: string }, []>("SELECT command_id AS id FROM task_dispatches")
    .all();
  expect(own).toHaveLength(1);
  expect(isInCallersReport(ledger.database, own[0]!.id)).toBe(false);
  expect(ledger.database.query("SELECT * FROM caller_requests").all()).toEqual([]);
});

test("the reader is asked in the owner's language and answers in JSON", async () => {
  const asked: string[] = [];
  const answers: (string | undefined)[] = ['```json\n{"isSpam":false,"report":" Ready. "}\n```'];
  const read = createIncomingCallReader({
    ask: async (system, prompt) => {
      asked.push(system, prompt);
      return answers.shift();
    },
  });
  const call = { callClock: "now", assistant: "Renata Valli", number: null, turns: [] };
  expect(await read(call, "es-ES", "phone")).toEqual({ isSpam: false, report: "Ready." });
  expect(asked[0]).toContain("Spanish");
  expect(asked[0]).toContain("Renata Valli answered");
  expect(JSON.parse(asked[1]!)).toEqual(call);

  // An answer in another form is asked for once more, with its own words.
  answers.push("It is ready.", '{"isSpam":false,"report":"It is ready."}');
  expect(await read(call, "en", "phone")).toEqual({ isSpam: false, report: "It is ready." });
  expect([asked[2], asked[4]].join()).not.toContain("It is ready.");
  expect(JSON.parse(asked[5]!)).toEqual({ ...call, earlierAnswer: "It is ready." });
  // After that there is no summary, and the call itself is shown.
  for (const reply of ["Ready.", '{"isSpam":false,"report":"\\u0000"}']) {
    answers.push(reply, reply, '{"isSpam":false,"report":"Too late."}');
    await expect(read(call, "en", "phone")).rejects.toThrow();
    answers.pop();
  }
  expect(await read(call, "en", "phone")).toBeUndefined();
});

test("the reader knows what came of the work for a call, and who hung up", async () => {
  const asked: string[] = [];
  const read = createIncomingCallReader({
    ask: async (system) => {
      asked.push(system);
      return '{"isSpam":false,"report":"Saved."}';
    },
  });
  const call = { callClock: "now", assistant: "Renata Valli", number: null, turns: [] };
  const findings = [{ outcome: "answered", text: "The visit is saved." }] as const;
  const afterCall = { findings, isStillAtWork: false, hasAssistantHungUp: true };
  await read(call, "en", "phone");
  await read({ ...call, afterCall }, "en", "phone");
  await read(
    { ...call, afterCall: { ...afterCall, isStillAtWork: true, hasAssistantHungUp: false } },
    "en",
    "phone",
  );
  await read({ ...call, hasOpenErrand: true }, "en", "phone");
  const says = (words: string) => asked.map((system) => system.includes(words));
  expect(says('"afterCall"')).toEqual([false, true, true, false]);
  expect(says("Renata Valli hung up")).toEqual([false, true, false, false]);
  // Read without this, "unrecorded" told the owner that nothing of the call had been recorded.
  expect(says('"unrecorded": only its text says how it ended')).toEqual([false, true, true, false]);
  expect(says("The caller hung up, or the line dropped")).toEqual([false, false, true, false]);
  expect(says("still at some of the work")).toEqual([false, false, true, false]);
  expect(says("still waits for an answer")).toEqual([false, false, false, true]);
  // The owner hears of a choice that was made for them, whatever else came of the call.
  expect(says("Renata Valli chose or accepted something for the owner")).toEqual(
    asked.map(() => true),
  );
  // What the owner reads below it would say otherwise.
  expect(says("they need do nothing")).toEqual([true, true, false, false]);
});
