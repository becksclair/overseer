import { afterEach, describe, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { ownClock } from "@overseer/test-support/clock";
import type { ErrandReview } from "@overseer/provider-openai";
import {
  voiceTurnId,
  type EventEnvelope,
  type PhoneErrandMandate,
  type VoiceLocale,
} from "@overseer/protocol";
import { z } from "zod";
import type { AfterCallTurn, AskAfterCall } from "./after-call-turn.ts";
import type { AppointmentChange, BookingCall, BookingReading } from "./booking-reader.ts";
import type { CallFindings, SummarizedCall } from "./call-summary.ts";
import { errandTexts } from "./errand-texts.ts";
import { Ledger } from "./ledger.ts";
import { ringsAbout } from "./outbound-errand-fixture.ts";
import type { EntryChange } from "./owner-calendar.ts";
import {
  type CallAppointment,
  earlierEntryNews,
  OutboundErrandOrchestrator,
  type OutboundErrandOrchestratorOptions,
} from "./outbound-errand.ts";
import { paCalendarCreateEvent, paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";
import { SessionPlanStore } from "./session-plan-store.ts";

ownClock();

const venueName = "Taberna del Mar";
const phoneNumber = "+34960000000";
const now = "2026-12-23T18:00:00.000Z";
const slot = {
  title: "Mesa para dos",
  start: "2026-12-24T20:00:00+01:00",
  end: "2026-12-24T21:30:00+01:00",
};
const saved =
  '- Calendar: Event saved in "PA Calendar" for Thursday, 24 December 2026, 20:00–21:30.';
const LOOKED = "It was in your calendar already.";
const missing = "- Calendar: No event was saved. Add it yourself if you want one.";
const confirmed: ErrandReview = { verdict: "agreed", commitment: "made", evidence: 0 };
const settled: BookingReading = { appointment: "settled", event: slot };
const UNSURE: ErrandReview = { verdict: "unverified", commitment: "possible" };

/** In the owner's own calendar before the call. */
const own = {
  event: "7@1782900000000@abcdef01",
  title: "Dinner with Ana",
  start: "2026-12-26T19:00:00Z",
  endExclusive: "2026-12-26T19:15:00Z",
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const eventsOf = (lines: string[]) =>
  lines.map(
    (text, sequence) =>
      ({
        eventId: "event-" + sequence,
        type: sequence % 2 ? "AssistantTurnFinal" : "UserTurnFinal",
        payload: { text, turnId: voiceTurnId("line", "assistant", sequence) },
        createdAt: now,
      }) as unknown as EventEnvelope,
  );

/** One booking call against the real calendar tool, with Google and the models replaced. */
async function bookingCall(
  options: {
    review?: ErrandReview;
    /** What the post-call reader answers. An error stands for a reader that failed. */
    reading?: BookingReading | Error;
    /** What the owner is told of the call. Without it nobody could write that. */
    summary?: string | undefined;
    /** Writing that takes until then. */
    summing?: Promise<void>;
    onRead?: () => void;
    /** Answers each event the calendar is sent. */
    google?: (attempt: number) => Response | Promise<Response>;
    /** The owner's phone saves instead, and answers this. */
    phone?: (args: unknown) => object;
    mandate?: PhoneErrandMandate;
    calendarSaveWaitMs?: number;
    /**
     * The phone line has no calendar of its own. This takes the last turn of the work, and tells
     * whether it could begin.
     */
    lastTurn?: (turn: AfterCallTurn) => boolean | undefined;
    /** What the work of the call has said that nobody on it heard. */
    said?: string;
    language?: "en" | "es-ES" | "it-IT";
    ownerLocale?: VoiceLocale;
    ownerTimeZone?: string;
    /** What was said on the call, the venue first. */
    lines?: string[];
    /** What the owner's chat knew when it asked for the call. */
    contextNotes?: string;
    /** The errand is for this objective of the shared plan, and each good call settles it. */
    objective?: string;
    /** The report waits for this before it asks what the work of the call has found. */
    work?: () => Promise<void> | undefined;
    /** The last turn is still at it when the report can wait no longer. */
    isSlow?: boolean;
    /** Nobody hears from the phone whether that call goes out. */
    losesDial?: () => boolean;
    /** Brings the notes of a later call up to date. */
    look?: NonNullable<OutboundErrandOrchestratorOptions["lookAgain"]>;
    /** The owner's phone shares its calendar, and this is what is read from it after the call. */
    owns?: {
      /** Which one stood before the call. What was saved on it is found by its mark. */
      found: number | "unclear" | "missing";
      /** What else is in it. */
      also?: (typeof own)[];
      became?: EntryChange;
      /** Those that can be chosen from. */
      calendars?: string[];
      /** Its phone does not answer. */
      isUnread?: boolean;
      /** What a call back did to it. */
      change?: AppointmentChange;
    };
    /** Finds the errand that somebody rings back about. */
    finds?: NonNullable<OutboundErrandOrchestratorOptions["readCallBack"]>;
    policy?: Parameters<OutboundErrandOrchestrator["executeOutboundErrand"]>[1]["policy"];
  } = {},
) {
  const ledger = new Ledger(":memory:");
  const sent: { id: string; start: { dateTime: string } }[] = [];
  const read: BookingCall[] = [];
  const summed: SummarizedCall[] = [];
  const written: CallFindings[] = [];
  /** What was changed in the owner's own calendar, without a start if it was taken out. */
  const changed: { event: string; start?: string | undefined }[] = [];
  /** The calendars that were named for what was added. */
  const addedTo: string[] = [];
  /** All that is in the owner's own calendar. */
  const inCalendar = [own, ...(options.owns?.also ?? [])];
  const judgedBack: Parameters<import("@overseer/provider-openai").ErrandJudge>[0][] = [];
  const messages: string[] = [];
  /** What became of the errand's line in the owner's note. */
  const noted: ("open" | "closed")[] = [];
  const dialedNumbers: string[] = [];
  let phoneSessionId = "phone-booking";
  let live = true;
  let at = now;
  let isAsked: boolean | undefined;
  let review = "review" in options ? options.review : confirmed;
  let backReview = confirmed;
  const { phone } = options;
  const google = paCalendarCreateEvent(
    { paCalendarId: "bookings@group.calendar.google.com" },
    {
      accessToken: async () => "token",
      fetch: async (url, init) => {
        if (init.method !== "POST")
          return Response.json(
            String(url).includes("/events/")
              ? { ...sent[0], status: "confirmed" }
              : { id: "bookings@group.calendar.google.com", accessRole: "owner" },
          );
        const event = JSON.parse(String(init.body));
        sent.push(event);
        const { id, summary, start: begins, end: ends } = event;
        const its = { event: id, title: summary, start: begins.dateTime };
        inCalendar.push({ ...its, endExclusive: ends.dateTime });
        return options.google ? options.google(sent.length) : Response.json({ ...event });
      },
    },
  );
  const calendar = phone
    ? {
        bind: () => ({
          tools: [
            {
              name: paCalendarCreateEventToolName,
              description: "",
              inputSchema: z.object({ calendar: z.string() }),
            },
          ],
          invoke: async (_: string, args: unknown) => phone(args),
        }),
      }
    : google;
  const dials: string[] = [];
  const plans = options.objective ? new SessionPlanStore(ledger.database) : undefined;
  const owners = { voiceSessionId: "owner", threadGeneration: 1, updatedBy: "user" } as const;
  if (options.objective)
    plans!.replacePlan({
      ...owners,
      expectedRevision: 0,
      items: [{ id: "dinner", text: options.objective, status: "in_progress" }],
    });
  const start = () =>
    new OutboundErrandOrchestrator({
      store: ledger.phoneErrands,
      sessionPlans: plans,
      readSessionThreadGeneration: () => 1,
      now: () => new Date(at),
      timeZone: "Europe/Madrid",
      ownerLocale: () => options.ownerLocale,
      ownerTimeZone: () => options.ownerTimeZone,
      schedulerIntervalMs: 0,
      researchSources: {},
      calendarSaveWaitMs: options.calendarSaveWaitMs,
      getPhoneLineSettings: () => ledger.phoneLineSettings(),
      judgeErrand: async () => review && { ...review, ...(plans && { objectiveResolved: true }) },
      judgeCallback: async (input) => {
        judgedBack.push(input);
        return backReview;
      },
      readCallBack: options.finds ?? ringsAbout(),
      lookAgain: options.look,
      summarizeCall: async (call) => {
        summed.push(call);
        await options.summing;
        return options.summary;
      },
      writeCallWork: async (work) => {
        written.push(work);
        return undefined;
      },
      readBooking: async (call) => {
        read.push(call);
        options.onRead?.();
        if (options.reading instanceof Error) throw options.reading;
        return options.reading ?? settled;
      },
      readEarlierEntry: async ({ entries, settled: to }) => {
        const { found } = options.owns!;
        const isNew = (one: (typeof entries)[number]) =>
          one.isFromCall || (to && Date.parse(one.start) === Date.parse(to.start));
        const again = entries.filter(isNew).map(({ entry }) => entry);
        const all = entries.map(({ entry }) => entry).filter((entry) => !again.includes(entry));
        const old = found === "unclear" ? all : found === "missing" ? [] : [found];
        return { old, isClear: typeof found === "number", new: again };
      },
      readAppointmentChange: async () => options.owns?.change ?? { change: "none" },
      ownerCalendar: () =>
        options.owns && {
          calendars: () => options.owns!.calendars ?? [],
          entries: async () =>
            options.owns!.isUnread ? undefined : { found: [...inCalendar], isAll: true },
          add: async ({ end, calendar: named, ...event }) => {
            if (named) addedTo.push(named);
            inCalendar.push({ event: "added", ...event, endExclusive: end });
            return { became: "done", calendarName: "Ana" };
          },
          change: async (event, to) => {
            changed.push({ event, start: to?.start });
            const became = options.owns!.became ?? "done";
            if (became !== "done") return { became };
            const index = inCalendar.findIndex((one) => one.event === event);
            const { start: was, endExclusive, ...rest } = inCalendar[index]!;
            const lasts = Date.parse(endExclusive) - Date.parse(was);
            const end = to && (to.end ?? new Date(Date.parse(to.start) + lasts).toISOString());
            inCalendar.splice(index, 1, ...(to ? [{ ...rest, ...to, endExclusive: end! }] : []));
            return { became, end, calendarName: "Ana" };
          },
        },
      bookingCalendar: (_session, isAuthorized) =>
        options.lastTurn ? undefined : calendar.bind(isAuthorized),
      ...(options.lastTurn && {
        callWork: {
          intoReport: async (_session, _waitMs, save) => {
            await options.work?.();
            if (options.isSlow) return save(undefined, true);
            const outcome = "unrecorded" as const;
            const findings = [
              ...(options.said ? [{ outcome, text: options.said }] : []),
              ...(isAsked ? [{ outcome, text: LOOKED, isLastLook: true }] : []),
            ];
            const text = findings.map((finding) => finding.text).join("\n\n");
            save(findings.length ? { text, findings, sources: [] } : undefined, false);
          },
          reported() {},
        },
      }),
      nowFollowup: () => ({
        bind: () => undefined,
        upsertFollowup: async ({ section, entry }) => {
          noted.push("open");
          return { ok: true, path: "00 System/Now.md", section, bullet: entry };
        },
        resolveFollowup: async () => {
          noted.push("closed");
          return { ok: true, path: "00 System/Now.md", alreadyResolved: false };
        },
      }),
      deliverOwnerChat: async ({ text }) => {
        messages.push(text);
        return { delivered: true, persisted: true, liveClients: 1, pushSent: false };
      },
      phoneLineControl: {
        snapshot: () => ({ connected: true, deviceId: "line", callState: null, updatedAt: null }),
        isCellularCallInProgress: () => false,
        onCallStateChange: () => () => {},
        placeCall: async (number) => {
          dials.push(at);
          dialedNumbers.push(number);
          if (options.losesDial?.()) throw new Error("The phone did not answer.");
          return { ok: true, commandId: "simulated", timestamp: now };
        },
      },
    });
  let errands = start();
  cleanups.push(() => {
    errands.close();
    ledger.close();
  });
  const placed = await errands.executeOutboundErrand("owner", {
    goal: "Reserva una mesa para dos mañana a las ocho de la tarde.",
    venueName,
    phoneNumber,
    mandate: options.mandate ?? {
      action: "transaction",
      ...(plans && { planItemId: "dinner" }),
    },
    contextNotes: options.contextNotes,
    policy: options.policy,
    targetLanguage: options.language ?? "es-ES",
  });
  if (placed.status !== "dialing") throw new Error(JSON.stringify(placed));
  errands.claimPendingOutboundCall({
    phoneSessionId,
    dialedNumber: phoneNumber,
    callDirection: "outbound",
  });
  const bind = () =>
    errands.wrapPhoneCalendarBinding(
      phoneSessionId,
      calendar.bind(() => live),
      { isCurrent: () => live, pendingTurns: () => undefined },
    );
  let binding = bind();
  const { errandId } = placed;
  return {
    /** The scheduled work runs at that time. Returns what the call it places knows, if there is one. */
    async nextCall(time: string) {
      at = time;
      await errands.processScheduledWork();
      return errands.pendingCalls().at(-1)?.brief.renderedPrompt;
    },
    /** The venue answers that call. */
    join() {
      phoneSessionId = `phone-${at}`;
      errands.claimPendingOutboundCall({
        phoneSessionId,
        dialedNumber: phoneNumber,
        callDirection: "outbound",
      });
      live = true;
      binding = bind();
      messages.length = 0;
    },
    /** That call ends, answered or not. */
    async nextEnds(lines: string[]) {
      const isAnswered = lines.length > 0;
      if (isAnswered) this.join();
      messages.length = 0;
      options.lines = lines;
      if (isAnswered) return this.hangUp();
      await errands.handlePhoneCallEnded({ errandId, connected: false, events: [] });
      return messages.join("\n");
    },
    noted,
    dials,
    dialedNumbers,
    sent,
    changed,
    addedTo,
    /** The titles and starts of all that is in the owner's calendar. */
    stands: () => inCalendar.map((one) => `${one.title} ${new Date(one.start).toISOString()}`),
    /** Somebody who belongs to no errand rang, and this was saved on the call. */
    rang: (onCall: CallAppointment[]) =>
      errands.entryAfterIncomingCall({
        phoneSessionId: "phone-stranger",
        startedAt: at,
        turns: [{ speaker: "caller", text: "Could we make it eight?" }],
        saved: onCall,
      }),
    read,
    summed,
    judgedBack,
    messages,
    inbox: () => ledger.phoneErrands.listInboxItems({ includeExpired: true }),
    /** What the shared plan says of an item, which is the errand itself unless named. */
    planned: (id = errandId) =>
      plans!.getPlan("owner", 1).items.find((item) => item.id === id)?.status,
    /** The owner ticks off the objective by themselves. */
    settleObjective: () =>
      plans!.patchItem({
        ...owners,
        itemId: "dinner",
        patch: { status: "done" },
        expectedRevision: plans!.getPlan("owner", 1).revision,
      }),
    /** What the review of the next calls says. */
    judge: (next: ErrandReview) => void (review = next),
    /** What the reader finds in the next calls. */
    reads: (next: BookingReading) => void (options.reading = next),
    /** The same for what the venue says when it rings back. */
    judgeBack: (next: ErrandReview) => void (backReview = next),
    resume: (decision: "resume" | "cancel" | "status", answer = "Solo pregunta cómo está.") =>
      errands.resumeErrandWithOwnerAnswer(errandId, answer, {
        source: "owner_chat",
        decision,
      }),
    pending: () => errands.pendingCalls().at(-1),
    restart() {
      errands.close();
      errands = start();
    },
    /** The venue rings back, and the owner may go on with it themselves. */
    picksUp(isTakenOver = false) {
      const call = { callerNumber: phoneNumber, phoneSessionId: "phone-back" };
      errands.matchInboundCallbackContext({ ...call, locale: "en" });
      if (isTakenOver) errands.markTakenOver(call.phoneSessionId);
    },
    /** What it said is read once it has hung up. */
    ringsBack: (askAfter: AskAfterCall = async () => true) =>
      errands.handleInboundCallEnded({
        phoneSessionId: "phone-back",
        callerNumber: phoneNumber,
        events: eventsOf([
          "Hola, de Taberna del Mar, la mesa queda confirmada para mañana a las ocho.",
        ]),
        askAfter,
      }),
    written,
    ledger,
    errandId,
    /** The operator saves the event while the call is up. */
    save: (more: object = {}) =>
      binding.invoke(paCalendarCreateEventToolName, { ...slot, ...more }, { toolCallId: "save" }),
    cancel: () =>
      ledger.phoneErrands.updateErrand(errandId, { state: "cancelled", updatedAt: now }),
    /** The owner goes on with the venue themselves. */
    takeOver: () => errands.markTakenOver(phoneSessionId),
    /** She asks the owner about an offer. */
    async ask() {
      await errands.handleOwnerEscalation({
        sessionId: phoneSessionId,
        escalationId: "offer",
        summary: "Solo queda una mesa a las diez.",
        urgency: "high",
        question: "Solo queda mesa a las diez. ¿La cojo?",
        createdAt: now,
      });
      messages.length = 0;
    },
    /** The same, and the owner presses "No, cancel". */
    async refuse() {
      await this.ask();
      await this.answer("no");
    },
    /** The owner presses that on the card of the question. */
    async answer(selectedOptionId: "yes" | "no") {
      const card = ledger.phoneErrands.getPendingDecisionCardForErrand(errandId)!;
      const answer = await errands.answerDecisionCard({
        cardId: card.cardId,
        revision: card.revision,
        selectedOptionId,
        clientRequestId: "answer",
      });
      expect(answer.status).toBe("accepted");
      messages.length = 0;
    },
    /** The venue took nothing. Later the owner writes that they want the table after all. */
    async callAgain() {
      review = { verdict: "changed", commitment: "none", evidence: 0 };
      await this.hangUp();
      at = "2026-12-23T18:30:00.000Z";
      const resumed = await errands.resumeErrandWithOwnerAnswer(
        errandId,
        "Llama otra vez y reserva a las ocho.",
        { source: "owner_chat", decision: "resume" },
      );
      expect(resumed).toMatchObject({ action: "dialing" });
      phoneSessionId = "phone-second";
      errands.claimPendingOutboundCall({
        phoneSessionId,
        dialedNumber: phoneNumber,
        callDirection: "outbound",
      });
      messages.length = 0;
      review = confirmed;
      live = true;
    },
    /** The line drops and the call is wrapped up. Returns what the owner is told. */
    async hangUp() {
      live = false;
      const lines = options.lines ?? [
        "Perfecto, queda reservada para dos mañana a las ocho.",
        "Muchas gracias, hasta mañana.",
      ];
      const events = eventsOf(lines);
      const { lastTurn } = options;
      const askAfter: AskAfterCall | undefined =
        lastTurn && (async (turn) => (isAsked = lastTurn(turn)));
      const end = { phoneSessionId, connected: true, events, askAfter };
      // A restart does not hear of it again.
      const daemon = errands;
      await daemon.handlePhoneCallEnded(end);
      await daemon.handlePhoneCallEnded(end);
      expect(messages).toHaveLength(1);
      return messages[0]!;
    },
  };
}

test("Renata reports the calendar date in Italian after a booking", async () => {
  const call = await bookingCall({ ownerLocale: "it-IT" });
  expect(await call.hangUp()).toContain("giovedì 24 dicembre 2026, 20:00–21:30");
});

test("a booking is saved once when the call ends before the save", async () => {
  const call = await bookingCall();
  expect(await call.hangUp()).toContain(saved);
  expect(call.sent.map(({ start }) => start.dateTime)).toEqual([slot.start]);
  expect(call.read).toHaveLength(1);
  // The reader is told what "mañana" counts from.
  expect(call.read[0]!.callClock).toBe(
    "Wednesday, 23 December 2026 at 19:00, Europe/Madrid (UTC+01:00)",
  );
  // The operator's own late attempt finds the call over.
  expect(await call.save()).toMatchObject({ kind: "denied" });
  expect(call.sent).toHaveLength(1);
});

test("without a calendar of the line's own, the work of the call gets a last turn for it", async () => {
  const turns: AfterCallTurn[] = [];
  const lastTurn = (turn: AfterCallTurn) => turns.push(turn) > 0;
  const call = await bookingCall({ lastTurn });
  expect(await call.hangUp()).toContain(`> ${LOOKED}`);
  expect(turns).toHaveLength(1);
  expect(turns[0]!.instruction).toContain("Venue: Perfecto, queda reservada");
  expect(turns[0]!.instruction).not.toContain("Left open");

  // She hears what may go beyond the owner's word, and decides about the entry herself.
  const doubted = await bookingCall({ lastTurn, review: { ...confirmed, doubts: ["cost"] } });
  expect(await doubted.hangUp()).toContain(`> ${LOOKED}`);
  expect(turns[1]!.instruction).toContain("Left open in the report: Please check: a price");

  // An earlier call had booked it, and now it is off.
  const off = await bookingCall({
    lastTurn,
    review: { verdict: "declined", commitment: "none", evidence: 0 },
    reading: { appointment: "none" },
  });
  off.ledger.phoneErrands.updateErrand(off.errandId, { commitmentLocked: true, updatedAt: now });
  expect(await off.hangUp()).toContain(`> ${LOOKED}`);

  // What the work said before that look may be out of date, so the look comes after it.
  const earlier = await bookingCall({ lastTurn, said: "It is not in the calendar." });
  const report = await earlier.hangUp();
  // Whoever writes of it, or reads it, can tell that this is no mere claim.
  expect(report).toEndWith(
    `${LOOKED}\n\nWhat it says of the calendar comes from looking at it after the call.`,
  );
  expect(report.split(LOOKED)).toHaveLength(2);
  expect(report).not.toContain("- Calendar:");
});

test("there is no last turn where nothing was booked, and the report claims nothing without one", async () => {
  let asked = 0;
  const none = await bookingCall({
    lastTurn: () => void asked++,
    reading: { appointment: "none" },
  });
  expect(await none.hangUp()).not.toContain("- Calendar:");
  const cancelled = await bookingCall({ lastTurn: () => void asked++ });
  cancelled.cancel();
  expect(await cancelled.hangUp()).toContain("Nobody has looked at it");
  expect(asked).toBe(0);
  // What the venue agreed to is on record, and the errand stays called off.
  expect(cancelled.ledger.phoneErrands.getErrand(cancelled.errandId)).toMatchObject({
    state: "cancelled",
    outcomeClassification: "confirmed",
  });

  const taken = await bookingCall({ lastTurn: () => false });
  expect(await taken.hangUp()).toContain("Nobody has looked at it");
  // Neither what the work has said of the calendar nor anything else of it hides that.
  const working = await bookingCall({ lastTurn: () => false, said: "It is in the calendar." });
  expect(await working.hangUp()).toContain("Nobody has looked at it since the call ended.");
  const withoutApp = await bookingCall({ lastTurn: () => undefined });
  expect(await withoutApp.hangUp()).toContain(missing);
});

describe("when what was booked does not suit the owner after all", () => {
  const WRONG =
    "Mañana a las ocho no puede ser. A partir del viernes le viene bien cualquier noche.";
  const LATER = "2026-12-23T18:01:00.000Z";
  const RINGS = "ringing them again to change it";
  /** The last turn has the venue rung again each time, and keeps what it was answered. */
  const ringsAgain = async ({
    isLeftToOwner,
    ...options
  }: Parameters<typeof bookingCall>[0] & { isLeftToOwner?: () => boolean } = {}) => {
    const answers: unknown[] = [];
    const call = await bookingCall({
      ...options,
      lastTurn: ({ ringAgain }) => !!isLeftToOwner?.() || answers.push(ringAgain!(WRONG)) > 0,
    });
    return { ...call, answers, errand: () => call.ledger.phoneErrands.getErrand(call.errandId)! };
  };

  test("the matter stays open, and the venue is rung again by day to change it", async () => {
    const call = await ringsAgain();
    const report = await call.hangUp();
    expect(report).toContain(`${venueName} (Still open)`);
    expect(report).toContain("ringing them again to change it (Wed, 23 Dec 2026, 19:00");
    expect(call.errand()).toMatchObject({ state: "scheduled_retry", completedAt: null });

    const prompt = await call.nextCall("2026-12-23T18:01:00.000Z");
    expect(prompt).toContain(WRONG);
    expect(prompt).toContain("no para añadir otra reserva");
    // It is no mere question of how things stand.
    expect(prompt).not.toContain("Comprueba solo la petición");
    expect(call.errand()).toMatchObject({ state: "dialing", retryCount: 1 });
  });

  test("the notes are brought up to date first, and the call still knows what to change", async () => {
    const fresh = Promise.withResolvers<string>();
    const looks: unknown[] = [];
    const call = await ringsAgain({
      look: (later) => {
        looks.push(later.since);
        return fresh.promise;
      },
    });
    await call.hangUp();
    await call.nextCall(LATER);
    // Otherwise it finds only a booking that stands there, and takes the matter as done.
    const fromCall = { kind: "untrusted", source: "earlier call" };
    expect(looks).toEqual([
      {
        place: { ...fromCall, data: expect.any(String) },
        toPutRight: { ...fromCall, data: WRONG },
        owner: [],
      },
    ]);
    expect(call.dials).toEqual([now]);

    fresh.resolve("El viernes por la noche está libre.");
    await until(() => call.dials.length > 1);
    const prompt = (await call.nextCall(LATER))!;
    expect(prompt).toContain("El viernes por la noche está libre.");
    expect(prompt).toContain(`no para añadir otra reserva ni otro pedido: ${WRONG}`);
    expect(looks).toHaveLength(1);
  });

  test("called off while the notes are brought up to date, nobody rings", async () => {
    const fresh = Promise.withResolvers<string>();
    let signal: AbortSignal | undefined;
    const call = await ringsAgain({
      look: (_later, stop) => {
        signal = stop;
        return fresh.promise;
      },
    });
    await call.hangUp();
    await call.nextCall(LATER);
    expect(signal?.aborted).toBe(false);
    await call.resume("cancel");
    fresh.resolve("El viernes por la noche está libre.");
    await call.nextCall("2026-12-23T18:02:00.000Z");
    expect(call.dials).toEqual([now]);
    expect(call.errand().state).toBe("cancelled");
  });

  test("what the owner has said comes after what to change, and both before the notes", async () => {
    const call = await ringsAgain({ contextNotes: "Una mesa tranquila junto a la ventana." });
    await call.hangUp();
    const { brief } = call.errand();
    call.ledger.phoneErrands.updateErrand(call.errandId, {
      brief: { ...brief!, ownerInstructions: ["Con trona para el niño."] },
    });
    const prompt = (await call.nextCall(LATER))!;
    const places = [WRONG, "Con trona para el niño.", "Una mesa tranquila"].map((text) =>
      prompt.indexOf(text),
    );
    expect(places).not.toContain(-1);
    expect(places).toEqual(places.toSorted((a, b) => a - b));
  });

  test.each(["voicemail", "menu"] as const)(
    "a %s hears nothing of it, so the next call still has it to change",
    async (verdict) => {
      const call = await ringsAgain();
      await call.hangUp();
      await call.nextCall(LATER);
      call.judge({ verdict, commitment: "none", evidence: 0 });
      const report = await call.nextEnds(["Ha llamado a la Taberna del Mar."]);
      expect(report).toContain("What was agreed before still stands there:");
      expect(await call.nextCall("2026-12-23T18:30:00.000Z")).toContain(WRONG);
    },
  );

  test("somebody who heard nothing of her has changed nothing either", async () => {
    const call = await ringsAgain();
    await call.hangUp();
    await call.nextCall(LATER);
    call.judge({ verdict: "unheard", commitment: "none", evidence: 0 });
    expect(await call.nextEnds(["¿Sí? ¿Hola?"])).toContain(
      "What was agreed before still stands there:",
    );
    expect(call.errand().brief?.toPutRight).toBe(WRONG);
  });

  test.each(["voicemail", "menu", "unheard"] as const)(
    "a booking heard from a call that was read as a %s is locked, and nobody rings to change it",
    async (verdict) => {
      const locked: ErrandReview = { verdict, commitment: "made", evidence: 0 };
      const first = await ringsAgain({ review: locked });
      await first.hangUp();
      await first.nextCall(LATER);
      expect(first.dials).toEqual([now]);

      // The same holds for the call that was to change something.
      const second = await ringsAgain();
      await second.hangUp();
      await second.nextCall(LATER);
      second.judge(locked);
      await second.nextEnds(["Su reserva ha sido cambiada."]);
      await second.nextCall("2026-12-23T18:30:00.000Z");
      expect(second.dials).toEqual([now, LATER]);

      for (const { errand, answers } of [first, second]) {
        expect(errand()).toMatchObject({ state: "uncertain", commitmentLocked: true });
        expect(answers.at(-1)).toEqual({ refused: expect.stringContaining("it is unclear") });
      }
    },
  );

  test("nobody is rung at night", async () => {
    const call = await ringsAgain();
    await call.hangUp();
    // The line was away until then.
    expect(await call.nextCall("2026-12-24T01:30:00.000Z")).toBeUndefined();
    expect(call.errand().state).toBe("scheduled_retry");
    expect(await call.nextCall("2026-12-24T12:00:00.000Z")).toContain(WRONG);
  });

  const OPEN: ErrandReview = { verdict: "answered", commitment: "none", evidence: 0 };
  const UNCLEAR: ErrandReview = { verdict: "unverified", commitment: "possible" };

  const BACK: ErrandReview = { verdict: "callback", commitment: "none", evidence: 0 };
  const VOICEMAIL: ErrandReview = { verdict: "voicemail", commitment: "none", evidence: 0 };

  const AGAIN = "2026-12-23T18:02:00.000Z";
  type Ends = {
    /** What the review makes of it. Unless told, nothing was agreed. */
    review?: ErrandReview;
    /** She asked the owner about an offer. */
    asks?: boolean;
    /** She saved an event. */
    saves?: boolean;
    /** The owner took it over. */
    isTakenOver?: boolean;
  };
  /** The call that was to change it is over. */
  const secondCall = async (
    { review = OPEN, asks, saves, isTakenOver }: Ends,
    options?: Parameters<typeof ringsAgain>[0],
  ) => {
    const call = await ringsAgain(options);
    await call.hangUp();
    await call.nextCall(LATER);
    call.join();
    if (asks) await call.ask();
    if (saves) expect(await call.save()).toMatchObject({ kind: "untrusted" });
    if (isTakenOver) call.takeOver();
    call.judge(review);
    const report = await call.hangUp();
    return { ...call, report };
  };
  /** The call goes out to change what stands there, and not to ask about it or add to it. */
  const expectToChange = (prompt: string | undefined) => {
    expect(prompt).toContain(`no para añadir otra reserva ni otro pedido: ${WRONG}`);
    expect(prompt).not.toContain("Comprueba solo la petición");
  };
  const expectToAskFirst = (prompt: string | undefined, language?: "it-IT") => {
    expect(prompt).toContain(
      language ? "Verifica solo la richiesta" : "Comprueba solo la petición",
    );
    expect(prompt).not.toContain(WRONG);
  };

  test("the owner's yes to what they offered instead has it changed", async () => {
    const call = await secondCall({ asks: true });
    // They have the question already, so she is not told to ask them once more.
    expect(call.answers.at(-1)).toEqual({
      refused: expect.stringMatching(/their answer decides.*Nobody rings before that\.$/su),
    });
    expect(await call.nextCall(AGAIN)).toBeUndefined();

    await call.answer("yes");
    const prompt = await call.nextCall(AGAIN);
    expectToChange(prompt);
    expect(prompt).toContain("¿La cojo?");
  });

  test("their no leaves it as it was, and they are told that it still stands", async () => {
    const call = await secondCall({ asks: true });
    await call.answer("no");
    expect(call.errand().state).toBe("cancelled");
    expect(call.inbox().map(({ summary }) => summary)).toContainEqual(
      expect.stringContaining("What was agreed before still stands there:"),
    );
    await call.nextCall(AGAIN);
    expect(call.dials).toEqual([now, LATER]);
  });

  test.each<[string, ErrandReview]>([
    ["agreed nothing", OPEN],
    ["offered something else", { verdict: "changed", commitment: "none", evidence: 0 }],
  ])("what they write in the chat has it changed when the venue %s", async (_what, review) => {
    const call = await secondCall({ review });
    expect(await call.resume("resume")).toMatchObject({ action: "dialing" });
    expectToChange(await call.nextCall(AGAIN));
  });

  test("a call back that settles nothing leaves it to be changed as well", async () => {
    const call = await secondCall({ review: BACK });
    expect(call.errand().state).toBe("awaiting_venue_callback");
    call.judgeBack(OPEN);
    expect(await call.ringsBack()).toMatchObject({ errandId: call.errandId });
    expect(await call.resume("resume")).toMatchObject({ action: "dialing" });
    expectToChange(await call.nextCall(AGAIN));
  });

  test.each<[string, Ends]>([
    ["it is unclear what was agreed", { review: UNCLEAR }],
    ["she saved an event", { saves: true }],
    ["she saved an event while nobody was there", { saves: true, review: VOICEMAIL }],
    ["the owner took the call over", { isTakenOver: true }],
  ])("their yes has the venue asked first when %s", async (_what, ends) => {
    const call = await secondCall({ asks: true, ...ends });
    await call.answer("yes");
    expectToAskFirst(await call.nextCall(AGAIN));
  });

  test("their yes has the venue asked first after a restart in the middle of that call", async () => {
    const call = await ringsAgain();
    await call.hangUp();
    await call.nextCall(LATER);
    call.join();
    await call.ask();
    call.ledger.phoneErrands.recoverOnStartup(LATER);
    call.restart();
    await call.answer("yes");
    expectToAskFirst(await call.nextCall(AGAIN));
  });

  test("their yes has the venue asked first when it may have rung back unseen", async () => {
    const call = await secondCall({ asks: true, review: BACK });
    call.ledger.phoneErrands.updateErrand(call.errandId, {
      callbackExpectedUntil: AGAIN,
      retryCount: 9,
      updatedAt: LATER,
    });
    await call.nextCall("2026-12-23T18:30:00.000Z");
    expect(call.errand().state).toBe("uncertain");
    await call.answer("yes");
    expectToAskFirst(await call.nextCall("2026-12-23T18:31:00.000Z"));
  });

  test("nor is it changed unasked after a call of which the phone said nothing more", async () => {
    let isLost = false;
    const options = { losesDial: () => isLost };
    const call = await secondCall({ asks: true, review: VOICEMAIL }, options);
    isLost = true;
    await call.nextCall("2026-12-23T18:30:00.000Z");
    expect(call.errand()).toMatchObject({ state: "uncertain", brief: { toPutRight: WRONG } });
    isLost = false;

    // It is on the line after all, so what came of it is known.
    const late = await secondCall({ review: VOICEMAIL }, options);
    isLost = true;
    await late.nextCall("2026-12-23T18:30:00.000Z");
    late.join();
    late.judge(OPEN);
    await late.hangUp();
    isLost = false;
    expect(await late.resume("resume")).toMatchObject({ action: "dialing" });
    expectToChange(await late.nextCall("2026-12-23T18:32:00.000Z"));

    await call.answer("yes");
    expectToAskFirst(await call.nextCall("2026-12-23T18:35:00.000Z"));
  });

  test("a call that may not have gone out, and that nobody answered, has changed nothing", async () => {
    let isLost = false;
    const call = await secondCall({ asks: true, review: VOICEMAIL }, { losesDial: () => isLost });
    isLost = true;
    await call.nextCall("2026-12-23T18:30:00.000Z");
    expect(call.errand().brief?.checkStatusFirst).toBe(true);
    isLost = false;

    expect(await call.nextEnds([])).toContain("What was agreed before still stands there:");
    await call.answer("yes");
    expectToChange(await call.nextCall("2026-12-23T18:31:00.000Z"));
  });

  type Back = {
    language?: "it-IT";
    judged?: ErrandReview;
    /** Whom the reader takes it to be about. */
    finds?: () => Promise<number | "several" | null | undefined>;
    isTakenOver?: boolean;
  };
  /** That call was put off with a question to the owner, and the venue rings back about it. */
  const callBack = async ({ language, judged = OPEN, finds, isTakenOver }: Back) => {
    const call = await secondCall({ asks: true, review: BACK }, { language, finds });
    call.judgeBack(judged);
    call.picksUp(isTakenOver);
    return call;
  };

  test.each<[string, Back]>([
    ["nobody could tell what it said", { language: "it-IT", judged: UNCLEAR }],
    ["the owner took the call over", { isTakenOver: true }],
    ["nobody could tell what an Italian owner settled", { language: "it-IT", isTakenOver: true }],
    ["nobody could read whom it rang about", { finds: async () => undefined }],
    ["it may have been about several errands", { finds: async () => "several" }],
    [
      "the owner took over a call that had been about nothing",
      { finds: async () => null, isTakenOver: true },
    ],
  ])("their yes has the venue asked first after a call back when %s", async (_what, back) => {
    const call = await callBack(back);
    await call.ringsBack();
    await call.answer("yes");
    expectToAskFirst(await call.nextCall(AGAIN), back.language);
  });

  test("a call from there that was about something else puts nothing in doubt", async () => {
    const call = await callBack({ finds: async () => null });
    expect(await call.ringsBack()).toBeUndefined();
    await call.answer("yes");
    expectToChange(await call.nextCall(AGAIN));
  });

  test.each(["still up", "being read"])(
    "their yes has the venue asked first after a restart with its call back %s",
    async (when) => {
      const reading = Promise.withResolvers<null>();
      const call = await callBack({ finds: () => reading.promise });
      const ended = when === "being read" ? call.ringsBack() : undefined;
      call.restart();
      reading.resolve(null);
      await ended;
      await call.answer("yes");
      expectToAskFirst(await call.nextCall(AGAIN));
    },
  );

  test.each<[string, Ends]>([
    ["the owner took it over", { isTakenOver: true }],
    ["she saved an event", { saves: true }],
  ])("nobody claims to know what stands there after a menu when %s", async (_what, ends) => {
    const { report } = await secondCall({ review: { ...VOICEMAIL, verdict: "menu" }, ...ends });
    expect(report).not.toContain("What was agreed before still stands there:");
  });

  test("nobody rings by itself once the owner has taken a call over", async () => {
    const policy = { maxRetryAttempts: 3 };
    const menu: ErrandReview = { verdict: "menu", commitment: "none", evidence: 0 };
    const call = await secondCall({ review: menu, isTakenOver: true }, { policy });
    expect(call.errand()).toMatchObject({ nextRetryAt: null });
    expect(await call.nextCall("2026-12-23T19:30:00.000Z")).toBeUndefined();
    expect(call.dials).toEqual([now, LATER]);
  });

  test.each(["first call", "call back"])(
    "nor is the venue rung to change what the owner settled on a %s",
    async (which) => {
      const isBack = which === "call back";
      const answers: unknown[] = [];
      const call = await bookingCall({
        ...(isBack && { review: BACK }),
        lastTurn: ({ ringAgain }) => answers.push(ringAgain!(WRONG)) > 0,
      });
      if (isBack) {
        await call.hangUp();
        call.picksUp(true);
        await call.ringsBack(async ({ ringAgain }) => answers.push(ringAgain!(WRONG)) > 0);
      } else {
        call.takeOver();
        await call.hangUp();
      }
      expect(answers.at(-1)).toEqual({ refused: expect.stringContaining("took that call over") });
      await call.nextCall(LATER);
      expect(call.dials).toEqual([now]);
    },
  );

  test.each<[string, Ends | "restart"]>([
    ["it was unclear what was agreed", { review: UNCLEAR }],
    ["she saved an event", { saves: true }],
    ["the owner took the call over", { isTakenOver: true }],
    ["a restart cut the call off", "restart"],
  ])("what they approved is changed after %s and the venue was asked", async (_what, ends) => {
    let isLeftToOwner = false;
    const options = { isLeftToOwner: () => isLeftToOwner };
    const isCutOff = ends === "restart";
    const call = isCutOff
      ? await ringsAgain(options)
      : await secondCall({ asks: true, ...ends }, options);
    if (isCutOff) {
      await call.hangUp();
      await call.nextCall(LATER);
      call.join();
      await call.ask();
      call.ledger.phoneErrands.recoverOnStartup(LATER);
      call.restart();
    }
    await call.answer("yes");
    expectToAskFirst(await call.nextCall(AGAIN));

    // It stands there as before, and she leaves it to the owner what to do.
    call.join();
    call.judge(OPEN);
    isLeftToOwner = true;
    await call.hangUp();
    expect(call.errand()).toMatchObject({ state: "partial", completedAt: null });
    expect(await call.resume("resume")).toMatchObject({ action: "dialing" });
    const prompt = await call.nextCall("2026-12-23T18:03:00.000Z");
    expectToChange(prompt);
    expect(prompt).toContain("¿La cojo?");
  });

  /** It is in doubt whether they changed it, so they are asked, and that call is over. */
  const statusCall = async (answered: ErrandReview) => {
    const call = await secondCall({ asks: true, review: UNCLEAR });
    await call.answer("yes");
    await call.nextCall(AGAIN);
    call.join();
    call.judge(answered);
    return { ...call, report: await call.hangUp() };
  };

  test("she has it changed by herself once they said how it stands", async () => {
    const call = await statusCall(OPEN);
    expect(call.report).toContain(RINGS);
    expectToChange(await call.nextCall("2026-12-23T18:03:00.000Z"));
  });

  test("an explicit status-only request on a change reports back without ringing to change it", async () => {
    const call = await secondCall({ asks: true, review: UNCLEAR });
    expect(await call.resume("status", "Solo comprueba cómo está.")).toMatchObject({
      action: "dialing",
    });
    await call.nextCall(AGAIN);
    call.join();
    call.judge(OPEN);
    const report = await call.hangUp();
    expect(report).not.toContain(RINGS);
    expect(call.errand()).toMatchObject({ state: "partial", completedAt: null });
    expect(await call.nextCall("2026-12-23T18:03:00.000Z")).toBeUndefined();
  });

  test("an explicit status check that confirms a booking keeps status-only through reporting so ringAgain cannot auto-change it", async () => {
    let isLeftToOwner = true;
    const call = await ringsAgain({
      isLeftToOwner: () => isLeftToOwner,
      review: UNCLEAR,
    });
    await call.hangUp();
    expect(await call.resume("status", "Solo pregunta si la tienen apuntada.")).toMatchObject({
      action: "dialing",
    });
    await call.nextCall(AGAIN);
    call.join();
    isLeftToOwner = false;
    call.judge({
      verdict: "answered",
      commitment: "none",
      venueHolds: "yes",
      evidence: 0,
    });
    const report = await call.hangUp();
    expect(report).not.toContain(RINGS);
    expect(call.answers.at(-1)).toMatchObject({
      refused: expect.stringContaining("only to ask how things stand"),
    });
    expect(call.errand()).toMatchObject({ state: "confirmed" });
  });

  test.each<[string, ErrandReview]>([
    ["nobody could tell what they said", UNCLEAR],
    ["it could not be told whether they agreed something", { verdict: "answered", evidence: 0 }],
    [
      "the venue was unsure whether anything stood",
      { verdict: "answered", commitment: "none", venueHolds: "unclear", evidence: 0 },
    ],
    ["they told only a part of it", { verdict: "partial", commitment: "none", evidence: 0 }],
  ])("it stays in doubt if %s when they were asked", async (_what, answered) => {
    const call = await statusCall(answered);
    expect(call.report).not.toContain(RINGS);
    expect(await call.resume("resume")).toMatchObject({ action: "dialing" });
    expectToAskFirst(await call.nextCall("2026-12-23T18:03:00.000Z"));
  });

  test("a call back that says the venue is unsure keeps doubt on a change", async () => {
    const call = await secondCall({ asks: true, review: BACK, saves: true });
    expect(call.errand().brief).toMatchObject({ toPutRight: WRONG, checkStatusFirst: true });
    call.judgeBack({ verdict: "answered", commitment: "none", venueHolds: "unclear", evidence: 0 });
    expect(await call.ringsBack()).toMatchObject({ nowFollowupClosed: false });
    expect(call.errand().brief).toMatchObject({ toPutRight: WRONG, checkStatusFirst: true });
    await call.answer("yes");
    expectToAskFirst(await call.nextCall(AGAIN));
  });

  test("a call back can say how it stands as well, and leaves it to be changed", async () => {
    const call = await secondCall({ asks: true, review: BACK, saves: true });
    expect(call.errand().brief).toMatchObject({ toPutRight: WRONG, checkStatusFirst: true });
    call.judgeBack(OPEN);
    expect(await call.ringsBack()).toMatchObject({ nowFollowupClosed: false });
    expect(call.errand()).toMatchObject({ state: "partial", completedAt: null });
    await call.answer("yes");
    expectToChange(await call.nextCall(AGAIN));
  });

  test("while the owner has a question, she has nothing changed by herself", async () => {
    const call = await secondCall({ asks: true, review: BACK, isTakenOver: true });
    call.judgeBack(OPEN);
    const answers: unknown[] = [];
    await call.ringsBack(async ({ ringAgain }) => answers.push(ringAgain!(WRONG)) > 0);
    expect(answers).toEqual([{ refused: expect.stringContaining("their answer decides") }]);
    expect(await call.nextCall(AGAIN)).toBeUndefined();
  });

  test("the owner's note has it open until it is changed", async () => {
    let isLeftToOwner = false;
    const options = { isLeftToOwner: () => isLeftToOwner };
    const call = await secondCall({ asks: true, review: UNCLEAR }, options);
    await call.answer("yes");
    await call.nextCall(AGAIN);
    call.join();
    // They say that it stands, and name no time.
    call.judge(OPEN);
    call.reads({ appointment: "none" });
    isLeftToOwner = true;
    call.noted.length = 0;
    await call.nextEnds(["Sí, está todo como estaba."]);
    expect(call.errand().state).toBe("partial");
    expect(call.noted).not.toContain("closed");
  });

  test("it is over once they have changed it", async () => {
    let isWrong = true;
    const call = await bookingCall({
      lastTurn: ({ ringAgain }) => {
        if (isWrong) ringAgain!(WRONG);
        return true;
      },
    });
    await call.hangUp();
    await call.nextCall("2026-12-23T18:01:00.000Z");
    isWrong = false;
    expect(await call.nextEnds(["Cambiada al viernes a las ocho."])).toContain("(Confirmed)");
    const { state, brief } = call.ledger.phoneErrands.getErrand(call.errandId)!;
    expect([state, brief?.toPutRight]).toEqual(["confirmed", undefined]);
  });

  test("a call that nobody answers is tried again, still to change it", async () => {
    const call = await ringsAgain();
    await call.hangUp();
    await call.nextCall("2026-12-23T18:01:00.000Z");
    expect(await call.nextEnds([])).toContain("What was agreed before still stands there:");
    expect(await call.nextCall("2026-12-23T18:30:00.000Z")).toContain(WRONG);
  });

  test("it does not go on for ever, and then the owner decides", async () => {
    const call = await ringsAgain();
    await call.hangUp();
    for (const time of ["2026-12-23T18:01:00.000Z", "2026-12-23T18:10:00.000Z"]) {
      expect(await call.nextCall(time)).toContain(WRONG);
      await call.nextEnds(["Queda como estaba, mañana a las ocho."]);
    }
    expect(call.answers).toEqual([
      { ringsAt: expect.any(String) },
      { ringsAt: expect.any(String) },
      { refused: expect.stringContaining("the owner's to decide") },
    ]);
    expect(call.errand().state).toBe("confirmed");
    // They have something to decide, so nothing they read of it sounds settled.
    expect(call.messages[0]).toContain("(Still open)");
    expect(call.messages[0]).not.toContain(RINGS);
    expect(call.inbox()).toHaveLength(3);
    for (const { title } of call.inbox()) expect(title).toBe(`${venueName} — Still open`);
  });

  test.each(["en", "es-ES", "it-IT"] as const)(
    "however much else a call in %s knows, it knows in full what to change",
    async (language) => {
      const wrong = `${"Un'altra sera va bene. ".repeat(25)}Fine.`;
      const call = await bookingCall({
        language,
        contextNotes: "Una mesa tranquila junto a la ventana. ".repeat(60),
        lastTurn: ({ ringAgain }) => "ringsAt" in ringAgain!(wrong),
      });
      await call.hangUp();
      const prompt = await call.nextCall(LATER);
      const change = {
        en: "not to add a second one: ",
        "es-ES": "no para añadir otra reserva ni otro pedido: ",
        "it-IT": "non ad aggiungere un'altra prenotazione o un altro ordine: ",
      }[language];
      expect(prompt).toContain(change + wrong);
      expect(prompt).toContain(venueName);
    },
  );

  test.each(["en", "es-ES", "it-IT"] as const)(
    "a call in %s goes out with all that was looked up for it",
    async (language) => {
      const found = `${"Venerdì sera è libera. ".repeat(60)}Numero di scheda 48217.`;
      const call = await ringsAgain({ language, look: async () => found });
      await call.hangUp();
      await call.nextCall(LATER);
      await until(() => call.dials.length > 1);
      expect(await call.nextCall(LATER)).toContain(found);
    },
  );

  test("asked for twice, it is one call, which knows what she wrote last", async () => {
    const answers: unknown[] = [];
    const call = await bookingCall({
      lastTurn: ({ ringAgain }) => answers.push(ringAgain!("El viernes."), ringAgain!(WRONG)) > 0,
    });
    await call.hangUp();
    expect(answers[1]).toEqual(answers[0]);
    expect(await call.nextCall(LATER)).toContain(WRONG);
    await call.nextCall("2026-12-23T18:02:00.000Z");
    expect(call.dials).toEqual([now, LATER]);
  });

  test("once the owner has the report, nobody rings without their word", async () => {
    const turns: AfterCallTurn[] = [];
    const call = await bookingCall({ isSlow: true, lastTurn: (turn) => turns.push(turn) > 0 });
    expect(await call.hangUp()).toContain("(Confirmed)");
    const late = { refused: expect.stringMatching(/report .* is written already.*ask them/su) };
    expect(turns[0]!.ringAgain!(WRONG)).toEqual(late);
    await call.nextCall(LATER);
    expect(call.dials).toEqual([now]);
    expect(call.ledger.phoneErrands.getErrand(call.errandId)!.state).toBe("confirmed");
  });

  test("a call that was not the last one with the venue can undo nothing", async () => {
    const turns: AfterCallTurn[] = [];
    const call = await bookingCall({
      lastTurn: (turn) => {
        if (turns.push(turn) === 1) turn.ringAgain!(WRONG);
        return true;
      },
    });
    await call.hangUp();
    await call.nextCall(LATER);
    expect(await call.nextEnds(["Cambiada al viernes a las ocho."])).toContain("(Confirmed)");
    expect(turns[0]!.ringAgain!(WRONG)).toEqual({
      refused: expect.stringContaining("another call with them since"),
    });
    await call.nextCall("2026-12-23T18:02:00.000Z");
    expect(call.dials).toEqual([now, LATER]);
    expect(call.ledger.phoneErrands.getErrand(call.errandId)!.state).toBe("confirmed");
  });

  test("a report that is still being written tells of the call that it can no longer stop", async () => {
    const look = Promise.withResolvers<void>();
    const turns: AfterCallTurn[] = [];
    const call = await bookingCall({
      isSlow: true,
      work: () => look.promise,
      lastTurn: (turn) => turns.push(turn) > 0,
    });
    const report = call.hangUp();
    await until(() => turns.length > 0);
    turns[0]!.ringAgain!(WRONG);
    // However long the look takes, the owner reads of it first.
    await call.nextCall(LATER);
    expect(call.dials).toEqual([now]);
    look.resolve();
    expect(await report).toContain(RINGS);
    await call.nextCall("2026-12-23T18:02:00.000Z");
    expect(call.dials).toHaveLength(2);
  });

  test("a restart before the report loses neither that nor the call, and doubles neither", async () => {
    const work = Promise.withResolvers<void>();
    let hasBegun = false;
    const call = await ringsAgain({
      work: () => {
        if (hasBegun) return;
        hasBegun = true;
        return work.promise;
      },
    });
    const cutOff = call.hangUp().catch(() => "");
    await until(() => hasBegun);
    call.restart();
    work.resolve();
    await cutOff;
    expect(call.messages).toEqual([]);

    expect(await call.nextCall(LATER)).toContain(WRONG);
    await call.nextCall("2026-12-23T18:02:00.000Z");
    expect(call.messages).toEqual([expect.stringContaining(RINGS)]);
    expect(call.dials).toEqual([now, LATER]);
  });

  test("nobody rings to change what may not have been agreed, or what was only asked about", async () => {
    const call = await ringsAgain({ review: UNCLEAR });
    await call.hangUp();
    expect(call.errand().state).toBe("uncertain");
    expect(await call.nextCall(LATER)).toBeUndefined();

    expect(await call.resume("status")).toMatchObject({ action: "dialing" });
    call.judge(confirmed);
    expect(await call.nextEnds(["Sí, la tienen para mañana a las ocho."])).not.toContain(RINGS);
    await call.nextCall("2026-12-23T18:10:00.000Z");
    const unclear = { refused: expect.stringContaining("only to ask how things stand") };
    expect(call.answers).toEqual([unclear, unclear]);
    expect(call.dials).toEqual([now, LATER]);
  });

  test("what the call had settled in the shared plan is open until the venue has changed it", async () => {
    let isWrong = true;
    const seen: unknown[] = [];
    const call = await bookingCall({
      objective: "Cena para dos",
      lastTurn: ({ ringAgain }) => {
        seen.push(call.planned("dinner"));
        if (isWrong) ringAgain!(WRONG);
        return true;
      },
    });
    expect(await call.hangUp()).toContain(RINGS);
    expect([call.planned("dinner"), call.planned()]).toEqual(["in_progress", "pending"]);
    expect(await call.nextCall(LATER)).toContain(WRONG);
    isWrong = false;
    expect(await call.nextEnds(["Cambiada al viernes a las ocho."])).toContain("(Confirmed)");
    expect([call.planned("dinner"), call.planned()]).toEqual(["done", "done"]);
    // Each call had settled it by the time the last turn began.
    expect(seen).toEqual(["done", "done"]);
  });

  test("no call is promised for a plan that was settled in another way", async () => {
    const answers: unknown[] = [];
    const call = await bookingCall({
      objective: "Cena para dos",
      // Something is missing, so the call itself settles nothing in the plan.
      mandate: { action: "transaction", planItemId: "dinner", requested: ["price"] },
      lastTurn: ({ ringAgain }) => {
        call.settleObjective();
        return answers.push(ringAgain!(WRONG)) > 0;
      },
    });
    expect(await call.hangUp()).not.toContain(RINGS);
    expect(answers).toEqual([{ refused: expect.stringContaining("The plan") }]);
    await call.nextCall(LATER);
    expect(call.dials).toEqual([now]);
  });

  test("a promised call that the plan no longer wants says what still stands at the venue", async () => {
    const call = await ringsAgain({ objective: "Cena para dos" });
    await call.hangUp();
    call.settleObjective();
    await call.nextCall(LATER);
    expect(call.dials).toEqual([now]);
    const news = call.inbox().find(({ title }) => title.endsWith("Not called"));
    expect(news!.summary).toContain("The plan changed.");
    expect(news!.summary).toContain("What was agreed before still stands there:");
    expect(await call.resume("cancel")).toMatchObject({
      action: "cancelled",
      note: expect.stringContaining("What was agreed before still stands there:"),
    });
  });

  test("the report of an errand that was called off meanwhile promises no call", async () => {
    const call = await ringsAgain({ work: async () => void call.cancel() });
    expect(await call.hangUp()).not.toContain(RINGS);
    expect(call.answers).toEqual([{ ringsAt: expect.any(String) }]);
    await call.nextCall(LATER);
    expect(call.dials).toEqual([now]);
  });

  test("nor does one that was called off while that report was written", async () => {
    const summing = Promise.withResolvers<void>();
    const call = await ringsAgain({ summary: "La mesa es vuestra.", summing: summing.promise });
    const report = call.hangUp();
    await until(() => !!call.ledger.phoneErrands.pendingOutcome("phone-booking")?.ringsAgain);
    call.cancel();
    summing.resolve();
    expect(await report).not.toContain(RINGS);
    await call.nextCall(LATER);
    expect(call.dials).toEqual([now]);
  });

  test("an errand that waits for another call gets no word of this one", async () => {
    const answers: unknown[] = [];
    const call = await bookingCall({
      lastTurn: ({ ringAgain }) => {
        const { phoneErrands } = call.ledger;
        phoneErrands.updateErrand(call.errandId, {
          state: "scheduled_retry",
          nextRetryAt: LATER,
          brief: {
            ...phoneErrands.getErrand(call.errandId)!.brief!,
            pendingDialReason: "owner_resume",
          },
          updatedAt: now,
        });
        return answers.push(ringAgain!(WRONG)) > 0;
      },
    });
    expect(await call.hangUp()).not.toContain(RINGS);
    expect(answers).toEqual([{ refused: expect.stringContaining("for something else already") }]);
  });

  test("when the venue rings back, only the report of that call tells of the next one", async () => {
    const work = Promise.withResolvers<void>();
    let waits = 0;
    const call = await bookingCall({
      review: { verdict: "callback", commitment: "none", evidence: 0 },
      lines: ["Os llamo en un momento para confirmar la mesa.", "Vale, gracias."],
      work: () => (waits++ ? undefined : work.promise),
      lastTurn: () => true,
    });
    const first = call.hangUp().catch(() => "");
    await until(() => waits > 0);
    await call.ringsBack(async ({ ringAgain }) => "ringsAt" in ringAgain!(WRONG));
    expect(call.messages).toEqual([expect.stringContaining(RINGS)]);
    work.resolve();
    await first;
    expect(call.messages.filter((text) => text.includes(RINGS))).toHaveLength(1);
    expect(call.messages).toHaveLength(2);

    expect(await call.nextCall(LATER)).toContain(WRONG);
    await call.nextCall("2026-12-23T18:02:00.000Z");
    expect(call.dials).toEqual([now, LATER]);
  });

  test("an errand that was called off meanwhile stays called off", async () => {
    const answers: unknown[] = [];
    const call = await bookingCall({
      lastTurn: ({ ringAgain }) => {
        call.cancel();
        return answers.push(ringAgain!(WRONG)) > 0;
      },
    });
    await call.hangUp();
    expect(answers).toEqual([{ refused: "This errand is over." }]);
    expect(call.ledger.phoneErrands.getErrand(call.errandId)!.state).toBe("cancelled");
  });
});

describe("an entry that the owner had before, which the call moved or cancelled", () => {
  const earlier = "The table on Saturday at eight";
  const moved: BookingReading = { ...settled, earlier };
  const cancelled: BookingReading = { appointment: "none", earlier };
  const { missing: none, unread, unsure } = errandTexts("en").earlierEntry;
  const from = "Saturday, 26 December 2026, 20:00–20:15";
  const isMoved = (to = "20:00–20:15", calendar = ' "Ana"') =>
    `"Dinner with Ana" has moved in your calendar${calendar}, from ${from} to Thursday, 24 December 2026, ${to}.`;
  const isRemoved = `"Dinner with Ana" on ${from} has been taken out of your calendar.`;
  const isLeft = `"Dinner with Ana" on ${from} is still in your calendar`;
  const HERS = "Dinner with Ana 2026-12-26T19:00:00.000Z";
  const THEN = "Dinner with Ana 2026-12-24T19:00:00.000Z";
  const SAVED = "Mesa para dos 2026-12-24T19:00:00.000Z";
  const atSeven = { start: "2026-12-24T19:00:00+01:00", end: "2026-12-24T20:30:00+01:00" };
  const other = { ...own, event: "8@1782900000000@abcdef01", title: "Dinner with Bea" };
  const isUnclear = `it is not certain which one it is: "Dinner with Ana" on ${from}; "Dinner with Bea" on ${from}.`;

  test("it is moved, no second event is added, and the owner reads when it was", async () => {
    const call = await bookingCall({ reading: moved, owns: { found: 1 } });
    expect(await call.hangUp()).toContain(`- Calendar: ${isMoved()}`);
    expect(call.stands()).toEqual([THEN]);
  });

  // Once a cancellation is agreed, the reviewer can say that the business is held to nothing.
  test.each(["made", "none"] as const)(
    "one that was cancelled is taken out, %s",
    async (commitment) => {
      const review: ErrandReview = { verdict: "agreed", commitment, evidence: 0 };
      const call = await bookingCall({ review, reading: cancelled, owns: { found: 1 } });
      expect(await call.hangUp()).toContain(`- Calendar: ${isRemoved}`);
      expect(call.stands()).toEqual([]);
    },
  );

  test.each([
    ["at the time agreed last", slot],
    ["at a time that was corrected after it", atSeven],
  ])("one entry is left if she saved it on the call %s", async (_what, times) => {
    const call = await bookingCall({ reading: moved, owns: { found: 1 } });
    await call.save(times);
    expect(await call.hangUp()).toContain(`- Calendar: ${isMoved("20:00–21:30", "")}`);
    expect(call.stands()).toEqual([SAVED]);
  });

  test("one that she saved and that was then called off goes as well", async () => {
    const call = await bookingCall({ reading: cancelled, owns: { found: 1 } });
    await call.save();
    expect(await call.hangUp()).toContain(`- Calendar: ${isRemoved}`);
    expect(call.stands()).toEqual([]);
  });

  test("the owner hears of one that she saved at another time and that cannot be changed", async () => {
    const call = await bookingCall({ reading: moved, owns: { found: 1, became: "failed" } });
    await call.save(atSeven);
    const told = await call.hangUp();
    expect(told).toContain(
      "The appointment on Thursday, 24 December 2026, 20:00–21:30 could not be saved",
    );
    expect(told).toContain(
      `what was there before stays: "Dinner with Ana" on ${from}; "Mesa para dos" on Thursday, 24 December 2026, 19:00–20:30.`,
    );
  });

  test("one entry is left if the owner had put the new time in themselves", async () => {
    const theirs = {
      ...other,
      title: "Table",
      start: slot.start,
      endExclusive: "2026-12-24T20:45:00+01:00",
    };
    const call = await bookingCall({ reading: moved, owns: { found: 1, also: [theirs] } });
    // The owner reads until when that is, not what the call made of it.
    expect(await call.hangUp()).toContain(isMoved("20:00–20:45", ""));
    expect(call.stands()).toEqual(["Table 2026-12-24T19:00:00.000Z"]);
  });

  test("a new appointment that she saved follows a correction too", async () => {
    const call = await bookingCall({ owns: { found: "missing" } });
    await call.save(atSeven);
    expect(await call.hangUp()).toContain(saved);
    expect(call.stands()).toEqual([HERS, SAVED]);
  });

  test.each<[string, string, Parameters<typeof bookingCall>[0]]>([
    ["none fits it", none, { owns: { found: "missing" } }],
    ["it is not clear which one it is", isUnclear, { owns: { found: "unclear", also: [other] } }],
    ["the calendar was not read", unread, { owns: { found: 1, isUnread: true } }],
    ["it cannot be changed", `${isLeft}, because`, { owns: { found: 1, became: "failed" } }],
  ])("the new time is saved and the old entry named when %s", async (_what, told, options) => {
    const call = await bookingCall({ reading: moved, ...options });
    const before = call.stands();
    expect(await call.hangUp()).toMatch(
      new RegExp(`${RegExp.escape(`${saved} `)}.*${RegExp.escape(told)}`),
    );
    expect(call.stands()).toEqual([...before, SAVED]);
  });

  test.each<[string, string, Parameters<typeof bookingCall>[0]]>([
    ["none fits it", none, { owns: { found: "missing" } }],
    ["it is not clear which one it is", isUnclear, { owns: { found: "unclear", also: [other] } }],
    ["the calendar was not read", unread, { owns: { found: 1, isUnread: true } }],
    ["the venue may not have agreed", unsure, { owns: { found: 1 }, review: UNSURE }],
  ])("nothing is taken out and the owner hears it when %s", async (_what, told, options) => {
    const call = await bookingCall({ reading: cancelled, ...options });
    expect(await call.hangUp()).toContain(told);
    expect(call.changed).toEqual([]);
  });

  test("a phone that cannot do it now does it later, and nothing is added meanwhile", async () => {
    const call = await bookingCall({ reading: moved, owns: { found: 1, became: "kept" } });
    expect(await call.hangUp()).toContain(`- Calendar: "Dinner with Ana" is still on ${from}`);
    expect(call.sent).toEqual([]);
  });

  test.each<[string, AppointmentChange, PhoneErrandMandate["action"], string, string[]]>([
    ["moves", { change: "moved", earlier, ...slot }, "transaction", isMoved(), [THEN]],
    // The owner had only asked something.
    ["moves", { change: "moved", earlier, ...slot }, "information", isMoved(), [THEN]],
    ["cancels", { change: "cancelled", earlier }, "transaction", isRemoved, []],
  ])("a venue that rings back %s it as well", async (_what, change, action, told, stands) => {
    const call = await bookingCall({
      review: { verdict: "callback", commitment: "none", evidence: 0 },
      reading: { appointment: "none" },
      mandate: { action },
      owns: { found: 1, change },
    });
    await call.hangUp();
    call.messages.length = 0;
    call.picksUp();
    await call.ringsBack();
    expect(call.stands()).toEqual(stands);
    expect(call.messages.join("\n")).toContain(told);
  });

  const onCall = { ...own, event: "a".repeat(32), title: "Dentist", ...atSeven };
  const hers = { ...onCall, endExclusive: atSeven.end };
  type Owns = NonNullable<Parameters<typeof bookingCall>[0]>["owns"];
  test.each<[string, Owns, CallAppointment[], string[]]>([
    ["saved nothing", { found: 1 }, [], [THEN]],
    [
      "saved a time that was corrected",
      { found: 1, also: [hers] },
      [{ ...atSeven, state: "saved", event: hers.event }],
      ["Dentist 2026-12-24T19:00:00.000Z"],
    ],
    ["saved nothing, and none fits", { found: "missing" }, [], [HERS, SAVED]],
    ["saved nothing, and no phone answers", { found: 1, isUnread: true }, [], [HERS, SAVED]],
  ])("a stranger who moves it finds one entry when she %s", async (_what, owns, saves, stands) => {
    const change = { change: "moved", earlier, ...slot } as const;
    const call = await bookingCall({ owns: { ...owns!, change } });
    const entry = await call.rang(saves);
    expect(call.stands()).toEqual(stands);
    expect(entry?.now).toMatchObject({ state: "saved", start: slot.start });
    if (saves.length) expect(entry?.replaced).toEqual([atSeven.start]);
  });

  test("the old one stays as long as the phone has not added the new one", async () => {
    const change = { change: "moved", earlier, ...slot } as const;
    const kept = { ...slot, state: "kept" as const, event: "b".repeat(32) };
    const call = await bookingCall({ owns: { found: 1, change } });
    const entry = await call.rang([kept]);
    // It can still refuse it.
    expect(call.changed).toEqual([]);
    expect(call.stands()).toEqual([HERS]);
    expect(earlierEntryNews(entry!, "en")).toContain(`"Dinner with Ana" on ${from}. Please take`);
    expect(entry?.now).toBeUndefined();
  });

  test("with a connected app instead, the work of the call gets its last turn for it", async () => {
    const turns: AfterCallTurn[] = [];
    const lastTurn = (turn: AfterCallTurn) => (turns.push(turn), true);
    await (await bookingCall({ reading: cancelled, lastTurn })).hangUp();
    expect(turns).toHaveLength(1);
  });
});

test("a save the hang-up interrupts is finished, not repeated", async () => {
  const google = Promise.withResolvers<Response>();
  const call = await bookingCall({ google: () => google.promise });
  const saving = call.save();
  await until(() => !!call.sent.length);
  const report = call.hangUp();
  await Bun.sleep(5);
  google.resolve(Response.json(call.sent[0]));
  expect(await report).toContain(saved);
  expect(await saving).toMatchObject({ kind: "untrusted" });
  expect(call.sent).toHaveLength(1);
});

test("a save with no answer yet is reported as unknown and not tried again", async () => {
  const google = Promise.withResolvers<Response>();
  const call = await bookingCall({ google: () => google.promise, calendarSaveWaitMs: 5 });
  const saving = call.save();
  await until(() => !!call.sent.length);
  expect(await call.save()).toMatchObject({ data: { deduplicated: true, eventId: null } });
  expect(await call.hangUp()).toContain("its result is unknown. Check the calendar.");
  expect(call.sent).toHaveLength(1);
  google.resolve(Response.json(call.sent[0]));
  await saving;
});

test("an event saved during the call is not saved again", async () => {
  const call = await bookingCall();
  await call.save();
  expect(await call.save()).toMatchObject({ data: { deduplicated: true } });
  expect(await call.hangUp()).toContain(saved);
  expect(call.sent).toHaveLength(1);
});

const refused = () => new Response("", { status: 403 });
const lost = () => {
  throw new Error("connection lost");
};
test("a save that failed during the call is tried once more, under the same event ID", async () => {
  const call = await bookingCall({
    google: (attempt) => (attempt === 1 ? refused() : Response.json({ ...slotEvent(call) })),
  });
  expect(await call.save()).toMatchObject({ kind: "unavailable" });
  expect(await call.hangUp()).toContain(saved);
  expect(call.sent).toHaveLength(2);
  expect(call.sent[0]!.id).toBe(call.sent[1]!.id);

  const down = await bookingCall({ google: refused });
  expect(await down.hangUp()).toContain("- Calendar: The event could not be saved.");
  expect(down.sent).toHaveLength(1);
});

test.each([
  ["is kept", { isKept: true }, "Not saved yet, because your phone could not do it."],
  [
    "cannot go where she said",
    { calendars: ["Family"] },
    "The event could not be saved. Your phone can write to these calendars: Family.",
  ],
])("one that %s on the phone is not sent again after the call", async (_, why, told) => {
  const asked: unknown[] = [];
  const phone = (args: unknown) => {
    asked.push(args);
    return { kind: "unavailable", reason: "Not done.", ...why };
  };
  const call = await bookingCall({ phone });
  await call.save({ calendar: "Club" });
  expect(await call.hangUp()).toContain(told);
  expect(asked).toEqual([{ ...slot, calendar: "Club" }]);
});

test("one that failed on the phone is tried again in the calendar that she named", async () => {
  const asked: object[] = [];
  const phone = (args: unknown) => {
    asked.push(args as object);
    return asked.length === 1
      ? { kind: "unavailable", reason: "Not done." }
      : { kind: "untrusted", data: { eventId: "entry", calendarName: "Club", ...slot } };
  };
  const call = await bookingCall({ phone });
  await call.save({ calendar: "Club" });
  expect(await call.hangUp()).toContain('Event saved in "Club" for');
  expect(asked).toMatchObject([{ calendar: "Club" }, { calendar: "Club" }]);
});

test("whoever reads a finished call chooses the calendar for what it still has to save", async () => {
  const calendars = ["Ana (ana@example.com)", "Work (ana@work.example)"];
  const calendar = calendars[0]!;
  const reading: BookingReading = { appointment: "settled", event: { ...slot, calendar } };
  const asked: object[] = [];
  const phone = (args: unknown) => {
    asked.push(args as object);
    return { kind: "untrusted", data: { eventId: "entry", calendarName: "Ana", ...slot } };
  };
  const call = await bookingCall({ phone, reading, owns: { found: "missing", calendars } });
  expect(await call.hangUp()).toContain('Event saved in "Ana" for');
  expect(call.read).toMatchObject([{ calendars }]);
  expect(asked).toMatchObject([{ calendar }]);

  // A calendar that the phone line has for itself is the only one there.
  const onLine = await bookingCall({ reading, owns: { found: "missing", calendars } });
  expect(await onLine.hangUp()).toContain(saved);

  const change: AppointmentChange = { change: "moved", earlier: "The dinner", ...slot, calendar };
  const rung = await bookingCall({ owns: { found: "missing", calendars, change } });
  await rung.rang([]);
  expect(rung.addedTo).toEqual([calendar]);
});

test.each([
  ["another one", "Ana (ana@example.com)", false, 2],
  ["the same one again", "Club", false, 1],
  ["another one, but an earlier try may have saved it", "Ana (ana@example.com)", true, 2],
])("after a calendar was refused, the reader names %s", async (_, calendar, isUnsure, sends) => {
  const calendars = ["Ana (ana@example.com)", "Work (ana@work.example)"];
  const asked: object[] = [];
  const phone = (args: unknown) => {
    asked.push(args as object);
    if (isUnsure && asked.length === 1)
      return { kind: "unavailable", reason: "Nobody knows.", unconfirmed: true };
    return (args as { calendar: string }).calendar === "Club"
      ? { kind: "unavailable", reason: "Not done.", calendars }
      : { kind: "untrusted", data: { eventId: "entry", calendarName: "Ana", ...slot } };
  };
  const call = await bookingCall({
    phone,
    reading: { appointment: "settled", event: { ...slot, calendar } },
    owns: { found: "missing", calendars },
  });
  for (let n = 0; n < (isUnsure ? 2 : 1); n++) await call.save({ calendar: "Club" });
  const told = await call.hangUp();
  expect(told.includes('Event saved in "Ana" for')).toBe(!isUnsure && sends === 2);
  expect(asked).toHaveLength(sends);
});

test("a save whose answer was lost is never reported as failed", async () => {
  const unknown = "its result is unknown. Check the calendar.";
  // The event got through, and the reader estimates a longer dinner than she did.
  const longer = { ...slot, end: "2026-12-24T22:30:00+01:00" };
  const kept = await bookingCall({
    reading: { appointment: "settled", event: longer },
    google: (attempt) => (attempt === 1 ? lost() : new Response("", { status: 409 })),
  });
  expect(await kept.save()).toMatchObject({ kind: "unavailable", unconfirmed: true });
  expect(await kept.hangUp()).toContain(saved);

  for (const reading of [settled, { appointment: "unclear" }] as const) {
    const during = await bookingCall({ reading, google: lost });
    await during.save();
    expect(await during.hangUp()).toContain(unknown);
  }
  const after = await bookingCall({ google: lost });
  expect(await after.hangUp()).toContain(unknown);
  // A later refusal does not undo the doubt about the first attempt.
  const mixed = await bookingCall({ google: (attempt) => (attempt === 1 ? lost() : refused()) });
  await mixed.save();
  expect(await mixed.hangUp()).toContain(unknown);
});
const slotEvent = ({ sent }: { sent: unknown[] }) => sent.at(-1) as Record<string, unknown>;

test("a cancelled or narrowed errand saves nothing after the call, and says so", async () => {
  const cancelled = await bookingCall();
  await cancelled.refuse();
  expect(await cancelled.hangUp()).toContain(missing);
  expect(cancelled.sent).toEqual([]);

  // That no was about the call it was given on. The owner then asked for another.
  const reconsidered = await bookingCall();
  await reconsidered.refuse();
  await reconsidered.callAgain();
  expect(await reconsidered.hangUp()).toContain(saved);

  // Cancelled between the hang-up and the save.
  const late = await bookingCall({ onRead: () => late.cancel() });
  expect(await late.hangUp()).toContain(missing);
  expect(late.sent).toEqual([]);

  const enquiry = await bookingCall({ mandate: { action: "information" } });
  expect(await enquiry.hangUp()).not.toContain("Calendar");
  expect(enquiry.sent).toEqual([]);
  expect(enquiry.read).toEqual([]);
});

test("nothing is saved unless the venue confirmed a booking", async () => {
  const unconfirmed: ErrandReview[] = [
    { verdict: "declined", commitment: "none", evidence: 0 },
    { verdict: "changed", commitment: "none", evidence: 0 },
    { verdict: "agreed", commitment: "none", evidence: 0 },
    { verdict: "changed", evidence: 0 },
  ];
  for (const review of unconfirmed) {
    const call = await bookingCall({ review });
    expect(await call.hangUp()).not.toContain("Calendar");
    expect(call.sent).toEqual([]);
    // What was agreed on can be a cancellation.
    expect(call.read).toHaveLength(review.verdict === "agreed" ? 1 : 0);
  }
  // Something may stand here that nobody could check, so the gap itself is news.
  const doubted: ErrandReview[] = [
    { verdict: "possible", commitment: "possible", evidence: 0 },
    { verdict: "outside", commitment: "made", evidence: 0 },
    { verdict: "unverified", commitment: "made" },
    { verdict: "unverified", commitment: "possible" },
    { verdict: "unverified", commitment: "beyond" },
    { verdict: "unverified" },
  ];
  for (const review of doubted) {
    const call = await bookingCall({ review });
    expect(await call.hangUp()).toContain(missing);
    expect(call.sent).toEqual([]);
  }
});

test("a booking that may not be what the owner allowed is in the calendar all the same", async () => {
  const review = { verdict: "agreed", commitment: "made", doubts: ["cost"], evidence: 0 } as const;
  const call = await bookingCall({ review });
  expect(await call.hangUp()).toContain(saved);
  expect(call.sent).toHaveLength(1);
});

test("a booking whose slot nobody can vouch for is reported, not guessed", async () => {
  const past = { ...slot, start: "2026-12-22T20:00:00+01:00", end: "2026-12-22T21:30:00+01:00" };
  for (const reading of [
    { appointment: "unclear" },
    { appointment: "settled", event: past },
    new Error("reader down"),
  ] as const) {
    const call = await bookingCall({ reading });
    expect(await call.hangUp()).toContain(missing);
    expect(call.sent).toEqual([]);
  }
  // Without the review nothing vouches for the booking, whatever the reader found.
  const unreviewed = await bookingCall({ review: undefined });
  expect(await unreviewed.hangUp()).toContain(missing);
  expect(unreviewed.sent).toEqual([]);
  // An order agreed on the phone has no place in the calendar.
  const order = await bookingCall({ reading: { appointment: "none" } });
  expect(await order.hangUp()).not.toContain("Calendar");
});

const eyeTest: PhoneErrandMandate = { action: "transaction", requested: ["date", "etaOrTime"] };
const atFive: BookingReading = {
  appointment: "settled",
  event: {
    title: "Eye test",
    start: "2027-01-07T17:00:00+01:00",
    end: "2027-01-07T17:30:00+01:00",
  },
};
const calls = [
  {
    language: "es-ES",
    lines: [
      "El jueves siete me queda un hueco a las cinco de la tarde",
      "Me va bien, gracias.",
      "Entonces queda para el jueves siete a las cinco.",
    ],
    leavesHour: true,
  },
  {
    language: "en",
    lines: [
      "I still have Thursday the seventh, late in the afternoon.",
      "That works, thank you.",
      "Then I have you down for Thursday the seventh at 5.",
    ],
    leavesHour: true,
  },
  {
    language: "it-IT",
    lines: [
      "Giovedì sette ho ancora posto nel pomeriggio.",
      "Va benissimo, grazie.",
      "Allora è fissato per giovedì sette alle cinque.",
    ],
    // Nothing reads an hour from Italian words, so the report quotes them.
    leavesHour: false,
  },
] as const;

/** Whatever language the call was in. */
const owners = [
  {
    ownerLocale: "it-IT",
    settled: "- Data: giovedì 7 gennaio\n- Ora: 17:00",
    confirmedAs: "(Confermato)",
    open: "- Ora: 5, non è chiaro se di mattina o di sera",
    hour: "Ora:",
  },
  {
    ownerLocale: "en",
    settled: "- Date: Thursday 7 January\n- ETA / Time: 17:00",
    confirmedAs: "(Confirmed)",
    open: "- ETA / Time: 5, morning or afternoon not clear",
    hour: "ETA / Time",
  },
  {
    ownerLocale: "es-ES",
    settled: "- Fecha: el jueves 7 de enero\n- Hora: 17:00",
    confirmedAs: "(Confirmado)",
    open: "- Hora: 5, mañana o tarde sin aclarar",
    hour: "Hora:",
  },
] as const;

for (const { ownerLocale, settled: day, confirmedAs, open, hour } of owners) {
  test.each(calls)(
    `a $language call reports the time it settled in ${ownerLocale}`,
    async (spoken) => {
      const { language } = spoken;
      const lines = [...spoken.lines];
      const review: ErrandReview = { ...confirmed, evidence: 2 };
      const call = await bookingCall({
        language,
        ownerLocale,
        lines,
        review,
        mandate: eyeTest,
        reading: atFive,
      });
      const report = await call.hangUp();
      expect(report).toContain(day);
      expect(report).toContain(confirmedAs);
      expect(report).not.toContain("05:00");
      // The report and the calendar go by one reading.
      expect(call.read).toHaveLength(1);
      expect(call.sent.map(({ start }) => start.dateTime)).toEqual([atFive.event.start]);
    },
  );

  test.each(calls)(
    `a $language call reports the hour it left open in ${ownerLocale}`,
    async (spoken) => {
      const { language, leavesHour } = spoken;
      const about = { language, ownerLocale, lines: [spoken.lines[2]], mandate: eyeTest };
      const read = await bookingCall({ ...about, reading: { appointment: "unclear" } });
      expect(await read.hangUp()).not.toContain(hour);
      // Without the reading of the whole call, its last sentence is all there is.
      const call = await bookingCall({ ...about, reading: new Error("reader down") });
      const report = await call.hangUp();
      if (leavesHour) expect(report).toContain(open);
      else expect(report).not.toContain(hour);
      expect(report).not.toMatch(/05:00|17:00/);
    },
  );
}

test.each([
  { ownerLocale: "en", result: "Confirmed: Taberna del Mar, Thursday 7 January, 17:00." },
  { ownerLocale: "es-ES", result: "Confirmado: Taberna del Mar, el jueves 7 de enero, 17:00." },
] as const)(
  "the inbox opens with what came of a call, in $ownerLocale",
  async ({ ownerLocale, result }) => {
    const calendar = `${errandTexts(ownerLocale).report.calendar}: `;
    for (const { language, lines } of calls)
      for (const written of ["The eye test is on Thursday at 17:00.", undefined]) {
        const review: ErrandReview = { ...confirmed, evidence: 2 };
        const call = await bookingCall({
          language,
          ownerLocale,
          lines: [...lines],
          review,
          mandate: eyeTest,
          reading: atFive,
          summary: written,
        });
        await call.hangUp();
        const [item] = call.ledger.phoneErrands.listInboxItems({ nowIso: now });
        // How it stands in the calendar comes next, and only then any words of the call.
        expect(item!.summary).toStartWith(`${written ?? result} `);
        const [before, after] = item!.summary.split(calendar);
        expect(before).not.toContain(lines[2]);
        expect(after!.includes(lines[2])).toBe(!written);
      }
  },
);

test.each(["The eye test is on Thursday at 17:00.", undefined])(
  "what is in doubt about a booking follows the result: %s",
  async (summary) => {
    const { language, lines } = calls[0];
    const { doubts } = errandTexts("en").outcome;
    const call = await bookingCall({
      language,
      ownerLocale: "en",
      lines: [...lines],
      review: { ...confirmed, evidence: 2, doubts: ["cost"] },
      mandate: eyeTest,
      reading: atFive,
      summary,
    });
    await call.hangUp();
    const [item] = call.ledger.phoneErrands.listInboxItems({ nowIso: now });
    const settledAs = `${errandTexts("en").label.doubted}: Taberna del Mar, Thursday 7 January, 17:00.`;
    expect(item!.summary).toStartWith(`${summary ?? settledAs} Please check: ${doubts.cost}.`);
  },
);

test("whoever writes of a call knows that the owner was asked, and whose yes has the venue rung again", async () => {
  for (const isAsked of [undefined, true]) {
    const call = await bookingCall({
      lastTurn: () => true,
      said: "They want a deposit.",
      review: { verdict: "changed", commitment: "none", evidence: 0 },
    });
    if (isAsked) await call.ask();
    await call.hangUp();
    expect(call.summed.map((sum) => sum.isAsked)).toEqual([isAsked]);
    expect(call.written.map((work) => work.isAsked)).toEqual([isAsked]);
  }
});

test("whoever sums a call up has what the review, the calendar and an earlier call came to", async () => {
  const { language, lines } = calls[0];
  const call = await bookingCall({
    language,
    ownerLocale: "en",
    lines: [...lines.slice(0, 2), `${lines[2]} The code is K7M2.`],
    review: {
      ...confirmed,
      evidence: 2,
      doubts: ["cost"],
      codes: [{ code: "K7M2", sure: false }],
    },
    mandate: eyeTest,
    reading: atFive,
  });
  call.ledger.phoneErrands.updateErrand(call.errandId, {
    acceptedTerms: { summary: "total 80 euros" },
  });
  const report = await call.hangUp();
  expect(call.summed).toHaveLength(1);
  const { record, turns } = call.summed[0]!;
  const { label, outcome } = errandTexts("en");
  expect(turns).toHaveLength(3);
  expect(record).toMatchObject({
    result: label.doubted,
    terms: expect.stringContaining("17:00"),
    earlierTerms: "total 80 euros",
    open: `${outcome.pleaseCheck(outcome.doubts.cost)}\n${outcome.codesToCheck}: K7M2.`,
    calendar: expect.stringContaining("Calendar"),
    notes: expect.stringContaining("K7M2"),
  });
  // Nobody could write it, so the owner reads that itself, and the code once.
  for (const known of [outcome.pleaseCheck(outcome.doubts.cost), record.notes])
    expect(report).toContain(known);
  expect(report.split(outcome.codesToCheck)).toHaveLength(2);
});

test.each([
  { mandate: eyeTest, verdict: "agreed", commitment: "made" },
  // A call that only asked something is reported in another form.
  { mandate: { action: "information" }, verdict: "answered", commitment: "none" },
] as const)(
  "codes that cannot be relied on are told beside the summary: $verdict",
  async ({ mandate, ...review }) => {
    const { language, lines } = calls[0];
    const said = "The code is K7M2. No, sorry, not Z4910, forget that one.";
    const call = await bookingCall({
      language,
      ownerLocale: "en",
      lines: [...lines.slice(0, 2), `${lines[2]} ${said}`],
      review: {
        ...review,
        evidence: 2,
        codes: [
          { code: "K7M2", sure: false },
          { code: "Z4910", sure: false, corrected: true },
        ],
      },
      mandate,
      reading: atFive,
      summary: "The eye test is on Thursday.",
    });
    const report = await call.hangUp();
    const { codesToCheck, codesTakenBack } = errandTexts("en").outcome;
    const codes = `${codesToCheck}: K7M2. ${codesTakenBack}: Z4910.`;
    const [item] = call.ledger.phoneErrands.listInboxItems({ nowIso: now });
    for (const text of [report, item!.summary]) {
      expect(text).toContain("The eye test is on Thursday.");
      expect(text.split(codes)).toHaveLength(2);
    }
    expect(item!.openItems).toEqual([codes]);
  },
);

test("whoever sums a call up knows whether somebody is still to look at the calendar", async () => {
  const { looking, unseen } = errandTexts("en").calendar;
  for (const isCancelled of [false, true]) {
    const call = await bookingCall({ lastTurn: () => true });
    if (isCancelled) call.cancel();
    await call.hangUp();
    expect(call.summed[0]!.record.calendar).toContain(isCancelled ? unseen : looking);
  }
});

test("a written result is on record whole, or not at all", async () => {
  const correction = "They moved it to 18:00 in the end.";
  const { language, lines } = calls[0];
  const call = await bookingCall({
    language,
    ownerLocale: "en",
    lines: [...lines],
    review: { ...confirmed, evidence: 2 },
    mandate: eyeTest,
    reading: atFive,
    summary: `The eye test is on Thursday at 17:00. ${"They talked about lenses. ".repeat(40)}${correction}`,
  });
  await call.hangUp();
  const [item] = call.ledger.phoneErrands.listInboxItems({ nowIso: now });
  expect(item!.summary).toContain(correction);
  const [attempt] = call.ledger.phoneErrands.listAttempts(call.errandId);
  expect(attempt!.scrubbedSummary).toBe(`Confirmed. ${errandTexts("en").report.wholeInInbox}`);
});

test("an appointment read in UTC is saved and told on the clock of the phone line", async () => {
  const event = { ...slot, start: "2026-12-24T19:00:00Z", end: "2026-12-24T20:30:00Z" };
  const call = await bookingCall({ reading: { appointment: "settled", event } });
  expect(await call.hangUp()).toContain(saved);
  expect(call.sent.map(({ start }) => start.dateTime)).toEqual([slot.start]);
});

const atTen = [
  "I have a slot on Thursday the seventh at 10 am.",
  "Could it be later in the day?",
  "Then I have you down for Thursday the seventh at five.",
];
const onTheDay: BookingReading = { appointment: "unclear", day: "2027-01-07" };
const midnight: BookingReading = {
  appointment: "settled",
  event: { ...slot, start: "2027-01-07T00:00:00+01:00", end: "2027-01-07T01:00:00+01:00" },
};
test.each([
  { said: "settled", reading: atFive, day: "Thursday 7 January", hour: "17:00" },
  { said: "settled at midnight", reading: midnight, day: "Thursday 7 January", hour: "00:00" },
  { said: "open", reading: { appointment: "unclear" } as const, day: undefined, hour: undefined },
  { said: "open on a known day", reading: onTheDay, day: "Thursday 7 January", hour: undefined },
])("an appointment that the whole call leaves $said is told so", async ({ reading, day, hour }) => {
  // It counts whether or not the owner had asked for a day.
  for (const mandate of [eyeTest, { action: "transaction" as const }]) {
    const review: ErrandReview = { ...confirmed, evidence: 2 };
    const call = await bookingCall({ language: "en", lines: atTen, mandate, review, reading });
    const terms = (await call.hangUp())!.split("\n");
    expect(terms.find((line) => line.startsWith("- Date:"))).toBe(day && `- Date: ${day}`);
    expect(terms.find((line) => line.startsWith("- ETA"))).toBe(hour && `- ETA / Time: ${hour}`);
    const open = [day ? [] : ["appointment date"], hour ? [] : ["appointment time"]].flat();
    const stillOpen = `- Open: Action agreed, still missing ${open.join(" and ")}`;
    expect(terms.find((line) => line.startsWith("- Open:"))).toBe(open[0] && stillOpen);
  }
});

test.each(["declined", "callback"] as const)("a %s call settles no time", async (verdict) => {
  const review: ErrandReview = { verdict, commitment: "none", evidence: 2 };
  const about = { language: "en", lines: atTen, mandate: eyeTest, review } as const;
  for (const reading of [atFive, onTheDay]) {
    const report = await (await bookingCall({ ...about, reading })).hangUp();
    expect(report).not.toMatch(/- Date:|- ETA/);
  }
});

test("the hour of a promised call back is no time of an errand that asked for none", async () => {
  const review: ErrandReview = { verdict: "callback", commitment: "none", evidence: 0 };
  const lines = ["I'll call you back at 5:00."];
  const mandate = { action: "transaction" } as const;
  const call = await bookingCall({ language: "en", lines, mandate, review });
  expect(await call.hangUp()).not.toMatch(/- Date:|- ETA/);
  expect(
    call.ledger.phoneErrands.getErrand(call.errandId)?.acceptedTerms?.etaOrTime,
  ).toBeUndefined();
});

test.each([
  ["at five", "5, morning or afternoon not clear"],
  ["at five pm", "17:00"],
  ["at 12 am", "00:00"],
  ["at twelve pm", "12:00"],
])("without the reading, %s after another hour is %s", async (hour, told) => {
  const lines = [atTen[0]!, atTen[1]!, atTen[2]!.replace("at five", hour)];
  const reading = new Error("reader down");
  const review: ErrandReview = { ...confirmed, evidence: 2 };
  const call = await bookingCall({ language: "en", lines, mandate: eyeTest, review, reading });
  expect((await call.hangUp())!.split("\n")).toContain(`- ETA / Time: ${told}`);
});

const dentist = calls[1];
test.each([
  { ownerTimeZone: "Europe/Rome", start: atFive.event.start, zone: undefined },
  { ownerTimeZone: "Europe/London", start: atFive.event.start, zone: "Europe/Madrid" },
  // The venue is in another zone than the line, and the owner is there.
  { ownerTimeZone: "Europe/Lisbon", start: "2027-01-07T17:00:00+00:00", zone: undefined },
  { ownerTimeZone: "Europe/Madrid", start: "2027-01-07T17:00:00+00:00", zone: "UTC+00:00" },
])("an appointment at $start names $zone for an owner in $ownerTimeZone", async (appointment) => {
  const { ownerTimeZone, start, zone } = appointment;
  const end = start.replace("17:00", "17:30");
  const call = await bookingCall({
    ownerTimeZone,
    lines: [...dentist.lines],
    review: { ...confirmed, evidence: 2 },
    mandate: eyeTest,
    reading: { appointment: "settled", event: { ...atFive.event, start, end } },
  });
  const report = (await call.hangUp())!;
  const named = zone ? ` (${zone})` : "";
  expect(report.split("\n")).toContain(`- ETA / Time: 17:00${named}`);
  expect(report).toContain(
    `Event saved in "PA Calendar" for Thursday, 7 January 2027, 17:00–17:30${named}.`,
  );
});

test("an hour the call left open names the zone too", async () => {
  const call = await bookingCall({
    ownerTimeZone: "Europe/London",
    lines: [dentist.lines[2]],
    mandate: eyeTest,
    reading: new Error("reader down"),
  });
  expect(await call.hangUp()).toContain(
    "- ETA / Time: 5 (Europe/Madrid), morning or afternoon not clear",
  );
});

describe("an ordinary errand after take-over, an unclear call, or a status check", () => {
  const ALT = "+34910000199";
  const withAlt = {
    allowAlternateVenues: true,
    alternateVenues: [{ venueName: "Casa Norte", phoneNumber: ALT, priority: 1 }],
  };
  const UNCLEAR: ErrandReview = { verdict: "unverified", commitment: "possible" };
  const DECLINED: ErrandReview = { verdict: "declined", commitment: "none", evidence: 0 };

  test("taking over a first call that was declined does not auto-ring an alternate venue and keeps doubt", async () => {
    const call = await bookingCall({ review: DECLINED, policy: withAlt });
    call.takeOver();
    await call.hangUp();
    expect(call.dialedNumbers).toEqual([phoneNumber]);
    const record = call.ledger.phoneErrands.getErrand(call.errandId)!;
    expect(record).toMatchObject({
      state: "uncertain",
      commitmentLocked: true,
      brief: { checkStatusFirst: true, earlierCommitment: "possible" },
    });

    expect(await call.resume("resume", "Sí, resérvala a las ocho.")).toMatchObject({
      action: "dialing",
    });
    expect(call.pending()?.checkStatusFirst).toBe(true);
    expect(call.dialedNumbers).toEqual([phoneNumber, phoneNumber]);
  });

  test("taking over a first call keeps the errand open and asks first on a later yes", async () => {
    const call = await bookingCall({
      review: { verdict: "answered", commitment: "none", evidence: 0 },
    });
    call.takeOver();
    await call.hangUp();
    const record = call.ledger.phoneErrands.getErrand(call.errandId)!;
    expect(record).toMatchObject({
      state: "uncertain",
      brief: { checkStatusFirst: true, earlierCommitment: "possible" },
    });
    expect(await call.resume("resume", "Adelante con las ocho.")).toMatchObject({
      action: "dialing",
    });
    expect(call.pending()?.checkStatusFirst).toBe(true);
  });

  test("after an unclear call, a status check that proves nothing stands ends doubt, keeps Now open, and lets a chat yes book", async () => {
    const call = await bookingCall({ review: UNCLEAR });
    await call.hangUp();
    expect(call.ledger.phoneErrands.getErrand(call.errandId)).toMatchObject({
      state: "uncertain",
      commitmentLocked: true,
      brief: { checkStatusFirst: true },
    });

    expect(await call.resume("resume", "Sí, sigue adelante.")).toMatchObject({ action: "dialing" });
    expect(call.pending()?.checkStatusFirst).toBe(true);

    call.judge({
      verdict: "answered",
      commitment: "none",
      venueHolds: "no",
      evidence: 0,
    });
    call.ledger.phoneErrands.updateErrand(call.errandId, {
      nowFollowupId: "nf-status-no",
      nowFollowupSection: "Needs review",
      updatedAt: "2026-12-23T18:01:00.000Z",
    });
    call.noted.length = 0;
    const report = await call.nextEnds(["No tenemos ninguna reserva apuntada a ese nombre."]);
    expect(call.noted).not.toContain("closed");
    expect(report).not.toContain("(Confirmed)");
    expect(call.ledger.phoneErrands.getErrand(call.errandId)).toMatchObject({
      state: "partial",
      commitmentLocked: false,
      completedAt: null,
      brief: { earlierCommitment: "none" },
    });
    expect(call.ledger.phoneErrands.getErrand(call.errandId)?.brief?.checkStatusFirst).toBeFalsy();

    expect(await call.resume("resume", "Vale, resérvala para el jueves a las seis.")).toMatchObject(
      { action: "dialing" },
    );
    expect(call.pending()?.checkStatusFirst).toBe(false);
    expect(call.pending()?.brief.mandate?.action).toBe("transaction");
  });

  test("after an unclear call, a resume under doubt switches to the alternate venue once the venue proves nothing stands and declines", async () => {
    const call = await bookingCall({ review: UNCLEAR, policy: withAlt });
    await call.hangUp();
    expect(call.dialedNumbers).toEqual([phoneNumber]);

    expect(await call.resume("resume", "Sigue adelante y consíguelo.")).toMatchObject({
      action: "dialing",
    });
    expect(call.pending()?.checkStatusFirst).toBe(true);

    call.judge({
      verdict: "declined",
      commitment: "none",
      venueHolds: "no",
      evidence: 0,
    });
    await call.nextEnds(["No hay ninguna reserva y estamos completos."]);
    expect(call.dialedNumbers).toEqual([phoneNumber, phoneNumber, ALT]);
    expect(call.ledger.phoneErrands.getErrand(call.errandId)?.venueName).toBe("Casa Norte");
  });

  test("after an unclear call, an explicit status request reports back and does not switch to an alternate venue", async () => {
    const call = await bookingCall({ review: UNCLEAR, policy: withAlt });
    await call.hangUp();
    expect(call.dialedNumbers).toEqual([phoneNumber]);

    expect(await call.resume("status", "Comprueba solo cómo está.")).toMatchObject({
      action: "dialing",
    });
    expect(call.pending()?.checkStatusFirst).toBe(true);

    call.judge({
      verdict: "declined",
      commitment: "none",
      venueHolds: "no",
      evidence: 0,
    });
    await call.nextEnds(["No hay ninguna reserva y estamos completos."]);
    expect(call.dialedNumbers).toEqual([phoneNumber, phoneNumber]);
    expect(call.ledger.phoneErrands.getErrand(call.errandId)?.venueName).toBe(venueName);
  });

  test("after an unclear call, a status check confirming the venue holds a booking reports it as confirmed", async () => {
    const call = await bookingCall({ review: UNCLEAR });
    await call.hangUp();
    expect(await call.resume("status", "Comprueba si la apuntaron.")).toMatchObject({
      action: "dialing",
    });

    call.judge({
      verdict: "answered",
      commitment: "none",
      venueHolds: "yes",
      evidence: 0,
    });
    const report = await call.nextEnds(["Sí, tenemos su mesa confirmada para mañana a las ocho."]);
    expect(report).toContain("(Confirmed)");
    expect(call.ledger.phoneErrands.getErrand(call.errandId)).toMatchObject({
      state: "confirmed",
      brief: { earlierCommitment: "made" },
    });
  });

  test("after an unclear call, a status check that stays unclear keeps doubt and leaves Now open", async () => {
    const call = await bookingCall({ review: UNCLEAR });
    await call.hangUp();
    expect(await call.resume("status", "Pregunta cómo está.")).toMatchObject({ action: "dialing" });

    call.judge({
      verdict: "answered",
      commitment: "none",
      venueHolds: "unclear",
      evidence: 0,
    });
    call.ledger.phoneErrands.updateErrand(call.errandId, {
      nowFollowupId: "nf-status-unclear",
      nowFollowupSection: "Needs review",
      updatedAt: "2026-12-23T18:01:00.000Z",
    });
    call.noted.length = 0;
    const report = await call.nextEnds(["Ahora mismo no puedo mirarlo en el libro."]);
    expect(call.noted).not.toContain("closed");
    expect(report).not.toContain("(Confirmed)");
    expect(call.ledger.phoneErrands.getErrand(call.errandId)).toMatchObject({
      state: "uncertain",
      commitmentLocked: true,
      completedAt: null,
      brief: { checkStatusFirst: true },
    });

    expect(await call.resume("resume", "Inténtalo otra vez.")).toMatchObject({ action: "dialing" });
    expect(call.pending()?.checkStatusFirst).toBe(true);
  });

  test("taking over after pre-takeover confirmation keeps the errand uncertain and leaves Now open", async () => {
    const call = await bookingCall({
      review: { verdict: "agreed", commitment: "made", evidence: 0 },
    });
    // Seed an existing open Now follow-up to prove hang-up does not close it after take-over.
    call.ledger.phoneErrands.updateErrand(call.errandId, {
      nowFollowupId: "nf-takeover-confirm",
      nowFollowupSection: "Waiting",
      updatedAt: "2026-12-23T18:00:01.000Z",
    });
    call.takeOver();
    call.noted.length = 0;
    const report = await call.hangUp();
    expect(call.noted).not.toContain("closed");
    expect(report).not.toContain("(Confirmed)");
    expect(call.ledger.phoneErrands.getErrand(call.errandId)).toMatchObject({
      state: "uncertain",
      brief: { checkStatusFirst: true },
    });
  });

  test.each(["chat", "card"] as const)(
    "pending escalation card surviving owner take-over still requires a status check on %s yes",
    async (via) => {
      const call = await bookingCall({
        review: { verdict: "changed", commitment: "none", evidence: 0 },
      });
      await call.ask();
      call.takeOver();
      await call.hangUp();
      expect(call.ledger.phoneErrands.getErrand(call.errandId)?.brief).toMatchObject({
        checkStatusFirst: true,
        earlierCommitment: "possible",
      });

      if (via === "chat") {
        expect(await call.resume("resume", "Sí, adelante.")).toMatchObject({ action: "dialing" });
      } else {
        await call.answer("yes");
      }
      expect(call.pending()?.checkStatusFirst).toBe(true);
      expect(call.pending()?.brief.mandate?.action).toBe("status");
    },
  );

  test.each<
    [
      string,
      {
        language?: "en" | "es-ES" | "it-IT";
        judged?: ErrandReview;
        finds?: () => Promise<number | "several" | null | undefined>;
        isTakenOver?: boolean;
      },
    ]
  >([
    ["taken over before transcript (finds: null)", { finds: async () => null, isTakenOver: true }],
    ["unreadable callback match (finds: undefined)", { finds: async () => undefined }],
    ["English unsure callback with possible commitment", { language: "en", judged: UNCLEAR }],
    ["Spanish unsure callback with possible commitment", { language: "es-ES", judged: UNCLEAR }],
    ["Italian unsure callback with possible commitment", { language: "it-IT", judged: UNCLEAR }],
  ])(
    "ordinary errand waiting for callback keeps status-only doubt after %s",
    async (_what, back) => {
      const call = await bookingCall({
        language: back.language,
        review: { verdict: "callback", commitment: "none", evidence: 0 },
        finds: back.finds,
      });
      await call.ask();
      await call.hangUp();
      if (back.judged) call.judgeBack(back.judged);
      call.picksUp(back.isTakenOver);
      await call.ringsBack();

      expect(call.ledger.phoneErrands.getErrand(call.errandId)).toMatchObject({
        commitmentLocked: true,
        brief: { checkStatusFirst: true },
      });
      expect(await call.resume("resume", "Sí, sigue adelante.")).toMatchObject({
        action: "dialing",
      });
      expect(call.pending()?.checkStatusFirst).toBe(true);
      expect(call.pending()?.brief.mandate?.action).toBe("status");
    },
  );

  test.each<["en" | "es-ES" | "it-IT", ErrandReview]>([
    ["en", { verdict: "changed", commitment: "none", evidence: 0 }],
    ["es-ES", { verdict: "changed", commitment: "none", evidence: 0 }],
    ["it-IT", { verdict: "unverified", commitment: "none" }],
  ])(
    "ordinary errand waiting for callback keeps owner Yes authority when %s callback clearly settled nothing",
    async (language, judged) => {
      const call = await bookingCall({
        language,
        review: { verdict: "callback", commitment: "none", evidence: 0 },
      });
      await call.ask();
      await call.hangUp();
      call.judgeBack(judged);
      call.picksUp(false);
      await call.ringsBack();

      expect(
        call.ledger.phoneErrands.getErrand(call.errandId)?.brief?.checkStatusFirst,
      ).toBeFalsy();
      expect(await call.resume("resume", "Yes, go ahead.")).toMatchObject({
        action: "dialing",
      });
      expect(call.pending()?.checkStatusFirst).toBe(false);
      expect(call.pending()?.brief.mandate?.action).toBe("transaction");
    },
  );

  test("ordinary errand keeps status-only doubt after restart interrupts an active or being-read callback", async () => {
    const reading = Promise.withResolvers<null>();
    const call = await bookingCall({
      review: { verdict: "callback", commitment: "none", evidence: 0 },
      finds: () => reading.promise,
    });
    await call.ask();
    await call.hangUp();
    call.picksUp(false);
    const ended = call.ringsBack();
    call.restart();
    reading.resolve(null);
    await ended;

    expect(call.ledger.phoneErrands.getErrand(call.errandId)).toMatchObject({
      commitmentLocked: true,
      brief: { checkStatusFirst: true },
    });
    expect(await call.resume("resume", "Sí, adelante.")).toMatchObject({ action: "dialing" });
    expect(call.pending()?.checkStatusFirst).toBe(true);
    expect(call.pending()?.brief.mandate?.action).toBe("status");
  });

  test("a chat yes on a partial ordinary errand with no standing commitment keeps booking authority", async () => {
    const call = await bookingCall({
      review: { verdict: "partial", commitment: "none", evidence: 0 },
    });
    await call.hangUp();
    expect(call.ledger.phoneErrands.getErrand(call.errandId)).toMatchObject({
      state: "partial",
      brief: { earlierCommitment: "none" },
    });
    expect(await call.resume("resume", "Sí, resérvala para las nueve.")).toMatchObject({
      action: "dialing",
    });
    expect(call.pending()?.checkStatusFirst).toBe(false);
    expect(call.pending()?.brief.mandate?.action).toBe("transaction");
  });

  test("an inbound call back to an errand in doubt passes the status goal and clears doubt when the venue answers plainly", async () => {
    for (const [venueHolds, expectedState] of [
      ["yes", "confirmed"],
      ["no", "partial"],
      ["unclear", "uncertain"],
    ] as const) {
      const call = await bookingCall({
        review: { verdict: "callback", commitment: "possible", evidence: 0 },
      });
      await call.hangUp();
      const before = call.ledger.phoneErrands.getErrand(call.errandId)!;
      call.ledger.phoneErrands.updateErrand(call.errandId, {
        brief: { ...before.brief!, checkStatusFirst: true, earlierCommitment: "possible" },
        commitmentLocked: true,
        updatedAt: "2026-12-23T18:01:00.000Z",
      });

      call.judgeBack({
        verdict: "answered",
        commitment: "none",
        venueHolds,
        evidence: 0,
      });
      call.picksUp(false);
      await call.ringsBack();

      expect(call.judgedBack.at(-1)).toMatchObject({
        goal: "Check existing status only; no new commitments.",
        authority: "status",
        details: expect.stringContaining("Verify the existing request only."),
      });
      expect(call.judgedBack.at(-1)?.details).toContain("Reserva una mesa para dos");

      const after = call.ledger.phoneErrands.getErrand(call.errandId)!;
      expect(after.state).toBe(expectedState);
      if (venueHolds === "unclear") {
        expect(after.brief?.checkStatusFirst).toBe(true);
        expect(after.commitmentLocked).toBe(true);
        expect(after.brief?.earlierCommitment).toBe("possible");
      } else {
        expect(after.brief?.checkStatusFirst).toBeFalsy();
        if (venueHolds === "no") {
          expect(after.commitmentLocked).toBe(false);
          expect(after.brief?.earlierCommitment).toBe("none");
          expect(await call.resume("resume", "Vale, resérvala entonces.")).toMatchObject({
            action: "dialing",
          });
          expect(call.pending()?.checkStatusFirst).toBe(false);
          expect(call.pending()?.brief.mandate?.action).toBe("transaction");
        } else {
          expect(after.brief?.earlierCommitment).toBe("made");
          expect(call.pending()).toBeUndefined();
        }
      }
    }
  });

  test("an Italian inbound call back in doubt disables venueRangBack and passes status goal, while non-doubt callbacks keep venueRangBack", async () => {
    for (const inDoubt of [true, false]) {
      const call = await bookingCall({
        review: { verdict: "callback", commitment: inDoubt ? "possible" : "none", evidence: 0 },
      });
      await call.hangUp();
      const before = call.ledger.phoneErrands.getErrand(call.errandId)!;
      call.ledger.phoneErrands.updateErrand(call.errandId, {
        brief: {
          ...before.brief!,
          targetLanguage: "it-IT",
          ...(inDoubt ? { checkStatusFirst: true, earlierCommitment: "possible" } : {}),
        },
        commitmentLocked: inDoubt,
        updatedAt: "2026-12-23T18:01:00.000Z",
      });

      call.judgeBack(
        inDoubt
          ? { verdict: "answered", commitment: "none", venueHolds: "yes", evidence: 0 }
          : { verdict: "agreed", commitment: "made", evidence: 0 },
      );
      call.picksUp(false);
      await call.ringsBack();

      expect(call.judgedBack.at(-1)).toMatchObject({
        goal: inDoubt ? "Check existing status only; no new commitments." : before.goal,
        authority: inDoubt ? "status" : "transaction",
        venueRangBack: !inDoubt,
      });
      const after = call.ledger.phoneErrands.getErrand(call.errandId)!;
      expect(after.state).toBe("confirmed");
      expect(after.brief?.checkStatusFirst).toBeFalsy();
    }
  });

  test("an inbound call back to a toPutRight errand in doubt clears doubt on plain answer and keeps doubt on unclear", async () => {
    for (const [venueHolds, expectedDoubt] of [
      ["yes", undefined],
      ["no", undefined],
      ["unclear", true],
    ] as const) {
      const call = await bookingCall({
        review: { verdict: "callback", commitment: "possible", evidence: 0 },
      });
      await call.hangUp();
      const before = call.ledger.phoneErrands.getErrand(call.errandId)!;
      call.ledger.phoneErrands.updateErrand(call.errandId, {
        brief: {
          ...before.brief!,
          toPutRight: "Cambiar la mesa a las 21:00",
          checkStatusFirst: true,
          earlierCommitment: "possible",
        },
        commitmentLocked: true,
        updatedAt: "2026-12-23T18:01:00.000Z",
      });

      call.judgeBack({
        verdict: "answered",
        commitment: "none",
        venueHolds,
        evidence: 0,
      });
      call.picksUp(false);
      await call.ringsBack();

      expect(call.judgedBack.at(-1)).toMatchObject({
        goal: "Check existing status only; no new commitments.",
        authority: "status",
      });
      const after = call.ledger.phoneErrands.getErrand(call.errandId)!;
      expect(after.state).toBe("partial");
      expect(after.brief?.toPutRight).toBe("Cambiar la mesa a las 21:00");
      expect(after.brief?.checkStatusFirst).toBe(expectedDoubt);
      if (!expectedDoubt) {
        expect(await call.resume("resume", "Sí, cámbiala a las 21:00.")).toMatchObject({
          action: "dialing",
        });
        expect(call.pending()?.checkStatusFirst).toBe(false);
        expect(call.pending()?.brief.mandate?.action).toBe("transaction");
      }
    }
  });
});
