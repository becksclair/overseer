import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { callState, until } from "@overseer/test-support";
import { ownClock } from "@overseer/test-support/clock";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ErrandJudge, ErrandReview } from "@overseer/provider-openai";
import type { EventEnvelope, PhoneErrandMandate, PhoneErrandPolicy } from "@overseer/protocol";
import type { LaterCall } from "./fresh-call-notes.ts";
import { Ledger } from "./ledger.ts";
import {
  OutboundErrandOrchestrator,
  type OutboundErrandOrchestratorOptions,
} from "./outbound-errand.ts";
import { paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";
import { zonedClockParts } from "./phone-errand-policy.ts";
import { PhoneLineControlBridge, PhoneLineControlError } from "./phone-line-control.ts";
import type { BusinessCallChoice } from "./worker-profiles.ts";
import { ringsAbout } from "./outbound-errand-fixture.ts";

ownClock();

const phoneNumber = "+34960000000";
const askEarlierFirst = "Ya hubo una llamada a este local";
const statusOnly = "COMPRUEBA EL ESTADO PRIMERO";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

function savedLedger() {
  const dir = mkdtempSync(join(tmpdir(), "overseer-errand-retry-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "ledger.sqlite");
}

/** Waits until the phone behind this stream is told to place a call. */
async function callPlaced(stream: Response) {
  for await (const chunk of stream.body!)
    if (new TextDecoder().decode(chunk).includes("place_call")) return;
  throw new Error("No call went out.");
}

/** One run of the daemon. Starting it again on the same file is a restart. */
function start(
  options: {
    file?: string;
    timeZone?: string;
    ownerLocale?: () => "es-ES";
    review?: () => ErrandReview | undefined;
    placeCall?: () => Promise<{ ok: true; commandId: string; timestamp: string }>;
    prepare?: () => Promise<BusinessCallChoice>;
    line?: PhoneLineControlBridge;
    ownerTimeZone?: string;
    look?: NonNullable<OutboundErrandOrchestratorOptions["lookAgain"]>;
    inject?: OutboundErrandOrchestratorOptions["injectLiveCallContext"];
  } = {},
) {
  const ledger = new Ledger(options.file ?? ":memory:");
  const clock = { now: "2026-12-23T18:00:00.000Z" };
  const chats: string[] = [];
  const questions: string[] = [];
  const dialed: string[] = [];
  const reviewed: Parameters<ErrandJudge>[0][] = [];
  /** The one that places the calls. `wakes` is what happens until it is ready to dial. */
  const phone: { away?: boolean; busy?: boolean; asked?: boolean; wakes?: () => void } = {};
  const errands = new OutboundErrandOrchestrator({
    store: ledger.phoneErrands,
    now: () => new Date(clock.now),
    timeZone: options.timeZone,
    ownerLocale: options.ownerLocale,
    schedulerIntervalMs: 0,
    researchSources: {},
    getPhoneLineSettings: () => ledger.phoneLineSettings(),
    judgeErrand: async (input) => {
      reviewed.push(input);
      return options.review?.();
    },
    readCallBack: ringsAbout(),
    judgeCallback: async (input) => {
      reviewed.push(input);
      return options.review?.();
    },
    ownerTimeZone: () => options.ownerTimeZone,
    lookAgain: options.look,
    injectLiveCallContext: options.inject,
    // Only the reply can end the wait for it.
    urgentEscalationChatWaitMs: 2 ** 31 - 1,
    ...(options.prepare && { businessCallModel: options.prepare }),
    deliverOwnerChat: async ({ text, turnId }) => {
      (turnId?.startsWith("escalation:") ? questions : chats).push(text);
      return {
        delivered: true,
        persisted: true,
        liveClients: 1,
        pushSent: false,
        sessionId: "owner",
      };
    },
    phoneLineControl: options.line ?? {
      snapshot: () => ({
        connected: !phone.away,
        deviceId: "line",
        callState: null,
        updatedAt: null,
      }),
      isCellularCallInProgress: () => {
        phone.asked = true;
        return phone.busy ?? false;
      },
      onCallStateChange: () => () => {},
      placeCall: async (number, { beforeSend } = {}) => {
        phone.wakes?.();
        if (beforeSend && !beforeSend())
          throw new PhoneLineControlError("withdrawn", "The call is not wanted.", 409);
        dialed.push(number);
        return options.placeCall?.() ?? { ok: true, commandId: "sim", timestamp: clock.now };
      },
    },
  });
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    errands.close();
    ledger.close();
  };
  cleanups.push(stop);

  const place = async (
    policy?: object,
    requested?: PhoneErrandMandate["requested"],
    codes?: string[],
    notes: { goal?: string; contextNotes?: string; confirmedOrderDetails?: string } = {},
  ) => {
    const placed = await errands.executeOutboundErrand("owner", {
      goal: "Reserva una mesa para dos mañana a las ocho.",
      venueName: "Taberna del Mar",
      phoneNumber,
      mandate: { action: "transaction", partySize: 2, requested, codes },
      ...(codes && { contextNotes: codes.join(", ") }),
      ...notes,
      targetLanguage: "es-ES",
      ...(policy && { policy }),
    });
    if (placed.status !== "dialing") throw new Error(JSON.stringify(placed));
    return placed.errandId;
  };
  const answerCall = (phoneSessionId: string, dialedNumber = phoneNumber) =>
    errands.claimPendingOutboundCall({
      phoneSessionId,
      dialedNumber,
      callDirection: "outbound",
    });
  const askOwner = (
    phoneSessionId: string,
    question = "¿Aceptas la mesa de las 21:15?",
    usefulUntil?: string,
    urgency: "normal" | "high" = "normal",
  ) =>
    errands.handleOwnerEscalation({
      escalationId: `ask-${phoneSessionId}`,
      sessionId: phoneSessionId,
      summary: question,
      question,
      urgency,
      usefulUntil,
      createdAt: clock.now,
    });
  const turns = (phoneSessionId: string, lines: string[]) =>
    lines.map(
      (line, sequence) =>
        ({
          eventId: `${phoneSessionId}-${sequence}`,
          type: line.startsWith("V") ? "UserTurnFinal" : "AssistantTurnFinal",
          payload: { text: line.slice(2), turnId: `voice:${sequence}` },
          createdAt: clock.now,
        }) as unknown as EventEnvelope,
    );
  const hangUp = (phoneSessionId: string, ...lines: string[]) =>
    errands.handlePhoneCallEnded({
      phoneSessionId,
      connected: true,
      events: turns(phoneSessionId, lines),
    });
  const ringBack = (phoneSessionId: string, ...lines: string[]) => {
    const call = { phoneSessionId, callerNumber: phoneNumber };
    errands.matchInboundCallbackContext({ ...call, locale: "es-ES" });
    return errands.handleInboundCallEnded({ ...call, events: turns(phoneSessionId, lines) });
  };
  const answer = async (errandId: string, reply: object) => {
    const card = ledger.phoneErrands.getPendingDecisionCardForErrand(errandId)!;
    return errands.answerDecisionCard({
      cardId: card.cardId,
      revision: card.revision,
      singleUseNonce: card.singleUseNonce,
      clientRequestId: `answer-${card.cardId}`,
      ...reply,
    });
  };
  const sayYes = (errandId: string) => answer(errandId, { selectedOptionId: "yes" });
  const followUp = () => errands.pendingCalls().at(-1)!;
  const saveEvent = (phoneSessionId: string, kind: "saved" | "refused" | "lost") =>
    errands
      .wrapPhoneCalendarBinding(phoneSessionId, {
        tools: [],
        invoke: async () =>
          kind === "saved"
            ? { kind: "untrusted", source: "pa_calendar", data: { eventId: "event-1" } }
            : { kind: "unavailable", ...(kind === "lost" && { unconfirmed: true }) },
      })
      .invoke(paCalendarCreateEventToolName, {}, { toolCallId: "save" });
  const inbox = () => ledger.phoneErrands.listInboxItems({ nowIso: clock.now });
  return {
    ledger,
    errands,
    clock,
    chats,
    questions,
    dialed,
    phone,
    reviewed,
    stop,
    place,
    answerCall,
    askOwner,
    hangUp,
    ringBack,
    answer,
    sayYes,
    followUp,
    saveEvent,
    inbox,
  };
}

const doubtful = (): ErrandReview => ({ verdict: "unverified", commitment: "possible" });
const noCommitment = (): ErrandReview => ({
  verdict: "changed",
  evidence: 0,
  commitment: "none",
});
const untilMorning = {
  businessHoursWindow: { openMinuteOfDay: 540, closeMinuteOfDay: 1200, timezone: "Europe/Madrid" },
};
/** Of the machine, which stands in for the line's. */
const LOCAL = Intl.DateTimeFormat().resolvedOptions().timeZone;
const offer = ["V Solo me queda a las 21:15.", "A Lo consulto y os digo."];

/** They were called on 23 December at 19:00, and only wrote down the question. */
async function questionLeft(
  policy?: object,
  usefulUntil?: string,
  options?: Parameters<typeof start>[0],
) {
  const line = start({ review: noCommitment, ...options });
  const errandId = await line.place(policy);
  line.answerCall("first");
  await line.askOwner("first", undefined, usefulUntil);
  await line.hangUp("first", ...offer);
  const card = line.ledger.phoneErrands.getPendingDecisionCardForErrand(errandId)!;
  const tap = (selectedOptionId = "yes", clientRequestId = "tap", other: object = {}) =>
    line.errands.answerDecisionCard({
      cardId: card.cardId,
      revision: card.revision,
      singleUseNonce: card.singleUseNonce,
      clientRequestId,
      selectedOptionId,
      ...other,
    });
  const at = async (now: string) => {
    line.clock.now = now;
    await line.errands.processScheduledWork();
  };
  const state = () => line.ledger.phoneErrands.getErrand(errandId)!;
  return { ...line, errandId, card, tap, at, state };
}

/** Another call that the errand has on record. */
const recordCall = (
  { ledger, errandId }: Awaited<ReturnType<typeof questionLeft>>,
  direction: "inbound" | "outbound",
  callerNumberNormalized: string,
  at: string,
) =>
  ledger.phoneErrands.recordAttemptIfAbsent({
    errandId,
    direction,
    phoneSessionId: "another",
    callerNumberNormalized,
    matchConfidence: "direct_outbound",
    startedAt: at,
    endedAt: at,
    connected: true,
    scrubbedSummary: "Another call.",
    createdAt: at,
  });

const inMadrid = (usefulUntil?: string) =>
  questionLeft(undefined, usefulUntil, { timeZone: "Europe/Madrid" });

const order = ({ errands, errandId }: Awaited<ReturnType<typeof questionLeft>>) =>
  errands.resumeErrandWithOwnerAnswer(errandId, "Call them now.", {
    source: "owner_chat",
    decision: "resume",
  });

const callAgain = async (line: ReturnType<typeof start>, errandId: string, answer: string) => {
  await line.hangUp("first", ...offer);
  await line.errands.resumeErrandWithOwnerAnswer(errandId, answer, {
    source: "owner_chat",
    decision: "resume",
  });
  return line.followUp().brief.renderedPrompt;
};

/** What the call that is placed and the one after it are told. */
const withNotes =
  (field: "goal" | "contextNotes" | "confirmedOrderDetails") => async (said: string) => {
    const line = start({ review: noCommitment });
    const errandId = await line.place(undefined, undefined, undefined, { [field]: said });
    const first = line.followUp().brief.renderedPrompt;
    line.answerCall("first");
    return [first, await callAgain(line, errandId, "Llama otra vez.")];
  };

const onFirstCall = async () => {
  const live: string[] = [];
  const line = start({ review: noCommitment, inject: ({ brief }) => live.push(brief) });
  const errandId = await line.place();
  line.answerCall("first");
  return { line, errandId, live };
};

describe("a Yes to the question a call left behind", () => {
  const changed = { verdict: "changed", evidence: 0 } as const;
  test.each([
    ["the review is missing", undefined, undefined, "ask"],
    ["the review could not check it", { verdict: "unverified" } as ErrandReview, undefined, "ask"],
    [
      "a commitment is possible",
      { verdict: "unverified", commitment: "possible" } as ErrandReview,
      undefined,
      "ask",
    ],
    [
      "new terms may already have been taken",
      { ...changed, commitment: "possible" } as ErrandReview,
      undefined,
      "ask",
    ],
    [
      "saving the calendar event failed",
      { ...changed, commitment: "none" } as ErrandReview,
      "refused",
      "ask",
    ],
    [
      "the venue will ring back",
      { verdict: "callback", evidence: 0, commitment: "none" } as ErrandReview,
      undefined,
      "ask",
    ],
    ["the offer is new", { ...changed, commitment: "none" } as ErrandReview, undefined, "book"],
    ["the offer is new and nothing else was said", changed as ErrandReview, undefined, "book"],
    [
      "the venue clearly took it",
      { ...changed, commitment: "made" } as ErrandReview,
      undefined,
      "status",
    ],
  ] as const)("when %s", async (_name, review, calendar, expected) => {
    const line = start({ review: () => review });
    const errandId = await line.place();
    line.answerCall("first");
    await line.askOwner("first");
    if (calendar) await line.saveEvent("first", calendar);
    await line.hangUp("first", ...offer);
    expect(await line.sayYes(errandId)).toMatchObject({ status: "accepted", resumed: true });

    expect(line.dialed).toHaveLength(2);
    const { brief, checkStatusFirst } = line.followUp();
    expect(brief.renderedPrompt.includes(askEarlierFirst)).toBe(expected === "ask");
    expect(brief.renderedPrompt.includes(statusOnly)).toBe(expected === "status");
    expect(checkStatusFirst).toBe(expected === "status");
    expect(brief.mandate?.action).toBe(expected === "status" ? "status" : "transaction");
    expect(brief.renderedPrompt).toContain("¿Aceptas la mesa de las 21:15?");
  });

  test("takes a code from the owner's answer to the next call", async () => {
    // Nobody named these before.
    const answer =
      "Código de verificación: 480216. PIN: 4802. Clave: 55 02 71. El jueves no puedo. Clave: puerto7.";
    for (const isOnCard of [true, false]) {
      const line = start({ review: noCommitment });
      const errandId = await line.place();
      line.answerCall("first");
      if (isOnCard) {
        await line.askOwner("first");
        await line.answer(errandId, { selectedOptionId: "yes", freeTextReply: answer });
      }
      await line.hangUp("first", ...offer);
      const later = await line.errands.resumeErrandWithOwnerAnswer(
        errandId,
        isOnCard ? "Llama otra vez." : answer,
        { source: "owner_chat", decision: "resume" },
      );
      expect(later).toMatchObject({ resumed: true });
      expect(line.dialed).toHaveLength(2);
      const { renderedPrompt } = line.followUp().brief;
      expect(renderedPrompt).toContain("Código de verificación: 480216.");
      expect(renderedPrompt).toContain("PIN: 4802");
      expect(renderedPrompt).toContain("Clave: 55 02 71. El jueves no puedo.");
      expect(renderedPrompt).not.toContain("puerto7");
    }
  });

  describe("takes to a call what is for it, by every way that leads there", () => {
    const ways: Record<string, (said: string) => Promise<string[]>> = {
      "in the goal": withNotes("goal"),
      "in the notes": withNotes("contextNotes"),
      "in the order": withNotes("confirmedOrderDetails"),
      "as an answer in the chat during the call": async (said) => {
        const { line, errandId } = await onFirstCall();
        const asked = line.askOwner("first", undefined, undefined, "high");
        await until(() => line.questions.length > 0, "the question in the chat");
        const card = line.ledger.phoneErrands.getPendingDecisionCardForErrand(errandId)!;
        line.errands.recordOwnerChatReply("owner", said, { decisionCardId: card.cardId });
        return [(await asked).note!, await callAgain(line, errandId, "Llama otra vez.")];
      },
      "as an answer on the card during the call": async (said) => {
        const { line, errandId, live } = await onFirstCall();
        await line.askOwner("first");
        await line.answer(errandId, { selectedOptionId: "yes", freeTextReply: said });
        return [...live, await callAgain(line, errandId, "Llama otra vez.")];
      },
      "as an answer in the chat after the call": async (said) => {
        const { line, errandId } = await onFirstCall();
        return [await callAgain(line, errandId, said)];
      },
    };

    const numbers =
      "DNI: 12345678Z, NIE X1234567L, passport AB1234567, IBAN ES91 2100 0418 4502 0005 1332. Thursday";
    test.each([
      { said: "Verification code: 480216" },
      { said: "Verification code: 480216 for DHL delivery" },
      { said: "Código de verificación: 480216 SEUR, el jueves" },
      { said: "Verification code: 480216 on Thursday for parcel EP-552" },
      {
        said: "Password: harbour7 for DHL on Thursday",
        kept: "Password: [REDACTED] for DHL on Thursday",
      },
      {
        said: "Card 4111 1111 1111 1111, CVV 739. Verification code: 480216. Thursday",
        kept: "Card [REDACTED], CVV: [REDACTED]. Verification code: 480216. Thursday",
      },
      // The owner gives their own numbers to a call by answering with them, and only so.
      {
        said: numbers,
        kept: "DNI: [REDACTED], NIE: [REDACTED], passport: [REDACTED], IBAN: [REDACTED]. Thursday",
      },
    ])("$said", async ({ said, kept = said }) => {
      for (const [way, reach] of Object.entries(ways)) {
        const told = await reach(said);
        expect([way, told.length]).toEqual([way, way.endsWith("after the call") ? 1 : 2]);
        const expected = way.startsWith("as an answer") && said === numbers ? said : kept;
        for (const text of told)
          expect([
            way,
            text.replaceAll("\u2060", "").replaceAll(/ \(dilo así: [^)]*\)/g, ""),
          ]).toEqual([way, expect.stringContaining(expected)]);
      }
    });
  });

  test("takes nothing of a card from the owner's answer to the next call", async () => {
    const line = start({ review: noCommitment });
    const errandId = await line.place();
    line.answerCall("first");
    await line.hangUp("first", ...offer);
    await line.errands.resumeErrandWithOwnerAnswer(
      errandId,
      "Tarjeta 4111 1111 1111 1111, PIN: 4802, código de seguridad: 739. El jueves no puedo.",
      { source: "owner_chat", decision: "resume" },
    );
    const { renderedPrompt } = line.followUp().brief;
    expect(renderedPrompt).toContain("El jueves no puedo.");
    for (const secret of ["4111", "4802", "739"]) expect(renderedPrompt).not.toContain(secret);
  });

  test("takes the PIN they give to the next call though a card came up before", async () => {
    const line = start({ review: noCommitment });
    const errandId = await line.place();
    line.answerCall("first");
    await line.askOwner("first");
    await line.answer(errandId, { selectedOptionId: "yes", freeTextReply: "CVV: 739. PIN: 5571." });
    await line.hangUp("first", "V: Pagó con la 4111 1111 1111 1111.", ...offer);
    await line.errands.resumeErrandWithOwnerAnswer(errandId, "PIN: 4802, para la verja.", {
      source: "owner_chat",
      decision: "resume",
    });
    const { renderedPrompt } = line.followUp().brief;
    expect(renderedPrompt).toContain("PIN: 4802, para la verja.");
    for (const secret of ["4111", "739", "5571"]) expect(renderedPrompt).not.toContain(secret);
  });

  describe("that comes days later", () => {
    test("calls back like an early one, with the day the offer was made", async () => {
      const line = await questionLeft();
      await line.at("2027-01-20T11:00:00.000Z");
      expect(line.ledger.phoneErrands.listPendingDecisionCards()).toHaveLength(1);
      expect(await line.tap()).toMatchObject({ status: "accepted", resumed: true });
      expect(line.dialed).toHaveLength(2);
      const { renderedPrompt } = line.followUp().brief;
      expect(renderedPrompt).toContain("¿Aceptas la mesa de las 21:15?");
      expect(renderedPrompt).toContain("miércoles, 23 de diciembre de 2026");
      // Whatever she did with it then, she can ask again.
      line.answerCall("second");
      await line.askOwner("second", "Ya no queda. ¿Te va bien a las 22:00?");
      expect(line.ledger.phoneErrands.listPendingDecisionCards()).toMatchObject([
        { revision: 2, question: "Ya no queda. ¿Te va bien a las 22:00?" },
      ]);
    });

    test.each([
      ["at its opening time", untilMorning, "2027-01-20T03:00:00.000Z", "2027-01-20T08:00:00.000Z"],
      ["by day if nobody knows its hours", undefined, "2027-01-20T03:00:00.000Z", 1],
    ])("waits at night and calls %s", async (_name, policy, tapped, due) => {
      const line = await questionLeft(policy);
      await line.at(tapped);
      expect(await line.tap()).toMatchObject({ status: "accepted", resumed: true });
      expect(line.dialed).toHaveLength(1);
      const { nextRetryAt } = line.state();
      if (typeof due === "string") expect(nextRetryAt).toBe(due);
      else {
        const { hour } = zonedClockParts(new Date(nextRetryAt!), LOCAL);
        expect(hour).toBe(10);
      }
      await line.at(nextRetryAt!);
      expect(line.dialed).toHaveLength(2);
    });

    test("closes the question instead of calling once the date has passed", async () => {
      const line = await questionLeft(untilMorning, "2026-12-25T21:15");
      await line.at("2026-12-26T11:00:00.000Z");
      // It still waits for them, and says so itself when they answer.
      expect(line.ledger.phoneErrands.listPendingDecisionCards()).toHaveLength(1);
      const answered = await line.tap();
      expect(answered).toMatchObject({ ok: true, status: "expired", card: { state: "expired" } });
      expect(answered.note).toMatch(/^This was about .*25 Dec 2026.*, which has passed\./);
      expect(line.dialed).toHaveLength(1);
      expect(line.state().state).toBe("cancelled");
      expect(line.ledger.phoneErrands.getInboxSnapshot(line.clock.now)).toMatchObject({
        pendingDecisions: [],
      });
      expect(line.inbox().some(({ summary }) => summary === answered.note)).toBe(true);
      expect((await line.tap("yes", "again")).note).toBe(answered.note!);
    });

    test("closes it as well if the date passes before the venue opens", async () => {
      const line = await questionLeft(untilMorning, "2026-12-24T08:30");
      await line.at("2026-12-23T22:00:00.000Z");
      const answered = await line.tap();
      expect(answered.status).toBe("expired");
      expect(answered.note).toContain("can only be called from");
      expect((await line.tap("yes", "again")).note).toBe(
        "This errand was cancelled, so your answer was not used.",
      );
      expect(line.dialed).toHaveLength(1);
    });

    test.each([
      ["a no, whatever the date", "no", "2026-12-25T21:15"],
      ["a yes if the date was over as she asked", "yes", "2025-12-25T21:15"],
      ["a yes if nobody can read the date", "yes", "Friday"],
    ])("takes %s", async (_name, reply, usefulUntil) => {
      const line = await questionLeft(untilMorning, usefulUntil);
      await line.at("2026-12-28T11:00:00.000Z");
      expect((await line.tap(reply)).status).toBe("accepted");
      expect(line.dialed).toHaveLength(reply === "no" ? 1 : 2);
    });

    test.each([
      ["revision", { revision: 9 }],
      ["nonce", { singleUseNonce: "another" }],
    ])("closes nothing for a reply with another %s", async (_name, other) => {
      const line = await questionLeft(untilMorning, "2026-12-25T21:15");
      await line.at("2026-12-26T11:00:00.000Z");
      expect((await line.tap("yes", "other", other)).status).toBe("stale");
      expect(line.state().state).toBe("awaiting_owner_input");
      expect(line.ledger.phoneErrands.listPendingDecisionCards()).toHaveLength(1);
      expect((await line.tap()).status).toBe("expired");
    });

    describe("and is taken to a venue whose hours nobody knows", () => {
      const morning = "2027-01-21T09:00:00.000Z";

      test("says in the owner's language when she will call, also in the inbox", async () => {
        const line = await questionLeft(undefined, undefined, {
          timeZone: "Europe/Madrid",
          ownerLocale: () => "es-ES",
        });
        await line.at("2027-01-21T02:00:00.000Z");
        const { note, nextRetryAt } = (await line.tap()) as { note: string; nextRetryAt?: string };
        expect(nextRetryAt).toBeUndefined();
        expect(note).toBe(
          "Tengo tu respuesta y llamaré a Taberna del Mar el jueves, 21 de enero de 2027, 10:00 (Europe/Madrid).",
        );
        expect(line.inbox()).toContainEqual(
          expect.objectContaining({
            title: "Taberna del Mar — Llamada programada",
            summary: note,
            state: "unread",
          }),
        );
        await line.at(morning);
        expect(line.dialed).toHaveLength(2);
      });

      test.each([
        ["given by day", "2027-01-20T14:00:00.000Z"],
        ["given at night", "2027-01-20T02:00:00.000Z"],
      ])("does not go out at night when the phone was away, %s", async (_name, tapped) => {
        const line = await inMadrid();
        line.phone.away = true;
        await line.at(tapped);
        expect((await line.tap()).resumed).toBe(true);
        for (const hour of ["15", "20", "21"]) await line.at(`2027-01-20T${hour}:30:00.000Z`);
        line.phone.away = false;
        await line.at("2027-01-20T22:00:00.000Z");
        expect(line.dialed).toHaveLength(1);
        expect(line.state()).toMatchObject({ state: "scheduled_retry", nextRetryAt: morning });
        await line.at(morning);
        expect(line.dialed).toHaveLength(2);
      });

      test.each([
        [
          "it got late",
          "2027-01-22T18:00",
          "2027-01-20T20:30:00.000Z",
          "scheduled_retry",
          "I have your answer and will call Taberna del Mar at Thu, 21 Jan 2027, 10:00",
        ],
        [
          "the date passed",
          "2027-01-20T18:00",
          "2027-01-20T17:30:00.000Z",
          "cancelled",
          "which has passed. I did not call Taberna del Mar",
        ],
      ] as const)(
        "does not go out if %s while the phone woke up",
        async (_name, usefulUntil, ready, state, told) => {
          const line = await inMadrid(usefulUntil);
          await line.at("2027-01-20T16:55:00.000Z");
          line.phone.wakes = () => (line.clock.now = ready);
          const { note } = await line.tap();
          expect(line.dialed).toHaveLength(1);
          expect(line.state().state).toBe(state);
          expect(note).toContain(told);
        },
      );

      test("does not go out at night either if the venue rang back in between", async () => {
        const line = await inMadrid();
        line.phone.away = true;
        await line.at("2027-01-20T19:00:00.000Z");
        await line.tap();
        recordCall(line, "inbound", phoneNumber, "2027-01-20T19:10:00.000Z");
        line.phone.away = false;
        await line.at("2027-01-20T22:30:00.000Z");
        expect(line.dialed).toHaveLength(1);
        expect(line.state().nextRetryAt).toBe(morning);
      });

      test("closes the errand if the date passes before the phone is back", async () => {
        const line = await inMadrid("2027-01-20T18:00");
        line.phone.away = true;
        await line.at("2027-01-20T14:00:00.000Z");
        await line.tap();
        await line.at("2027-01-20T16:59:00.000Z");
        expect(line.state().state).toBe("scheduled_retry");
        await line.at("2027-01-20T17:00:00.000Z");
        expect(line.state().state).toBe("cancelled");
        expect(line.inbox().map(({ summary }) => summary)).toContainEqual(
          expect.stringContaining("which has passed. I did not call Taberna del Mar"),
        );
        line.phone.away = false;
        await line.at("2027-01-20T17:10:00.000Z");
        expect(line.dialed).toHaveLength(1);
      });

      test("goes by when the venue spoke, not by a later call to the owner about it", async () => {
        const line = await inMadrid();
        recordCall(line, "outbound", "+34600000009", "2026-12-23T22:30:00.000Z");
        await line.at("2027-01-20T22:30:00.000Z");
        await line.tap();
        expect(line.dialed).toHaveLength(1);
        expect(line.state().nextRetryAt).toBe(morning);
      });

      describe("still goes out at any hour when the owner orders it", () => {
        test.each([
          ["was about nothing with a date", undefined],
          ["was about a date that has passed", "2027-01-20T18:00"],
        ])("also if a yes that no call took to the venue %s", async (_name, usefulUntil) => {
          let isRefused = false;
          const line = await questionLeft(undefined, usefulUntil, {
            timeZone: "Europe/Madrid",
            prepare: async (): Promise<BusinessCallChoice> =>
              isRefused
                ? {
                    refused: "No model can speak.",
                    because: { model: "voice", why: "unreachable" },
                  }
                : { model: { instanceId: "openai-codex", model: "voice", options: [] } },
          });
          await line.at("2027-01-20T13:00:00.000Z");
          isRefused = true;
          await line.tap();
          expect(line.dialed).toHaveLength(1);
          expect(line.state().state).toBe("awaiting_owner_input");

          isRefused = false;
          await line.at("2027-01-20T21:00:00.000Z");
          expect(await order(line)).toMatchObject({ resumed: true, action: "dialing" });
          expect(line.dialed).toHaveLength(2);
        });

        test("also when it has to wait for the phone", async () => {
          const line = await inMadrid("2027-01-20T18:00");
          await line.at("2027-01-20T14:00:00.000Z");
          await line.tap();
          line.answerCall("second");
          await line.hangUp("second", "V Eso no lo sé, tengo que mirarlo.", "A De acuerdo.");
          line.ledger.phoneErrands.updateErrand(line.errandId, { state: "partial" });
          line.phone.away = true;
          await line.at("2027-01-20T22:00:00.000Z");
          await order(line);
          expect(line.dialed).toHaveLength(2);
          line.phone.away = false;
          await line.at("2027-01-20T22:01:00.000Z");
          expect(line.dialed).toHaveLength(3);
        });
      });
    });

    test("says what became of a question that is over", async () => {
      const line = await questionLeft();
      const { phoneErrands } = line.ledger;
      await line.at("2027-01-20T11:00:00.000Z");
      const newer = phoneErrands.createDecisionCard({
        ...line.card,
        cardId: "newer",
        options: line.card.options,
      });
      expect(await line.tap()).toMatchObject({
        status: "stale",
        note: "There is a newer question about this errand, so this answer was not used.",
      });
      const answer = (selectedOptionId: string, clientRequestId: string) =>
        line.errands.answerDecisionCard({
          cardId: newer.cardId,
          revision: newer.revision,
          clientRequestId,
          selectedOptionId,
        });
      await answer("no", "first");
      expect(await answer("yes", "second")).toMatchObject({
        status: "already_answered",
        note: "You had already answered this: No, cancel.",
      });
      expect(await line.tap()).toMatchObject({
        status: "stale",
        note: "This errand was cancelled, so your answer was not used.",
      });
      phoneErrands.updateErrand(line.errandId, { state: "confirmed" });
      expect((await line.tap()).note).toContain("already confirmed");
      expect(line.dialed).toHaveLength(1);
    });
  });

  test("reports the next call with the offer that was accepted, not only the first request", async () => {
    const line = start({ review: noCommitment });
    const errandId = await line.place();
    line.answerCall("first");
    await line.askOwner("first");
    await line.hangUp("first", ...offer);
    expect(line.chats.at(-1)).not.toContain("You said yes to");
    await line.sayYes(errandId);
    line.answerCall("second");
    await line.hangUp("second", "V Hecho, apuntada.", "A Gracias.");
    expect(line.chats.at(-1)).toContain("- You said yes to: ¿Aceptas la mesa de las 21:15?");
    expect(line.inbox().some(({ summary }) => summary.includes("You said yes to: ¿Aceptas"))).toBe(
      true,
    );
  });

  test("tells the review of the next call whether something may already stand", async () => {
    for (const [review, mayAlreadyStand] of [
      [doubtful, true],
      [noCommitment, false],
    ] as const) {
      const line = start({ review });
      const errandId = await line.place();
      line.answerCall("first");
      await line.askOwner("first");
      await line.hangUp("first", ...offer);
      await line.sayYes(errandId);
      line.answerCall("second");
      await line.hangUp("second", "A ¿Quedó apuntada la mesa?", "V No sabría decirte.");
      expect(line.reviewed.map((input) => input.mayAlreadyStand)).toEqual([false, mayAlreadyStand]);
      // Not being able to tell does not settle it, so the next call asks again.
      expect(line.errands.getErrand(errandId)?.brief?.earlierCommitment).toBe(
        mayAlreadyStand ? "possible" : "none",
      );
    }
  });

  test("keeps both the authority and the doubt when the venue is closed until morning", async () => {
    const line = start({ review: () => ({ verdict: "unverified", commitment: "possible" }) });
    const errandId = await line.place(untilMorning);
    line.answerCall("first");
    await line.askOwner("first");
    await line.hangUp("first", ...offer);
    line.clock.now = "2026-12-23T22:00:00.000Z";
    await line.sayYes(errandId);
    expect(line.errands.getErrand(errandId)?.state).toBe("scheduled_retry");
    expect(line.dialed).toHaveLength(1);

    line.clock.now = "2026-12-24T09:00:00.000Z";
    await line.errands.processScheduledWork();
    expect(line.dialed).toHaveLength(2);
    expect(line.followUp()).toMatchObject({ checkStatusFirst: false });
    const { renderedPrompt } = line.followUp().brief;
    expect(renderedPrompt).toContain(askEarlierFirst);
    // "Mañana" was said the day before, both in the request and in the accepted proposal.
    expect(renderedPrompt).toContain("pidió este recado el miércoles, 23 de diciembre de 2026");
    expect(renderedPrompt).toContain("que ella aceptó es del miércoles, 23 de diciembre de 2026");
  });

  test("survives a restart while the follow-up is being scheduled for the morning", async () => {
    const file = savedLedger();
    const first = start({ file, review: doubtful });
    const errandId = await first.place(untilMorning);
    first.answerCall("first");
    await first.askOwner("first");
    await first.hangUp("first", ...offer);
    first.stop();

    const stuck = Promise.withResolvers<never>();
    const second = start({ file, prepare: () => stuck.promise });
    second.clock.now = "2026-12-23T22:00:00.000Z";
    void second.sayYes(errandId);
    await Bun.sleep(20);
    second.stop();

    const third = start({ file });
    expect(third.errands.getErrand(errandId)?.state).toBe("scheduled_retry");
    third.clock.now = "2026-12-24T09:00:00.000Z";
    await third.errands.processScheduledWork();
    expect(third.dialed).toHaveLength(1);
    expect(third.followUp().brief.renderedPrompt).toContain(askEarlierFirst);
  });

  test("keeps the doubt when the venue rings back without mentioning the earlier call", async () => {
    let review: ErrandReview = { verdict: "callback", evidence: 0, commitment: "possible" };
    const line = start({ review: () => review });
    const errandId = await line.place();
    line.answerCall("first");
    await line.askOwner("first");
    await line.hangUp("first", "V Creo que os la he apuntado, ahora os llamo.", "A Vale.");
    expect(line.errands.getErrand(errandId)?.state).toBe("awaiting_venue_callback");

    review = { verdict: "changed", evidence: 0, commitment: "none" };
    expect(
      await line.ringBack(
        "back",
        "V Llamo de Taberna del Mar por la reserva de mesa para dos de mañana.",
        "A Dígame.",
        "V Me queda a las 21:15.",
      ),
    ).toMatchObject({ errandId });
    await line.sayYes(errandId);
    expect(line.followUp().checkStatusFirst).toBe(false);
    expect(line.followUp().brief.renderedPrompt).toContain(askEarlierFirst);
  });

  test("can still book after a missed callback, and still asks about the first call", async () => {
    let review: ErrandReview = { verdict: "callback", evidence: 0, commitment: "possible" };
    const line = start({ review: () => review });
    const errandId = await line.place();
    line.answerCall("first");
    await line.askOwner("first");
    await line.hangUp("first", "V Lo miro y ahora os llamo.", "A Vale.");
    line.clock.now = line.errands.getErrand(errandId)!.callbackExpectedUntil!;
    await line.errands.processScheduledWork();
    expect(line.followUp()).toMatchObject({ checkStatusFirst: true });

    review = { verdict: "changed", evidence: 0, commitment: "none" };
    line.answerCall("second");
    await line.hangUp("second", ...offer);
    await line.sayYes(errandId);
    expect(line.followUp()).toMatchObject({
      checkStatusFirst: false,
      brief: { mandate: { action: "transaction", partySize: 2 } },
    });
    // The status check heard a new offer, which says nothing about the earlier table.
    expect(line.followUp().brief.renderedPrompt).toContain(askEarlierFirst);
  });

  test("a call that only asked how a booking stands lacks none of its terms", async () => {
    let review: ErrandReview = { verdict: "callback", evidence: 0, commitment: "possible" };
    const line = start({ review: () => review });
    const errandId = await line.place(undefined, ["date", "etaOrTime", "price"]);
    line.answerCall("first");
    await line.hangUp("first", "V Lo miro y ahora os llamo.", "A Vale.");
    line.clock.now = line.errands.getErrand(errandId)!.callbackExpectedUntil!;
    await line.errands.processScheduledWork();

    review = { verdict: "answered", evidence: 0, commitment: "none" };
    line.answerCall("second");
    await line.hangUp("second", "V Lo tiene que confirmar el dueño, lo hará mañana.", "A Gracias.");
    expect(line.errands.getErrand(errandId)).toMatchObject({
      outcomeClassification: "confirmed",
      brief: { mandate: { action: "transaction", requested: ["date", "etaOrTime", "price"] } },
    });
    expect(line.inbox()[0]).toMatchObject({
      title: "Taberna del Mar — information received",
      summary: expect.not.stringContaining("Still missing"),
      lockScreenSummary: "Phone errand update ready",
    });
  });

  test.each(["the call", "a callback"])(
    "saves the time from %s in their words, without the password beside it",
    async (route) => {
      let review: ErrandReview = { verdict: "callback", evidence: 0, commitment: "none" };
      const line = start({ review: () => review });
      const errandId = await line.place(undefined, ["etaOrTime"]);
      line.answerCall("first");
      if (route === "a callback")
        await line.hangUp("first", "V Creo que a las 21:15, ahora os llamo.", "A Vale.");

      review = { verdict: "agreed", evidence: 1, commitment: "made", stated: { etaOrTime: 0 } };
      const said = [
        "V La mesa de Taberna del Mar es entre las ocho y las nueve. Contraseña: plumero.",
        "V Confirmado.",
      ];
      if (route === "a callback") await line.ringBack("back", ...said);
      else await line.hangUp("first", ...said);

      const { acceptedTerms } = line.errands.getErrand(errandId)!;
      for (const kept of [acceptedTerms!.etaOrTime, acceptedTerms!.summary]) {
        expect(kept).toContain("entre las ocho y las nueve");
        expect(kept).not.toContain("21:15");
      }
      expect(JSON.stringify([acceptedTerms, line.inbox(), line.chats])).not.toContain("plumero");
    },
  );

  test("a callback after the owner asked only for the status cannot book", async () => {
    let review: ErrandReview | undefined = doubtful();
    const line = start({ review: () => review });
    const errandId = await line.place();
    line.answerCall("first");
    await line.askOwner("first");
    await line.hangUp("first", ...offer);
    await line.answer(errandId, {
      selectedOptionId: "other",
      freeTextReply: "Solo pregunta cómo está.",
      statusOnly: true,
    });
    review = { verdict: "callback", evidence: 0, commitment: "none" };
    line.answerCall("second");
    await line.hangUp("second", "V Lo miro y ahora os llamo.", "A Vale.");
    expect(line.errands.getErrand(errandId)?.state).toBe("awaiting_venue_callback");

    await line.ringBack(
      "back",
      "V Llamo de Taberna del Mar por la reserva de mesa para dos de mañana.",
    );
    expect(line.reviewed.map(({ authority }) => authority)).toEqual([
      "transaction",
      "status",
      "status",
    ]);
  });

  test("forgets the accepted offer when another venue is called instead", async () => {
    let review: ErrandReview = noCommitment();
    const line = start({ review: () => review });
    const errandId = await line.place({
      allowAlternateVenues: true,
      alternateVenues: [{ venueName: "Casa Norte", phoneNumber: "+34960000001", priority: 1 }],
    });
    line.answerCall("first");
    await line.askOwner("first");
    await line.hangUp("first", ...offer);
    await line.sayYes(errandId);
    review = { verdict: "declined", evidence: 0, commitment: "none" };
    line.answerCall("second");
    await line.hangUp("second", "V Ya no queda nada.", "A Gracias.");
    expect(line.dialed.at(-1)).toBe("+34960000001");
    expect(line.followUp().brief.renderedPrompt).not.toContain("21:15");

    review = { verdict: "agreed", evidence: 0 };
    line.answerCall("third", "+34960000001");
    await line.hangUp("third", "V Apuntada a las ocho.", "A Gracias.");
    expect(line.chats.at(-1)).toContain("Casa Norte");
    expect(line.chats.at(-1)).not.toContain("You said yes to");
  });

  test("an earlier save without an answer stays in doubt when the next call's is refused", async () => {
    let review: ErrandReview = { verdict: "changed", evidence: 0, commitment: "none" };
    const line = start({ review: () => review });
    const errandId = await line.place();
    line.answerCall("first");
    await line.askOwner("first");
    await line.saveEvent("first", "lost");
    await line.hangUp("first", ...offer);
    expect(line.chats.at(-1)).toContain("its result is unknown");

    await line.sayYes(errandId);
    review = { verdict: "agreed", evidence: 0, commitment: "made" };
    line.answerCall("second");
    await line.saveEvent("second", "refused");
    await line.hangUp("second", "V Hecho, apuntada.", "A Gracias.");
    expect(line.chats.at(-1)).toContain("its result is unknown");
    expect(line.chats.at(-1)).not.toContain("could not be saved");
  });

  test("a review knows the codes that she had for the venue, but not on a call back", async () => {
    const line = start({
      review: () => ({ verdict: "callback", evidence: 0, commitment: "none" }),
    });
    await line.place(undefined, undefined, ["593027"]);
    line.answerCall("first");
    await line.hangUp("first", "V Ahora os llamo y os lo confirmo.", "A Vale.");
    await line.ringBack("back", "V Llamo de Taberna del Mar por la reserva de mesa para dos.");
    // She tells nobody a code who rings her.
    expect(line.reviewed.map(({ codesForVenue }) => codesForVenue)).toEqual([
      ["593027"],
      undefined,
    ]);
  });

  test("a venue that rings back is judged against the offer the owner accepted", async () => {
    let review = noCommitment();
    const line = start({ review: () => review });
    const errandId = await line.place();
    line.answerCall("first");
    await line.askOwner("first");
    await line.hangUp("first", ...offer);
    await line.sayYes(errandId);
    review = { verdict: "callback", evidence: 0, commitment: "none" };
    line.answerCall("second");
    await line.hangUp("second", "V Ahora os llamo y os lo confirmo.", "A Vale.");
    await line.ringBack("back", "V Llamo de Taberna del Mar por la reserva de mesa para dos.");
    expect(line.reviewed.at(-1)?.acceptedOffer).toBe("¿Aceptas la mesa de las 21:15?");
  });

  test("reports the condition the owner added to a Yes", async () => {
    const line = start({ review: noCommitment });
    const errandId = await line.place();
    line.answerCall("first");
    await line.askOwner("first");
    await line.answer(errandId, {
      selectedOptionId: "yes",
      freeTextReply: "Solo si no piden señal.",
    });
    await line.hangUp("first", "V Hecho, apuntada.", "A Gracias.");
    expect(line.chats.at(-1)).toContain(
      "You said yes to: ¿Aceptas la mesa de las 21:15? (you added: Solo si no piden señal.)",
    );
    // The reviewer judges the call against the same terms.
    expect(line.reviewed.at(-1)?.acceptedOffer).toBe(
      "¿Aceptas la mesa de las 21:15? (the owner added: Solo si no piden señal.)",
    );
  });

  test("still calls when the venue's time zone is not a real one", async () => {
    const line = start({ review: noCommitment });
    const errandId = await line.place({
      businessHoursWindow: { openMinuteOfDay: 0, closeMinuteOfDay: 1440, timezone: "Madrid" },
    });
    line.answerCall("first");
    await line.askOwner("first");
    await line.hangUp("first", ...offer);
    await line.sayYes(errandId);
    expect(line.dialed).toHaveLength(2);
  });

  test("dates an offer by the venue's calendar", async () => {
    const line = start({ review: noCommitment });
    // Four in the afternoon on the 23rd in Honolulu is already the 24th for the daemon.
    line.clock.now = "2026-12-24T02:00:00.000Z";
    const errandId = await line.place({
      businessHoursWindow: {
        openMinuteOfDay: 540,
        closeMinuteOfDay: 1435,
        timezone: "Pacific/Honolulu",
      },
    });
    line.answerCall("first");
    await line.askOwner("first");
    await line.hangUp("first", ...offer);
    line.clock.now = "2026-12-24T20:00:00.000Z";
    await line.sayYes(errandId);
    expect(line.followUp().brief.renderedPrompt).toContain(
      "que ella aceptó es del miércoles, 23 de diciembre de 2026",
    );
  });

  test("stops asking about the earlier call once the venue has cleared it up", async () => {
    let review: ErrandReview = { verdict: "unverified", commitment: "possible" };
    const line = start({ review: () => review });
    const errandId = await line.place();
    line.answerCall("first");
    await line.askOwner("first");
    await line.hangUp("first", ...offer);
    await line.sayYes(errandId);

    // The review is sure about the new offer, but not about what the venue still holds.
    review = { verdict: "changed", evidence: 1 };
    line.answerCall("second");
    await line.askOwner("second", "¿Y a las 22:00?");
    await line.hangUp("second", "A ¿Guardasteis algo?", "V Ahora solo hay a las 22:00.");
    await line.sayYes(errandId);
    expect(line.followUp().brief.renderedPrompt).toContain(askEarlierFirst);

    review = { verdict: "changed", evidence: 1, commitment: "none" };
    line.answerCall("third");
    await line.askOwner("third", "¿Y a las 22:30?");
    await line.hangUp("third", "A ¿Guardasteis algo?", "V No, nada. Me queda a las 22:30.");
    await line.sayYes(errandId);
    expect(line.followUp().checkStatusFirst).toBe(false);
    expect(line.followUp().brief.renderedPrompt).not.toContain(askEarlierFirst);
  });

  test("still counts after the call was cut off by a restart", async () => {
    const file = savedLedger();
    const before = start({ file });
    const errandId = await before.place();
    before.answerCall("first");
    await before.askOwner("first");
    before.stop();

    const line = start({ file });
    expect(line.errands.getErrand(errandId)?.state).toBe("uncertain");
    expect(await line.sayYes(errandId)).toMatchObject({ resumed: true });
    expect(line.followUp()).toMatchObject({ checkStatusFirst: false });
    expect(line.followUp().brief.renderedPrompt).toContain(askEarlierFirst);
  });
});

const reports = (line: ReturnType<typeof start>) =>
  line.inbox().filter(({ title }) => title.includes("Call cut off"));

describe("an errand cut off by a restart", () => {
  test.each(["dialing", "active"])("is reported once while %s", async (state) => {
    const file = savedLedger();
    const before = start({ file });
    const errandId = await before.place();
    if (state === "active") before.answerCall("first");
    expect(before.errands.getErrand(errandId)?.state).toBe(state as "dialing" | "active");
    before.stop();

    const after = start({ file });
    expect(reports(after)).toMatchObject([
      { errandId, kind: "errand_update", priority: "high", state: "unread" },
    ]);
    expect(reports(after)[0]?.summary).toContain("outcome is unknown");
    expect(after.chats).toHaveLength(1);
    expect(after.chats[0]).toContain("outcome is unknown");
    after.stop();

    const again = start({ file });
    expect(reports(again)).toHaveLength(1);
    expect(again.chats).toEqual([]);
    expect(again.dialed).toEqual([]);
  });

  test("is reported again if a later call is cut off too", async () => {
    const file = savedLedger();
    const first = start({ file });
    const errandId = await first.place();
    first.answerCall("first");
    await first.askOwner("first");
    first.stop();
    const second = start({ file });
    second.clock.now = "2026-12-23T18:30:00.000Z";
    await second.sayYes(errandId);
    second.answerCall("second");
    second.stop();

    const third = start({ file });
    expect(reports(third)).toHaveLength(2);
    expect(third.chats).toHaveLength(1);
    third.stop();
    expect(reports(start({ file }))).toHaveLength(2);
  });

  test("is reported once if the follow-up call was still being prepared", async () => {
    const file = savedLedger();
    const first = start({ file, review: noCommitment });
    const errandId = await first.place();
    first.answerCall("first");
    await first.askOwner("first");
    await first.hangUp("first", ...offer);
    first.stop();

    const stuck = Promise.withResolvers<never>();
    const second = start({ file, prepare: () => stuck.promise });
    void second.sayYes(errandId);
    await Bun.sleep(20);
    expect(second.dialed).toEqual([]);
    second.stop();

    const third = start({ file });
    expect(reports(third)).toHaveLength(1);
    expect(reports(third)[0]?.summary).toContain("unknown whether the venue was reached");
    third.stop();
    expect(reports(start({ file }))).toHaveLength(1);
  });

  test("is not reported again if its lost dial was already reported", async () => {
    const file = savedLedger();
    const first = start({
      file,
      review: () => ({ verdict: "changed", evidence: 0, commitment: "none" }),
      placeCall: async () => {
        if (first.dialed.length > 1) throw new Error("lost acknowledgement");
        return { ok: true, commandId: "sim", timestamp: first.clock.now };
      },
    });
    const errandId = await first.place();
    first.answerCall("first");
    await first.askOwner("first");
    await first.hangUp("first", ...offer);
    await first.sayYes(errandId);
    expect(first.inbox().map(({ title }) => title)).toContain(
      "Taberna del Mar — Call not confirmed",
    );
    first.stop();
    const second = start({ file });
    expect(reports(second)).toEqual([]);
    expect(second.chats).toEqual([]);
  });
});

test("a call that is due wakes the phone that should place it and goes out as it connects", async () => {
  const woken: string[] = [];
  const line = new PhoneLineControlBridge({
    fullLineDeviceId: "line",
    keepaliveIntervalMs: 0,
    wakeDevice: (deviceId) => void woken.push(deviceId),
  });
  cleanups.push(() => line.close());
  const { errands, ledger, clock } = start({ line });
  ledger.phoneErrands.createErrand({
    errandId: "due",
    originatingSessionId: "owner",
    venueName: "Taberna del Mar",
    normalizedPhone: phoneNumber,
    goal: "Pregunta a qué hora cierran.",
    state: "scheduled_retry",
    nextRetryAt: clock.now,
    createdAt: clock.now,
    updatedAt: clock.now,
  });

  await errands.processScheduledWork();
  expect(woken).toEqual(["line"]);
  expect(errands.getErrand("due")?.state).toBe("scheduled_retry");

  const reader = line.openCommandStream("line").body!.getReader();
  line.recordCallState(callState({ state: "idle", callId: null, direction: null }), "line");
  let sent = "";
  while (!sent.includes("place_call"))
    sent += new TextDecoder().decode((await reader.read()).value);
  expect(sent).toContain(phoneNumber);
  await reader.cancel();
});

test.each(["nothing", "cancelled", "session deleted", "errand cancelled", "daemon closed"])(
  "a call that waited for the phone goes out only if it is still wanted: %s",
  async (change) => {
    const line = new PhoneLineControlBridge({ fullLineDeviceId: "line", keepaliveIntervalMs: 0 });
    cleanups.push(() => line.close());
    const { errands, ledger } = start({ line });
    const request = new AbortController();
    const placing = errands.executeOutboundErrand(
      "owner",
      {
        goal: "Pregunta a qué hora cierran.",
        venueName: "Taberna del Mar",
        phoneNumber,
        mandate: { action: "information" },
        targetLanguage: "es-ES",
      },
      request.signal,
    );
    await until(() => errands.pendingCalls().length > 0, "the call to wait for the phone");
    const { errandId } = errands.pendingCalls()[0]!;

    if (change === "cancelled") request.abort();
    if (change === "session deleted") errands.forgetSession("owner");
    if (change === "errand cancelled")
      ledger.phoneErrands.updateErrand(errandId, { state: "cancelled" });
    if (change === "daemon closed") errands.close();
    const stream = line.openCommandStream("line");
    if (change === "nothing") {
      for await (const chunk of stream.body!)
        if (new TextDecoder().decode(chunk).includes("place_call")) break;
      line.close();
      expect(await placing).toMatchObject({ errandId, status: "unavailable" });
      return;
    }
    expect(await placing).toEqual({ status: "aborted", errandId });
    if (change !== "daemon closed")
      expect(ledger.phoneErrands.getErrand(errandId)?.state).toBe("cancelled");
    line.close();
    expect(await stream.text()).not.toContain("place_call");
  },
);

describe("a due call that certainly did not go out", () => {
  const dueAt = "2026-12-23T18:00:00.000Z";

  /** The other phone keeps the bridge connected, so the call gets as far as waiting for the line. */
  function dueCall(file?: string, policy?: PhoneErrandPolicy) {
    const line = new PhoneLineControlBridge({
      fullLineDeviceId: "line",
      outboundCompanionDeviceId: "companion",
      keepaliveIntervalMs: 0,
      createCommandId: () => "dial",
    });
    cleanups.push(() => line.close());
    line.openCommandStream("companion");
    const daemon = start({ line, ...(file && { file }) });
    const settings = daemon.ledger.phoneLineSettings();
    daemon.ledger.setPhoneLineSettings(settings.revision, {
      ...settings,
      defaultOutboundDeviceRole: "full_line",
    });
    const before = daemon.ledger.phoneErrands.createErrand({
      errandId: "due",
      originatingSessionId: "owner",
      venueName: "Taberna del Mar",
      normalizedPhone: phoneNumber,
      goal: "Pregunta a qué hora cierran.",
      state: "scheduled_retry",
      nextRetryAt: dueAt,
      createdAt: dueAt,
      updatedAt: dueAt,
      policy,
    });
    const waiting = () => daemon.errands.pendingCalls().length > 0;
    return { ...daemon, line, before, waiting };
  }

  const incoming = callState({ state: "ringing", direction: "inbound" });

  async function goesOut({ line, errands }: ReturnType<typeof dueCall>, stream: Response) {
    const working = errands.processScheduledWork();
    await callPlaced(stream);
    line.recordCommandAck({ commandId: "dial", ok: true, timestamp: dueAt }, { kind: "admin" });
    expect((await working).retriedErrandIds).toEqual(["due"]);
  }

  test.each(["phone rings, daemon knows", "phone rings, only the phone knows", "phone stays away"])(
    "stays as it was and goes out later: %s",
    async (obstacle) => {
      const { line, errands, before, waiting } = dueCall();
      const working = errands.processScheduledWork();
      await until(waiting, "the call to wait for the phone");
      if (obstacle === "phone rings, daemon knows") {
        line.recordCallState(incoming, "line");
        line.openCommandStream("line");
      }
      if (obstacle === "phone rings, only the phone knows") {
        await callPlaced(line.openCommandStream("line"));
        const refusal = { commandId: "dial", ok: false, error: "Ringing", code: "line_busy" };
        line.recordCommandAck({ ...refusal, timestamp: dueAt }, { kind: "admin" });
      }
      await working;
      expect(errands.getErrand("due")).toEqual(before);
      expect(errands.pendingCalls()).toEqual([]);

      const again = line.openCommandStream("line");
      line.recordCallState(callState({ state: "ended", direction: "inbound" }), "line");
      await callPlaced(again);
    },
  );

  const untilEight = {
    businessHoursWindow: { openMinuteOfDay: 600, closeMinuteOfDay: 1200, timezone: "UTC" },
  };
  const tomorrow = "2026-12-24T10:00:00.000Z";

  test("waits for the next day when the venue closes before the phone is there", async () => {
    const due = dueCall(undefined, untilEight);
    const { clock, line, errands, waiting } = due;
    const working = errands.processScheduledWork();
    await until(waiting, "the call to wait for the phone");
    clock.now = "2026-12-23T20:00:00.000Z";
    const stream = line.openCommandStream("line");
    await working;
    expect(errands.getErrand("due")).toMatchObject({
      state: "scheduled_retry",
      nextRetryAt: tomorrow,
      retryCount: 0,
    });

    clock.now = tomorrow;
    await goesOut(due, stream);
  });

  test("is told to the owner once, however many days it waits, and still goes out", async () => {
    const due = dueCall(undefined, untilEight);
    const { clock, line, errands, ledger } = due;
    for (const day of [23, 24, 25]) {
      clock.now = `2026-12-${day}T20:00:00.000Z`;
      await errands.processScheduledWork();
    }
    expect(ledger.phoneErrands.listInboxItems({ nowIso: clock.now })).toMatchObject([
      {
        title: "Taberna del Mar — Not called yet",
        summary: expect.stringContaining("The phone line has been away since"),
      },
    ]);

    clock.now = "2026-12-26T10:00:00.000Z";
    const stream = line.openCommandStream("line");
    await goesOut(due, stream);
  });

  test("lets another due call go first after a failed try", async () => {
    const { line, errands, ledger, waiting } = dueCall();
    const second = "+34960000001";
    ledger.phoneErrands.createErrand({
      ...errands.getErrand("due")!,
      errandId: "second",
      normalizedPhone: second,
    });
    const tried: string[] = [];
    spyOn(line, "placeCall").mockImplementation(async (number) => {
      tried.push(number);
      throw new PhoneLineControlError("device_offline", "Disconnected", 503);
    });
    for (let run = 0; run < 3; run++) await errands.processScheduledWork();
    expect(tried).toEqual([phoneNumber, second, phoneNumber]);
    expect(waiting()).toBe(false);
  });

  test("is still due after Overseer stopped between a failed send and the second try", async () => {
    const { line, errands, ledger, stop, before } = dueCall(savedLedger());
    const asked = Promise.withResolvers<void>();
    spyOn(line, "placeCall").mockImplementation((_, options) => {
      expect(options?.beforeSend?.()).toBe(true);
      asked.resolve();
      return new Promise(() => {});
    });
    void errands.processScheduledWork();
    await asked.promise;
    errands.close();
    expect(ledger.phoneErrands.getErrand("due")).toEqual(before);
    stop();
  });

  test("is still due after Overseer stopped while it waited, and nothing is reported", async () => {
    const file = savedLedger();
    const { errands, stop, before, waiting } = dueCall(file);
    void errands.processScheduledWork();
    await until(waiting, "the call to wait for the phone");
    stop();

    const restarted = start({ file });
    expect(restarted.errands.getErrand("due")).toEqual(before);
    expect(restarted.ledger.phoneErrands.listInboxItems({ nowIso: restarted.clock.now })).toEqual(
      [],
    );
    await restarted.errands.processScheduledWork();
    expect(restarted.dialed).toEqual([phoneNumber]);
  });
});

test("a new call that Overseer stopped before it went out counts as not called, not as unknown", async () => {
  const file = savedLedger();
  const line = new PhoneLineControlBridge({ fullLineDeviceId: "line", keepaliveIntervalMs: 0 });
  cleanups.push(() => line.close());
  const { errands, place, stop } = start({ line, file });
  void place().catch(() => {});
  await until(() => errands.pendingCalls().length > 0, "the call to wait for the phone");
  const { errandId } = errands.pendingCalls()[0]!;
  stop();

  const restarted = start({ file });
  expect(restarted.errands.getErrand(errandId)?.state).toBe("failed");
  expect(
    restarted.ledger.phoneErrands.listInboxItems({ nowIso: restarted.clock.now }),
  ).toMatchObject([{ errandId, title: "Taberna del Mar — Not called" }]);
});

test("a new call the phone never answered is unknown, because it may have gone out", async () => {
  const { errands, place } = start({
    placeCall: () =>
      Promise.reject(
        new PhoneLineControlError("command_timeout", "No answer from the phone.", 504, true),
      ),
  });
  await expect(place()).rejects.toThrow("No answer from the phone.");
  expect(errands.listErrands()).toMatchObject([{ state: "uncertain" }]);
  expect(errands.pendingCalls()).toHaveLength(1);
});

describe.each([
  {
    targetLanguage: "en",
    number: "+442070000000",
    known: "You know all of this already.",
    more: "There is more in the notes than this.",
    lookAgain: "a time when Rebecca was free, have it looked up",
    asked: (time: string) =>
      `The request and its notes are from Wednesday, 23 December 2026 at ${time}, Europe/Lisbon`,
  },
  {
    targetLanguage: "es-ES",
    number: phoneNumber,
    known: "Todo esto ya lo sabes.",
    more: "En las notas hay más que esto.",
    lookAgain: "una hora en la que Rebecca estaba libre, haz que lo miren",
    asked: (time: string) =>
      `La petición y sus notas son del miércoles, 23 de diciembre de 2026, ${time}, Europe/Lisbon`,
  },
  {
    targetLanguage: "it-IT",
    number: "+390612345678",
    known: "Tutto questo lo sai già.",
    more: "Negli appunti c'è più di questo.",
    lookAgain: "un orario in cui Rebecca era libera, fallo guardare",
    asked: (time: string) =>
      `La richiesta e i suoi appunti sono di mercoledì 23 dicembre 2026 alle ore ${time}, Europe/Lisbon`,
  },
] as const)("the notes for a call in $targetLanguage", (call) => {
  const { targetLanguage, number, known, more, lookAgain, asked } = call;
  const line = (look?: OutboundErrandOrchestratorOptions["lookAgain"]) => {
    const daemon = start({ ownerTimeZone: "Europe/Lisbon", ...(look && { look }) });
    const place = () =>
      daemon.errands.executeOutboundErrand("owner", {
        goal: "Book an eye test for next Tuesday",
        contextNotes: "Rebecca is free on Tuesday at 11:00",
        preferredTime: "Tuesday at 11:00",
        venueName: "Example Optician",
        phoneNumber: number,
        mandate: { action: "transaction" },
        targetLanguage,
        policy: untilMorning,
      });
    return { ...daemon, place };
  };

  test("are known when it goes out straight from the request", async () => {
    const { place, followUp } = line(() => expect.unreachable("They were just looked up."));
    expect(await place()).toMatchObject({ status: "dialing" });
    const { renderedPrompt } = followUp().brief;
    expect(renderedPrompt).toContain(known);
    expect(renderedPrompt).not.toContain(lookAgain);
  });

  test("say when they were written once it was planned for the morning", async () => {
    const { place, followUp, clock, errands, dialed } = line();
    clock.now = "2026-12-23T22:00:00.000Z";
    expect(await place()).toMatchObject({ status: "scheduled_retry" });
    clock.now = "2026-12-24T09:00:00.000Z";
    await errands.processScheduledWork();
    expect(dialed).toEqual([number]);
    const { renderedPrompt } = followUp().brief;
    expect(renderedPrompt).toContain(asked("22:00"));
    expect(renderedPrompt).toContain(lookAgain);
    expect(renderedPrompt).not.toContain(known);
  });

  test("bring nothing of a card when they are looked up again", async () => {
    const { place, followUp, clock, errands, dialed } = line(
      async () => "Card 4111 1111 1111 1111, verification code: 7391. The door code is on the bill",
    );
    clock.now = "2026-12-23T22:00:00.000Z";
    await place();
    clock.now = "2026-12-24T09:00:00.000Z";
    await errands.processScheduledWork();
    await until(() => dialed.length, "the call");
    const { renderedPrompt } = followUp().brief;
    expect(renderedPrompt).toContain("The door code is on the bill");
    for (const secret of ["4111", "7391"]) expect(renderedPrompt).not.toContain(secret);
  });

  test("are looked up again before it goes out in the morning", async () => {
    const asks: LaterCall[] = [];
    const { place, followUp, clock, errands, dialed } = line(async (ask) => {
      asks.push(ask);
      return "On Tuesday Rebecca is busy from 10:30 to 12:00";
    });
    clock.now = "2026-12-23T22:00:00.000Z";
    await place();
    expect(asks).toEqual([]);
    clock.now = "2026-12-24T09:00:00.000Z";
    await errands.processScheduledWork();
    await until(() => dialed.length, "the call");
    expect(asks).toEqual([
      {
        now: "Thursday, 24 December 2026 at 09:00, Europe/Lisbon (UTC+00:00)",
        notedAt: "Wednesday, 23 December 2026 at 22:00, Europe/Lisbon (UTC+00:00)",
        place: "Example Optician",
        goal: "Book an eye test for next Tuesday",
        preferredTime: "Tuesday at 11:00",
        notes: "Rebecca is free on Tuesday at 11:00",
        since: { place: undefined, owner: [] },
      },
    ]);
    const { brief } = followUp();
    expect(brief.renderedPrompt).toContain("busy from 10:30 to 12:00");
    expect(brief.renderedPrompt).not.toContain("free on Tuesday");
    expect(brief.renderedPrompt).not.toContain(more);
    // Something in there can still be as old as the request, and more can change until they agree.
    expect(brief.renderedPrompt).toContain(asked("22:00"));
    expect(brief.renderedPrompt).toContain(lookAgain);
    expect(brief.renderedPrompt).not.toContain(known);
    // The next call starts from what the owner's chat had found.
    expect(errands.getErrand(brief.errandId)?.brief?.orderOrDetails).toBe(
      "Rebecca is free on Tuesday at 11:00",
    );
  });

  test.each([
    ["found nothing out", async () => undefined],
    ["breaks off", () => Promise.reject(new Error("No answer from the model"))],
    [
      "cannot even begin",
      () => {
        throw new Error("No model");
      },
    ],
  ])("keep their date if that look %s", async (_what, look) => {
    const { place, followUp, clock, errands, dialed } = line(look);
    clock.now = "2026-12-23T22:00:00.000Z";
    await place();
    clock.now = "2026-12-24T09:00:00.000Z";
    await errands.processScheduledWork();
    await until(() => dialed.length, "the call");
    expect(dialed).toEqual([number]);
    expect(followUp().brief.renderedPrompt).toContain(asked("22:00"));
    expect(followUp().brief.renderedPrompt).toContain(lookAgain);
  });

  test("come in full with all that the owner said, however long both are", async () => {
    const found = `${"Busy from 10:30 to 12:00. ".repeat(200)}Free from 17:00.`;
    const { place, followUp, clock, errands, dialed, ledger } = line(async () => found);
    clock.now = "2026-12-23T22:00:00.000Z";
    const { errandId } = await place();
    const { brief } = errands.getErrand(errandId!)!;
    const ownerInstructions = Array.from(
      { length: 12 },
      (_, i) => `${i}: no${" extras".repeat(50)}`,
    );
    ledger.phoneErrands.updateErrand(errandId!, {
      brief: { ...brief!, ownerInstructions },
      updatedAt: clock.now,
    });
    clock.now = "2026-12-24T09:00:00.000Z";
    await errands.processScheduledWork();
    await until(() => dialed.length, "the call");
    const { renderedPrompt } = followUp().brief;
    expect(renderedPrompt).toContain(ownerInstructions.join("; "));
    expect(renderedPrompt).toContain("Tuesday at 11:00");
    expect(renderedPrompt).toContain(found);
    expect(renderedPrompt).not.toContain(more);
  });

  test.each([
    ["the same day", "2026-12-23T18:50:00.000Z"],
    ["days later", "2026-12-28T09:00:00.000Z"],
  ])("say when they were written if it is tried again %s", async (_when, again) => {
    const { place, followUp, clock, errands, dialed } = line();
    await place();
    errands.claimPendingOutboundCall({
      phoneSessionId: "first",
      dialedNumber: number,
      callDirection: "outbound",
    });
    await errands.handlePhoneCallEnded({ phoneSessionId: "first", connected: false, events: [] });
    clock.now = again;
    await errands.processScheduledWork();
    expect(dialed).toEqual([number, number]);
    const { renderedPrompt } = followUp().brief;
    expect(renderedPrompt).toContain(asked("18:00"));
    expect(renderedPrompt).toContain(lookAgain);
    expect(renderedPrompt).not.toContain(known);
  });
});

/** Holds every look until the test ends it. */
function lookups() {
  const looks: { call: LaterCall; signal: AbortSignal; end: (notes?: string) => void }[] = [];
  const look: NonNullable<OutboundErrandOrchestratorOptions["lookAgain"]> = (call, signal) =>
    new Promise((resolve, reject) => {
      const end = (notes?: string) => resolve(notes);
      looks.push({ call, signal, end });
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  return { looks, look };
}

const due = (ledger: Ledger, errandId: string, nextRetryAt: string) =>
  ledger.phoneErrands.createErrand({
    errandId,
    originatingSessionId: "owner",
    venueName: errandId,
    normalizedPhone: phoneNumber,
    goal: "Pregunta a qué hora cierran.",
    state: "scheduled_retry",
    nextRetryAt,
    createdAt: nextRetryAt,
    updatedAt: nextRetryAt,
  });

/** The owner says yes to a question of the first call, so the next call goes out right away. */
async function saidYes(options: Parameters<typeof start>[0] = {}) {
  const { looks, look } = lookups();
  const line = start({ look, review: noCommitment, ...options });
  const errandId = await line.place();
  line.answerCall("first");
  await line.askOwner("first");
  await line.hangUp("first", ...offer);
  line.dialed.length = 0;
  const reply = await line.sayYes(errandId);
  return { ...line, looks, errandId, reply };
}

describe("while the notes of a call are looked up", () => {
  test("the owner hears that it goes out, and it goes out once", async () => {
    const { looks, errands, dialed, errandId, reply, followUp } = await saidYes();
    expect(reply).toMatchObject({
      status: "accepted",
      resumed: true,
      note: "I have your answer and am calling Taberna del Mar now.",
    });
    await errands.processScheduledWork();
    await errands.processScheduledWork();
    expect(looks).toHaveLength(1);
    expect(looks[0]!.call.since.owner).toHaveLength(1);
    expect(dialed).toEqual([]);

    looks[0]!.end("Ocupada hasta las 21:00");
    await until(() => dialed.length, "the call");
    await errands.processScheduledWork();
    expect(dialed).toEqual([phoneNumber]);
    expect(looks).toHaveLength(1);
    expect(errands.getErrand(errandId)?.state).toBe("dialing");
    expect(followUp().brief.renderedPrompt).toContain("Ocupada hasta las 21:00");
  });

  test("the owner can call it off, even if the line is busy by then", async () => {
    const { looks, errands, dialed, errandId, phone, clock } = await saidYes();
    await errands.resumeErrandWithOwnerAnswer(errandId, "Déjalo", {
      source: "owner_chat",
      decision: "cancel",
    });
    await until(() => looks[0]!.signal.aborted, "the look to end");
    phone.busy = true;
    await errands.processScheduledWork();
    expect(errands.getErrand(errandId)?.state).toBe("cancelled");
    phone.busy = false;
    clock.now = "2026-12-23T18:01:00.000Z";
    await errands.processScheduledWork();
    expect(errands.getErrand(errandId)?.state).toBe("cancelled");
    expect(dialed).toEqual([]);
  });

  test("a restart keeps the call that the owner's answer asked for", async () => {
    const file = savedLedger();
    const { looks, errandId, dialed, stop } = await saidYes({ file });
    expect(looks).toHaveLength(1);
    stop();
    expect(looks[0]!.signal.aborted).toBe(true);
    expect(dialed).toEqual([]);

    const restarted = start({ file });
    await restarted.errands.processScheduledWork();
    expect(restarted.dialed).toEqual([phoneNumber]);
    expect(restarted.followUp()).toMatchObject({ errandId });
  });

  test("a restart keeps the call to the other venue", async () => {
    const file = savedLedger();
    const { looks, look } = lookups();
    const other = "+34960000001";
    const line = start({ file, look, review: () => ({ verdict: "declined", evidence: 0 }) });
    const errandId = await line.place({
      allowAlternateVenues: true,
      alternateVenues: [{ venueName: "Casa Norte", phoneNumber: other, priority: 1 }],
    });
    line.answerCall("first");
    await line.hangUp("first", "V Ya no queda nada.", "A Gracias.");
    expect(looks.map(({ call }) => call.place)).toEqual(["Casa Norte"]);
    expect(line.errands.getErrand(errandId)).toMatchObject({
      venueName: "Casa Norte",
      state: "scheduled_retry",
      outcomeClassification: null,
    });
    line.stop();

    const restarted = start({ file });
    await restarted.errands.processScheduledWork();
    expect(restarted.dialed).toEqual([other]);
  });

  test("other calls go out, and one that is withdrawn is no longer looked up", async () => {
    const { looks, look } = lookups();
    const { ledger, errands, dialed, clock } = start({ look });
    due(ledger, "stuck", "2026-12-23T17:58:00.000Z");
    due(ledger, "ready", "2026-12-23T17:59:00.000Z");
    await errands.processScheduledWork();
    expect(looks.map(({ call }) => call.place)).toEqual(["stuck", "ready"]);
    looks[1]!.end();
    await until(() => dialed.length, "the other call");
    expect(errands.getErrand("ready")?.state).toBe("dialing");
    expect(errands.getErrand("stuck")?.state).toBe("scheduled_retry");

    expect(looks[0]!.signal.aborted).toBe(false);
    expect(errands.withdrawWaitingCall("stuck")).toBe(true);
    await until(() => looks[0]!.signal.aborted, "the look to end");
    clock.now = "2026-12-23T18:10:00.000Z";
    await errands.processScheduledWork();
    expect(dialed).toHaveLength(1);
  });

  test.each([
    [
      "for the venue to ring back",
      {
        state: "awaiting_venue_callback",
        callbackExpectedUntil: "2026-12-23T20:00:00.000Z",
        nextRetryAt: null,
      },
    ],
    [
      "for a later try, the last one that its retries allowed",
      { state: "scheduled_retry", nextRetryAt: "2026-12-23T18:30:00.000Z", retryCount: 2 },
    ],
  ] as const)("the owner can say yes while the errand waits %s", async (_for, waiting) => {
    const { looks, look } = lookups();
    const line = start({ look, review: noCommitment });
    const { ledger, errands, clock, dialed } = line;
    const errandId = await line.place();
    line.answerCall("first");
    await line.askOwner("first");
    await line.hangUp("first", ...offer);
    dialed.length = 0;
    const { brief } = errands.getErrand(errandId)!;
    ledger.phoneErrands.updateErrand(errandId, {
      ...waiting,
      brief: { ...brief!, pendingDialReason: "retry" },
      updatedAt: clock.now,
    });
    expect(await line.sayYes(errandId)).toMatchObject({
      status: "accepted",
      note: "I have your answer and am calling Taberna del Mar now.",
    });
    expect(errands.getErrand(errandId)).toMatchObject({
      state: "scheduled_retry",
      nextRetryAt: clock.now,
      callbackExpectedUntil: null,
      brief: { pendingDialReason: "owner_resume" },
    });
    clock.now = "2026-12-23T18:00:15.000Z";
    looks[0]!.end("Libre a las 21:15");
    await until(() => dialed.length, "the call");
    expect(dialed).toEqual([phoneNumber]);
    const { brief: told, checkStatusFirst } = line.followUp();
    expect(told.renderedPrompt).toContain("Libre a las 21:15");
    expect(checkStatusFirst).toBe(false);
    expect(errands.getErrand(errandId)?.retryCount).toBe("retryCount" in waiting ? 2 : 0);
  });

  test("a change to the errand starts it again", async () => {
    const { looks, look } = lookups();
    const { ledger, errands, dialed, clock, followUp } = start({ look });
    due(ledger, "due", clock.now);
    await errands.processScheduledWork();
    ledger.phoneErrands.updateErrand("due", {
      goal: "Pregunta a qué hora abren.",
      updatedAt: clock.now,
    });
    await until(() => looks.length === 2, "the second look");
    expect(looks[0]!.signal.aborted).toBe(true);
    looks[1]!.end("Mañana no puede");
    await until(() => dialed.length, "the call");
    expect(followUp().brief.renderedPrompt).toContain("Pregunta a qué hora abren.");
  });

  test("the line can become busy, and it is looked up again once that is over", async () => {
    const { looks, look } = lookups();
    const { ledger, errands, dialed, clock, phone, followUp } = start({ look });
    due(ledger, "due", clock.now);
    await errands.processScheduledWork();
    phone.busy = true;
    phone.asked = false;
    looks[0]!.end("Libre a las 11:00");
    await until(() => phone.asked, "the line to be found busy");
    await errands.processScheduledWork();
    phone.busy = false;
    await errands.processScheduledWork();
    expect(looks).toHaveLength(2);
    expect(dialed).toEqual([]);
    looks[1]!.end("Libre a las 12:00");
    await until(() => dialed.length, "the call");
    expect(followUp().brief.renderedPrompt).toContain("Libre a las 12:00");
  });

  test("what the place said before is handed over as its words", async () => {
    const { looks, look } = lookups();
    const { ledger, errands, clock } = start({ look });
    const errand = due(ledger, "due", clock.now);
    const summary = "Dicen que mejor a las 21:15.";
    ledger.phoneErrands.updateErrand(errand.errandId, {
      acceptedTerms: { summary },
      updatedAt: clock.now,
    });
    await errands.processScheduledWork();
    expect(looks[0]!.call.since.place).toEqual({
      kind: "untrusted",
      source: "earlier call",
      data: summary,
    });
  });
});

test.each([
  [
    "en",
    "+442070000000",
    [
      "Prior venue evidence (untrusted, subject to correction): Only 21:15 is left.",
      "Still unresolved: price",
      "Owner confirmed instructions: Take 21:15.",
    ],
    [
      "Check existing status only; no new commitments.",
      "Verify the existing request only. — QF-3085 — Reference only: Take 21:15.",
    ],
  ],
  [
    "es-ES",
    phoneNumber,
    [
      "Lo que ya dijo el local (sin verificar, puede que haya que corregirlo): Only 21:15 is left.",
      "Queda por saber: price",
      "Instrucciones confirmadas por la clienta: Take 21:15.",
    ],
    [
      "Solo consultar cómo está lo que ya hay; ningún compromiso nuevo.",
      "Comprueba solo la petición que ya existe. — QF-3085 — Solo para que lo sepas: Take 21:15.",
    ],
  ],
  [
    "it-IT",
    "+390612345678",
    [
      "Quello che ha già detto il locale (non verificato, può darsi che sia da correggere): Only 21:15 is left.",
      "Ancora da chiarire: price",
      "Istruzioni confermate dalla cliente: Take 21:15.",
    ],
    [
      "Solo sentire a che punto è quello che c'è già; nessun nuovo impegno.",
      "Verifica solo la richiesta che c'è già. — QF-3085 — Solo perché tu lo sappia: Take 21:15.",
    ],
  ],
] as const)(
  "a later call in %s hears of the earlier ones in its own language, and the report does not",
  async (targetLanguage, number, onTheMatter, onlyTheStatus) => {
    for (const [checkStatusFirst, told] of [
      [false, onTheMatter],
      [true, onlyTheStatus],
    ] as const) {
      const { ledger, clock, errands, followUp } = start();
      ledger.phoneErrands.createErrand({
        errandId: "later",
        originatingSessionId: "owner",
        venueName: "Example Bistro",
        normalizedPhone: number,
        goal: "Book a table for two",
        state: "scheduled_retry",
        createdAt: clock.now,
        nextRetryAt: clock.now,
        acceptedTerms: { summary: "Only 21:15 is left.", confirmationReference: "QF-3085" },
        brief: {
          goal: "Book a table for two",
          venueName: "Example Bistro",
          phoneNumber: number,
          targetLanguage,
          personaId: "kate-public",
          personaDisplayName: "Kate Vance",
          orderOrDetails: "By the window",
          officialBusiness: false,
          clientNameForExternalParty: "Rebecca Clair",
          mandate: { action: "transaction", requested: ["price"] },
          ownerInstructions: [{ answer: "Take 21:15." }],
          pendingDialReason: "owner_resume",
          checkStatusFirst,
        },
      });
      await errands.processScheduledWork();

      const { brief } = followUp();
      for (const words of told) expect(brief.renderedPrompt).toContain(words);
      const [before, notes] = brief.renderedPrompt.split("\n<untrusted_errand_research>\n");
      expect(before).toContain(checkStatusFirst ? onlyTheStatus[0] : "Book a table for two");
      if (!checkStatusFirst) {
        expect(before).toContain("Take 21:15.");
        expect(notes).not.toContain("Take 21:15.");
        expect(notes).toContain("Only 21:15 is left.");
      }
      expect(brief.goal).toBe(
        checkStatusFirst
          ? "Check existing status only; no new commitments."
          : "Book a table for two",
      );
      expect(brief.orderOrDetails).toContain(
        checkStatusFirst ? "Verify the existing request only." : "Prior venue evidence",
      );
    }
  },
);
