import { afterEach, expect, test } from "bun:test";
import type { ErrandReview } from "@overseer/provider-openai";
import type { EventEnvelope, PhoneErrandMandate } from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import { OutboundErrandOrchestrator } from "./outbound-errand.ts";
import { paCalendarCreateEventToolName } from "./phone-calendar-tools.ts";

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
  /** "V" is the venue and "A" the assistant. */
  turns: readonly string[];
  review: ErrandReview | undefined;
  calendar?: "saved" | "failed" | "pending";
}) {
  const ledger = new Ledger(":memory:");
  const messages: string[] = [];
  const dialed: string[] = [];
  const asked: { callDate?: string }[] = [];
  const now = "2026-12-23T18:00:00.000Z";
  const errands = new OutboundErrandOrchestrator({
    store: ledger.phoneErrands,
    now: () => new Date(now),
    schedulerIntervalMs: 0,
    researchSources: {},
    getPhoneLineSettings: () => ledger.phoneLineSettings(),
    judgeErrand: async (input) => {
      asked.push(input);
      return call.review;
    },
    deliverOwnerChat: async ({ text }) => {
      messages.push(text);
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

  const events = call.turns.map(
    (line, sequence) =>
      ({
        eventId: "event-" + sequence,
        type: line.startsWith("V") ? "UserTurnFinal" : "AssistantTurnFinal",
        payload: { text: line.slice(2), turnId: "voice:" + sequence },
        createdAt: now,
      }) as unknown as EventEnvelope,
  );
  const end = { phoneSessionId, connected: true, events };
  await errands.handlePhoneCallEnded(end);
  await errands.handlePhoneCallEnded(end);
  expect(messages).toHaveLength(1);
  expect(dialed).toEqual([phoneNumber]);
  // The review needs the day of the call to check "mañana" against a date.
  expect(asked[0]?.callDate).toContain("Wednesday, 23 December 2026");
  const [inbox] = ledger.phoneErrands.listInboxItems();
  return {
    message: messages[0]!,
    inbox: inbox!.summary,
    saves,
    errand: errands.getErrand(placed.errandId)!,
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
      "- Open: Nothing was agreed, booked or ordered. Still missing: price and part number. Decide whether to call again.",
      "- Notes: Venue: “Tengo una de 45 por 29 euros.”",
    ),
  );
  expect(inbox).toBe(
    "Nothing was agreed, booked or ordered. Still missing: price and part number. Decide whether to call again. Venue: “Tengo una de 45 por 29 euros.”",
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
      "- Notes: Venue declined: Mañana no puedo guardaros la mesa. Tendréis que llamar más tarde. Nothing was agreed, booked or ordered.",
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
      "- Open: Nothing was agreed, booked or ordered, so the request is still open. Decide whether to call again.",
      "- Notes: Venue: “No puedo guardaros la mesa. Tendréis que llamar más tarde.”",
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
      "- Notes: The venue confirmed the requested action. Assistant: A las nueve y media, por favor. Venue: Anotada queda, mañana jueves 24 de diciembre a las nueve y media, dos personas.",
    ),
  );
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
