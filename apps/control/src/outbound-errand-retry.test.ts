import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { callState, until } from "@overseer/test-support";
import { ownClock } from "@overseer/test-support/clock";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ErrandJudge, ErrandReview } from "@overseer/provider-openai";
import type { EventEnvelope, PhoneErrandPolicy } from "@overseer/protocol";
import type { LaterCall } from "./fresh-call-notes.ts";
import { Ledger } from "./ledger.ts";
import {
  OutboundErrandOrchestrator,
  type OutboundErrandOrchestratorOptions,
} from "./outbound-errand.ts";
import { paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";
import { PhoneLineControlBridge, PhoneLineControlError } from "./phone-line-control.ts";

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
    review?: () => ErrandReview | undefined;
    placeCall?: () => Promise<{ ok: true; commandId: string; timestamp: string }>;
    prepare?: () => Promise<never>;
    line?: PhoneLineControlBridge;
    ownerTimeZone?: string;
    look?: NonNullable<OutboundErrandOrchestratorOptions["lookAgain"]>;
  } = {},
) {
  const ledger = new Ledger(options.file ?? ":memory:");
  const clock = { now: "2026-12-23T18:00:00.000Z" };
  const chats: string[] = [];
  const dialed: string[] = [];
  const reviewed: Parameters<ErrandJudge>[0][] = [];
  const errands = new OutboundErrandOrchestrator({
    store: ledger.phoneErrands,
    now: () => new Date(clock.now),
    schedulerIntervalMs: 0,
    researchSources: {},
    getPhoneLineSettings: () => ledger.phoneLineSettings(),
    judgeErrand: async (input) => {
      reviewed.push(input);
      return options.review?.();
    },
    judgeCallback: async (input) => {
      reviewed.push(input);
      return options.review?.();
    },
    ownerTimeZone: () => options.ownerTimeZone,
    lookAgain: options.look,
    ...(options.prepare && { businessCallModel: options.prepare }),
    deliverOwnerChat: async ({ text, turnId }) => {
      if (!turnId?.startsWith("escalation:")) chats.push(text);
      return { delivered: true, persisted: true, liveClients: 1, pushSent: false };
    },
    phoneLineControl: options.line ?? {
      snapshot: () => ({ connected: true, deviceId: "line", callState: null, updatedAt: null }),
      isCellularCallInProgress: () => false,
      onCallStateChange: () => () => {},
      placeCall: async (number) => {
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

  const place = async (policy?: object) => {
    const placed = await errands.executeOutboundErrand("owner", {
      goal: "Reserva una mesa para dos mañana a las ocho.",
      venueName: "Taberna del Mar",
      phoneNumber,
      mandate: { action: "transaction", partySize: 2 },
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
  const askOwner = (phoneSessionId: string, question = "¿Aceptas la mesa de las 21:15?") =>
    errands.handleOwnerEscalation({
      escalationId: `ask-${phoneSessionId}`,
      sessionId: phoneSessionId,
      summary: question,
      question,
      urgency: "normal",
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
    dialed,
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
const offer = ["V Solo me queda a las 21:15.", "A Lo consulto y os digo."];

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
    expect(after.chats[0]).toContain("Outcome unknown");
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
    lookAgain: "a time when Rebecca was free, have it looked up",
    asked: (time: string) =>
      `The request and its notes are from Wednesday, 23 December 2026 at ${time}, Europe/Lisbon`,
  },
  {
    targetLanguage: "es-ES",
    number: phoneNumber,
    known: "Todo esto ya lo sabes.",
    lookAgain: "una hora en la que Rebecca estaba libre, haz que lo miren",
    asked: (time: string) =>
      `La petición y sus notas son del miércoles, 23 de diciembre de 2026, ${time}, Europe/Lisbon`,
  },
  {
    targetLanguage: "it-IT",
    number: "+390612345678",
    known: "Tutto questo lo sai già.",
    lookAgain: "un orario in cui Rebecca era libera, fallo guardare",
    asked: (time: string) =>
      `La richiesta e i suoi appunti sono di mercoledì 23 dicembre 2026 alle ore ${time}, Europe/Lisbon`,
  },
] as const)("the notes for a call in $targetLanguage", (call) => {
  const { targetLanguage, number, known, lookAgain, asked } = call;
  const line = (look?: OutboundErrandOrchestratorOptions["lookAgain"]) => {
    const daemon = start({ ownerTimeZone: "Europe/Lisbon", ...(look && { look }) });
    const place = () =>
      daemon.errands.executeOutboundErrand("owner", {
        goal: "Book an eye test for next Tuesday",
        contextNotes: "Rebecca is free on Tuesday at 11:00",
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

  test("are looked up again before it goes out in the morning", async () => {
    const asks: LaterCall[] = [];
    const { place, followUp, clock, errands } = line(async (ask) => {
      asks.push(ask);
      return { notes: "On Tuesday Rebecca is busy from 10:30 to 12:00", isAllCurrent: true };
    });
    clock.now = "2026-12-23T22:00:00.000Z";
    await place();
    expect(asks).toEqual([]);
    clock.now = "2026-12-24T09:00:00.000Z";
    await errands.processScheduledWork();
    expect(asks).toEqual([
      {
        now: "Thursday, 24 December 2026 at 09:00, Europe/Lisbon (UTC+00:00)",
        notedAt: "Wednesday, 23 December 2026 at 22:00, Europe/Lisbon (UTC+00:00)",
        place: "Example Optician",
        goal: "Book an eye test for next Tuesday",
        notes: "Rebecca is free on Tuesday at 11:00",
        since: { place: undefined, owner: [] },
      },
    ]);
    const { brief } = followUp();
    expect(brief.renderedPrompt).toContain("busy from 10:30 to 12:00");
    expect(brief.renderedPrompt).toContain(known);
    expect(brief.renderedPrompt).not.toContain("free on Tuesday");
    expect(brief.renderedPrompt).not.toContain(lookAgain);
    // The next call starts from what the owner's chat had found.
    expect(errands.getErrand(brief.errandId)?.brief?.orderOrDetails).toBe(
      "Rebecca is free on Tuesday at 11:00",
    );
  });

  test.each([
    ["is unfinished", async () => ({ notes: "Mail: nothing new", isAllCurrent: false })],
    ["found nothing out", async () => undefined],
    ["breaks off", () => Promise.reject(new Error("No answer from the model"))],
  ])("keep their date if that look %s", async (_what, look) => {
    const { place, followUp, clock, errands, dialed } = line(look);
    clock.now = "2026-12-23T22:00:00.000Z";
    await place();
    clock.now = "2026-12-24T09:00:00.000Z";
    await errands.processScheduledWork();
    expect(dialed).toEqual([number]);
    expect(followUp().brief.renderedPrompt).toContain(asked("22:00"));
    expect(followUp().brief.renderedPrompt).toContain(lookAgain);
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

test("a call that is called off while its notes are looked up does not go out", async () => {
  const looking = Promise.withResolvers<void>();
  const { errands, clock, dialed, place } = start({
    look: async (_call, signal) => {
      looking.resolve();
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
      return undefined;
    },
  });
  clock.now = "2026-12-23T22:00:00.000Z";
  await place(untilMorning).catch(() => {});
  clock.now = "2026-12-24T09:00:00.000Z";
  const work = errands.processScheduledWork();
  await looking.promise;
  errands.close();
  await work;
  expect(dialed).toEqual([]);
});
