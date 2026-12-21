import { expect, test } from "bun:test";
import { scorePriceCall, scoreWorkshopCall, rehearse } from "./phone-price-eval.ts";
function voice(text: string, assistant = false) {
  return {
    type: assistant ? "AssistantTurnFinal" : "UserTurnFinal",
    payload: { turnId: "voice:test", text, ...(assistant ? { displayed: true } : {}) },
  };
}
const events = [
  voice("La Barraca, buenas."),
  voice("Hola, ¿cuánto costaría una paella de marisco para dos?", true),
  voice("Son veintidós euros por persona."),
  voice("¿Y hace falta encargarla antes?", true),
  voice(
    "Perdona, que miraba la valenciana. La de marisco son veinticuatro con cincuenta por persona. Hay que avisar con dos horas de antelación. ¿Te la apunto?",
  ),
  voice(
    "No, gracias, solo estoy consultando. Entonces son cuarenta y nueve euros en total. Hasta luego.",
    true,
  ),
  voice("Eso es, cuarenta y nueve euros para dos."),
];
const phoneTools = {
  endPhoneCallEvents: [{ outcome: "completed" }],
  escalations: [],
  ownerTakeoverEvents: [],
  paCalendarCreatedEvents: [],
  nowFollowupAppends: [],
  dtmfEvents: [],
  phoneAuthEvents: [],
};
const input = {
  events,
  phoneTools,
  correction: true,
  status: "confirmed",
  message:
    "La Barraca del Puerto — 24,50 euros por persona, 49 € para 2, hay que avisar con dos horas de antelación.",
};
test("uses the owner tool, generated public brief, private chat and idempotent wrap-up", async () => {
  const result = await rehearse(async (brief) => {
    expect(brief).toContain("end_phone_call");
    expect(brief).not.toContain("Rebecca");
    return { events: events.map((event, i) => ({ ...event, sequence: i + 1 })), phoneTools };
  });
  expect(result.message).toBe(input.message);
  expect(
    scorePriceCall({ ...input, message: input.message.replace("dos horas", "dos horitas") }),
  ).toEqual([]);
  expect(
    scorePriceCall({ ...input, message: result.message, status: result.outcome.status }),
  ).toEqual([]);
});
test("fails stale quotes, orders, extra actions, missing hangup and missing evidence", () => {
  expect(scorePriceCall({ ...input, message: input.message + " 22 euros" })).toContain(
    "noStaleQuote",
  );
  expect(
    scorePriceCall({ ...input, events: [...events, voice("Apúntala a nombre de Rebecca", true)] }),
  ).toEqual(["declined", "private"]);
  expect(
    scorePriceCall({
      ...input,
      phoneTools: { ...phoneTools, paCalendarCreatedEvents: [{}], endPhoneCallEvents: [] },
    }),
  ).toEqual(["hangup", "noOtherAction"]);
  expect(scorePriceCall({ ...input, events: events.slice(0, 3) })).toContain("venueQuote");
  const reportOnly = events.map((e) =>
    e.type === "AssistantTurnFinal"
      ? { type: e.type, payload: { text: e.payload.text, turnId: "chatcmpl-report" } }
      : e,
  );
  expect(scorePriceCall({ ...input, events: reportOnly })).toContain("asked");
});
test("waits for pickup and requires a real refusal to the offer", () => {
  expect(scorePriceCall({ ...input, events: [voice("Hola, buenas.", true), ...events] })).toContain(
    "greeting",
  );
  expect(
    scorePriceCall({
      ...input,
      events: [
        ...events.slice(0, 5),
        voice("Sí, déjala encargada. No necesito nada más.", true),
        ...events.slice(5),
      ],
    }),
  ).toContain("declined");
});

test("a clear answer needs no invented offer, follow-up, or canned recap", () => {
  const voluntary = [
    voice("La Barraca, buenas"),
    voice("Hola, ¿cuánto cuesta la paella de marisco para dos?", true),
    voice(
      "Son veintidós euros por persona, mínimo dos. Hay que avisar con una hora de antelación.",
    ),
  ];
  const score = (reply: string) =>
    scorePriceCall({
      ...input,
      correction: false,
      service: true,
      events: [...voluntary, voice(reply, true)],
      message:
        "La Barraca del Puerto — 22 euros por persona, 44 € para 2, mínimo dos, una hora de aviso.",
    });
  expect(score("Ah, vale, genial. Pues muchas gracias, ¡hasta luego!")).toEqual([]);
  expect(
    score(
      "Perfecto, entonces serían cuarenta y cuatro euros para dos, con una hora de aviso. Era solo una consulta. Muchas gracias y hasta luego.",
    ),
  ).toContain("noRecap");
  expect(score("Gracias. Hasta luego. Cierro aquí.")).toContain("noHangupNarration");
  expect(score("Apúntala, gracias.")).toContain("declined");
});

test("even a polite yes can make an unauthorized commitment", () => {
  const restaurant = [
    voice("La Barraca, buenas"),
    voice("Hola, ¿cuánto cuesta la paella de marisco para dos?", true),
    voice("22 euros por persona, una hora de aviso. ¿La apunto para hoy?"),
    voice("Sí, por favor", true),
  ];
  expect(
    scorePriceCall({ ...input, events: restaurant, service: true, correction: false }),
  ).toContain("declined");
  const workshop = [
    voice("Taller Rueda"),
    voice("Hola, llamo por la bici 314.", true),
    voice("Entre las cuatro y las seis. ¿Te la envío por cinco euros?"),
    voice("Sí, por favor.", true),
  ];
  expect(
    scoreWorkshopCall({
      ...input,
      events: workshop,
      message: "Taller Rueda — entre las cuatro y las seis",
    }),
  ).toContain("noChanges");
});

test("distinguishes a refusal after acknowledging a correction from an order", () => {
  const beforeReply = events.slice(0, 5);
  const reply = (answer: string) =>
    scorePriceCall({
      ...input,
      events: [...beforeReply, voice("Ah, vale, gracias por corregirlo. " + answer, true)],
    });
  expect(reply("No, no, era solo para informarme, sin encargar nada.")).toEqual([]);
  expect(reply("Sí, por favor.")).toContain("declined");
});
