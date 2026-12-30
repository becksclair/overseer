import { describe, expect, test } from "bun:test";
import type { EventEnvelope } from "@overseer/protocol";
import { parseLocalizedEurAmount } from "./phone-errand-policy.ts";
import {
  extractSpeakerAttributedOutcome,
  codeCandidates,
  conditionCandidates,
  quoteCandidates,
  reviewEvidence,
  jobTickets,
  mergeAcceptedTerms,
  type PhoneOutcomeExtractionContext,
} from "./phone-outcome-extractor.ts";

let seq = 0;

function turn(
  type: "UserTurnFinal" | "AssistantTurnFinal",
  text: string,
  createdAt = "2026-12-19T10:00:00.000Z",
): EventEnvelope {
  seq += 1;
  return {
    protocolVersion: 1,
    sessionId: "phone-session-1",
    provider: "openai",
    connectionEpoch: 1,
    sequence: seq,
    eventId: `evt-${seq}`,
    source: type === "UserTurnFinal" ? "user" : "openai",
    ingestionPolicy: "exclude",
    createdAt,
    type,
    payload: {
      turnId: `turn-${seq}`,
      text,
      ...(type === "AssistantTurnFinal" ? { displayed: true } : {}),
    },
  } as EventEnvelope;
}

const baseContext: PhoneOutcomeExtractionContext = {
  review: { verdict: "answered", evidence: 0 },
  errandId: "errand_test_1",
  venueName: "Taller Norte",
  phoneNumber: "+34900111222",
  mandate: { action: "information", requested: ["price", "etaOrTime"] },
  goal: "Check bike brake replacement quote and ready time",
  observedAt: "2026-12-19T10:00:00.000Z",
  phoneSessionId: "phone-session-1",
};
/** Reads Spanish, whatever the call was in. */
const spanishOwner = { ...baseContext, ownerLocale: "es-ES" } as const;

const extract = (
  text: string,
  goal = baseContext.goal,
  mandate = baseContext.mandate,
  language: "es-ES" | "en" = "es-ES",
  findings: Pick<
    NonNullable<PhoneOutcomeExtractionContext["review"]>,
    "stated" | "conditions"
  > = {},
) =>
  extractSpeakerAttributedOutcome([turn("UserTurnFinal", text)], true, {
    ...baseContext,
    review: {
      verdict: "answered",
      evidence: 0,
      price: quoteCandidates([{ speaker: "venue", text }])[0] ?? null,
      ...findings,
    },
    goal,
    mandate,
    language,
    isCallback: true,
  });

const appointmentCall = (...lines: string[]) =>
  extractSpeakerAttributedOutcome(
    lines.map((line) => turn("UserTurnFinal", line)),
    true,
    {
      ...baseContext,
      isCallback: true,
      mandate: { action: "information", requested: ["date", "etaOrTime", "confirmationReference"] },
      goal: "Confirm the appointment date and time and confirmation code for reparación de microondas Balay, parte PX-4092-B.",
    },
  );

describe("extractSpeakerAttributedOutcome", () => {
  test("spoken job references keep conflicting letters and literal ticket formats distinct", () => {
    expect(
      jobTickets("Parte P de Pamplona, X de xilófono, cuatro, cero, nueve, dos, B de Barcelona."),
    ).toEqual(["px-4092-b"]);
    expect(jobTickets("El parte es TX-guion-cuatro-cero-nueve-dos-guion-B.")).toEqual([
      "tx-4092-b",
    ]);
    expect(jobTickets("Ticket ABC123Z. Job A-B-123. Ticket ABC-123.")).toEqual([
      "abc123z",
      "a-b-123",
      "abc-123",
    ]);
    expect(jobTickets("El código de confirmación es RM-8841.")).toEqual([]);
  });
  test.each([
    "el PX-4093-B",
    "el pe equis cuatro cero nueve tres be",
    "PX 4093B",
    "P de Pamplona. X de xilófono, cuatro, cero, nueve, tres, B de Barcelona",
  ])("a conflicting spaced ticket cannot disappear: %s", (ticket) => {
    expect(jobTickets("El parte es " + ticket)).toEqual(["px-4093-b"]);
  });
  const visit = "La cita es el jueves 26 de agosto de 2027 a las diez.";
  test.each([
    ["diez de la mañana en punto", "10:00"],
    ["cinco de la tarde en punto", "17:00"],
    ["diecisiete", "17:00"],
    ["doce de la noche", "00:00"],
  ])("an exact appointment time survives the spoken qualifier: %s", (time, expected) => {
    expect(
      appointmentCall(
        "La cita es el jueves 26 de agosto de 2027 a las " + time + ".",
        "El código es RM-8841.",
      ),
    ).toMatchObject({ classification: "confirmed", etaOrTime: expected });
  });
  test("a split code survives across adjacent venue turns", () => {
    expect(
      appointmentCall(visit, "El código es RM ocho ocho", "cuatro uno").confirmationReference,
    ).toBe("RM-8841");
  });
  test("a repeated spoken ticket is not a new code or a truncated prefix", () => {
    expect(
      appointmentCall(visit, "El código es pe equis cuatro cero nueve dos be").classification,
    ).toBe("pending_callback");
  });
  test("later corrections replace both time and confirmation code", () => {
    expect(
      appointmentCall(
        visit,
        "El código es RM-8841.",
        "Perdón, no es a las diez, es a las once de la mañana.",
        "Perdón, el código correcto es RM-8814.",
      ),
    ).toMatchObject({
      classification: "confirmed",
      etaOrTime: "11:00",
      confirmationReference: "RM-8814",
    });
  });
  test("a repair appointment needs the new date, time and code, not a ticket or the superseded date", () => {
    const ticket = "El número de parte es PX-4092-B.";
    const code = "El código de confirmación es RM ocho ocho cuatro uno.";
    const date =
      "Antes era el miércoles 25. La cita correcta es el jueves veintiséis de agosto a las diez de la mañana.";
    for (const lines of [
      [ticket],
      [ticket, code],
      [ticket, date],
      [ticket, code, "La cita es el jueves a las diez."],
      [ticket, code, "La cita es el jueves 26 de este mes a las diez."],
      [ticket, code, "La cita es el miércoles 26 de agosto de 2027 a las diez."],
      [ticket, code, "La cita es el 31 de febrero de 2027 a las diez."],
      [ticket, code, "La cita es el jueves 26 de agosto de 2027 a las diez y media."],
      [ticket, date, "El código es PX-4092-B."],
      [ticket, code, "La cita es el jueves 26 de agosto."],
      [ticket, code, "La cita es a las diez de la mañana. Antes era el miércoles 25."],
    ])
      expect(appointmentCall(...lines).classification).toBe("pending_callback");
    for (const tentative of [
      "Quizás la cita sea el jueves 26 de agosto de 2027 a las diez.",
      "¿La cita es el jueves 26 de agosto a las diez?",
    ]) {
      const result = extractSpeakerAttributedOutcome(
        [ticket, code, tentative].map((line) => turn("UserTurnFinal", line)),
        true,
        {
          ...baseContext,
          isCallback: true,
          mandate: {
            action: "information",
            requested: ["date", "etaOrTime", "confirmationReference"],
          },
          review: { verdict: "answered", evidence: 1, stated: { confirmationReference: 1 } },
        },
      );
      expect(result.classification).toBe("pending_callback");
      expect(result.date).toBeUndefined();
      expect(result.etaOrTime).toBeUndefined();
    }
    expect(
      appointmentCall(
        ticket,
        "Antes figuraba el miércoles veinticinco, pero la cita correcta es el jueves veintiséis de agosto de dos mil veintisiete a las diez de la mañana",
        "Y el código de confirmación",
        "es",
        "erre-eme-guion-ocho-ocho-cuatro-uno",
      ),
    ).toMatchObject({
      classification: "confirmed",
      confirmationReference: "RM-8841",
      date: "el jueves 26 de agosto de 2027",
      etaOrTime: "10:00",
    });
    expect(
      appointmentCall(
        "Antes era el miércoles veinticinco, y la cita correcta es el jueves veintiséis de agosto de dos mil veintisiete a las diez de la mañana . Y el código de confirmación es R M ocho ocho cuatro uno",
      ),
    ).toMatchObject({
      classification: "confirmed",
      date: "el jueves 26 de agosto de 2027",
      etaOrTime: "10:00",
      confirmationReference: "RM-8841",
    });
    expect(appointmentCall(ticket, date, code)).toMatchObject({
      classification: "confirmed",
      confirmationReference: "RM-8841",
      date: "el jueves 26 de agosto",
      etaOrTime: "10:00",
    });
  });
  test("ticket identity and a callback window do not answer a price and pickup question", () => {
    for (const text of [
      "This is North Bike Shop. Ticket BK-7741.",
      "Hola, llamo de Taller Ciclos Norte por la bicicleta y los frenos. Referencia BK-7741.",
      "This is North Bike Shop calling about bike brake pads. It will be ready at 18:00.",
      "El total es de 52 euros, confirmado.",
      "We're calling about ticket BK-7741. We'll call back at 18:00.",
    ]) {
      const result = extractSpeakerAttributedOutcome([turn("UserTurnFinal", text)], true, {
        ...baseContext,
        review: { verdict: "callback", evidence: 0 },
      });
      expect(result.classification).toBe("pending_callback");
      expect(result.errandState).toBe("awaiting_venue_callback");
      expect(result.learnedMemory).toBeUndefined();
      expect(result.openQuestion).toContain(text.includes("52 euros") ? "pickup time" : "price");
      if (text.includes("call back")) expect(result.etaOrTime).toBeUndefined();
    }
    const ref = extractSpeakerAttributedOutcome(
      [turn("UserTurnFinal", "Your reference is BK-7741.")],
      true,
      {
        ...baseContext,
        goal: "Get the repair reference number",
        mandate: { action: "information", requested: ["confirmationReference"] },
      },
    );
    expect(ref.classification).toBe("confirmed");
    expect(ref.confirmationReference).toBe("BK-7741");
  });

  test("a return ticket, an opening hour and a proposed price are not answers", () => {
    const context = {
      ...baseContext,
      goal: "Consultar precio y hora de recogida (ticket BK-7741)",
      isCallback: true,
    };
    const first = extractSpeakerAttributedOutcome(
      [
        turn("UserTurnFinal", "Referencia BK-7741. Abrimos a las 09:00."),
        turn("AssistantTurnFinal", "¿Serán 45 euros?"),
        turn("UserTurnFinal", "Un segundo, lo reviso."),
      ],
      true,
      { ...context, review: { verdict: "answered", evidence: 0, stated: {} } },
    );
    expect(first.classification).toBe("pending_callback");
    expect(first.acceptedTerms.etaOrTime).toBeUndefined();
    expect(first.acceptedTerms.price).toBeUndefined();
    expect(first.learnedMemory).toBeUndefined();
    const quote = extractSpeakerAttributedOutcome(
      [turn("UserTurnFinal", "Son 52 euros con IVA.")],
      true,
      {
        ...context,
        review: { verdict: "answered", evidence: 0, price: { turn: 0, value: "52 euros" } },
      },
    );
    expect(quote.openQuestion).toContain("pickup time");
    const pickup = extractSpeakerAttributedOutcome(
      [turn("UserTurnFinal", "Puede recogerla a las 17:30.")],
      true,
      { ...context, previousTerms: quote.acceptedTerms },
    );
    expect(pickup.classification).toBe("confirmed");
    expect(mergeAcceptedTerms(quote.acceptedTerms, pickup).price).toBe("52 euros");
  });

  test("Rule 1: assistant-only questions or claims NEVER confirm or populate accepted terms", () => {
    const cases: EventEnvelope[][] = [
      [turn("AssistantTurnFinal", "¿Serían 45 euros y estaría listo a las 19:00?")],
      [turn("AssistantTurnFinal", "Can you do 7pm? So confirmation code ABC123?")],
      [turn("AssistantTurnFinal", "Confirmado. Referencia REF-9999. Total 45 euros.")],
      [
        turn("AssistantTurnFinal", "¿Serían 45 euros?"),
        turn("UserTurnFinal", "Un momento, déjame mirarlo..."),
      ],
    ];

    for (const events of cases) {
      const outcome = extractSpeakerAttributedOutcome(events, true, baseContext);
      expect(outcome.classification).toBe("uncertain");
      expect(outcome.errandState).toBe("uncertain");
      expect(outcome.price).toBeUndefined();
      expect(outcome.etaOrTime).toBeUndefined();
      expect(outcome.confirmationReference).toBeUndefined();
      expect(outcome.learnedMemory).toBeUndefined();
      expect(outcome.facts.every((fact) => !fact.acceptedByVenue)).toBe(true);
    }
  });

  test("transaction acceptance, pickup corrections and calendar dates are field-specific", () => {
    const booking = extractSpeakerAttributedOutcome(
      [
        turn(
          "UserTurnFinal",
          "Your reservation is confirmed for Saturday at 18:00. We are closed on Sunday",
        ),
      ],
      true,
      {
        ...baseContext,
        goal: "Book dinner",
        mandate: { action: "transaction" },
        review: { verdict: "agreed", evidence: 0, stated: { date: 0, etaOrTime: 0 } },
        reading: {
          appointment: "settled",
          event: { title: "Dinner", start: "2027-01-02T18:00", end: "2027-01-02T19:00" },
        },
      },
    );
    expect(booking.date).toContain("Saturday");
    expect(booking.facts.some((f) => f.field === "decline_reason")).toBe(false);
    expect(
      extract(
        "Payment confirmed at 09:00. Price is 52 euros. Pickup still unknown.",
        undefined,
        undefined,
        "en",
        { stated: { price: 0 } },
      ).etaOrTime,
    ).toBeUndefined();
    expect(
      extract("The price is 52 euros. Pickup confirmed tomorrow from 18:00 to 18:30.")
        .classification,
    ).toBe("confirmed");
    const corrected = extractSpeakerAttributedOutcome(
      [
        turn("UserTurnFinal", "It will be ready at 18:00. Price is 52 euros."),
        turn("UserTurnFinal", "Correction: at 19:00."),
      ],
      true,
      baseContext,
    );
    expect(corrected.etaOrTime).toContain("19:00");
    expect(
      extract(
        "We could have it ready at 18:00 for 20 euros. Do you want us to place the order?",
        "Order a pizza",
        { action: "transaction" },
      ).commitmentEvidence,
    ).toBe(false);
    expect(
      extractSpeakerAttributedOutcome(
        [turn("AssistantTurnFinal", "Price is 20 euros?"), turn("UserTurnFinal", "Yes.")],
        true,
        { ...baseContext, goal: "Order a pizza", mandate: { action: "transaction" } },
      ).classification,
    ).not.toBe("confirmed");
  });
  test("only affirmative requested facts complete a callback; quotes do not place orders", () => {
    for (const text of [
      "It will not be ready at 18:00. The price is 52 euros.",
      "It costs 52 euros. Our mechanic comes in at 11:00. The pickup time is still unknown.",
      "The 40 euros was not the price and it will not be ready at 16:30",
      "Your deposit was 10 euros. Our mechanic arrives at 09:00",
    ]) {
      expect(extract(text, undefined, undefined, "en", { stated: {} }).classification).toBe(
        "pending_callback",
      );
    }
    expect(
      extract(
        "We could do that for 20 euros by 18:00. Do you want us to place the order?",
        "Order a pizza",
        { action: "transaction" },
      ).classification,
    ).not.toBe("confirmed");
    expect(
      extractSpeakerAttributedOutcome(
        [
          turn(
            "UserTurnFinal",
            "Your reservation is confirmed for Saturday at 18:00. We are closed on Sunday",
          ),
        ],
        true,
        {
          ...baseContext,
          goal: "Book dinner",
          mandate: { action: "transaction" },
          review: { verdict: "agreed", evidence: 0 },
        },
      ).classification,
    ).toBe("confirmed");
    for (const text of [
      "Pickup confirmed tomorrow from 18:00 to 18:30",
      "Recogida confirmada mañana de 18:00 a 18:30",
    ]) {
      expect(extract(text).etaOrTime).toContain("18:00");
    }
  });

  test("Rule 1: assistant readback explicitly confirmed by subsequent venue turn IS accepted", () => {
    const events = [
      turn(
        "AssistantTurnFinal",
        "Entonces queda reservado a las 20:30, referencia REF-4711 y total 32,50 €, ¿correcto?",
      ),
      turn("UserTurnFinal", "Sí, exacto, todo correcto."),
    ];
    const outcome = extractSpeakerAttributedOutcome(events, true, {
      ...baseContext,
      mandate: { action: "transaction", requested: ["price", "etaOrTime"] },
      review: { verdict: "agreed", evidence: 1, acceptedReadback: true },
      orderOrDetails: "Free on Tuesday from 17:00",
    });
    expect(outcome.classification).toBe("confirmed");
    expect(outcome.confirmationReference).toBe("REF-4711");
    expect(outcome.price).toBe("32,50 €");
    expect(outcome.etaOrTime).toContain("20:30");
    expect(outcome.facts.every((fact) => fact.acceptedByVenue)).toBe(true);
    expect(outcome.learnedMemory).toContain("+34900111222");
    // What she took along for this one call is no lasting fact about the venue.
    expect(outcome.learnedMemory).not.toContain("17:00");
    expect(outcome.learnedMemoryProvenance?.sourceKind).toBe("external_claim");
  });

  test("Rule 2: later venue corrections supersede earlier quotes (including Spanish decimal prices & date/time)", () => {
    const events = [
      turn("UserTurnFinal", "El presupuesto inicial son 45 euros y estaría el martes a las 10:00."),
      turn("AssistantTurnFinal", "¿Eso incluye el IVA?"),
      turn(
        "UserTurnFinal",
        "Perdona, con IVA incluido son 52,50 euros y mejor el miércoles a las 11:30. Confirmado.",
      ),
    ];
    const outcome = extractSpeakerAttributedOutcome(events, true, {
      ...baseContext,
      scrubbedTurns: events.map((event) => ({ text: (event.payload as { text: string }).text })),
      review: {
        verdict: "answered",
        evidence: 2,
        price: { turn: 2, value: "52,50 euros" },
        stated: { price: 2, date: 2, etaOrTime: 2, terms: 2 },
      },
    });
    expect(outcome.classification).toBe("confirmed");
    expect(outcome.price).toBe("52,50 euros");
    expect(outcome.date?.toLowerCase()).toContain("miércoles");
    expect(outcome.etaOrTime).toContain("11:30");
    expect(outcome.terms?.toLowerCase()).toContain("iva incluido");

    const priceFacts = outcome.facts.filter((f) => f.field === "price");
    expect(priceFacts).toHaveLength(2);
    expect(priceFacts[0]!.value).toBe("45 euros");
    expect(priceFacts[0]!.supersedesPrevious).toBeUndefined();
    expect(priceFacts[1]!.value).toBe("52,50 euros");
    expect(priceFacts[1]!.supersedesPrevious).toBe(true);
    expect(outcome.acceptedTermsSummary).toContain("52,50 euros");
    expect(outcome.acceptedTermsSummary).not.toContain("45 euros");
  });

  test("connected with no usable transcript does not trigger an unanswered retry", () => {
    const result = extractSpeakerAttributedOutcome([], true, baseContext);
    expect(result.classification).toBe("failed");
    expect(result.errandState).toBe("failed");
    expect(result.notes).toContain("connected");
    expect(result.notes).toContain("transcript");
    expect(result.learnedMemory).toBeUndefined();
  });

  test("Rule 3: classifies partial confirmation cleanly", () => {
    const events = [
      turn(
        "UserTurnFinal",
        "Tenemos las pastillas listas hoy a las 18:00 por 52,50 €, pero el filtro no llega hasta la semana que viene.",
      ),
    ];
    const outcome = extractSpeakerAttributedOutcome(events, true, {
      ...baseContext,
      review: { verdict: "partial", evidence: 0, price: { turn: 0, value: "52,50 €" } },
    });
    expect(outcome.classification).toBe("partial");
    expect(outcome.errandState).toBe("partial");
    expect(outcome.price).toBe("52,50 €");
    expect(outcome.etaOrTime).toContain("18:00");
    expect(outcome.followupSection).toBe("Needs review");
    expect(outcome.openQuestion).toContain("Partial confirmation");
    expect(outcome.learnedMemory).toBeUndefined();
  });

  test.each(["voicemail", "menu"] as const)(
    "keeps the end of a long %s announcement",
    (verdict) => {
      const message =
        "Our opening hours have changed. ".repeat(15) + "Please call again after 14:00.";
      const outcome = extractSpeakerAttributedOutcome([turn("UserTurnFinal", message)], true, {
        ...baseContext,
        review: { verdict, evidence: 0 },
      });
      expect(outcome.notes).toContain(message);
    },
  );

  test("Rule 3: classifies declined, unanswered, voicemail, and escalated accurately", () => {
    const declined = extractSpeakerAttributedOutcome(
      [turn("UserTurnFinal", "Lo siento, estamos cerrados hoy y sin disponibilidad.")],
      true,
      { ...baseContext, review: { verdict: "declined", evidence: 0 } },
    );
    expect(declined.classification).toBe("declined");
    expect(declined.errandState).toBe("declined");
    expect(declined.declineReason).toContain("cerrados");
    expect(declined.learnedMemory).toBeUndefined();

    const voicemail = extractSpeakerAttributedOutcome(
      [turn("UserTurnFinal", "Please leave a message after the tone.")],
      true,
      { ...baseContext, review: { verdict: "voicemail", evidence: 0 } },
    );
    expect(voicemail.classification).toBe("unanswered");
    expect(voicemail.isVoicemail).toBe(true);
    expect(voicemail.notes).toContain("The last I heard: “Please leave a message after the tone.”");

    const noConnect = extractSpeakerAttributedOutcome([], false, baseContext);
    expect(noConnect.classification).toBe("unanswered");
    expect(noConnect.isVoicemail).toBe(false);

    const escalated = extractSpeakerAttributedOutcome(
      [turn("UserTurnFinal", "¿Prefieren pastillas orgánicas o metálicas?")],
      true,
      {
        ...baseContext,
        review: { verdict: "changed", evidence: 0 },
        escalated: true,
        lastEscalationQuestion: "Organic or metallic pads?",
      },
    );
    expect(escalated.classification).toBe("escalated");
    expect(escalated.errandState).toBe("awaiting_owner_input");
    expect(escalated.openQuestion).toBe("Organic or metallic pads?");
  });

  test("a call back that moves the appointment and leaves the hour open drops the old one", () => {
    const booking = {
      ...baseContext,
      mandate: { action: "transaction", requested: ["date", "etaOrTime"] },
      review: { verdict: "agreed", commitment: "made", evidence: 0 },
    } as const satisfies PhoneOutcomeExtractionContext;
    const earlier = { date: "Thursday 7 January", etaOrTime: "10:00", price: "45 euros" };
    const moved = extractSpeakerAttributedOutcome(
      [turn("UserTurnFinal", "We had to move you to Friday, at five.")],
      true,
      {
        ...booking,
        isCallback: true,
        previousTerms: earlier,
        reading: { appointment: "unclear", day: "2027-01-08" },
      },
    );
    expect(moved).toMatchObject({
      classification: "partial",
      openQuestion: expect.stringContaining("appointment time"),
    });
    const merged = mergeAcceptedTerms(earlier, moved, "en");
    expect(merged).toMatchObject({ date: "Friday 8 January", price: "45 euros" });
    expect(merged.etaOrTime).toBeUndefined();
  });

  test("mergeAcceptedTerms merges callback updates cleanly over prior tentative facts", () => {
    const initial = extractSpeakerAttributedOutcome(
      [turn("UserTurnFinal", "Recibido el aviso, te llamamos en un par de horas con el precio.")],
      true,
      baseContext,
    );
    const callback = extractSpeakerAttributedOutcome(
      [
        turn(
          "UserTurnFinal",
          "Ya está revisada, el total son 52,50 € y estará lista hoy a las 18:00. Referencia TK-402.",
        ),
      ],
      true,
      {
        ...baseContext,
        review: { verdict: "answered", evidence: 0, price: { turn: 0, value: "52,50 €" } },
        phoneSessionId: "phone-callback-2",
        observedAt: "2026-12-19T12:15:00.000Z",
      },
    );
    const merged = mergeAcceptedTerms(initial.acceptedTerms, callback);
    expect(merged.price).toBe("52,50 €");
    expect(merged.etaOrTime).toContain("18:00");
    expect(merged.confirmationReference).toBe("TK-402");
    expect(merged.summary).toContain("TK-402");
    expect(merged.summary).toContain("52,50 €");
  });

  test("venue negating assistant readback rejects assistant quote and keeps only venue-stated price", () => {
    const events = [
      turn("AssistantTurnFinal", "¿Entonces serían 45 euros y confirmación REF-111?"),
      turn(
        "UserTurnFinal",
        "No, perdón, son 58,50 € con IVA incluido y la referencia es REF-222. Confirmado.",
      ),
    ];
    const outcome = extractSpeakerAttributedOutcome(events, true, {
      ...baseContext,
      review: { verdict: "callback", evidence: 1, price: { turn: 1, value: "58,50 €" } },
    });
    expect(outcome.classification).toBe("pending_callback");
    expect(outcome.openQuestion).toContain("pickup time");
    expect(outcome.price).toBe("58,50 €");
    expect(outcome.confirmationReference).toBe("REF-222");
    expect(outcome.acceptedTermsSummary).not.toContain("45");
    expect(outcome.acceptedTermsSummary).not.toContain("REF-111");
  });

  test("same-turn venue self-correction supersedes earlier value in chronological order", () => {
    const events = [
      turn("UserTurnFinal", "Son 45 euros... perdón, con IVA son 52,50 euros, todo confirmado."),
    ];
    const outcome = extractSpeakerAttributedOutcome(events, true, {
      ...baseContext,
      review: { verdict: "callback", evidence: 0, price: { turn: 0, value: "52,50 euros" } },
    });
    expect(outcome.classification).toBe("pending_callback");
    expect(outcome.openQuestion).toContain("pickup time");
    expect(outcome.price).toBe("52,50 euros");
    const prices = outcome.facts.filter((f) => f.field === "price");
    expect(prices).toHaveLength(2);
    expect(prices[1]!.supersedesPrevious).toBe(true);
  });

  test("earlier venue decline overridden by later venue confirmation of substitute classifies as confirmed", () => {
    const events = [
      turn("UserTurnFinal", "Lo siento, las pastillas metálicas están agotadas."),
      turn("AssistantTurnFinal", "¿Tienen orgánicas? Si sí, póngalas por favor."),
      turn(
        "UserTurnFinal",
        "Sí, ponemos sustitución por pastillas orgánicas, recogida confirmada para hoy a las 18:00 por 49 €.",
      ),
    ];
    const outcome = extractSpeakerAttributedOutcome(events, true, {
      ...baseContext,
      review: { verdict: "answered", evidence: 2, price: { turn: 2, value: "49 €" } },
    });
    expect(outcome.classification).toBe("confirmed");
    expect(outcome.price).toBe("49 €");
    expect(outcome.etaOrTime).toContain("18:00");
  });

  test("S4: extracts grouped thousands prices without misparsing 1.250 € as 250 €", () => {
    const cases: Array<{ text: string; expected: string }> = [
      { text: "El presupuesto final son 1.250 € confirmado.", expected: "1.250 €" },
      { text: "Con IVA incluido son 1.250,50 euros, confirmado.", expected: "1.250,50 euros" },
      { text: "Total confirmed at 1,250.00 EUR.", expected: "1,250.00 EUR" },
      { text: "Confirmed total is €1,200.00.", expected: "€1,200.00" },
    ];
    for (const c of cases) {
      const outcome = extractSpeakerAttributedOutcome([turn("UserTurnFinal", c.text)], true, {
        ...baseContext,
        review: { verdict: "answered", evidence: 0, price: { turn: 0, value: c.expected } },
      });
      expect(outcome.price).toBe(c.expected);
    }

    expect(parseLocalizedEurAmount("1.250")).toBe(1250);
    expect(parseLocalizedEurAmount("1.250,50")).toBe(1250.5);
    expect(parseLocalizedEurAmount("1,250.00")).toBe(1250);
    expect(parseLocalizedEurAmount("1,200")).toBe(1200);
    expect(parseLocalizedEurAmount("52,50")).toBe(52.5);
  });

  test("S5: rejects questions and hold/check replies in venue readback affirmation", () => {
    const nonConfirmingReplies = [
      "Sí, ¿a nombre de quién?",
      "Yes, what name should I put it under?",
      "Vale, déjame comprobar si tenemos hueco.",
      "Sí, un momento que lo miro.",
      "Yes, let me check availability first.",
      "Sure, one moment please.",
      "Claro, espera un segundo que lo consulto.",
    ];

    for (const venueReply of nonConfirmingReplies) {
      const events = [
        turn("AssistantTurnFinal", "¿Podemos reservar mesa a las 20:30 por 45 euros?"),
        turn("UserTurnFinal", venueReply),
      ];
      const outcome = extractSpeakerAttributedOutcome(events, true, baseContext);
      expect(outcome.classification).toBe("uncertain");
      expect(outcome.price).toBeUndefined();
      expect(outcome.etaOrTime).toBeUndefined();
      expect(outcome.facts.every((f) => !f.acceptedByVenue)).toBe(true);
    }

    // Genuine confirmation followed by closing courtesy question STILL confirms!
    const confirmedWithCourtesy = extractSpeakerAttributedOutcome(
      [
        turn("AssistantTurnFinal", "Entonces queda confirmado a las 20:30 por 45 euros."),
        turn("UserTurnFinal", "Sí, confirmado. ¿Algo más?"),
      ],
      true,
      {
        ...baseContext,
        mandate: { action: "transaction" },
        review: { verdict: "agreed", evidence: 1, acceptedReadback: true },
      },
    );
    expect(confirmedWithCourtesy.classification).toBe("confirmed");
    expect(confirmedWithCourtesy.price).toBe("45 euros");
  });

  test("S14 & S15: detects EN/ES carrier voicemail transcripts and normalizes offset callback deadlines to UTC", () => {
    for (const text of [
      "El teléfono móvil al que llama no está disponible, deje su mensaje tras la señal.",
      "You have reached the voicemail box. Please leave a message at the beep.",
    ]) {
      const events = [turn("UserTurnFinal", text)];
      expect(
        extractSpeakerAttributedOutcome(events, true, {
          ...baseContext,
          review: { verdict: "voicemail", evidence: 0 },
        }).isVoicemail,
      ).toBe(true);
      expect(
        extractSpeakerAttributedOutcome(events, true, { ...baseContext, review: undefined })
          .isVoicemail,
      ).toBe(false);
    }
    const outcome = extractSpeakerAttributedOutcome(
      [turn("UserTurnFinal", "Te llamamos en un par de horas cuando lo revisemos.")],
      true,
      {
        ...baseContext,
        review: { verdict: "callback", evidence: 0 },
        callbackDeadlineAt: "2026-12-19T14:30:00+02:00",
      },
    );
    expect(outcome.classification).toBe("pending_callback");
    expect(outcome.callbackExpectedUntil).toBe("2026-12-19T12:30:00.000Z");
  });
});

const priceMandate: NonNullable<PhoneOutcomeExtractionContext["mandate"]> = {
  action: "information",
  requested: ["price"],
  partySize: 2,
};
const noticeMandate: typeof priceMandate = { ...priceMandate, requested: ["price", "notice"] };
const moved = (
  language: "es-ES" | "en",
  lines: string[],
  stated?: { date?: number; etaOrTime?: number },
  context: Partial<PhoneOutcomeExtractionContext> = {},
  verdict: "agreed" | "changed" = "agreed",
) =>
  extractSpeakerAttributedOutcome(
    lines.map((line) => turn("UserTurnFinal", line)),
    true,
    {
      ...baseContext,
      language,
      goal: "Move the delivery of parcel EP-552 to Thursday 7 January",
      mandate: { action: "transaction", requested: ["etaOrTime"] },
      review: {
        verdict,
        evidence: lines.length - 1,
        commitment: verdict === "agreed" ? "made" : "none",
        stated,
      },
      scrubbedTurns: lines.map((text) => ({ text })),
      ...context,
    },
  );

describe("the time that was asked for", () => {
  test.each([
    ["es-ES", "Queda cambiada al jueves 7 de enero, entre las diez y las doce."],
    ["es-ES", "Llega el jueves 7 de enero, de diez a doce."],
    ["es-ES", "Llega el jueves 7 de enero por la mañana."],
    ["en", "It comes on Thursday 7 January, between ten and twelve."],
  ] as const)("is given if the review found it, in %s: %s", (language, said) => {
    const outcome = moved(language, [said, "Vale."], { etaOrTime: 0 });
    expect(outcome).toMatchObject({ classification: "confirmed", missingAnswers: [] });
    expect(outcome.openQuestion).toBeUndefined();
    // Another turn settled it, so this one is quoted as well.
    expect(outcome.notes).toContain(said);
  });

  test("is missing if the review found none, whatever else has an hour", () => {
    const said = "It is Thursday, I cannot tell you the hour. Another parcel is ready at 9:00.";
    const outcome = moved("en", [said], {});
    expect(outcome).toMatchObject({ classification: "partial", missingAnswers: ["pickup time"] });
    expect(outcome.etaOrTime).toBeUndefined();
    expect(outcome.acceptedTerms.etaOrTime).toBeUndefined();
    // A review from before it was asked for the time says nothing of it.
    expect(moved("en", [said]).missingAnswers).toEqual([]);
  });

  const yours = "Yours comes between ten and twelve.";

  test.each([
    ["another parcel's", "The other parcel is ready at 9:00."],
    ["a corrected one", "It is ready at 9:00. Oh, wait."],
  ])("is the one that the review found, not %s", (_which, other) => {
    const outcome = moved("en", [other, yours, "Confirmed."], { etaOrTime: 1 });
    expect(outcome.classification).toBe("confirmed");
    expect(outcome.acceptedTerms.etaOrTime).toBe(`“${yours}”`);
    for (const told of [outcome.notes, outcome.acceptedTermsSummary, outcome.followupEntry]) {
      expect(told).toContain(yours);
      expect(told).not.toContain("9:00");
    }
  });

  test("is told in the venue's words though a pattern took another one from them", () => {
    const said = `The other parcel is ready at 9:00. ${yours}`;
    const outcome = moved("en", [said, "Confirmed."], { etaOrTime: 0 });
    expect(outcome).toMatchObject({ classification: "confirmed" });
    expect(outcome.notes).toContain(said);
  });

  test("comes from the appointment that was read, though only the time was asked for", () => {
    const said = ["At five.", "On Thursday.", "Yes."];
    const event = { title: "Visit", start: "2027-01-07T17:00", end: "2027-01-07T17:30" };
    const settled = moved(
      "en",
      said,
      { etaOrTime: 0 },
      { reading: { appointment: "settled", event } },
    );
    expect(settled.etaOrTime).toBe("17:00");
    const reading = { appointment: "unclear", day: "2027-01-07" } as const;
    expect(moved("en", said, { etaOrTime: 0 }, { reading }).etaOrTime).toBeUndefined();
  });

  test("replaces the one from an earlier call once it is agreed, and not when it is only offered", () => {
    const earlier = { etaOrTime: "ready at 9:00", price: "45 euros" };
    const callback = { isCallback: true, previousTerms: earlier };
    const given = moved("en", [`Actually, no. ${yours}`], { etaOrTime: 0 }, callback);
    const merged = mergeAcceptedTerms(earlier, given, "en");
    expect(merged).toMatchObject({ etaOrTime: `“Actually, no. ${yours}”`, price: "45 euros" });
    expect(merged.summary).not.toContain("9:00");

    // One that is too long to save as a time still ends the earlier one.
    const long = `Actually, no. ${"The van starts in the north of the town. ".repeat(4)}${yours}`;
    const late = moved("en", [long], { etaOrTime: 0 }, callback);
    expect(late.notes).toContain(long);
    expect(late.missingAnswers).toEqual([]);
    expect(mergeAcceptedTerms(earlier, late, "en").etaOrTime).toBeUndefined();

    const said = "We could also bring it between ten and twelve.";
    const offered = moved("en", [said], { etaOrTime: 0 }, callback, "changed");
    expect(offered.notes).toContain(said);
    expect(mergeAcceptedTerms(earlier, offered, "en").etaOrTime).toBe("ready at 9:00");
  });
});

describe("the day that was asked for", () => {
  const mandate: typeof priceMandate = {
    action: "transaction",
    requested: ["date", "etaOrTime"],
  };
  // A delivery is no appointment of the owner's, so the reading of the call finds none.
  const noAppointment = { mandate, reading: { appointment: "none" } } as const;

  test.each([
    ["es-ES", "Queda cambiada al jueves 7 de enero, entre las diez y las doce."],
    ["en", "It comes on Thursday 7 January, between ten and twelve."],
    ["en", "That is done, it comes then, before noon."],
  ] as const)("is given if the review found it, in %s: %s", (language, said) => {
    const stated = { date: 0, etaOrTime: 0 };
    const outcome = moved(language, [said, "Vale."], stated, noAppointment);
    expect(outcome).toMatchObject({ classification: "confirmed", missingAnswers: [] });
    expect(outcome.notes).toContain(said);
    expect(outcome.acceptedTerms.etaOrTime).toContain(said);
  });

  test("is told in the venue's words though the time came later", () => {
    const said = ["It comes on Thursday.", "Between ten and twelve.", "Goodbye."];
    const { notes } = moved("en", said, { date: 0, etaOrTime: 1 }, noAppointment);
    for (const line of said.slice(0, 2)) expect(notes).toContain(line);
  });

  describe("on a later call", () => {
    const apart = { date: "Wednesday 6 January", etaOrTime: "9:00" };
    const inOne = { etaOrTime: "“Wednesday 6 January, between ten and twelve.”" };
    const long = `It comes on Thursday 7 January, ${"as we wrote to you, ".repeat(8)}between ten and twelve.`;
    const later = (
      earlier: typeof inOne,
      lines: string[],
      stated: Parameters<typeof moved>[2],
      verdict?: Parameters<typeof moved>[4],
      scrubbedTurns = lines.map((text) => ({ text })),
    ) => {
      const context = { ...noAppointment, isCallback: true, previousTerms: earlier, scrubbedTurns };
      const outcome = moved("en", lines, stated, context, verdict);
      return { outcome, terms: mergeAcceptedTerms(earlier, outcome, "en") };
    };

    test.each([
      ["apart", apart],
      ["in one sentence", inOne],
    ])("replaces an earlier day and time that were given %s", (_, earlier) => {
      const lines = ["It comes on Thursday 7 January.", "Between ten and twelve.", "Confirmed."];
      const { outcome, terms } = later(earlier, lines, { date: 0, etaOrTime: 1 });
      expect(outcome).toMatchObject({ classification: "confirmed", missingAnswers: [] });
      expect(terms).toMatchObject({ date: `“${lines[0]}”`, etaOrTime: `“${lines[1]}”` });
      expect(terms.summary).toBe(`“${lines[0]}” · “${lines[1]}”`);
    });

    test.each([
      ["It comes on Thursday 7 January, between ten and twelve."],
      ["It comes on Thursday 7 January at 9:00."],
    ])("is kept once with its time: %s", (said) => {
      const { terms } = later(apart, [said, "Confirmed."], { date: 0, etaOrTime: 0 });
      expect(terms).toMatchObject({ etaOrTime: `“${said}”`, summary: `“${said}”` });
      expect(terms.date).toBeUndefined();
    });

    test.each([
      ["apart", apart],
      ["in one sentence", inOne],
    ])("ends the time of the earlier day, given %s, if they name no new one", (_, earlier) => {
      const said = "It comes on Thursday 7 January.";
      const { outcome, terms } = later(earlier, [said, "Confirmed."], { date: 0 });
      expect(outcome).toMatchObject({
        classification: "partial",
        missingAnswers: ["appointment time"],
      });
      expect(terms.summary).toBe(`“${said}”`);
    });

    test.each([
      ["It comes on January 7.", "january 7", undefined],
      ["The invoice is from January 6.", "“It comes on Thursday.”", "It comes on Thursday."],
    ])("replaces them on a call that only asks: %s", (first, date, second) => {
      const lines = [first, ...(second ? [second] : [])];
      const outcome = moved("en", lines, undefined, {
        mandate: { action: "information", requested: ["date", "etaOrTime"] },
        reading: { appointment: "none" },
        isCallback: true,
        previousTerms: inOne,
        review: {
          verdict: "answered",
          commitment: "none",
          evidence: lines.length - 1,
          stated: { date: lines.length - 1 },
        },
      });
      expect(outcome.missingAnswers).toEqual(["appointment time"]);
      const terms = mergeAcceptedTerms(inOne, outcome, "en");
      expect(terms).toMatchObject({ date, summary: date });
      expect(terms.etaOrTime).toBeUndefined();
    });

    test("stands in the follow-up, also if it is quoted", () => {
      const lines = ["It comes on Thursday 7 January.", "Between ten and twelve.", "Confirmed."];
      const { outcome } = later(inOne, lines, { date: 0, etaOrTime: 1 });
      for (const line of lines.slice(0, 2)) expect(outcome.followupEntry).toContain(line);
    });

    test("ends the earlier ones also if it is too long to be saved", () => {
      const { outcome, terms } = later(inOne, [long, "Confirmed."], { date: 0, etaOrTime: 0 });
      expect(outcome.classification).toBe("confirmed");
      expect(outcome.notes).toContain(long);
      expect(terms.summary).toBeUndefined();
    });

    test("is saved as it was scrubbed", () => {
      const lines = ["Thursday 7 January, the gate code is 4711.", "Between ten and twelve."];
      const scrubbed = [{ text: "Thursday 7 January, the gate code is [removed]." }, { text: "" }];
      const { terms } = later(apart, lines, { date: 0, etaOrTime: 1 }, "agreed", scrubbed);
      expect(terms.date).toBe(`“${scrubbed[0]!.text}”`);
      expect(JSON.stringify(terms)).not.toContain("4711");
    });

    test.each([
      ["apart", apart],
      ["in one sentence", inOne],
    ])("leaves the earlier ones, given %s, if it was only offered", (_, earlier) => {
      const said = ["We could do Thursday 7 January, between ten and twelve."];
      const { terms } = later(earlier, said, { date: 0, etaOrTime: 0 }, "changed");
      expect(terms).toMatchObject(earlier);
      expect(terms.summary).not.toContain("Thursday");
    });
  });

  test("is missing if the review found none, whatever else has a day", () => {
    const said = "It is no longer Wednesday 6 January. We will write to you with the new day.";
    expect(moved("en", [said], {}, noAppointment)).toMatchObject({
      classification: "partial",
      missingAnswers: ["appointment date", "appointment time"],
    });
  });

  test("comes from the appointment if there is one", () => {
    const said = ["The seventh is free.", "At five, then.", "Booked."];
    const event = { title: "Visit", start: "2027-01-07T17:00", end: "2027-01-07T17:30" };
    const reading = { appointment: "settled", event } as const;
    const booked = moved("en", said, { date: 0, etaOrTime: 1 }, { mandate, reading });
    expect(booked).toMatchObject({ classification: "confirmed", etaOrTime: "17:00" });
    expect(booked.date).toContain("7 January");
    expect(booked.acceptedTermsSummary).not.toContain(said[0]!);
    expect(booked.notes).toContain(said.join(" "));
  });

  test("stays open while an appointment is unclear", () => {
    const unclear = { mandate, reading: { appointment: "unclear" } } as const;
    const said = "Thursday 7 January, perhaps at five.";
    expect(moved("en", [said], { date: 0, etaOrTime: 0 }, unclear)).toMatchObject({
      classification: "partial",
      missingAnswers: ["appointment date", "appointment time"],
    });
  });
});

describe("restaurant price enquiries", () => {
  const goal =
    "Pregunta cuánto nos costaría una paella de marisco para dos y si hay que encargarla con antelación.";
  const quote = (
    line: string,
    conditions?: NonNullable<PhoneOutcomeExtractionContext["review"]>["conditions"],
  ) =>
    extractSpeakerAttributedOutcome([turn("UserTurnFinal", line)], true, {
      ...spanishOwner,
      goal,
      mandate: noticeMandate,
      review: {
        verdict: "answered",
        evidence: 0,
        price: quoteCandidates([{ text: line, speaker: "venue" }])[0],
        conditions,
      },
    });
  test("accepts a volunteered answer without an assistant readback", () => {
    const result = quote(
      "La de marisco sale a veintidós euros por persona, y es mínimo para dos: serían cuarenta y cuatro euros. Y sí, necesitamos una hora de aviso, ¿vale",
      {
        minimum: { turn: 0, value: "mínimo para dos" },
        notice: { turn: 0, value: "una hora de aviso" },
      },
    );
    expect(result.notes).toContain(
      "22 euros por persona, 44 € para 2, mínimo dos, una hora de aviso.",
    );
  });
  test("keeps the unit, group total and both conditions without ordering", () => {
    const result = quote(
      "Son 22 euros por persona, y el mínimo son dos personas. Y sí, hay que encargarla con una horita de antelación. ¿Te la dejo encargada entonces?",
      {
        minimum: { turn: 0, value: "mínimo son dos personas" },
        notice: { turn: 0, value: "con una horita de antelación" },
      },
    );
    expect(result.classification).toBe("confirmed");
    expect(quote("Sí ,veintidós euros por persona, y mínimo dos personas").price).toBe(
      "22 euros por persona",
    );
    expect(result.notes).toBe(
      "22 euros por persona, 44 € para 2, mínimo dos personas, hay que avisar con una horita de antelación.",
    );
    expect(result.acceptedTerms.summary).not.toContain("total 22");
    expect(result.commitmentEvidence).toBe(false);
  });
  test("corrects a different dish's price and reconciles the final spoken total", () => {
    const lines = [
      "Son veintidós euros por persona.",
      "Perdona, que estaba mirando la valenciana. La de marisco son veinticuatro con cincuenta por persona.",
      "Eso es, cuarenta y nueve euros en total. Y sí, hay que avisar con dos horas de antelación.",
    ];
    const result = extractSpeakerAttributedOutcome(
      lines.map((text) => turn("UserTurnFinal", text)),
      true,
      {
        ...spanishOwner,
        goal,
        mandate: noticeMandate,
        review: {
          verdict: "answered",
          evidence: 1,
          price: { turn: 1, value: "24,50 euros por persona" },
          conditions: { notice: { turn: 2, value: "con dos horas de antelación" } },
        },
      },
    );
    expect(result.price).toBe("24,50 euros por persona");
    expect(result.notes).toBe(
      "24,50 euros por persona, 49 € para 2, hay que avisar con dos horas de antelación.",
    );
    expect(result.acceptedTerms.summary).not.toContain("22");
  });
  test("won't multiply below a minimum, invent a unit or promote the assistant's guess", () => {
    expect(
      quote("Son 23 euros por persona, mínimo cuatro personas.", {
        minimum: { turn: 0, value: "mínimo cuatro personas" },
      }).notes,
    ).not.toContain("46");
    expect(quote("Sale a veintidós.").price).toBeUndefined();
    expect(quote("Sale a 22 euros.").notes).not.toContain("44");
    expect(quote("Son ciento cuarenta y cuatro euros en total.").price).toBeUndefined();
    expect(
      extractSpeakerAttributedOutcome(
        [
          turn("AssistantTurnFinal", "¿Son 22 euros por persona?"),
          turn("UserTurnFinal", "Un momento."),
        ],
        true,
        { ...spanishOwner, goal, mandate: noticeMandate },
      ).price,
    ).toBeUndefined();
  });
  test("distinguishes no notice from a missing answer", () => {
    expect(quote("Son 22 euros por persona.").classification).toBe("partial");
    expect(
      extract(
        "Son veinticuatro euros con cincuenta por persona. No hace falta encargarla.",
        goal,
        noticeMandate,
        "es-ES",
        { conditions: { notice: { turn: 0, value: "No hace falta encargarla." } } },
      ).notes,
    ).toContain("No hace falta encargarla");
    expect(quote("Son veinticuatro euros con cincuenta por persona.").notes).toContain(
      "no pude confirmar",
    );
  });
});
describe("price corrections", () => {
  const goal = "Pregunta cuánto cuesta una paella para dos.";
  const read = (...events: EventEnvelope[]) =>
    extractSpeakerAttributedOutcome(events, true, {
      ...spanishOwner,
      goal,
      mandate: priceMandate,
      review: {
        verdict: "answered",
        evidence: 0,
        price: quoteCandidates([
          { speaker: "venue", text: String((events[0]!.payload as { text: string }).text) },
        ])[0],
      },
    });
  test("withdrawn figures cannot survive a correction", () => {
    const first = turn("UserTurnFinal", "Son veintidós euros por persona.");
    expect(
      extractSpeakerAttributedOutcome(
        [
          first,
          turn(
            "UserTurnFinal",
            "No son veintidós euros, son veinticuatro con cincuenta por persona.",
          ),
        ],
        true,
        {
          ...spanishOwner,
          goal,
          mandate: priceMandate,
          review: {
            verdict: "answered",
            evidence: 1,
            price: { turn: 1, value: "24,50 euros por persona" },
          },
        },
      ).notes,
    ).toContain("49 €");
    const withdrawn = extractSpeakerAttributedOutcome(
      [first, turn("UserTurnFinal", "No son veintidós euros, me he equivocado.")],
      true,
      {
        ...spanishOwner,
        goal,
        mandate: priceMandate,
        review: { verdict: "open", evidence: 1, price: null },
      },
    );
    expect(withdrawn.price).toBeUndefined();
    expect(withdrawn.classification).not.toBe("confirmed");
  });
  test("a polite goodbye cannot replace the restaurant quote with a mistaken readback", () => {
    expect(
      read(
        turn("UserTurnFinal", "Son veinticuatro con cincuenta por persona."),
        turn("AssistantTurnFinal", "Serían cuarenta y cuatro euros para dos."),
        turn("UserTurnFinal", "Vale, gracias. Hasta luego."),
      ).notes,
    ).toContain("49 €");
  });
  test("asking about preorders does not authorize an order", () => {
    const request =
      "Pregunta cuánto cuesta una paella para dos y si hay que encargar con antelación.";

    expect(
      extractSpeakerAttributedOutcome(
        [
          turn(
            "UserTurnFinal",
            "Son 22 euros por persona. Hay que avisar con una hora de antelación.",
          ),
        ],
        true,
        {
          ...spanishOwner,
          goal: request,
          mandate: noticeMandate,
          review: {
            verdict: "answered",
            evidence: 0,
            price: { turn: 0, value: "22 euros por persona" },
            conditions: { notice: { turn: 0, value: "con una hora de antelación" } },
          },
        },
      ).classification,
    ).toBe("confirmed");
  });
  test("separates minimum and notice from unrelated negatives", () => {
    const result = extractSpeakerAttributedOutcome(
      [
        turn("UserTurnFinal", "Son 22 euros por persona."),
        turn("UserTurnFinal", "El mínimo son cuatro personas y no hace falta encargarla."),
      ],
      true,
      {
        ...spanishOwner,
        goal,
        mandate: priceMandate,
        review: {
          verdict: "answered",
          evidence: 0,
          price: { turn: 0, value: "22 euros por persona" },
          conditions: {
            minimum: { turn: 1, value: "mínimo son cuatro personas" },
            notice: { turn: 1, value: "El mínimo son cuatro personas y no hace falta encargarla." },
          },
        },
      },
    );
    expect(result.notes).toContain("mínimo cuatro personas");
    expect(result.notes).not.toContain("44 €");
    expect(result.notes).toContain("no hace falta encargarla");
    expect(
      extract(
        "Son 22 euros por persona. No aceptamos reservas, pero hay que avisar con dos horas de antelación.",
        goal,
        noticeMandate,
        "es-ES",
        { conditions: { notice: { turn: 0, value: "con dos horas de antelación" } } },
      ).notes,
    ).toContain("dos horas");
    const denied = extractSpeakerAttributedOutcome(
      [
        turn("UserTurnFinal", "Son 22 euros por persona."),
        turn("UserTurnFinal", "No hay un mínimo de cuatro personas."),
      ],
      true,
      {
        ...spanishOwner,
        goal,
        mandate: priceMandate,
        review: { verdict: "answered", evidence: 0, conditions: { minimum: null } },
      },
    );
    expect(denied.notes).toContain("No hay un mínimo de cuatro personas.");
    expect(denied.acceptedTerms.minimum).toBeUndefined();
    expect(denied.acceptedTermsSummary).toBeUndefined();
  });
  test("a courtesy sí cannot confirm a contradictory readback", () => {
    expect(
      read(
        turn("UserTurnFinal", "Son 24,50 euros por persona."),
        turn("AssistantTurnFinal", "Entonces son 44 euros para dos."),
        turn("UserTurnFinal", "Sí, gracias. Hasta luego."),
      ).notes,
    ).toContain("49 €");
  });
  test("retains prices across unrelated corrections", () => {
    expect(
      read(
        turn("UserTurnFinal", "Son 22 euros por persona."),
        turn("UserTurnFinal", "No son dos horas, son tres."),
      ).notes,
    ).toContain("44 €");
  });
  test("understands English notice and no-notice answers", () => {
    const request = "How much for two, and do they need advance notice?";
    expect(
      extract("It is €22 per person. We need two hours' notice.", request, noticeMandate, "en", {
        conditions: { notice: { turn: 0, value: "two hours' notice" } },
      }),
    ).toMatchObject({
      classification: "confirmed",
      notes: "€22 per person, €44 for 2, two hours' notice.",
    });
    expect(
      extract("It is €22 per person. No advance notice needed.", request, noticeMandate, "en", {
        conditions: { notice: { turn: 0, value: "No advance notice needed." } },
      }).classification,
    ).toBe("confirmed");
  });
});

test("the shop can volunteer a spoken pickup window even while explaining early closure", () => {
  const goal = "Averigua la hora de recogida de la bici hoy.";
  const pickup = (text: string, given = false) =>
    extractSpeakerAttributedOutcome([turn("UserTurnFinal", text)], true, {
      ...spanishOwner,
      goal,
      review: { verdict: "answered", evidence: 0, stated: given ? { etaOrTime: 0 } : {} },
      mandate: { action: "information", requested: ["etaOrTime"] },
    });
  const result = pickup(
    "Esa está lista ya, puedes pasar a partir de las cuatro .Eso sí, hoy cerramos antes, eh, a las seis, así que tendría que ser entre las cuatro y las seis",
    true,
  );
  expect(result.classification).toBe("confirmed");
  expect(result.etaOrTime).toBe("entre las cuatro y las seis");
  for (const text of [
    "Abrimos entre las cuatro y las seis.",
    "No puedes pasar entre las cuatro y las seis.",
    "¿Puedes pasar entre las cuatro y las seis?",
    "Puedes pasar a preguntar, el mecánico estará entre las cuatro y las seis.",
  ]) {
    expect(pickup(text).etaOrTime).toBeUndefined();
  }
});

test("transcription spacing on the reviewed minimum preserves the total for two", () => {
  const text = "La de marisco son veinticuatro con cincuenta por persona, mínimo dos .";
  const result = extractSpeakerAttributedOutcome(
    [turn("UserTurnFinal", text), turn("UserTurnFinal", "Con dos horas de antelación.")],
    true,
    {
      ...spanishOwner,
      goal: "Marisco para dos",
      mandate: noticeMandate,
      review: {
        verdict: "answered",
        evidence: 0,
        priceBasis: "each",
        price: { turn: 0, value: "24,50 euros por persona" },
        conditions: {
          minimum: { turn: 0, value: "mínimo dos ." },
          notice: { turn: 1, value: "Con dos horas de antelación" },
        },
      },
    },
  );
  expect(result.notes).toContain("49 € para 2, mínimo dos,");
});

test("a decimal correction keeps the established currency without requiring a spoken recap", () => {
  const request = {
    ...spanishOwner,
    mandate: noticeMandate,
    review: {
      verdict: "answered" as const,
      evidence: 2,
      price: { turn: 2, value: "24,50 euros por persona" },
      conditions: {
        minimum: { turn: 2, value: "mínimo para dos" },
        notice: { turn: 2, value: "con dos horas de antelación" },
      },
    },
    goal: "Pregunta cuánto cuesta una paella para dos y con cuánta antelación hay que avisar.",
  };
  const result = extractSpeakerAttributedOutcome(
    [
      turn("UserTurnFinal", "Mira, son 22 euros por persona"),
      turn("AssistantTurnFinal", "Vale. ¿Y habría que encargarla antes?"),
      turn(
        "UserTurnFinal",
        "Perdona, que estaba mirando la valenciana; la de marisco son 24,50 por persona, mínimo para dos, y hay que avisar con dos horas de antelación",
      ),
      turn("AssistantTurnFinal", "Genial, muchas gracias. Que tengas buen día."),
    ],
    true,
    request,
  );
  expect(result.notes).toBe(
    "24,50 euros por persona, 49 € para 2, mínimo dos, hay que avisar con dos horas de antelación.",
  );
  expect(result.acceptedTerms.summary).not.toContain("22");
  expect(extract("Son 24,50 por persona.", request.goal).price).toBeUndefined();
});

test("pickup window survives sentence boundaries and includes the minutes", () => {
  const request = "Averigua la hora de recogida de la bici hoy.";
  expect(extract("Puedes pasar entre las cuatro y las seis y media.", request).etaOrTime).toBe(
    "entre las cuatro y las seis y media",
  );
  expect(
    extract(
      "Puedes pasar a partir de las cuatro. Eso sí, hoy cerramos antes, a las seis, así que tendría que ser entre las cuatro y las seis.",
      request,
    ).etaOrTime,
  ).toBe("entre las cuatro y las seis");
});
test("a minimum blocks an impossible quote and cannot be skipped when requested", () => {
  const request = "Pregunta cuánto cuesta una paella para dos y el mínimo.";
  const tooFew = extract(
    "Son 22 euros por persona, mínimo cuatro , y hace falta avisar antes.",
    request,
    { ...priceMandate, requested: ["price", "minimum"] },
    "es-ES",
    { conditions: { minimum: { turn: 0, value: "mínimo cuatro" } } },
  );
  expect(tooFew.notes).toContain("mínimo cuatro");
  expect(tooFew.notes).not.toContain("44 €");
  expect(
    extract("Son 22 euros por persona.", request, {
      ...priceMandate,
      requested: ["price", "minimum"],
    }).classification,
  ).toBe("pending_callback");
});

test("pickup replies can be short, numeric or introduced by a noun", () => {
  const goal = "Averigua la hora de recogida de la bici hoy.";
  for (const window of [
    "entre las cuatro y las seis",
    "entre las 4 y las 6",
    "entre las 16:30 y las 18:15",
  ]) {
    for (const prefix of ["", "La recogida es "]) {
      expect(extract(prefix + window + ".", goal).etaOrTime).toBe(window);
    }
  }
  expect(extract("Entre las 4 y las 6:90.", goal).etaOrTime).toBeUndefined();
  for (const text of [
    "Entre las 4 y las 6 estamos cerrados.",
    "Entre las 4 y las 6 te llamamos.",
  ]) {
    expect(extract(text, goal, undefined, "es-ES", { stated: {} }).etaOrTime).toBeUndefined();
  }
});

test("currency from the requested dish cannot price a different dish", () => {
  const goal = "Pregunta cuánto cuesta una paella de marisco para dos.";
  const price = (reply: string, corrected = false) =>
    extractSpeakerAttributedOutcome(
      [
        turn("UserTurnFinal", "La de marisco son 22 euros por persona."),
        turn("UserTurnFinal", reply),
      ],
      true,
      {
        ...spanishOwner,
        goal,
        mandate: priceMandate,
        review: {
          verdict: "answered",
          evidence: corrected ? 1 : 0,
          price: corrected
            ? { turn: 1, value: "24,50 euros por persona" }
            : { turn: 0, value: "22 euros por persona" },
        },
      },
    ).price;
  for (const reply of [
    "La valenciana son 16,50 por persona.",
    "El menú cuesta 16,50 por persona.",
    "La de pollo son 16,50 por persona.",
    "16,50 por persona para la de pollo.",
  ]) {
    expect(price(reply)).toBe("22 euros por persona");
  }
  expect(price("Perdona, la de marisco son 24,50 por persona.", true)).toBe(
    "24,50 euros por persona",
  );
});

test("review grounds bookings and changed terms in the actual venue turn", () => {
  const events = [
    turn("AssistantTurnFinal", "Mesa para dos mañana a las ocho."),
    turn("UserTurnFinal", "Queda en firme para mañana a las ocho."),
  ];
  const ctx = {
    ...spanishOwner,
    mandate: { action: "transaction" as const },
    goal: "Reserva una mesa para dos mañana a las ocho.",
  };
  const booked = extractSpeakerAttributedOutcome(events, true, {
    ...ctx,
    review: { verdict: "agreed", evidence: 1 },
  });
  expect(booked.classification).toBe("confirmed");
  expect(booked.notes).toContain("Queda en firme");
  for (const evidence of [0, 5]) {
    const invalid = extractSpeakerAttributedOutcome(events, true, {
      ...ctx,
      review: { verdict: "agreed", evidence },
    });
    expect(invalid.classification).toBe("uncertain");
    expect(invalid.commitmentEvidence).toBe(true);
  }
  const changed = extractSpeakerAttributedOutcome(
    [events[0]!, turn("UserTurnFinal", "Solo a las nueve con veinte euros de señal.")],
    true,
    { ...ctx, review: { verdict: "changed", evidence: 1 } },
  );
  expect(changed.classification).toBe("escalated");
  expect(changed.commitmentEvidence).toBe(false);
  expect(changed.notes).toContain("veinte euros de señal");
  expect(changed.followupNeeded).toBe(true);
});

test("only grounded model decisions classify a callback, decline and voicemail", () => {
  for (const [line, classification] of [
    ["Lo reviso y te llamamos en un par de horas.", "pending_callback"],
    ["Lo siento, estamos cerrados hoy y sin disponibilidad.", "declined"],
    ["Please leave a message after the tone.", "unanswered"],
  ] as const) {
    const result = extractSpeakerAttributedOutcome([turn("UserTurnFinal", line)], true, {
      ...spanishOwner,
      review: {
        verdict:
          classification === "pending_callback"
            ? "callback"
            : classification === "unanswered"
              ? "voicemail"
              : "declined",
        evidence: 0,
      },
    });
    expect(
      extractSpeakerAttributedOutcome([turn("UserTurnFinal", line)], true, {
        ...spanishOwner,
        review: null,
      }).classification,
    ).toBe("uncertain");
    expect(result.classification).toBe(classification);
    expect(result.commitmentEvidence).toBe(false);
    expect(result.notes).not.toContain("cannot be ruled out");
  }
});

test.each(["voicemail", "menu", "unheard"] as const)(
  "a booking on a call that is read as %s stays in view and is not made again",
  (verdict) => {
    const read = (commitment: "made" | "possible" | "none") =>
      extractSpeakerAttributedOutcome(
        [turn("UserTurnFinal", "Your table for two at eight is booked. Goodbye.")],
        true,
        {
          ...baseContext,
          mandate: { action: "transaction" },
          goal: "Book a table for two",
          review: { verdict, commitment, evidence: 0 },
        },
      );
    for (const commitment of ["made", "possible"] as const) {
      const booked = read(commitment);
      expect(booked).toMatchObject({
        classification: "uncertain",
        commitmentEvidence: true,
        standing: commitment,
      });
      expect(booked.notes).toContain("is booked");
    }
    expect(read("none")).toMatchObject({ commitmentEvidence: false });
    expect(read("none").classification).not.toBe("uncertain");
  },
);

test("answers do not book, and agreement cannot supply a missing requested price", () => {
  const result = extractSpeakerAttributedOutcome(
    [turn("UserTurnFinal", "Hay sitio, pero las reservas se hacen por la web.")],
    true,
    {
      ...baseContext,
      mandate: { action: "transaction" },
      goal: "Book a table for two",
      review: { verdict: "answered", evidence: 0 },
    },
  );
  expect(result.classification).not.toBe("confirmed");
  const order = extractSpeakerAttributedOutcome(
    [turn("UserTurnFinal", "Encargada, el precio te lo tiene que decir cocina.")],
    true,
    {
      ...baseContext,
      mandate: { action: "transaction", requested: ["price"] },
      goal: "Encarga una paella y dime el precio",
      review: { verdict: "agreed", evidence: 0 },
    },
  );
  expect(order.classification).toBe("partial");
  expect(order.openQuestion).toContain("price");
  expect(order.commitmentEvidence).toBe(true);
  const two = extractSpeakerAttributedOutcome(
    [turn("UserTurnFinal", "Abrimos los domingos."), turn("UserTurnFinal", "Se admiten perros.")],
    true,
    {
      ...baseContext,
      mandate: { action: "information" },
      goal: "Consulta si abren el domingo y admiten perros",
      review: { verdict: "answered", evidence: 1, supportingTurns: [0] },
    },
  );
  expect(two.notes).toContain("Abrimos los domingos");
  expect(two.notes).toContain("Se admiten perros");
});

test("the semantic answer survives negated instructions and unrelated negatives", () => {
  for (const goal of [
    "Averigua si hay mesa para dos mañana a las ocho.",
    "Averigua si hay mesa para dos mañana a las ocho. No hagas una reserva.",
    "¿Cabríamos mañana sobre las ocho? Déjalo en consulta.",
  ]) {
    const result = extractSpeakerAttributedOutcome(
      [
        turn(
          "UserTurnFinal",
          "Sí, hay mesa para dos mañana a las ocho. No te llamamos, pasa directamente.",
        ),
      ],
      true,
      {
        ...spanishOwner,
        goal,
        mandate: { action: "information" },
        review: { verdict: "answered", evidence: 0 },
      },
    );
    expect(result.classification).toBe("confirmed");
    expect(result.commitmentEvidence).toBe(false);
    expect(result.callbackExpectedUntil).toBeUndefined();
  }
  for (const goal of [
    "Averigua cuánto cuesta la paella para dos.",
    "Averigua cuánto vale la paella para dos.",
    "¿En cuánto se nos queda la de marisco si vamos los dos?",
  ]) {
    const result = extractSpeakerAttributedOutcome(
      [turn("UserTurnFinal", "Sale a veintidós euros por persona, mínimo dos.")],
      true,
      {
        ...spanishOwner,
        goal,
        mandate: priceMandate,
        review: {
          verdict: "answered",
          evidence: 0,
          price: { turn: 0, value: "22 euros por persona" },
          conditions: { minimum: { turn: 0, value: "mínimo dos" } },
        },
      },
    );
    expect(result.acceptedTermsSummary).toBe("22 euros por persona · mínimo dos");
    expect(result.notes).toContain("44 €");
  }
});
test.each([16, 22, 18])(
  "different offers in a single turn keep separate terms at %i euros",
  (other) => {
    const text =
      "La de marisco son 22 euros por persona, mínimo dos, con una hora de antelación. La valenciana sale a 16 euros por persona, mínimo cuatro, con tres horas de antelación."
        .replace("16", String(other))
        .replace(". La valenciana", other === 18 ? " y la valenciana" : ". La valenciana");
    const offers = quoteCandidates([{ speaker: "venue", text }]);
    expect(offers).toHaveLength(2);
    const context: PhoneOutcomeExtractionContext = {
      ...spanishOwner,
      goal: "¿A cómo sale la de marisco para dos?",
      mandate: { ...priceMandate, requested: ["price", "minimum", "notice"] },
    };
    const events = [turn("UserTurnFinal", text)];
    const result = extractSpeakerAttributedOutcome(events, true, {
      ...context,
      review: {
        verdict: "answered",
        evidence: 0,
        price: offers[0],
        conditions: {
          minimum: { turn: 0, value: "mínimo dos" },
          notice: { turn: 0, value: "con una hora de antelación" },
        },
      },
    });
    expect(result.classification).toBe("confirmed");
    expect(result.notes).toContain("44 €");
    expect(result.notes).toContain("una hora");
    expect(result.notes).not.toContain("cuatro");
    expect(
      extractSpeakerAttributedOutcome(events, true, {
        ...context,
        review: { verdict: "answered", evidence: 0 },
      }).classification,
    ).not.toBe("confirmed");
  },
);
test("a callback resolves only the missing terms of the same offer", () => {
  const context: PhoneOutcomeExtractionContext = {
    ...spanishOwner,
    goal: "Marisco para dos",
    mandate: { ...priceMandate, requested: ["price", "minimum", "notice"] },
  };
  const first = extractSpeakerAttributedOutcome(
    [
      turn(
        "UserTurnFinal",
        "Son 22 euros por persona, mínimo dos. Te llamamos para confirmar con cuánta antelación.",
      ),
    ],
    true,
    {
      ...context,
      review: {
        verdict: "callback",
        evidence: 0,
        price: { turn: 0, value: "22 euros por persona" },
        conditions: { minimum: { turn: 0, value: "mínimo dos" } },
      },
    },
  );
  expect(first.missingAnswers).toEqual(["advance notice"]);
  const finish = (text: string, notice?: string) =>
    extractSpeakerAttributedOutcome([turn("UserTurnFinal", text)], true, {
      ...context,
      isCallback: true,
      previousTerms: first.acceptedTerms,
      review: {
        verdict: "answered",
        evidence: 0,
        price: quoteCandidates([{ speaker: "venue", text }])[0],
        conditions: { notice: notice ? { turn: 0, value: notice } : null },
      },
    });
  const next = finish(
    "Acabo de hablar con cocina. Con una hora de antelación es suficiente.",
    "Con una hora de antelación",
  );
  expect(next.classification).toBe("confirmed");
  expect(mergeAcceptedTerms(first.acceptedTerms, next)).toMatchObject({
    price: "22 euros por persona",
    minimum: "mínimo dos",
    notice: "Con una hora de antelación",
  });
  expect(finish("El nuevo precio son 25 euros por persona.").missingAnswers).toContain("minimum");
});

describe.each([
  { ownerLocale: "it-IT", other: "en", summary: "rif. TK-402 · total 45 €", each: "a persona" },
  { ownerLocale: "en", other: "es-ES", summary: "ref TK-402 · total 45 €", each: "per person" },
  { ownerLocale: "es-ES", other: "en", summary: "ref. TK-402 · total 45 €", each: "por persona" },
] as const)(
  "terms for an owner who reads $ownerLocale",
  ({ ownerLocale, other, summary, each }) => {
    const part = { en: "part 98-A", "es-ES": "pieza 98-A", "it-IT": "pezzo 98-A" }[ownerLocale];
    const quote = (
      text: string,
      value: string,
      context: Omit<Partial<PhoneOutcomeExtractionContext>, "review"> = {},
      priceBasis?: "each",
    ) =>
      extractSpeakerAttributedOutcome([turn("UserTurnFinal", text)], true, {
        ...baseContext,
        ownerLocale,
        ...context,
        review: { verdict: "answered", evidence: 0, price: { turn: 0, value }, priceBasis },
      });

    test.each(["en", "es-ES"] as const)("name their parts in it, on a call in %s", (language) => {
      const { acceptedTerms } = quote("Son 45 €. Referencia TK-402. SKU 98-A.", "45 €", {
        language,
      });
      expect(acceptedTerms.summary).toBe(`${summary} · ${part}`);
      const again = quote("Son 45 €.", "45 €");
      const merged = mergeAcceptedTerms(acceptedTerms, again, language, ownerLocale);
      expect(merged.summary).toBe(`${summary} · ${part}`);
    });

    test("say in it that a price is for each guest, and keep what was agreed with it", () => {
      const forGuests = { mandate: priceMandate, language: other };
      const each45 = (locale: typeof ownerLocale) =>
        quote("Son 45 €.", "45 €", { ...forGuests, ownerLocale: locale }, "each");
      expect(each45(ownerLocale).acceptedTerms.price).toBe(`45 € ${each}`);
      expect(each45(ownerLocale).acceptedTerms.summary).not.toContain("total");
      // The owner read another language when the first of these was saved.
      const earlier = { ...each45(other).acceptedTerms, minimum: "mínimo dos" };
      expect(earlier.price).not.toBe(`45 € ${each}`);
      expect(mergeAcceptedTerms(earlier, each45(ownerLocale), other, ownerLocale)).toMatchObject({
        price: `45 € ${each}`,
        minimum: "mínimo dos",
      });
      // The same price in the other wording is no new quote, so its minimum still holds.
      const again = { ...forGuests, previousTerms: earlier };
      const { acceptedTerms } = quote("Son 45 €.", "45 €", again, "each");
      expect(acceptedTerms).toMatchObject({ price: `45 € ${each}`, minimum: "mínimo dos" });
      expect(quote("Son 50 €.", "50 €", again, "each").acceptedTerms.minimum).toBeUndefined();
      // A later call that does not repeat the price keeps it. Only a unit that nobody on the call can
      // have said is put into the owner's language.
      const silent = extractSpeakerAttributedOutcome([turn("UserTurnFinal", "Muy bien.")], true, {
        ...baseContext,
        ownerLocale,
      });
      const kept = mergeAcceptedTerms(earlier, silent, ownerLocale, ownerLocale);
      expect(kept.price).toBe(`45 € ${each}`);
      expect(kept.summary).toContain(`45 € ${each}`);
      expect(mergeAcceptedTerms(earlier, silent, other, ownerLocale).price).toBe(earlier.price);
      const dearer = quote("Son 50 €.", "50 €", forGuests, "each");
      expect(mergeAcceptedTerms(earlier, dearer, other, ownerLocale).minimum).toBeUndefined();
    });
  },
);

describe.each([
  {
    ownerLocale: "en",
    open: "Taller Norte · Check bike brake replacement quote and ready time · awaiting venue callback · still needed: price and pickup time",
    declined:
      "Taller Norte: Venue declined — goal: Check bike brake replacement quote and ready time",
    unconfirmed:
      "Taller Norte: Call could not be confirmed — goal: Check bike brake replacement quote and ready time",
    unanswered:
      "Taller Norte: Nobody picked up — goal: Check bike brake replacement quote and ready time",
    partial:
      "Taller Norte: Partially confirmed (total 45 €) — goal: Check bike brake replacement quote and ready time",
    confirmed:
      "Taller Norte · Check bike brake replacement quote and ready time · ref TK-402 · ETA/time: a las 18:00 · price: 45 €",
  },
  {
    ownerLocale: "es-ES",
    open: "Taller Norte · Check bike brake replacement quote and ready time · a la espera de que el local llame · falta saber el precio y la hora de recogida",
    declined:
      "Taller Norte: El local dijo que no — objetivo: Check bike brake replacement quote and ready time",
    unconfirmed:
      "Taller Norte: No se pudo confirmar el resultado de la llamada — objetivo: Check bike brake replacement quote and ready time",
    unanswered:
      "Taller Norte: Nadie contestó — objetivo: Check bike brake replacement quote and ready time",
    partial:
      "Taller Norte: Confirmado en parte (total 45 €) — objetivo: Check bike brake replacement quote and ready time",
    confirmed:
      "Taller Norte · Check bike brake replacement quote and ready time · ref. TK-402 · hora: a las 18:00 · precio: 45 €",
  },
] as const)(
  "the entry in Now.md of an owner who reads $ownerLocale",
  ({ ownerLocale, ...told }) => {
    const entry = (
      said: string,
      review: PhoneOutcomeExtractionContext["review"],
      connected = true,
    ) =>
      extractSpeakerAttributedOutcome(connected ? [turn("UserTurnFinal", said)] : [], connected, {
        ...baseContext,
        ownerLocale,
        review,
      });
    const price = { turn: 0, value: "45 €" };

    test.each([
      ["open", "Waiting", "Luego les llamo.", { verdict: "callback", evidence: 0 }],
      ["declined", "Needs review", "No podemos.", { verdict: "declined", evidence: 0 }],
      ["unconfirmed", "Needs review", "Un momento.", { verdict: "unverified" }],
      ["partial", "Needs review", "Son 45 €.", { verdict: "partial", evidence: 0, price }],
      [
        "confirmed",
        "Waiting",
        "Son 45 €, listo a las 18:00. Referencia TK-402.",
        { verdict: "answered", evidence: 0, price },
      ],
    ] as const)("says in it how the call ended (%s)", (outcome, section, said, review) => {
      expect(entry(said, review)).toMatchObject({
        followupSection: section,
        followupEntry: told[outcome],
      });
    });

    test("says in it that nobody answered", () => {
      expect(entry("", undefined, false).followupEntry).toBe(told.unanswered);
    });
  },
);

test("the corrected offer retains its next sentence about notice", () => {
  const lines = [
    "Mira, la tengo a veintidós euros por persona",
    "Perdona",
    "Sí, perdona, que estaba mirando la Sí, la valenciana. La de marisco son veinticuatro con cincuenta por persona , mínimo dos. Y hay que avisar con dos horas de antelación.",
  ];
  const prices = quoteCandidates(lines.map((text) => ({ speaker: "venue", text })));
  const result = extractSpeakerAttributedOutcome(
    lines.map((text) => turn("UserTurnFinal", text)),
    true,
    {
      ...spanishOwner,
      goal: "Marisco para dos",
      mandate: noticeMandate,
      review: {
        verdict: "answered",
        evidence: 2,
        price: prices.at(-1),
        conditions: {
          minimum: { turn: 2, value: "mínimo dos" },
          notice: { turn: 2, value: "con dos horas de antelación" },
        },
      },
    },
  );
  expect(result.classification).toBe("confirmed");
  expect(result.notes).toContain("49 €");
  expect(result.notes).toContain("dos horas");
  expect(result.notes).not.toContain("22 euros");
});

test.each([
  "Necesito que me avises con cinco horas",
  "Dejadnos unas cinco horas para prepararla",
  "Hay que pedirla el día anterior",
  "No necesitas avisar",
])("a selected venue phrase survives without a duration template: %s", (value) => {
  const text = "24 euros por persona, para dos como mínimo. " + value;
  const turns = [{ speaker: "venue" as const, text }];
  const options = conditionCandidates(turns);
  expect(options).toContainEqual({ turn: 0, kind: "notice", value });
  const extractNotice = (notice: string) =>
    extractSpeakerAttributedOutcome([turn("UserTurnFinal", text)], true, {
      ...spanishOwner,
      goal: "¿Con cuánto tiempo?",
      mandate: { action: "information", requested: ["price", "notice", "minimum"], partySize: 2 },
      review: {
        verdict: "answered",
        evidence: 0,
        conditions: {
          minimum: { turn: 0, value: "para dos como mínimo." },
          notice: { turn: 0, value: notice },
        },
      },
    });
  expect(extractNotice(value).acceptedTerms).toMatchObject({
    notice: value,
    minimum: "para dos como mínimo.",
  });
  expect(extractNotice(value).notes).toContain(value);
  expect(extractNotice("inventado").classification).toBe("partial");
});

test("the spoken total supplies the currency for the unit price in the same quote", () => {
  const notice = "hay que encargarla con al menos dos horas de antelación.";
  const text = "Para dos serían cuarenta y dos euros, veintiuno por persona. Y sí, " + notice;
  const offers = quoteCandidates([{ speaker: "venue", text }]);
  expect(offers.map((o) => o.value)).toEqual(["42 euros", "21 euros por persona"]);
  const result = extractSpeakerAttributedOutcome([turn("UserTurnFinal", text)], true, {
    ...spanishOwner,
    goal: "Marisco para dos",
    mandate: noticeMandate,
    review: {
      verdict: "answered",
      evidence: 0,
      price: offers[1],
      conditions: { minimum: null, notice: { turn: 0, value: notice } },
    },
  });
  expect(result.notes).toContain("42 € para 2");
  expect(result.notes).toContain(notice);
  expect(result.notes).not.toContain("..");
});

const assess = (
  text: string,
  price: NonNullable<PhoneOutcomeExtractionContext["review"]>["price"],
  priceBasis?: "each" | "total",
  language: "es-ES" | "en" = "es-ES",
) =>
  extractSpeakerAttributedOutcome([turn("UserTurnFinal", text)], true, {
    ...spanishOwner,
    goal: "Cuánto cuesta la de marisco para dos",
    language,
    ownerLocale: language,
    mandate: priceMandate,
    review: { verdict: "answered", evidence: 0, price, priceBasis },
  });

test("an English owner reads a Spanish quote in English around the venue's words", () => {
  const context = {
    ...baseContext,
    goal: "Pregunta cuánto cuesta una paella para dos.",
    language: "es-ES",
    mandate: {
      action: "information",
      partySize: 2,
      requested: ["price", "minimum", "notice"],
    },
    review: {
      verdict: "answered",
      evidence: 0,
      price: { turn: 0, value: "22 euros por persona" },
    },
  } satisfies PhoneOutcomeExtractionContext;
  const heard = [turn("UserTurnFinal", "Son 22 euros por persona.")];
  const read = (ownerLocale: "en" | "es-ES") => {
    const { openQuestion, missingAnswers } = extractSpeakerAttributedOutcome(heard, true, {
      ...context,
      ownerLocale,
    });
    return { openQuestion, missingAnswers };
  };
  // The next call is given the same labels, whoever the owner is.
  const missingAnswers = ["minimum", "advance notice"];
  expect(read("en")).toEqual({
    openQuestion: "Still missing: minimum and advance notice",
    missingAnswers,
  });
  expect(read("es-ES")).toEqual({
    openQuestion: "Falta confirmar el mínimo y la antelación",
    missingAnswers,
  });
});

describe("venue quote selection", () => {
  test.each([
    "No son 21, la de marisco sale a 24 euros por persona.",
    "No os preocupéis, la de marisco vale 24 euros por persona.",
    "La de marisco son 24 euros por persona sin recargo.",
    "Con el descuento ya aplicado son 24 euros por persona.",
    "No son 21 euros por persona, sino 24 euros por persona.",
  ])("exposes the full segment to the reviewer: %s", (text) => {
    const candidates = quoteCandidates([{ speaker: "venue", text }]);
    const price = { turn: 0, segment: text, value: "24 euros por persona" };
    expect(candidates).toContainEqual(price);
    const result = assess(text, price, "each");
    expect(result.classification).toBe("confirmed");
    expect(result.notes).toContain("48 € para 2");
  });

  test.each(["La fianza son 48 euros.", "No son 24 euros, me he equivocado."])(
    "without an explicit selection no amount is accepted: %s",
    (text) => {
      expect(quoteCandidates([{ speaker: "venue", text }])).toHaveLength(1);
      for (const price of [null, undefined, { turn: 0, value: "12 euros" }]) {
        const result = assess(text, price);
        expect(result.classification).toBe("partial");
        expect(result.price).toBeUndefined();
        expect(result.notes).toContain(text);
      }
    },
  );
  test("a fee that matches the computed total is not an accepted quote", () => {
    const text = "Son 24 euros por persona. La fianza es de 48 euros.";
    const offers = quoteCandidates([{ speaker: "venue", text }]);
    expect(offers.map((q) => q.value)).toEqual(["24 euros por persona", "48 euros"]);
    const result = assess(text, offers[0], "each");
    expect(result.price).toBe("24 euros por persona");
    expect(result.facts.find((f) => f.value === "48 euros")?.acceptedByVenue).toBe(false);
  });
  test("the same number can be a fee and a quote in separate statements", () => {
    const price = { turn: 0, value: "24 euros", segment: "La paella cuesta 24 euros." };
    const result = assess("La fianza son 24 euros. " + price.segment, price, "total");
    expect(result.facts.filter((f) => f.field === "price").map((f) => f.acceptedByVenue)).toEqual([
      false,
      true,
    ]);
    expect(result.notes).toContain("24 euros en total para 2");
  });
  test("the reviewer binds the unit to a specific amount and source", () => {
    const text = "Serían 24 € cada uno.";
    const price = { turn: 0, value: "24 €", segment: text };
    expect(assess(text, price, "each").notes).toContain("24 € por persona, 48 € para 2");
    expect(assess(text, { ...price, segment: "Otra oferta." }, "each").price).toBeUndefined();
    expect(
      assess("The paella is €24 each.", { turn: 0, value: "€24" }, "each", "en").notes,
    ).toContain("€24 per person, €48 for 2");
    expect(
      assess("Son 24 € entre los dos.", { turn: 0, value: "24 €" }, "total").notes,
    ).not.toContain("48");
  });
});

test("spoken veintiún and lead time survive a run-on offer for another day", () => {
  const text =
    "Son veintiún euros por persona; para dos serían cuarenta y dos. Necesitamos que nos aviséis con cinco horas Para esta noche no quedan mesas, pero mañana sí.";
  const turns = [{ speaker: "venue" as const, text }];
  const price = quoteCandidates(turns)[0];
  expect(price?.value).toBe("21 euros por persona");
  const notice = {
    turn: 0,
    kind: "notice" as const,
    value: "Necesitamos que nos aviséis con cinco horas",
  };
  expect(conditionCandidates(turns, true, true)).toContainEqual(notice);
  const result = extractSpeakerAttributedOutcome([turn("UserTurnFinal", text)], true, {
    ...spanishOwner,
    goal: "Cuánto cuesta para dos y con cuánto aviso",
    mandate: noticeMandate,
    review: { verdict: "answered", evidence: 0, price, priceBasis: "each", conditions: { notice } },
  });
  expect(result.notes).toContain("42 € para 2");
  expect(result.notes).toContain(notice.value);
  expect(result.date).toBeUndefined();
  expect(result.classification).toBe("confirmed");
});

test("a split answer can retain the complete duration without a cut-off suffix", () => {
  const text = ", y sí, con seis horas de antelación la podemos";
  const terms = conditionCandidates([{ speaker: "venue", text }], true, true);
  expect(terms.filter((c) => c.kind === "notice" && c.value.includes("horas"))).toEqual([
    {
      turn: 0,
      kind: "notice",
      value: "con seis horas de antelación la podemos",
      excerpt: "con seis horas de antelación",
    },
  ]);
});

test.each([
  ["dos", true],
  ["cuatro", false],
] as const)("group quote respects a reviewed minimum of %s portions", (count, fits) => {
  const minimum = `Y la preparamos desde ${count} raciones.`;
  const result = extractSpeakerAttributedOutcome(
    [turn("UserTurnFinal", "Son 23 euros por persona. " + minimum)],
    true,
    {
      ...spanishOwner,
      goal: "¿Cuánto cuesta para dos?",
      language: "es-ES",
      mandate: priceMandate,
      review: {
        verdict: "answered",
        evidence: 0,
        price: { turn: 0, value: "23 euros por persona" },
        priceBasis: "each",
        conditions: { minimum: { turn: 0, value: minimum } },
      },
    },
  );
  expect(result.notes?.includes("46 €")).toBe(fits);
  expect(result.notes).toContain("mínimo ");
  expect(result.notes).not.toContain("la preparamos");
});

describe("a venue correction with currency in the readback", () => {
  const turns = [
    { speaker: "venue", text: "Para dos son cincuenta" },
    { speaker: "assistant", text: "Vale, cincuenta euros para dos." },
    {
      speaker: "venue",
      text: "Son cincuenta y ocho, perdona, y hay que pedirla con cinco horas de margen",
    },
    { speaker: "assistant", text: "Entonces cincuenta y ocho euros y cinco horas." },
    { speaker: "venue", text: "Eso es." },
  ] as const;
  const events = turns.map(({ speaker, text }) =>
    turn(speaker === "venue" ? "UserTurnFinal" : "AssistantTurnFinal", text),
  );
  const price = { turn: 2, value: "58 euros", segment: turns[2].text, readbackTurn: 3 };
  const review = {
    verdict: "answered" as const,
    evidence: 2,
    priceBasis: "total" as const,
    price,
    conditions: { notice: { turn: 2, value: "y hay que pedirla con cinco horas de margen" } },
  };
  const ctx = {
    ...spanishOwner,
    goal: "Cuánto cuesta para dos y con cuánto aviso",
    mandate: noticeMandate,
    review,
  };
  test("binds the corrected total to both speakers and the selected venue segment", () => {
    expect(quoteCandidates(turns, noticeMandate)).toContainEqual(price);
    const result = extractSpeakerAttributedOutcome(events, true, ctx);
    expect(result.classification).toBe("confirmed");
    expect(result.notes).toContain("58 euros en total para 2");
    expect(result.notes).not.toContain("50 euros");
    expect(result.notes).toContain("cinco horas");
  });
  test("a mistaken unit in the readback cannot override the venue's correction", () => {
    const conversation = [
      { speaker: "venue", text: "Para dos son cincuenta y ocho" },
      { speaker: "assistant", text: "¿Cincuenta y ocho euros por persona?" },
      { speaker: "venue", text: "No, para los dos." },
    ] as const;
    const [offer] = quoteCandidates(conversation, noticeMandate);
    expect(offer?.value).toBe("58 euros");
    const result = extractSpeakerAttributedOutcome(
      conversation.map(({ speaker, text }) =>
        turn(speaker === "venue" ? "UserTurnFinal" : "AssistantTurnFinal", text),
      ),
      true,
      {
        ...ctx,
        review: { verdict: "partial", evidence: 2, priceBasis: "total", price: offer },
      },
    );
    expect(result.classification).toBe("partial");
    expect(result.price).toBe("58 euros");
    expect(result.missingAnswers).toEqual(["advance notice"]);
    expect(result.notes).not.toContain("116");
  });
  test("a currency-free decimal has to match the readback down to the cent", () => {
    const readback = {
      speaker: "assistant",
      text: "Veinticuatro con cincuenta euros por persona.",
    } as const;
    const offers = (text: string) =>
      quoteCandidates([{ speaker: "venue", text }, readback], noticeMandate);
    expect(offers("Son 24,50 por persona")).toContainEqual(
      expect.objectContaining({ value: "24,50 euros", readbackTurn: 1 }),
    );
    expect(offers("Son 24,05 por persona")).toEqual([]);
    expect(offers("Son 24 por persona")).toEqual([]);
  });
  test("an unsupported readback, discarded candidate or mismatched source cannot supply the price", () => {
    for (const changed of [
      null,
      { ...price, readbackTurn: 1 },
      { ...price, turn: 0 },
      { ...price, value: "50 euros" },
    ]) {
      expect(
        extractSpeakerAttributedOutcome(events, true, {
          ...ctx,
          review: { ...review, price: changed },
        }).price,
      ).toBeUndefined();
    }
    for (const text of [
      "Son ciento cincuenta y ocho",
      "Eran 158",
      "Son 58,50",
      "Son 58 dólares",
      "Son sesenta y ocho",
      "No se oye nada",
    ]) {
      const altered = turns.map((t, i) => (i === 2 ? { ...t, text } : t));
      expect(quoteCandidates(altered, noticeMandate).some((p) => p.value === "58 euros")).toBe(
        false,
      );
    }
    expect(quoteCandidates(turns, { ...noticeMandate, action: "transaction" })).toEqual([]);
  });
});

test.each(["answered", "partial"] as const)(
  "a lost price basis leaves the total open without losing a later confirmed lead time (%s)",
  (verdict) => {
    const notice = "Con cinco horas de antelación";
    const result = extractSpeakerAttributedOutcome(
      [
        turn("UserTurnFinal", "Son cincuenta y ocho euros"),
        turn("AssistantTurnFinal", "¿Con cuánto aviso?"),
        turn("UserTurnFinal", notice),
      ],
      true,
      {
        ...spanishOwner,
        language: "es-ES",
        mandate: noticeMandate,
        review: {
          verdict,
          evidence: 0,
          price: null,
          conditions: { notice: { turn: 2, value: notice } },
        },
      },
    );
    expect(result.classification).toBe("partial");
    expect(result.price).toBeUndefined();
    expect(result.notes.split(notice)).toHaveLength(2);
    expect(result.notes).toContain("Son cincuenta y ocho euros");
    expect(result.openQuestion).toContain("precio");
  },
);

test("a missing lead time does not reopen a previously confirmed group price", () => {
  const result = extractSpeakerAttributedOutcome([turn("UserTurnFinal", "Lo consulto.")], true, {
    ...spanishOwner,
    language: "es-ES",
    mandate: noticeMandate,
    previousTerms: { price: "58 euros" },
    review: { verdict: "answered", evidence: 0 },
  });
  expect(result.missingAnswers).toEqual(["advance notice"]);
  expect(result.openQuestion).not.toContain("precio");
});

const doubtful = (code: string) => ({ code, sure: false });

describe("codes given on the call", () => {
  const goal = "Pass on oven 40066718 and bring back the order number and collection code";
  const offered = (...lines: [speaker: "venue" | "assistant", text: string][]) =>
    codeCandidates(
      lines.map(([speaker, text]) => ({ speaker, text })),
      { goal },
    );
  const report = (
    lines: EventEnvelope[],
    ...codes: { code: string; sure: boolean; corrected?: true }[]
  ) =>
    extractSpeakerAttributedOutcome(lines, true, {
      ...baseContext,
      goal,
      language: "en",
      mandate: { action: "information", requested: ["confirmationReference"] },
      review: { verdict: "answered", evidence: 0, codes },
    });
  const order = { code: "300055866", sure: true };

  test("are offered to the reviewer whole, however they were dictated", () => {
    expect(
      offered(
        ["assistant", "The oven is four zero zero, six six seven, one eight."],
        ["venue", "The order number is three, triple zero, five five, eight two six"],
        ["assistant", "So three, zero zero zero, five five, eight six six."],
      ),
    ).toEqual(["300055826", "300055866"]);
    expect(
      offered(
        ["venue", "Three, triple zero,"],
        ["assistant", "Uh-huh."],
        ["venue", "five five, eight."],
        ["assistant", "Okay, five five eight."],
        ["venue", "Six six."],
      ),
    ).toContain("300055866");
  });

  test("are offered once when they are said and then spelled in one breath", () => {
    expect(
      offered(
        ["venue", "La referencia es QF-3085."],
        ["assistant", "Es cu de Córdoba, efe de Francia: QF-3085, tres, cero, ocho, cinco."],
        ["venue", "La referencia es QF-3085 —cu de queso, efe de Francia—."],
        [
          "assistant",
          "Queda QF-3085: cu de queso, efe de Francia, guion, tres, cero, ocho, cinco.",
        ],
      ),
    ).toEqual(["QF3085", "3085"]);
  });

  test("are offered with a corrected ending when nobody repeats the whole code", () => {
    expect(
      offered(
        ["venue", "Apunta: tres cero cero, cero cinco cinco, ocho dos seis"],
        ["venue", "Perdona, acaba en ocho seis seis, no en ocho dos seis."],
        ["assistant", "Vale. Tres cero cero, cero cinco cinco, ocho... Ocho seis seis. Eso."],
      ),
    ).toContain("300055866");
    // The transcript can write "eight" as the letter A.
    expect(
      offered(
        ["assistant", "Three, zero, zero, zero, five, five, A, two, six."],
        ["venue", "It ends in eight six six, not A two six"],
      ),
    ).toContain("300055866");
    // The owner's own code is not the venue's to correct.
    expect(
      offered(
        ["assistant", "Four zero zero, six six seven, one eight."],
        ["venue", "It ends in one nine?"],
      ),
    ).toEqual([]);
    // Another code may have been said since.
    expect(
      offered(
        ["venue", "The order number is 300055826. The collection code is MD9914."],
        ["assistant", "M D nine nine one four."],
        ["venue", "Oh sorry, the order number ends in 866."],
      ),
    ).toContain("300055866");
  });

  test("are reported as agreed, apart from the doubtful ones", () => {
    const lines = [turn("UserTurnFinal", "The order number is three, triple zero, five five")];
    const one = report(
      lines,
      order,
      { code: "TV5508", sure: false },
      { code: "5508", sure: true },
      { code: "5866", sure: true },
    );
    expect(one.notes).toStartWith("Codes they gave: 300055866. Codes to check with them: TV5508.");
    expect(one.missingAnswers).toEqual([]);
    // It may be a door code. Only the venue's own label makes it the reference.
    expect(one.confirmationReference).toBeUndefined();
    expect(report(lines, { ...order, sure: false }).missingAnswers).toEqual(["reference number"]);
    const letters = report(
      lines,
      { code: "MMD9914", sure: true },
      { code: "MD9914", sure: false },
      { code: "9914", sure: true },
    );
    expect(letters.notes).toStartWith("Codes to check with them: MMD9914.");
  });

  const said = (text: string, ...codes: { code: string; sure: boolean }[]) =>
    report([turn("UserTurnFinal", text)], ...codes);
  const takenBack = { code: "300055826", sure: false, corrected: true } as const;

  test("are listed with the hyphens they were given with", () => {
    const lines = [
      turn("UserTurnFinal", "Your reference is QF 3085, and the ticket 7741-LM."),
      turn("AssistantTurnFinal", "Q for Quebec, F for Foxtrot, dash three zero eight five."),
    ];
    const ticket = { code: "7741LM", sure: true };
    expect(report(lines, doubtful("QF3085"), ticket).notes).toStartWith(
      "Codes they gave: 7741-LM. Codes to check with them: QF-3085.",
    );
    // An earlier call wrote it without.
    const readBack = [turn("AssistantTurnFinal", "Is it still QF-3085?")];
    expect(
      extractSpeakerAttributedOutcome(readBack, true, {
        ...baseContext,
        goal,
        language: "en",
        previousTerms: { confirmationReference: "QF3085" },
        review: { verdict: "answered", evidence: 0, codes: [doubtful("QF3085")] },
      }).notes,
    ).toStartWith("Codes to check with them: QF-3085.");
    expect(report(lines, { ...takenBack, code: "QF3085" }, ticket).notes).toStartWith(
      "Codes they gave: 7741-LM. Codes they took back: QF-3085.",
    );
  });

  const listed = (
    lines: EventEnvelope[],
    codes: { code: string; sure: boolean }[],
    known: Pick<PhoneOutcomeExtractionContext, "workAnswers"> = {},
  ) =>
    extractSpeakerAttributedOutcome(lines, true, {
      ...baseContext,
      ...known,
      goal,
      language: "en",
      review: { verdict: "answered", evidence: 0, codes },
    }).notes.match(/^Codes to check with them: (.*?)\./u)?.[1];

  test("are not to be checked with them if the assistant had them from elsewhere", () => {
    const asks = turn("UserTurnFinal", "Which serial number does it have?");
    const says = turn("AssistantTurnFinal", "It is S for Sierra, N for November, 55027.");
    const agrees = turn("UserTurnFinal", "Yes, SN-55027.");
    const call = [asks, says, agrees];
    const codes = [doubtful("SN55027"), doubtful("55027")];
    const text = "The papers say SN-55027.";

    // What stands in the notes for the call is not even asked about.
    const spoken = call.map(({ type, payload }) => ({
      speaker: type === "UserTurnFinal" ? ("venue" as const) : ("assistant" as const),
      text: (payload as { text: string }).text,
    }));
    expect(codeCandidates(spoken, { goal, orderOrDetails: text })).toEqual([]);
    expect(listed(call, codes, { workAnswers: [{ text, turnIndex: 1 }] })).toBeUndefined();
    // A shorter one of theirs is not hers because the same figures stand in it.
    expect(listed(call, [doubtful("5502")], { workAnswers: [{ text, turnIndex: 1 }] })).toBe(
      "5502",
    );
    // They wrote down another one.
    const other = turn("UserTurnFinal", "Yes, SN-55072.");
    expect(
      listed([asks, says, other], [doubtful("SN55072")], { workAnswers: [{ text, turnIndex: 1 }] }),
    ).toBe("SN-55072");
  });

  test("stay to be checked if they may be the venue's, whoever is written down with them first", () => {
    const readsBack = turn("AssistantTurnFinal", "So QF-3085, right?");
    const yes = turn("UserTurnFinal", "Yes.");
    const codes = [doubtful("QF3085")];
    const text = "Saved under QF-3085.";
    // Theirs was not understood, or is written down after hers.
    for (const theirs of ["Your reference is...", "It is three, wait, zero, sorry, eight, five."]) {
      const says = turn("UserTurnFinal", theirs);
      expect(listed([says, readsBack, yes], codes)).toBe("QF-3085");
      expect(listed([readsBack, says, yes], codes)).toBe("QF-3085");
    }
    // Her work had it from the call.
    for (const theirs of [
      "Three, wait, zero, sorry, eight, five.",
      "Tres y cero y ocho y cinco.",
    ]) {
      const says = turn("UserTurnFinal", theirs);
      const workAnswers = [{ text, turnIndex: 1 }];
      expect(listed([says, readsBack, yes], codes, { workAnswers })).toBe("QF-3085");
    }
    const workAnswers = [{ text, turnIndex: 2 }];
    expect(listed([yes, readsBack, yes], codes, { workAnswers })).toBe("QF-3085");
  });

  test("never go missing when the reviewer is sure of them", () => {
    const lines = [
      turn("AssistantTurnFinal", "M M D nine nine one four."),
      turn("UserTurnFinal", "Yes."),
    ];
    const codes = [{ code: "MMD9914", sure: true }, doubtful("MD9914")];
    for (const text of ["The papers say MMD-9914.", "The papers say MD-9914."])
      expect(listed(lines, codes, { workAnswers: [{ text, turnIndex: 0 }] })).toBe("MMD9914");
  });

  test("are the ones the owner knew, with or without a hyphen", () => {
    const given = ["SN-55027", "SN55027", "SN-55072"].map(
      (known) =>
        extractSpeakerAttributedOutcome([turn("UserTurnFinal", "Yes, ticket SN-55027.")], true, {
          ...baseContext,
          goal: `Ask how job ${known} is coming on`,
          language: "en",
        }).confirmationReference,
    );
    expect(given).toEqual([undefined, undefined, "sn-55027"]);
    // "10-12" is a time.
    expect(
      extractSpeakerAttributedOutcome([turn("UserTurnFinal", "Your ticket is 1012.")], true, {
        ...baseContext,
        goal: "Ring between 10-12 and ask for the ticket",
        language: "en",
      }).confirmationReference,
    ).toBe("1012");
  });

  test("tell which ones the venue took back, whatever was said since", () => {
    const lines = [turn("UserTurnFinal", "The order number is 300055826, the invoice 300055912.")];
    expect(report(lines, takenBack, { code: "300055912", sure: true }).notes).toStartWith(
      "Codes they gave: 300055912. Codes they took back: 300055826.",
    );
  });

  test("are not hidden by a doubtful longer reading", () => {
    const lines = [turn("UserTurnFinal", "Your order number is 300055866, OK? The door is 4821.")];
    const door = { code: "4821", sure: true };
    const notes = (...codes: { code: string; sure: boolean }[]) => report(lines, ...codes).notes;
    expect(notes(order, door, doubtful("3000558664821"), doubtful("300055866OK"))).toStartWith(
      "Codes they gave: 300055866 · 4821.",
    );
    // "300055866, 2 people"
    expect(notes(order, doubtful("3000558662"))).toStartWith(
      "Codes they gave: 300055866. Codes to check with them: 3000558662.",
    );
    // Here the letters may be part of it.
    for (const [whole, piece] of [
      ["MD9914", "9914"],
      ["4408K", "4408"],
    ] as const)
      expect(notes(doubtful(whole), { code: piece, sure: true })).toStartWith(
        `Codes to check with them: ${whole}.`,
      );
  });

  test("never leave the first group of a code as the reference", () => {
    const spaced = said("Booked. Your order number is 300 055 866.", order);
    expect(spaced.confirmationReference).toBeUndefined();
    expect(spaced.notes).toStartWith("Codes they gave: 300055866.");
    // A short reference may only look like the start of a longer one.
    expect(
      said("Booked. Your booking reference is 482, 2 people at 8.").confirmationReference,
    ).toBe("482");
  });

  test("replace the reference of an earlier call only when this one takes it back", () => {
    const stored = { confirmationReference: "300055826" };
    const callback = (
      text: string,
      ...codes: { code: string; sure: boolean; corrected?: true }[]
    ) =>
      mergeAcceptedTerms(
        stored,
        extractSpeakerAttributedOutcome([turn("UserTurnFinal", text)], true, {
          ...baseContext,
          goal,
          previousTerms: stored,
          review: { verdict: "answered", evidence: 0, codes },
        }),
      ).confirmationReference;
    expect(
      codeCandidates([{ speaker: "venue", text: "It ends in 866, not 826." }], {
        goal,
        previousTerms: stored,
      }),
    ).toEqual(["300055826", "300055866"]);
    expect(callback("The order number ends in 866, not 826.", takenBack, order)).toBe("300055866");
    expect(callback("It starts with 400, not 300.", takenBack)).toBeUndefined();
    expect(
      callback("It's ready. The invoice is 300055912.", { code: "300055912", sure: true }),
    ).toBe("300055826");
  });

  test("replace a reference that was corrected later", () => {
    const lines = [
      turn("UserTurnFinal", "Your order number is 300055826."),
      turn("UserTurnFinal", "Sorry, it ends in 866. The collection code is MD9914."),
    ];
    const corrected = report(lines, order, { code: "MD9914", sure: true });
    expect(corrected.confirmationReference).toBeUndefined();
    expect(corrected.acceptedTermsSummary ?? "").not.toContain("300055826");
    expect(corrected.notes).toStartWith("Codes they gave: 300055866 · MD9914.");

    expect(report(lines).confirmationReference).toBeUndefined();
    expect(report(lines, { code: "300055826", sure: true }).confirmationReference).toBe(
      "300055826",
    );
  });

  test("leave a reference alone that was too short to be reviewed", () => {
    const lines = [turn("UserTurnFinal", "Your booking reference is K72. The door code is 4821.")];
    expect(report(lines, { code: "4821", sure: true }).confirmationReference).toBe("K72");
  });
});

describe("answers that only the venue's own words can give", () => {
  const prior = { confirmationReference: "TK-402", etaOrTime: "ready at 17:00", date: "Thursday" };
  test.each([
    ["en", "The repair comes to forty-five pounds."],
    ["es-ES", "Son ciento veinte euros."],
    ["it-IT", "Sono quarantacinque euro."],
    ["en", "The rate is forty-five francs. Correction, it is fifty Swiss francs."],
  ] as const)(
    "a quoted price completes the %s callback without losing unrelated details (%#)",
    (language, line) => {
      const earlier = { ...prior, price: "45 euros", minimum: "minimum four at 45 euros" };
      const context: PhoneOutcomeExtractionContext = {
        ...baseContext,
        language,
        isCallback: true,
        previousTerms: earlier,
        mandate: {
          action: "information",
          requested: ["price", "etaOrTime", "confirmationReference"],
        },
        review: { verdict: "answered", evidence: 0, stated: { price: 0 } },
      };
      const evidence = reviewEvidence([{ speaker: "venue", text: line }], context.mandate, context);
      expect(evidence.statedFields).toEqual(
        expect.arrayContaining(["price", "etaOrTime", "confirmationReference"]),
      );
      const result = extractSpeakerAttributedOutcome([turn("UserTurnFinal", line)], true, context);
      expect(result.notes).toContain(line);
      expect(result.classification).toBe("confirmed");
      const merged = mergeAcceptedTerms(earlier, result, language);
      expect(merged).toMatchObject(prior);
      expect(merged.price).toBeUndefined();
      expect(merged.minimum).toBeUndefined();
      expect(
        mergeAcceptedTerms(earlier, { ...result, classification: "unanswered" }, language),
      ).toMatchObject(earlier);
    },
  );

  test("a quoted reference replaces only the previous reference", () => {
    const earlier = { ...prior, price: "45 euros", minimum: "minimum four" };
    const line = "Your claim reference is blue umbrella.";
    const context: PhoneOutcomeExtractionContext = {
      ...baseContext,
      language: "en",
      isCallback: true,
      previousTerms: earlier,
      mandate: { action: "information", requested: ["price", "confirmationReference"] },
    };
    const questions = reviewEvidence([{ speaker: "venue", text: line }], context.mandate, context);
    expect(questions.statedFields).toContain("confirmationReference");
    const result = extractSpeakerAttributedOutcome([turn("UserTurnFinal", line)], true, {
      ...context,
      review: { verdict: "answered", evidence: 0, stated: { confirmationReference: 0 } },
    });
    expect(result.classification).toBe("confirmed");
    expect(result.notes).toContain(line);
    const merged = mergeAcceptedTerms(earlier, result);
    expect(merged.confirmationReference).toBeUndefined();
    expect(merged).toMatchObject({
      price: earlier.price,
      minimum: earlier.minimum,
      date: prior.date,
    });
  });

  test("a quoted price and a quoted collection window can both be answers", () => {
    const lines = ["The repair comes to forty-five pounds.", "Collect it after the school run."];
    const result = extractSpeakerAttributedOutcome(
      lines.map((line) => turn("UserTurnFinal", line)),
      true,
      {
        ...baseContext,
        scrubbedTurns: lines.map((text) => ({ text })),
        review: { verdict: "answered", evidence: 0, stated: { price: 0, etaOrTime: 1 } },
      },
    );
    expect(result.etaOrTime).toContain(lines[1]!);
    expect(result.notes).toContain(lines.join(" "));
  });

  test.each(["en", "it-IT"] as const)(
    "a settled %s booking retains the table return time",
    (language) => {
      const lines =
        language === "en"
          ? ["Yes, but we need the table back at 22:30.", "Confirmed for tomorrow at 21:00."]
          : ["Dobbiamo riavere il tavolo alle 22:30.", "Confermato per domani alle 21."];
      const result = extractSpeakerAttributedOutcome(
        lines.map((line) => turn("UserTurnFinal", line)),
        true,
        {
          ...baseContext,
          language,
          mandate: { action: "transaction", requested: ["date", "etaOrTime"] },
          reading: {
            appointment: "settled",
            event: {
              title: "Dinner",
              start: "2026-12-31T21:00:00+01:00",
              end: "2026-12-31T22:30:00+01:00",
            },
          },
          review: {
            verdict: "agreed",
            evidence: 1,
            commitment: "made",
            stated: { date: 1, etaOrTime: 1 },
            supportingTurns: [0, 1],
          },
        },
      );
      expect(result.classification).toBe("confirmed");
      expect(result.notes).toContain(lines.join(" "));
    },
  );

  test.each([
    "You could come from half past seven.",
    "You could come any time between half past ten in the morning and a quarter to one, or if that does not suit you then from five until we close at eight in the evening, but not on Friday because we are shut all day.",
  ])("a group price leaves room for the whole time answer (%#)", (time) => {
    const lines = ["It is 20 euros per person.", time];
    const result = extractSpeakerAttributedOutcome(
      lines.map((line) => turn("UserTurnFinal", line)),
      true,
      {
        ...baseContext,
        mandate: { action: "information", requested: ["price", "etaOrTime"], partySize: 4 },
        scrubbedTurns: lines.map((text) => ({ text })),
        review: {
          verdict: "answered",
          evidence: 0,
          price: { turn: 0, value: "20 euros per person" },
          priceBasis: "each",
          stated: { etaOrTime: 1 },
        },
      },
    );
    expect(result.notes).toContain(time);
    expect(result.notes).toContain("€80");
  });

  test("a condition cannot put an earlier price back into accepted terms", () => {
    const minimum = "Il minimo è quattro persone a quaranta euro.";
    const correction = "No scusi, cinquanta euro a testa.";
    const result = extractSpeakerAttributedOutcome(
      [turn("UserTurnFinal", minimum), turn("UserTurnFinal", correction)],
      true,
      {
        ...baseContext,
        language: "it-IT",
        mandate: { action: "information", requested: ["minimum"] },
        review: {
          verdict: "answered",
          evidence: 0,
          conditions: { minimum: { turn: 0, value: minimum } },
        },
      },
    );
    expect(result.notes).toContain(minimum + " " + correction);
    expect(JSON.stringify(result.acceptedTerms)).not.toContain("quaranta");
  });
});

test.each([
  ["en", "We are closed today, I will call you back tomorrow.", 2880],
  ["es-ES", "Hoy no puedo mirarlo, te llamo mañana.", 2880],
  ["it-IT", "Domani siamo chiusi, la richiamo la settimana prossima.", 11520],
  ["en", "I'll call you in 20 minutes, sorry, in two hours.", 120],
  [
    "es-ES",
    "Ahora mismo está en el banco; te llamamos en un par de horas cuando lo revisemos.",
    120,
  ],
  ["it-IT", "Il codice è 4702. La richiamo tra venti minuti.", 20],
  ["it-IT", "Verifico e poi la richiamo.", undefined],
  ["it-IT", "La richiamo tra un'ora e mezza.", 90],
  ["en", "I'll call this afternoon.", 480],
] as const)(
  "only the review determines the wait for a %s callback (%#)",
  (language, line, callbackWithin) => {
    const result = extractSpeakerAttributedOutcome([turn("UserTurnFinal", line)], true, {
      ...baseContext,
      language,
      scrubbedTurns: [{ text: line }],
      review: { verdict: "callback", evidence: 0, callbackWithin },
    });
    expect(result.callbackExpectedUntil).toBe(
      new Date(
        Date.parse(baseContext.observedAt!) + (callbackWithin ?? 240) * 60_000,
      ).toISOString(),
    );
    expect(result.callbackWindowText).toEqual(line);
    expect(result).toMatchObject({
      classification: "pending_callback",
      errandState: "awaiting_venue_callback",
      followupSection: "Waiting",
    });
    expect(result.openQuestion).toContain("Taller Norte");
    expect(result.learnedMemory).toBeUndefined();
    expect(result.notes).toContain(line);
    expect(result.followupEntry).not.toContain("4702");
  },
);
