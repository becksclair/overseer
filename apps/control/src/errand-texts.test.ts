import { afterEach, describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { errandTexts } from "./errand-texts.ts";
import { goalTexts } from "./goal-texts.ts";
import { Ledger } from "./ledger.ts";
import {
  OutboundErrandOrchestrator,
  type OutboundErrandOrchestratorOptions,
} from "./outbound-errand.ts";

ownClock();

const now = new Date("2026-12-22T17:00:00.000Z");
const phone = "+34960000000";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Every text by the path to it. What stands in for a number or a list only has to be printable. */
function written(texts: object, path = ""): [string, string][] {
  return Object.entries(texts).flatMap(([key, text]): [string, string][] => {
    const at = path + key;
    if (typeof text === "string") return [[at, text]];
    if (typeof text !== "function") return written(text, `${at}.`);
    const isOfList = at === "outcome.and" || at === "outcome.quotes" || at === "question.confirm";
    if (isOfList) return [[at, text(["uno", "dos", "tres"])]];
    if (at === "payment.checking")
      return [true, false].map((isBooked) => [`${at} ${isBooked}`, text("uno", { isBooked })]);
    return [[at, at === "call.state" ? text("failed") : text("uno", "dos", "tres")]];
  });
}

const given = (text: string) => text.match(/\b(?:uno|dos|tres)\b/gu)?.toSorted() ?? [];

test.each([
  ["an errand", errandTexts],
  ["a goal", goalTexts],
])(
  "a Spanish owner reads nothing of %s in English, and nothing that it gave is lost",
  (_, texts) => {
    const english = new Map(written(texts("en")));
    const spanish = written(texts("es-ES"));
    expect(spanish.map(([path]) => path)).toEqual([...english.keys()]);
    for (const [path, text] of spanish) {
      expect(text, path).not.toBe(english.get(path)!);
      expect(given(text), path).toEqual(given(english.get(path)!));
    }
  },
);

test("a message to a contact who is no longer known still reads as Spanish", () => {
  const { message, stoppedMessage } = goalTexts("es-ES");
  for (const states of [message, stoppedMessage])
    for (const state of ["sent", "failed", "checking"] as const) {
      expect(states[state]("", "Hola")).toMatch(/ al contacto\b/u);
      expect(states[state]("Ana", "Hola")).toMatch(/ a Ana\b/u);
    }
});

test("names what is open one after the other", () => {
  const { and } = errandTexts("es-ES").outcome;
  expect(and([])).toBe("");
  expect(and(["el precio"])).toBe("el precio");
  expect(and(["el precio", "el mínimo", "la antelación"])).toBe(
    "el precio, el mínimo y la antelación",
  );
});

/** One errand of a Spanish and one of an English owner in the same Overseer. */
function owners(
  errand: Partial<Parameters<Ledger["phoneErrands"]["createErrand"]>[0]>,
  options: Pick<
    OutboundErrandOrchestratorOptions,
    "timeZone" | "ownerTimeZone" | "phoneLineControl"
  > = {},
) {
  const ledger = new Ledger(":memory:");
  const chats: { sessionId?: string | undefined; text: string }[] = [];
  const errands = new OutboundErrandOrchestrator({
    store: ledger.phoneErrands,
    now: () => now,
    ...options,
    schedulerIntervalMs: 0,
    getPhoneLineSettings: () => ledger.phoneLineSettings(),
    ownerLocale: (sessionId) => (sessionId === "spanish" ? "es-ES" : "en"),
    deliverOwnerChat: async ({ sessionId, text }) => {
      chats.push({ sessionId, text });
      return { delivered: true, persisted: true, liveClients: 1, pushSent: false };
    },
  });
  cleanups.push(() => {
    errands.close();
    ledger.close();
  });
  for (const originatingSessionId of ["spanish", "english"])
    ledger.phoneErrands.createErrand({
      errandId: `errand-${originatingSessionId}`,
      originatingSessionId,
      venueName: "Óptica Sur",
      normalizedPhone: phone,
      goal: "Preguntar por las gafas",
      createdAt: "2026-12-22T10:00:00.000Z",
      state: "awaiting_venue_callback",
      ...errand,
    });
  const item = (of: string) => {
    const items = ledger.phoneErrands
      .listInboxItems({ nowIso: now.toISOString() })
      .filter(({ sessionId }) => sessionId === of);
    expect(items).toHaveLength(1);
    return items[0]!;
  };
  return { errands, chats, item };
}

describe("each owner reads in their own language", () => {
  test("that the venue never rang back", async () => {
    const { errands, chats, item } = owners({
      callbackExpectedUntil: "2026-12-22T12:00:00.000Z",
      retryCount: 1,
      policy: { maxRetryAttempts: 1 },
    });
    await errands.processScheduledWork(now);
    expect(item("spanish")).toMatchObject({
      title: "Óptica Sur — Sin respuesta confirmada",
      summary:
        "No se pudo confirmar ninguna respuesta de Óptica Sur en el plazo esperado para «Preguntar por las gafas». Revísalo.",
      lockScreenSummary: "Sin respuesta confirmada del local",
      openItems: ["Sin respuesta confirmada del local — mira si llamaron o vuelve a preguntar"],
    });
    expect(item("english")).toMatchObject({
      title: "Óptica Sur — No confirmed answer",
      lockScreenSummary: "No confirmed answer from the venue",
    });
    const heading = (of: string) =>
      chats.filter(({ sessionId }) => sessionId === of).map(({ text }) => text.split("\n")[0]);
    expect(heading("spanish")).toEqual(["Sin respuesta confirmada — Óptica Sur (por revisar)"]);
    expect(heading("english")).toEqual(["No confirmed answer — Óptica Sur (Needs review)"]);
  });

  test("that a restart cut off a call", () => {
    const { errands, chats, item } = owners({ state: "active", activePhoneSessionId: "phone" });
    errands.recoverOnStartup();
    expect(chats).toContainEqual({
      sessionId: "spanish",
      text: `Óptica Sur — Llamada interrumpida
- Objetivo: Preguntar por las gafas
- Número: ${phone}
- Notas: ${errandTexts("es-ES").inbox.cutOffOnCall}`,
    });
    expect(item("spanish")).toMatchObject({
      title: "Óptica Sur — Llamada interrumpida",
      summary: errandTexts("es-ES").inbox.cutOffOnCall,
      lockScreenSummary: "Un encargo telefónico se interrumpió",
      actions: [{ id: "open", label: "Abrir" }],
    });
    expect(item("english")).toMatchObject({
      title: "Óptica Sur — Call cut off",
      summary: errandTexts("en").inbox.cutOffOnCall,
      actions: [{ id: "open", label: "Open" }],
    });
  });

  test("what a call asks them, with nothing around it that is meant for the models", async () => {
    const { errands, chats } = owners(
      { state: "confirmed" },
      {
        phoneLineControl: {
          snapshot: () => ({
            connected: true,
            deviceId: "line",
            callState: null,
            updatedAt: null,
          }),
          isCellularCallInProgress: () => false,
          onCallStateChange: () => () => {},
          placeCall: async () => ({ ok: true, commandId: "call", timestamp: now.toISOString() }),
        },
      },
    );
    const placed = await errands.executeOutboundErrand("spanish", {
      goal: "Reservar una mesa",
      venueName: "Taberna del Mar",
      phoneNumber: "+34960000001",
    });
    expect(placed.status).toBe("dialing");
    errands.claimPendingOutboundCall({
      phoneSessionId: "call",
      dialedNumber: "+34960000001",
      callDirection: "outbound",
    });
    for (const [summary, question] of [
      ["Solo queda la terraza.", "¿Te vale la terraza?"],
      ["¿Te vale la terraza?", "¿Te vale la terraza?"],
      ["", ""],
    ] as const)
      await errands.handleOwnerEscalation({
        escalationId: crypto.randomUUID(),
        sessionId: "call",
        summary,
        question,
        urgency: summary ? "high" : "normal",
        createdAt: now.toISOString(),
      });
    expect(chats).toEqual([
      {
        sessionId: "spanish",
        text: "Pregunta urgente sobre la llamada a Taberna del Mar:\nSolo queda la terraza.\n¿Te vale la terraza?",
      },
      {
        sessionId: "spanish",
        text: "Pregunta urgente sobre la llamada a Taberna del Mar:\n¿Te vale la terraza?",
      },
      {
        sessionId: "spanish",
        text: "Pregunta sobre la llamada a Taberna del Mar:\nEsto necesita tu decisión.\nDime cómo sigo.",
      },
    ]);
  });

  test("what is missing before a call", async () => {
    const { errands, chats } = owners({ state: "confirmed" });
    for (const sessionId of ["spanish", "english"])
      await errands.executeOutboundErrand(sessionId, {
        goal: "Reservar una mesa",
        venueName: "Taberna del Mar",
      });
    expect(chats).toEqual([
      {
        sessionId: "spanish",
        text: "Pregunta sobre la llamada a Taberna del Mar:\nAntes de llamar a Taberna del Mar (Reservar una mesa): no he podido averiguar todo lo que necesito.\n¿Me confirmas el teléfono de Taberna del Mar para que pueda llamar?",
      },
      {
        sessionId: "english",
        text: "Question about the call to Taberna del Mar:\nBefore calling Taberna del Mar (Reservar una mesa), I could not find out everything I need.\nCould you confirm the phone number for Taberna del Mar so I can place the call?",
      },
    ]);
  });

  test("that they called it off, in the words that they tapped", async () => {
    const { errands, item } = owners({ state: "awaiting_owner_input" });
    for (const [sessionId, label] of [
      ["spanish", errandTexts("es-ES").action.no],
      ["english", errandTexts("en").action.no],
    ] as const) {
      const { cardId, revision, singleUseNonce } = errands.store.createDecisionCard({
        errandId: `errand-${sessionId}`,
        sessionId,
        title: "Óptica Sur",
        question: "¿Aceptas 95 euros?",
        lockScreenPrompt: "Óptica",
        urgency: "normal",
        options: [{ id: "no", label, kind: "no", value: "No, cancel" }],
        allowFreeText: true,
        createdAt: now.toISOString(),
      });
      await errands.answerDecisionCard({
        cardId,
        revision,
        singleUseNonce,
        selectedOptionId: "no",
        clientRequestId: sessionId,
      });
    }
    expect(item("spanish").summary).toBe("Encargo cancelado como pediste: No, cancela");
    expect(item("english").summary).toBe("Errand cancelled per owner instruction: No, cancel");
  });

  // The venue opens at nine in Madrid, which is another time for everybody else.
  const madrid = { openMinuteOfDay: 540, closeMinuteOfDay: 1_020, timezone: "Europe/Madrid" };
  const host = process.env.TZ;
  afterEach(() => {
    if (host === undefined) delete process.env.TZ;
    else process.env.TZ = host;
  });

  test.each([
    [
      "their own clock",
      { timeZone: "Asia/Tokyo", ownerTimeZone: () => "America/New_York" },
      "3:00 (America/New_York)",
      "03:00 (America/New_York)",
    ],
    [
      "that of the phone line until a device has told theirs",
      { timeZone: "Asia/Tokyo", ownerTimeZone: () => undefined },
      "17:00 (Asia/Tokyo)",
      "17:00 (Asia/Tokyo)",
    ],
    [
      "that of the computer if nothing else is known",
      {},
      "13:30 (Asia/Kolkata)",
      "13:30 (Asia/Kolkata)",
    ],
  ])("when a call was planned, by %s", async (_, zones, inSpanish, inEnglish) => {
    process.env.TZ = "Asia/Kolkata";
    const { errands, item } = owners(
      {
        state: "scheduled_retry",
        nextRetryAt: "2026-12-21T08:00:00.000Z",
        policy: { maxRetryAttempts: 1, businessHoursWindow: madrid },
      },
      zones,
    );
    await errands.processScheduledWork(now);
    expect(item("spanish").summary).toBe(
      `Aún no se ha llamado. El teléfono no pudo hacer la llamada a tiempo. La llamada estaba prevista para el lunes, 21 de diciembre de 2026, ${inSpanish}. Se hará cuando el teléfono esté disponible y el local abierto.`,
    );
    expect(item("english").summary).toContain(
      `The call was planned for Mon, 21 Dec 2026, ${inEnglish}.`,
    );
  });

  test("when a call will go out, by their own clock", async () => {
    const { errands, item } = owners(
      { state: "confirmed" },
      { timeZone: "Asia/Tokyo", ownerTimeZone: () => "America/New_York" },
    );
    for (const sessionId of ["spanish", "english"])
      await errands.executeOutboundErrand(sessionId, {
        goal: "Preguntar cuánto cuesta el menú",
        venueName: "Taberna del Mar",
        phoneNumber: "+34960000001",
        mandate: { action: "information", requested: ["price"] },
        targetLanguage: "es-ES",
        policy: { businessHoursWindow: madrid },
      });
    expect(item("spanish")).toMatchObject({
      summary:
        "Está cerrado ahora. La llamada queda programada para el miércoles, 23 de diciembre de 2026, 3:00 (America/New_York).",
      openItems: [
        "Llamada programada: miércoles, 23 de diciembre de 2026, 3:00 (America/New_York)",
      ],
    });
    expect(item("english").summary).toBe(
      "Outside business hours; scheduled to dial at Wed, 23 Dec 2026, 03:00 (America/New_York).",
    );
  });
});

test("Italian reports use a weekday naturally even when it is Sunday", () => {
  const day = "domenica 3 gennaio";
  const texts = errandTexts("it-IT");
  expect(texts.appointment.saved(day)).toBe(
    "L’appuntamento di domenica 3 gennaio è nel tuo calendario.",
  );
  expect(texts.answered.callsAt("Da Gino", day)).toBe(
    "Ho la tua risposta e chiamerò Da Gino domenica 3 gennaio.",
  );
  expect(texts.inbox.lineAway(day)).toBe(
    "La linea telefonica non è disponibile da domenica 3 gennaio.",
  );
  expect(goalTexts("it-IT").call.callback(day)).toBe(
    "Se non richiamano, controllo domenica 3 gennaio",
  );
});
