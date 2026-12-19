import { describe, expect, test } from "bun:test";
import type { EventEnvelope } from "@overseer/protocol";
import {
  extractSpeakerAttributedOutcome,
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
  errandId: "errand_test_1",
  venueName: "Taller Norte",
  phoneNumber: "+34900111222",
  goal: "Check bike brake replacement quote and ready time",
  observedAt: "2026-12-19T10:00:00.000Z",
  phoneSessionId: "phone-session-1",
};

describe("extractSpeakerAttributedOutcome", () => {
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

  test("Rule 1: assistant readback explicitly confirmed by subsequent venue turn IS accepted", () => {
    const events = [
      turn(
        "AssistantTurnFinal",
        "Entonces queda reservado a las 20:30, referencia REF-4711 y total 32,50 €, ¿correcto?",
      ),
      turn("UserTurnFinal", "Sí, exacto, todo correcto."),
    ];
    const outcome = extractSpeakerAttributedOutcome(events, true, baseContext);
    expect(outcome.classification).toBe("confirmed");
    expect(outcome.confirmationReference).toBe("REF-4711");
    expect(outcome.price).toBe("32,50 €");
    expect(outcome.etaOrTime).toContain("20:30");
    expect(outcome.facts.every((fact) => fact.acceptedByVenue)).toBe(true);
    expect(outcome.learnedMemory).toContain("+34900111222");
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
    const outcome = extractSpeakerAttributedOutcome(events, true, baseContext);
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

  test("Rule 3: classifies pending_callback with parsed callback window and expected deadline", () => {
    const esEvents = [
      turn(
        "AssistantTurnFinal",
        "Llamo por la bicicleta de Rebecca para saber precio y hora de recogida.",
      ),
      turn(
        "UserTurnFinal",
        "Ahora mismo está en el banco; te llamamos en un par de horas cuando lo revisemos.",
      ),
    ];
    const esOutcome = extractSpeakerAttributedOutcome(esEvents, true, baseContext);
    expect(esOutcome.classification).toBe("pending_callback");
    expect(esOutcome.errandState).toBe("awaiting_venue_callback");
    expect(esOutcome.callbackWindowText?.toLowerCase()).toContain("un par de horas");
    expect(esOutcome.callbackExpectedUntil).toBe("2026-12-19T12:00:00.000Z");
    expect(esOutcome.followupSection).toBe("Waiting");
    expect(esOutcome.openQuestion).toContain("Taller Norte");
    expect(esOutcome.learnedMemory).toBeUndefined();

    const enEvents = [
      turn("UserTurnFinal", "We'll check the part and call you back in 30 minutes."),
    ];
    const enOutcome = extractSpeakerAttributedOutcome(enEvents, true, baseContext);
    expect(enOutcome.classification).toBe("pending_callback");
    expect(enOutcome.callbackExpectedUntil).toBe("2026-12-19T10:30:00.000Z");
  });

  test("Rule 3: classifies partial confirmation cleanly", () => {
    const events = [
      turn(
        "UserTurnFinal",
        "Tenemos las pastillas listas hoy a las 18:00 por 52,50 €, pero el filtro no llega hasta la semana que viene.",
      ),
    ];
    const outcome = extractSpeakerAttributedOutcome(events, true, baseContext);
    expect(outcome.classification).toBe("partial");
    expect(outcome.errandState).toBe("partial");
    expect(outcome.price).toBe("52,50 €");
    expect(outcome.etaOrTime).toContain("18:00");
    expect(outcome.followupSection).toBe("Needs review");
    expect(outcome.openQuestion).toContain("Partial confirmation");
    expect(outcome.learnedMemory).toBeUndefined();
  });

  test("Rule 3: classifies declined, unanswered, voicemail, and escalated accurately", () => {
    const declined = extractSpeakerAttributedOutcome(
      [turn("UserTurnFinal", "Lo siento, estamos cerrados hoy y sin disponibilidad.")],
      true,
      baseContext,
    );
    expect(declined.classification).toBe("declined");
    expect(declined.errandState).toBe("declined");
    expect(declined.declineReason).toContain("cerrados");
    expect(declined.learnedMemory).toBeUndefined();

    const voicemail = extractSpeakerAttributedOutcome(
      [turn("UserTurnFinal", "Please leave a message after the tone.")],
      true,
      baseContext,
    );
    expect(voicemail.classification).toBe("unanswered");
    expect(voicemail.isVoicemail).toBe(true);

    const noConnect = extractSpeakerAttributedOutcome([], false, baseContext);
    expect(noConnect.classification).toBe("unanswered");
    expect(noConnect.isVoicemail).toBe(false);

    const escalated = extractSpeakerAttributedOutcome(
      [turn("UserTurnFinal", "¿Prefieren pastillas orgánicas o metálicas?")],
      true,
      { ...baseContext, escalated: true, lastEscalationQuestion: "Organic or metallic pads?" },
    );
    expect(escalated.classification).toBe("escalated");
    expect(escalated.errandState).toBe("awaiting_owner_input");
    expect(escalated.openQuestion).toBe("Organic or metallic pads?");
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
    const outcome = extractSpeakerAttributedOutcome(events, true, baseContext);
    expect(outcome.classification).toBe("confirmed");
    expect(outcome.price).toBe("58,50 €");
    expect(outcome.confirmationReference).toBe("REF-222");
    expect(outcome.acceptedTermsSummary).not.toContain("45");
    expect(outcome.acceptedTermsSummary).not.toContain("REF-111");
  });

  test("same-turn venue self-correction supersedes earlier value in chronological order", () => {
    const events = [
      turn("UserTurnFinal", "Son 45 euros... perdón, con IVA son 52,50 euros, todo confirmado."),
    ];
    const outcome = extractSpeakerAttributedOutcome(events, true, baseContext);
    expect(outcome.classification).toBe("confirmed");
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
        "Sí, ponemos sustitución por pastillas orgánicas, confirmado para hoy a las 18:00 por 49 €.",
      ),
    ];
    const outcome = extractSpeakerAttributedOutcome(events, true, baseContext);
    expect(outcome.classification).toBe("confirmed");
    expect(outcome.price).toBe("49 €");
    expect(outcome.etaOrTime).toContain("18:00");
  });
});
