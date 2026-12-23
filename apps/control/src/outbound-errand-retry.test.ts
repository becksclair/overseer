import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ErrandJudge, ErrandReview } from "@overseer/provider-openai";
import type { EventEnvelope } from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import { OutboundErrandOrchestrator } from "./outbound-errand.ts";
import { paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";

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

/** One run of the daemon. Starting it again on the same file is a restart. */
function start(
  options: {
    file?: string;
    review?: () => ErrandReview | undefined;
    placeCall?: () => Promise<{ ok: true; commandId: string; timestamp: string }>;
    prepare?: () => Promise<never>;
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
    ...(options.prepare && { businessCallModel: options.prepare }),
    deliverOwnerChat: async ({ text, turnId }) => {
      if (!turnId?.startsWith("escalation:")) chats.push(text);
      return { delivered: true, persisted: true, liveClients: 1, pushSent: false };
    },
    phoneLineControl: {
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
  const answerCall = (phoneSessionId: string) =>
    errands.claimPendingOutboundCall({
      phoneSessionId,
      dialedNumber: phoneNumber,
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
  const hangUp = (phoneSessionId: string, ...lines: string[]) =>
    errands.handlePhoneCallEnded({
      phoneSessionId,
      connected: true,
      events: lines.map(
        (line, sequence) =>
          ({
            eventId: `${phoneSessionId}-${sequence}`,
            type: line.startsWith("V") ? "UserTurnFinal" : "AssistantTurnFinal",
            payload: { text: line.slice(2), turnId: `voice:${sequence}` },
            createdAt: clock.now,
          }) as unknown as EventEnvelope,
      ),
    });
  const sayYes = async (errandId: string) => {
    const card = ledger.phoneErrands.getPendingDecisionCardForErrand(errandId)!;
    return errands.answerDecisionCard({
      cardId: card.cardId,
      revision: card.revision,
      singleUseNonce: card.singleUseNonce,
      selectedOptionId: "yes",
      clientRequestId: `yes-${card.cardId}`,
    });
  };
  const followUp = () => errands.pendingCalls().at(-1)!;
  const saveEvent = (phoneSessionId: string, kind: "saved" | "refused") =>
    errands
      .wrapPhoneCalendarBinding(phoneSessionId, {
        tools: [],
        invoke: async () =>
          kind === "saved"
            ? { kind: "untrusted", source: "pa_calendar", data: { eventId: "event-1" } }
            : { kind: "denied", reason: "unavailable" },
      })
      .invoke(paCalendarCreateEventToolName, {}, { toolCallId: "save" });
  const inbox = () => ledger.phoneErrands.listInboxItems();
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
    const errandId = await line.place({
      businessHoursWindow: {
        openMinuteOfDay: 540,
        closeMinuteOfDay: 1200,
        timezone: "Europe/Madrid",
      },
    });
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
    expect(line.followUp().brief.renderedPrompt).toContain(askEarlierFirst);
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
