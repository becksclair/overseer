import { afterEach, describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import type { ErrandJudge, ErrandReview } from "@overseer/provider-openai";
import {
  voiceTurnId,
  type EventEnvelope,
  type PhoneErrandMandate,
  type VoiceLocale,
} from "@overseer/protocol";
import { createContextPointerToolBinding, PEEK_CONTEXT_TOOL_NAME } from "./context-pointer-peek.ts";
import { renderPointerIndex } from "./context-pointers.ts";
import { errandTexts } from "./errand-texts.ts";
import { Ledger } from "./ledger.ts";
import { OutboundErrandOrchestrator } from "./outbound-errand.ts";
import { paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";
import { ringsAbout } from "./outbound-errand-fixture.ts";

ownClock();

const venueName = "Taberna del Mar";
const phoneNumber = "+34960000000";
const phoneSessionId = "phone-summary";
const booking = "Reserva una mesa para dos mañana por la noche.";
const enquiry = "Pregunta si tienen la bandeja de 40 cm y cuánto cuesta. Solo información.";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Plays one finished call against an in-memory line and returns everything the owner gets. */
async function finish(call: {
  goal: string;
  mandate: PhoneErrandMandate;
  /** "V" is the venue, "A" the assistant and "W" what her work wrote for her to say. */
  turns: readonly string[];
  review: ErrandReview | undefined;
  calendar?: "saved" | "failed" | "pending";
  /** A question the assistant left with the owner during the call. */
  asked?: string;
  /** The venue rings back about the same errand. */
  callback?: { turns: readonly string[]; review: ErrandReview | undefined };
  /** She writes to the owner herself once an errand has ended. */
  isHers?: true;
  ownerLocale?: VoiceLocale;
}) {
  const ledger = new Ledger(":memory:");
  const messages: string[] = [];
  const dialed: string[] = [];
  const hers: string[] = [];
  const asked: Pick<Parameters<ErrandJudge>[0], "callDate" | "foundOnCall" | "turns">[] = [];
  const now = "2026-12-23T18:00:00.000Z";
  const errands = new OutboundErrandOrchestrator({
    calendarSaveWaitMs: 5,
    store: ledger.phoneErrands,
    now: () => new Date(now),
    timeZone: "Europe/Madrid",
    schedulerIntervalMs: 0,
    researchSources: {},
    getPhoneLineSettings: () => ledger.phoneLineSettings(),
    ownerLocale: () => call.ownerLocale,
    judgeErrand: async (input) => {
      asked.push(input);
      return call.review;
    },
    readCallBack: ringsAbout(),
    judgeCallback: async () => call.callback?.review,
    ownPosts: {
      mayTell: () => call.isHers === true,
      tell: (_sessionId, dedupeKey) => hers.push(dedupeKey),
    },
    deliverOwnerChat: async ({ text, turnId }) => {
      // A question asked during the call is delivered on its own, before the summary.
      if (/^errand-(summary|callback):/u.test(turnId ?? "")) messages.push(text);
      return { delivered: true, persisted: true, liveClients: 1, pushSent: false };
    },
    phoneLineControl: {
      snapshot: () => ({ connected: true, deviceId: "line", callState: null, updatedAt: null }),
      isCellularCallInProgress: () => false,
      onCallStateChange: () => () => {},
      placeCall: async (number) => {
        dialed.push(number);
        return { ok: true, commandId: "simulated", timestamp: now };
      },
    },
  });
  cleanups.push(() => {
    errands.close();
    ledger.close();
  });
  const placed = await errands.executeOutboundErrand("owner", {
    goal: call.goal,
    venueName,
    phoneNumber,
    mandate: call.mandate,
    targetLanguage: "es-ES",
  });
  if (placed.status !== "dialing") throw new Error(JSON.stringify(placed));
  errands.claimPendingOutboundCall({
    phoneSessionId,
    dialedNumber: phoneNumber,
    callDirection: "outbound",
  });

  if (call.asked)
    await errands.handleOwnerEscalation({
      escalationId: "ask-1",
      sessionId: phoneSessionId,
      summary: call.asked,
      question: call.asked,
      urgency: "high",
      createdAt: now,
    });

  let saves = 0;
  if (call.calendar) {
    const calendar = errands.wrapPhoneCalendarBinding(phoneSessionId, {
      tools: [],
      invoke: async () => {
        saves++;
        if (call.calendar === "pending") return new Promise(() => {});
        if (call.calendar === "failed") return { kind: "denied", reason: "unavailable" };
        return {
          kind: "untrusted",
          source: "pa_calendar",
          data: {
            eventId: "event-1",
            start: "2026-12-24T21:30:00+01:00",
            end: "2026-12-24T23:00:00+01:00",
          },
        };
      },
    });
    const save = () =>
      calendar.invoke(paCalendarCreateEventToolName, {}, { toolCallId: "save-" + saves });
    if (call.calendar === "pending") void save();
    else await save();
    if (call.calendar === "saved") await save();
  }

  const spoken = (turns: readonly string[]) =>
    turns.map((line, sequence) => {
      const isVenue = line.startsWith("V");
      return {
        // A line of "W" is what the work handed to the voice, which nobody on the call heard. In
        // one of "F" it has nothing for anybody to read.
        eventId: /^[WF]/u.test(line)
          ? "written-" + sequence
          : voiceTurnId("line", isVenue ? "user" : "assistant", sequence),
        type: isVenue ? "UserTurnFinal" : "AssistantTurnFinal",
        payload: line.startsWith("F")
          ? { text: "", forVoice: line.slice(2) }
          : { text: line.slice(2) },
        createdAt: now,
      } as unknown as EventEnvelope;
    });
  const end = { phoneSessionId, connected: true, events: spoken(call.turns) };
  await errands.handlePhoneCallEnded(end);
  await errands.handlePhoneCallEnded(end);
  expect(messages.length + hers.length).toBe(1);
  expect(dialed).toEqual([phoneNumber]);
  // The review needs the day of the call to check "mañana" against a date.
  expect(asked[0]?.callDate).toContain("Wednesday, 23 December 2026");
  if (call.callback) {
    const settled = await errands.handleInboundCallEnded({
      phoneSessionId: "phone-callback",
      callerNumber: phoneNumber,
      events: spoken(call.callback.turns),
    });
    expect(settled?.errandId).toBe(placed.errandId);
  }
  const errand = errands.getErrand(placed.errandId)!;
  const { pointerId } = ledger.contextPointers.upsertPointer({
    parentSessionId: "owner",
    kind: "phone_call",
    refId: placed.errandId,
    title: `Phone errand: ${venueName}`,
    summary: messages[0] ?? "Nothing was written.",
    // As the daemon stores it, which knows only these two endings.
    state: ["confirmed", "partial"].includes(errand.state) ? "completed" : "failed",
    createdAt: now,
    now,
  });
  const items = ledger.phoneErrands.listInboxItems({ nowIso: now });
  const reported = items.find(({ kind }) => kind === "call_summary");
  const inbox = items.find(({ kind }) => !call.callback || kind === "callback_update")!;
  return {
    message: messages.at(call.callback ? 1 : 0) ?? "",
    inbox: inbox.summary,
    /** The same, also if they were asked something during the call. */
    report: reported?.summary ?? "",
    title: inbox.title,
    lockScreen: inbox.lockScreenSummary,
    /** What the owner was asked during the call, as the inbox and the card show it. */
    question: items
      .filter(({ kind }) => kind === "owner_decision")
      .map((item) => ({
        item,
        card: ledger.phoneErrands.getDecisionCard(item.decisionCardId!)!,
      }))[0],
    priority: inbox.priority,
    /** The inbox items that she was given to write about. */
    hers: items.filter(({ dedupeKey }) => hers.includes(dedupeKey)),
    agreements: inbox.agreements,
    saves,
    reviewed: asked[0]!.turns,
    found: asked[0]!.foundOnCall,
    errand,
    /** What a later chat reads of the call, at once and the next day. */
    remembered: [0, 24].map(
      (hours) =>
        renderPointerIndex(ledger.contextPointers.listPointers("owner"), {
          surface: "brain",
          nowMs: Date.parse(now) + hours * 3_600_000,
        }).text,
    ),
    peeked: await createContextPointerToolBinding({
      store: ledger.contextPointers,
      currentSessionId: "owner",
      trustTier: "owner",
      now: () => Date.parse(now),
    }).invoke(PEEK_CONTEXT_TOOL_NAME, { pointerId }, { toolCallId: "peek" }),
  };
}

const lines = (...rest: string[]) => rest.join("\n");
const transaction = { action: "transaction", partySize: 2 } as const;
const information = { action: "information", requested: ["price", "partNumber"] } as const;

test("an unanswered enquiry says what is missing and raises no commitment warning", async () => {
  const { message, inbox, errand } = await finish({
    goal: enquiry,
    mandate: { ...information, requested: [...information.requested] },
    turns: [
      "V Recambios, dígame.",
      "A ¿Tenéis la bandeja de 40 cm y cuánto cuesta?",
      "V . Tengo una de 45 por 29 euros.",
      "A Tiene que ser la de 40. ¿Puedes mirarla?",
      "V Un segundo, sigo mirando.",
    ],
    review: { verdict: "unverified", commitment: "none", supportingTurns: [2] },
  });
  expect(message).toBe(
    lines(
      "Outbound call summary — Taberna del Mar (Still open)",
      "- Goal: " + enquiry,
      "- Number: " + phoneNumber,
      "- Open: Nothing was agreed, booked or ordered on this call. Still missing: price and part number. Decide whether to call again.",
      "- Notes: Venue: “Recambios, dígame.” Assistant: “¿Tenéis la bandeja de 40 cm y cuánto cuesta?” Venue: “Tengo una de 45 por 29 euros.” Assistant: “Tiene que ser la de 40. ¿Puedes mirarla?” Venue: “Un segundo, sigo mirando.”",
    ),
  );
  expect(inbox).toBe(
    "Nothing was agreed, booked or ordered on this call. Still missing: price and part number. Decide whether to call again. Venue: “Recambios, dígame.” Assistant: “¿Tenéis la bandeja de 40 cm y cuánto cuesta?” Venue: “Tengo una de 45 por 29 euros.” Assistant: “Tiene que ser la de 40. ¿Puedes mirarla?” Venue: “Un segundo, sigo mirando.”",
  );
  // An unverified price is quoted as heard, never recorded as an accepted term.
  expect(errand.acceptedTerms?.price).toBeUndefined();
});

test("a refusal is reported as a refusal, verified or not", async () => {
  const turns = [
    "A ¿Tenéis mesa para dos mañana a las 21:30?",
    "V No puedo guardaros la mesa. Tendréis que llamar más tarde.",
    "A Queda pendiente, gracias.",
    "V Hasta luego.",
  ];
  const clear = await finish({
    goal: booking,
    mandate: transaction,
    // The date heard here belongs to the refusal, not to a booking.
    turns: turns.with(1, "V Mañana no puedo guardaros la mesa. Tendréis que llamar más tarde."),
    review: { verdict: "declined", evidence: 1, commitment: "none", supportingTurns: [1] },
  });
  expect(clear.message).toBe(
    lines(
      "Outbound call summary — Taberna del Mar (Declined)",
      "- Goal: " + booking,
      "- Number: " + phoneNumber,
      "- Notes: Assistant: “¿Tenéis mesa para dos mañana a las 21:30?” Venue: “Mañana no puedo guardaros la mesa. Tendréis que llamar más tarde.” Assistant: “Queda pendiente, gracias.” Venue: “Hasta luego.” Nothing was agreed, booked or ordered on this call.",
    ),
  );
  const unsure = await finish({
    goal: booking,
    mandate: transaction,
    turns,
    review: { verdict: "unverified", commitment: "none", supportingTurns: [1] },
  });
  expect(unsure.message).toBe(
    lines(
      "Outbound call summary — Taberna del Mar (Still open)",
      "- Goal: " + booking,
      "- Number: " + phoneNumber,
      "- Open: Nothing was agreed, booked or ordered on this call. Decide whether to call again.",
      "- Notes: Assistant: “¿Tenéis mesa para dos mañana a las 21:30?” Venue: “No puedo guardaros la mesa. Tendréis que llamar más tarde.” Assistant: “Queda pendiente, gracias.” Venue: “Hasta luego.”",
    ),
  );
  // A repeat still starts as a status check, so nothing can be booked twice.
  expect(unsure.errand).toMatchObject({
    commitmentLocked: true,
    brief: { checkStatusFirst: true },
  });
});

const booked = [
  "V A las ocho o a las nueve y media.",
  "A A las nueve y media, por favor.",
  "V Anotada queda, mañana jueves 24 de diciembre a las nueve y media, dos personas.",
];

test("an errand that has ended is hers to tell, with all of it in one inbox item", async () => {
  const { message, inbox, priority, hers } = await finish({
    goal: booking,
    mandate: transaction,
    turns: booked,
    calendar: "saved",
    review: { verdict: "agreed", evidence: 2, commitment: "made" },
    isHers: true,
  });
  expect(message).toBe("");
  expect(hers).toMatchObject([{ summary: inbox, errandId: expect.any(String) }]);
  expect(inbox).toContain("Event saved for Thursday, 24 December 2026, 21:30–23:00.");
  // Her own message is what alerts them.
  expect(priority).toBe("normal");
});

test("a confirmed booking gives the saved time and exactly one event", async () => {
  const { message, inbox, saves } = await finish({
    goal: booking,
    mandate: transaction,
    turns: booked,
    calendar: "saved",
    review: { verdict: "agreed", evidence: 2, commitment: "made" },
  });
  expect(saves).toBe(1);
  expect(inbox).toContain("Calendar: Event saved for Thursday, 24 December 2026, 21:30–23:00.");
  expect(message).toBe(
    lines(
      "Outbound call summary — Taberna del Mar (Confirmed)",
      "- Goal: " + booking,
      "- Number: " + phoneNumber,
      "- Date: jueves 24 de diciembre",
      "- Calendar: Event saved for Thursday, 24 December 2026, 21:30–23:00.",
      "- Notes: The venue confirmed the requested action. Venue: “A las ocho o a las nueve y media.” Assistant: “A las nueve y media, por favor.” Venue: “Anotada queda, mañana jueves 24 de diciembre a las nueve y media, dos personas.”",
    ),
  );
});

test("only what was said on the line is reviewed as said, and what her work wrote for her as found", async () => {
  const written = "W La reserva es para dos, mañana a las nueve y media.";
  const voiceOnly = "F Diles que son dos.";
  const review = { verdict: "agreed", evidence: 2, commitment: "made" } as const;
  const [first, ...rest] = booked;
  const { reviewed, found, message } = await finish({
    goal: booking,
    mandate: transaction,
    turns: [first!, written, voiceOnly, ...rest],
    review,
  });
  expect(reviewed.map(({ text }) => text)).toEqual(booked.map((line) => line.slice(2)));
  const at = expect.stringContaining("23 December 2026");
  expect(found).toEqual([
    { at, text: written.slice(2) },
    { at, text: voiceOnly.slice(2) },
  ]);
  expect(message).not.toContain(written.slice(2));
});

test("the calendar line reports the actual effect, not the intention", async () => {
  const base = { goal: booking, mandate: transaction, turns: booked } as const;
  const review = { verdict: "agreed", evidence: 2, commitment: "made" } as const;
  expect((await finish({ ...base, review, calendar: "failed" })).message).toContain(
    "- Calendar: The event could not be saved.",
  );
  expect((await finish({ ...base, review, calendar: "pending" })).message).toContain(
    "- Calendar: A save was started, but its result is unknown. Check the calendar.",
  );
  expect((await finish({ ...base, review })).message).not.toContain("Calendar");
  const doubtful = await finish({
    ...base,
    review: { verdict: "unverified", commitment: "none" },
    calendar: "saved",
  });
  expect(doubtful.message).toContain(
    "21:30–23:00. The booking itself is not confirmed, so check whether the event should stay.",
  );
});

test("signs of a commitment stay a specific warning, given once with the words behind it", async () => {
  const ambiguous = [
    "A ¿Queda reservada?",
    "V En principio sí, pero no te lo aseguro.",
    "A De acuerdo, gracias.",
  ];
  const warning =
    "A commitment cannot be ruled out. Verify with the venue before repeating the errand.";
  const reviews: ErrandReview[] = [
    { verdict: "possible", evidence: 1, commitment: "possible" },
    { verdict: "unverified", commitment: "possible" },
    // Two confident answers that contradict each other settle nothing.
    { verdict: "declined", evidence: 1, commitment: "made" },
    { verdict: "agreed", evidence: 1, commitment: "none" },
  ];
  for (const review of reviews) {
    const { message, errand } = await finish({
      goal: booking,
      mandate: transaction,
      turns: ambiguous,
      review,
    });
    expect(message).toContain("(Needs verification)");
    expect(message.split(warning)).toHaveLength(2);
    expect(message.split("En principio sí, pero no te lo aseguro.")).toHaveLength(2);
    expect(errand).toMatchObject({ state: "uncertain", commitmentLocked: true });
  }

  const unauthorized = await finish({
    goal: enquiry,
    mandate: { action: "information" },
    turns: ["A ¿Tenéis la bandeja?", "V Sí. Te la dejo apartada a tu nombre."],
    review: { verdict: "unverified", commitment: "made" },
  });
  expect(unauthorized.message).toContain("made outside your instructions");
  expect(unauthorized.message).toContain("Te la dejo apartada a tu nombre.");

  const unmatched = await finish({
    goal: booking,
    mandate: transaction,
    turns: booked,
    calendar: "saved",
    review: { verdict: "unverified", commitment: "made", supportingTurns: [2] },
  });
  expect(unmatched.message).toContain("could not be checked against your request");
  expect(unmatched.message).toContain("Thursday, 24 December 2026, 21:30–23:00");
  expect(unmatched.message).toContain("Anotada queda");
  expect(unmatched.message).toContain("(Agreed, details unchecked)");
  expect(unmatched.message).not.toContain("cannot be ruled out");
  expect(unmatched.errand.commitmentLocked).toBe(true);

  const beyond = await finish({
    goal: booking,
    mandate: transaction,
    turns: ["A ¿Hay mesa?", "V Hecho. Os he cargado veinte euros de señal."],
    review: { verdict: "unverified", commitment: "beyond" },
  });
  expect(beyond.message).toContain("possibly on terms you did not ask for");
  expect(beyond.message).toContain("Os he cargado veinte euros de señal.");
});

test("a booking that may not be what the owner allowed is reported as made, with what to check", async () => {
  const { time, cost, subject } = errandTexts("en").outcome.doubts;
  for (const [doubts, check] of [
    [["time"], `Please check: ${time}.`],
    [["time", "cost"], `Please check: ${time}; ${cost}.`],
    [["subject"], `Please check: ${subject}.`],
  ] as const) {
    const { message, inbox, errand, peeked } = await finish({
      goal: booking,
      mandate: transaction,
      turns: booked,
      review: { verdict: "agreed", evidence: 2, commitment: "made", doubts },
    });
    expect(message).toContain("(Went ahead, please check)");
    expect(message).toContain(`- Open: ${check}`);
    expect(message).toContain("Anotada queda");
    expect(message).not.toMatch(/confirmed/iu);
    expect(inbox).toContain(check);
    expect(errand).toMatchObject({ state: "partial", commitmentLocked: true });
    expect(JSON.stringify(peeked)).not.toContain("failed");
  }

  const asked = await finish({
    goal: booking,
    mandate: { ...transaction, requested: ["price"] },
    turns: booked,
    asked: "They want twenty euros in advance. Is that all right?",
    review: { verdict: "agreed", evidence: 2, commitment: "made", doubts: ["cost"] },
  });
  expect(asked.message).toContain(`Please check: ${cost}. Still missing: price.`);
  expect(asked.message).toContain("still open: They want twenty euros in advance.");
});

test("a review that swayed without a point to check leaves the report without a doubt", async () => {
  const call = {
    goal: booking,
    mandate: transaction,
    turns: booked,
    review: { verdict: "agreed", evidence: 2, commitment: "made", undecided: "possible" },
  } as const;
  const { message, errand } = await finish(call);
  expect(message).toContain("(Confirmed)");
  expect(message).not.toMatch(/check|- Open:/iu);
  expect(errand).toMatchObject({ state: "confirmed" });
  // Only a question that the owner has not answered is still theirs to look at, and comes first.
  const asked = await finish({ ...call, asked: "They want twenty euros in advance. All right?" });
  const open = "still open: They want twenty euros in advance.";
  expect(asked.message).toContain("(Went ahead, please check)");
  expect(asked.message).toContain(open);
  expect(asked.report).toContain(open);
  expect(asked.errand).toMatchObject({ state: "partial" });
  for (const text of [asked.message, asked.report]) expect(text).not.toMatch(/confirmed/iu);
});

test("a booking that is likely beyond the owner's word stands, with a word on it", async () => {
  const call = {
    goal: booking,
    mandate: transaction,
    turns: booked,
    review: {
      verdict: "agreed",
      evidence: 2,
      commitment: "made",
      undecided: "outside",
      mayDiffer: true,
    },
  } as const;
  const check = "Please check: something about it may not be as you asked for it.";
  const { message, inbox, errand } = await finish(call);
  expect(message).toContain("(Confirmed)");
  for (const text of [message, inbox]) expect(text).toContain(check);
  expect(errand).toMatchObject({ state: "confirmed" });
  const asked = await finish({ ...call, asked: "It is on the patio. All right?" });
  expect(asked.report).toContain(`${check} `);
  expect(asked.report).toContain("still open: It is on the patio.");
  // Nor does an answer that is missing take its place.
  const missing = await finish({ ...call, mandate: { ...transaction, requested: ["price"] } });
  expect(missing.message).toContain("- Open: Action agreed, still missing price\n");
  for (const text of [missing.message, missing.inbox]) expect(text).toContain(check);
});

test("a later chat never reads that a booking failed when it may stand", async () => {
  const call = { goal: booking, mandate: transaction, turns: booked };
  for (const [review, state] of [
    [{ verdict: "unverified", commitment: "made" }, "went ahead, booked or ordered"],
    [
      { verdict: "unverified", commitment: "possible" },
      "unclear, may already be booked or ordered",
    ],
    [undefined, "unclear, may already be booked or ordered"],
    // A refusal leaves nothing standing, so asking again there or elsewhere is right.
    [{ verdict: "declined", evidence: 2, commitment: "none" }, "failed"],
  ] satisfies [ErrandReview | undefined, string][]) {
    const { remembered, peeked } = await finish({ ...call, review });
    for (const text of remembered) expect(text).toContain(`phone_call · ${state}`);
    // Opened on its own, it says the same in the field and in the text.
    expect(peeked).toMatchObject({
      data: { state, excerpt: expect.stringContaining(`state=${state}`) },
    });
  }
});

test("a review that never answered is unknown, not a suspected commitment", async () => {
  for (const review of [undefined, { verdict: "unverified" } as const]) {
    const { message, errand } = await finish({
      goal: booking,
      mandate: transaction,
      turns: ["A ¿Hay mesa?", "V Pues mira, te digo."],
      review,
    });
    expect(message).toContain(
      "- Open: The result could not be checked, so it is unknown whether anything was settled. Ask the venue before repeating the errand.",
    );
    expect(message).not.toContain("cannot be ruled out");
    expect(message).toContain("Venue: “Pues mira, te digo.”");
    expect(errand.commitmentLocked).toBe(true);
  }
});

test("a commitment on a call that also left something open is never dropped", async () => {
  const elsewhere = await finish({
    goal: booking,
    mandate: transaction,
    turns: ["A ¿Hay mesa a las ocho?", "V A las ocho no, os he dejado reservada la de las 21:15."],
    review: { verdict: "changed", evidence: 1, commitment: "made" },
  });
  expect(elsewhere.message).toContain("possibly on terms you did not ask for");
  expect(elsewhere.message).toContain("os he dejado reservada la de las 21:15");
  expect(elsewhere.message).not.toContain("No agreement confirmed");
  expect(elsewhere.errand.commitmentLocked).toBe(true);

  for (const verdict of ["partial", "callback"] as const) {
    const { message, errand } = await finish({
      goal: enquiry,
      mandate: { action: "information" },
      turns: ["A ¿Tenéis la bandeja?", "V Os la he apartado. El precio os lo digo luego."],
      review: { verdict, evidence: 1, commitment: "made" },
    });
    expect(message).toContain("made outside your instructions");
    expect(message).toContain("Os la he apartado.");
    expect(message).not.toContain("sin compromiso");
    expect(errand.commitmentLocked).toBe(true);
  }

  // An offer the owner still has to weigh is a decision, not a commitment.
  const offer = await finish({
    goal: booking,
    mandate: transaction,
    turns: ["A ¿Hay mesa a las ocho?", "V Solo a las diez, con diez euros de señal."],
    review: { verdict: "changed", evidence: 1, commitment: "possible" },
  });
  expect(offer.message).toContain("(Needs your input)");
  expect(offer.message).toContain("New terms require your decision");
});

test("a question left with the owner survives an unverified review", async () => {
  const asked = "¿Aceptas la mesa de las 21:15?";
  const call = {
    goal: booking,
    mandate: transaction,
    asked,
    turns: ["V Podría ser a las 21:15.", "A Lo consulto y os digo."],
  } as const;
  const open = await finish({ ...call, review: { verdict: "unverified", commitment: "possible" } });
  expect(open.message).toContain("(Needs your input)");
  expect(open.message).toContain("- Open: " + asked);
  expect(open.errand).toMatchObject({ state: "awaiting_owner_input", pendingQuestion: asked });
  expect(open.errand.brief?.checkStatusFirst).toBeUndefined();

  const made = await finish({ ...call, review: { verdict: "unverified", commitment: "made" } });
  expect(made.message).toContain("could not be checked against your request");
  expect(made.message.split(asked)).toHaveLength(2);
  expect(made.errand.commitmentLocked).toBe(true);
});

test("a refusal keeps the alternative the venue offered", async () => {
  const { message, inbox } = await finish({
    goal: booking,
    mandate: transaction,
    turns: [
      "A ¿Hay mesa a las nueve?",
      "V A las nueve estamos completos.",
      "A Vaya.",
      "V Solo me queda a las 21:45 en la barra.",
    ],
    review: { verdict: "declined", evidence: 1, commitment: "none", supportingTurns: [1, 3] },
  });
  for (const text of [message, inbox]) {
    expect(text).toContain("A las nueve estamos completos.");
    expect(text).toContain("Solo me queda a las 21:45 en la barra.");
    expect(text).toContain("Nothing was agreed, booked or ordered on this call.");
  }
});

const ringBack = {
  goal: booking,
  mandate: transaction,
  turns: ["A ¿Hay mesa a las 21:30?", "V Os llamo luego. Puede que a las 21:30."],
  review: { verdict: "callback", evidence: 1, commitment: "none" },
} as const;

test("a callback that declines does not repeat earlier terms as agreed", async () => {
  const { message, inbox, agreements } = await finish({
    ...ringBack,
    callback: {
      turns: ["V Hola, de Taberna del Mar, por la reserva de la mesa para dos: no va a poder ser."],
      review: { verdict: "declined", evidence: 0, commitment: "none" },
    },
  });
  expect(message).toContain("(Declined)");
  expect(message).toContain("no va a poder ser");
  expect(message).not.toContain("21:30");
  expect(inbox).not.toContain("21:30");
  expect(agreements).toEqual([]);
});

test("a callback that could not be verified still reports what the venue did", async () => {
  const taken =
    "V Hola, de Taberna del Mar, por la reserva de la mesa para dos: apuntada a las 21:15 con 20 euros de señal.";
  const beyond = await finish({
    ...ringBack,
    callback: { turns: [taken], review: { verdict: "unverified", commitment: "beyond" } },
  });
  expect(beyond.message).toContain("possibly on terms you did not ask for");
  expect(beyond.message).toContain("20 euros de señal");
  expect(beyond.errand).toMatchObject({ state: "uncertain", commitmentLocked: true });

  // Without such a sign the errand keeps waiting for the venue, as before.
  const quiet = await finish({
    ...ringBack,
    callback: { turns: [taken], review: { verdict: "unverified" } },
  });
  expect(quiet.message).toContain("(Awaiting callback)");
  expect(quiet.message).toContain(taken.slice(2));
  expect(quiet.errand.state).toBe("awaiting_venue_callback");
});

test("the lock screen says that an errand is confirmed only if a callback agreed to something", async () => {
  const callback = { turns: ["V Hola, de Taberna del Mar: a las 22:15 hay mesa para dos."] };
  const agreed = { verdict: "agreed", evidence: 0, commitment: "made" } as const;
  const answered = { verdict: "answered", evidence: 0, commitment: "none" } as const;
  const shown = await Promise.all(
    [agreed, answered].map(async (review) => {
      const { lockScreen } = await finish({ ...ringBack, callback: { ...callback, review } });
      return lockScreen;
    }),
  );
  expect(shown).toEqual(["Callback received — errand confirmed", "Callback update received"]);
});

test("a callback never claims an earlier calendar event as its own", async () => {
  const { message, saves } = await finish({
    ...ringBack,
    calendar: "saved",
    callback: {
      turns: [
        "V Hola, de Taberna del Mar, por la reserva de la mesa para dos: queda confirmada a las 22:15.",
      ],
      review: { verdict: "agreed", evidence: 0, commitment: "made" },
    },
  });
  expect(saves).toBe(1);
  expect(message).toContain("(Confirmed)");
  expect(message).toContain("- Details: a las 22:15");
  expect(message).toContain(
    "- Calendar: An event was already saved for this errand. Check that its time still matches.",
  );
});

describe("an owner who reads Spanish", () => {
  const spanish = { ownerLocale: "es-ES", mandate: transaction, goal: booking } as const;

  test("reads all of a booking in it, with the day of the event", async () => {
    const { message, inbox, title, lockScreen } = await finish({
      ...spanish,
      turns: booked,
      calendar: "saved",
      review: { verdict: "agreed", evidence: 2, commitment: "made" },
    });
    expect(message).toBe(
      lines(
        "Resumen de la llamada — Taberna del Mar (Confirmado)",
        "- Objetivo: " + booking,
        "- Número: " + phoneNumber,
        "- Fecha: jueves 24 de diciembre",
        "- Calendario: Evento guardado para el jueves, 24 de diciembre de 2026, 21:30–23:00.",
        "- Notas: El local confirmó lo que se pedía. Local: «A las ocho o a las nueve y media.» Asistente: «A las nueve y media, por favor.» Local: «Anotada queda, mañana jueves 24 de diciembre a las nueve y media, dos personas.»",
      ),
    );
    expect(inbox).toContain("Calendario: Evento guardado para el jueves, 24 de diciembre de 2026");
    expect(title).toBe("Taberna del Mar — confirmado");
    expect(lockScreen).toBe("Encargo telefónico confirmado");
  });

  test("reads in it what the venue has not said", async () => {
    const { message, title, lockScreen } = await finish({
      ...spanish,
      goal: enquiry,
      mandate: { ...information, requested: [...information.requested] },
      turns: ["A ¿Tenéis la bandeja de 40 cm y cuánto cuesta?", "V Un segundo, sigo mirando."],
      review: { verdict: "unverified", commitment: "none", supportingTurns: [1] },
    });
    expect(message).toBe(
      lines(
        "Resumen de la llamada — Taberna del Mar (Sigue pendiente)",
        "- Objetivo: " + enquiry,
        "- Número: " + phoneNumber,
        "- Pendiente: En esta llamada no se acordó, reservó ni pidió nada. Falta confirmar el precio y el número de pieza. Decide si hay que volver a llamar.",
        "- Notas: Asistente: «¿Tenéis la bandeja de 40 cm y cuánto cuesta?» Local: «Un segundo, sigo mirando.»",
      ),
    );
    expect(title).toBe("Taberna del Mar — por comprobar");
    expect(lockScreen).toBe("Hay novedades de un encargo telefónico");
  });

  test("is asked in it during the call, and what they choose is still sent on as before", async () => {
    const { question } = await finish({
      ...spanish,
      asked: "¿Aceptas la mesa de las 21:15?",
      turns: ["V Podría ser a las 21:15.", "A Lo consulto y os digo."],
      review: { verdict: "unverified", commitment: "possible" },
    });
    expect(question).toMatchObject({
      item: {
        title: "Taberna del Mar — Necesita tu decisión",
        lockScreenSummary: "Un encargo telefónico necesita tu decisión",
        actions: [
          { id: "correct", label: "Corregir las instrucciones" },
          { id: "callback", label: "Llamar para saber cómo va" },
          { id: "cancel", label: "Cancelar el encargo" },
        ],
      },
      card: {
        title: "Necesita tu decisión — Taberna del Mar",
        lockScreenPrompt: "Un encargo telefónico necesita tu decisión",
        options: [
          { id: "yes", label: "Sí, adelante", value: "Yes, proceed" },
          { id: "no", label: "No, cancela", value: "No, cancel" },
          { id: "other", label: "Otras instrucciones" },
        ],
      },
    });
  });

  test("reads in it that the venue rang back", async () => {
    const { message, title, lockScreen } = await finish({
      ...spanish,
      ...ringBack,
      callback: {
        turns: [
          "V Hola, de Taberna del Mar, por la reserva de la mesa para dos: no va a poder ser.",
        ],
        review: { verdict: "declined", evidence: 0, commitment: "none" },
      },
    });
    expect(message).toStartWith("Han devuelto la llamada — Taberna del Mar (Rechazado)\n");
    expect(message).toContain("- Notas: Local: «Hola, de Taberna del Mar");
    expect(title).toBe("Taberna del Mar ha devuelto la llamada");
    expect(lockScreen).toBe("Han devuelto la llamada");
  });
});
