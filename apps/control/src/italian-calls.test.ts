import { describe, expect, test } from "bun:test";
import { applyPublicPersonaSurname, loadBundledPersonas } from "@overseer/personas";
import { settingsCapabilitiesSchema } from "@overseer/protocol";
import { ITALIAN_CALLBACK_HINTS, italianConstraints } from "./italian-calls.ts";
import {
  extractVenuePhoneNumber,
  inferLanguageFromPhoneNumber,
  isPremiumRatePhoneNumber,
  resolveOutboundTargetPersona,
} from "./outbound-errand.ts";
import {
  buildExternalPublicPhoneInstructions,
  buildPhoneCallContextBlock,
} from "./phone-call-prompt.ts";
import {
  codeCandidates,
  conditionCandidates,
  extractSpeakerAttributedOutcome,
  mergeAcceptedTerms,
  quoteCandidates,
  statedFields,
  type PhoneOutcomeExtractionContext,
} from "./phone-outcome-extractor.ts";

const personas = loadBundledPersonas();
const phoneLineSettings = {
  revision: 1,
  inboundPersonaId: "marta-public",
  inboundVoice: null,
  outboundPersonaId: "marta-public",
  outboundVoice: "voice_6b267cbb89148191be1c6856d634b638",
  martaSurname: "Serrano",
  kateSurname: "Vance",
} as Parameters<typeof resolveOutboundTargetPersona>[0]["phoneLineSettings"];

const caller = (phoneNumber: string, targetLanguage: "auto" | "en" | "it-IT") =>
  resolveOutboundTargetPersona({
    targetLanguage,
    phoneNumber,
    goal: "Book a table for two.",
    phoneLineSettings,
  });

describe("who rings an Italian number", () => {
  test("Renata does, in her own voice whatever Marta's setting is", () => {
    expect(caller("+390550000000", "auto")).toEqual({
      targetLanguage: "it-IT",
      personaId: "renata-public",
      personaDisplayName: "Renata Valli",
      voice: null,
    });
    expect(caller("+393330000000", "auto").personaId).toBe("renata-public");
    expect(inferLanguageFromPhoneNumber("+34900111222")).toBe("es-ES");
  });

  test("the persona chosen in Settings answers for a country without a language", () => {
    const settings = { ...phoneLineSettings, outboundPersonaId: "renata-public" };
    expect(
      resolveOutboundTargetPersona({
        targetLanguage: "auto",
        phoneNumber: "+819000000000",
        goal: "Ask.",
        phoneLineSettings: settings,
      }).personaId,
    ).toBe("renata-public");
  });

  test("the language Kate states wins over the country of the number", () => {
    expect(caller("+390550000000", "en").personaId).toBe("kate-public");
    expect(caller("+34960000000", "it-IT").personaId).toBe("renata-public");
  });
});

describe("Italian numbers", () => {
  test("none is read from text, where hours and ratings look like its last digits", () => {
    for (const text of [
      "+39 055 1234567",
      "+390551234567 24 ore su 24",
      "+39 335 121 212 4,7 (325 recensioni)",
      "+39 055 123 45 67 ore 9-18",
      "+39 803 123 325 recensioni",
      "+378 0549 000000 24 ore su 24",
      "+39 800 123 456",
      "+39 02 0121 234 5678",
      "Prenotazioni allo 055 1234567",
      "Cell. 333 1234567",
    ])
      for (const language of ["it-IT", "en", "es-ES", undefined] as const)
        expect([text, extractVenuePhoneNumber(text, [], language)]).toEqual([text, undefined]);
    expect(extractVenuePhoneNumber("+39 055 1234567, +34 912 345 678", [], "it-IT")).toBe(
      "+34912345678",
    );
  });

  test("premium lines are never taken for a venue's number", () => {
    for (const number of ["+39899000000", "+39892000000"])
      expect(isPremiumRatePhoneNumber(number)).toBe(true);
    for (const number of ["+390550000000", "+393330000000", "+39800000000"])
      expect(isPremiumRatePhoneNumber(number)).toBe(false);
  });
});

test("an app from before Renata can still read the settings that list her", () => {
  const catalog = personas.catalog();
  const renata = catalog.find(({ id }) => id === "renata-public")!;
  // Those apps take a persona without a language, but refuse the whole answer over an unknown one.
  expect(renata).not.toHaveProperty("language");
  expect(catalog.find(({ id }) => id === "renata")).not.toHaveProperty("language");
  expect(personas.get("renata").language).toBe("it-IT");
  const { personas: accepted } = settingsCapabilitiesSchema.shape;
  expect(accepted.safeParse(catalog).success).toBe(true);
});

test("she is told about her call in Italian, without Marta's or Kate's rules", () => {
  const { instructions, assistantName } = buildExternalPublicPhoneInstructions({
    persona: personas.get("renata-public"),
    phoneLine: { martaSurname: "Serrano", kateSurname: "Vance" },
    callDirection: "outbound",
    outboundBrief: "Obiettivo: chiedi gli orari di domani.",
    skyphoneSkills: [],
    allowOwnerEscalation: true,
    now: new Date("2026-12-29T09:00:00Z"),
  });
  expect(assistantName).toBe("Renata Valli");
  expect(instructions).toContain("Questa telefonata la fai tu");
  expect(instructions).toContain("B come Bologna");
  expect(instructions).not.toMatch(/\b(?:You placed|Esta llamada|Rebecca's|clienta)\b/u);
  expect(applyPublicPersonaSurname("Sei Renata Valli.", "renata-public", "Conti")).toBe(
    "Sei Renata Conti.",
  );
});

test.each(["it-IT", "es-ES", "en"] as const)(
  "a call in %s is told what it can look up, and who saves a time that was agreed",
  (locale) => {
    const words = {
      "it-IT": [
        "Cosa puoi consultare",
        "Lo fa un subagente con l'app di calendario",
        "I codici usa e getta",
      ],
      "es-ES": [
        "Lo que puedes consultar",
        "Lo hace un subagente con la aplicación de calendario",
        "Los códigos de un solo uso",
      ],
      en: [
        "What you can look up",
        "A subagent does that with her connected calendar app",
        "One-time codes",
      ],
    } as const;
    const [reads, bySubagent, codes] = words[locale];
    for (const callDirection of ["inbound", "outbound"] as const)
      for (const canSaveToCalendar of [true, false])
        for (const goalCall of [true, false]) {
          const rules = buildPhoneCallContextBlock({
            locale,
            callDirection,
            canSaveToCalendar,
            goalCall,
            allowOwnerEscalation: false,
          });
          expect(rules).toContain(reads);
          // Whichever of them there is has any date, and one that is not named is not tried.
          expect(rules).toContain("`read_phone_calendar`");
          expect(rules).toContain("`phone_calendar_list`");
          expect(rules.includes("pa_calendar_create_event")).toBe(canSaveToCalendar && !goalCall);
          expect(rules.includes(bySubagent)).toBe(!canSaveToCalendar && !goalCall);
          expect(rules.includes(codes)).toBe(callDirection === "inbound");
        }
  },
);

test.each(Object.values(ITALIAN_CALLBACK_HINTS))(
  "she finds out which errand an Italian venue rings back about, and is told so in Italian only: %#",
  (inboundCallbackHint) => {
    const { instructions } = buildExternalPublicPhoneInstructions({
      persona: personas.get("renata-public"),
      phoneLine: { martaSurname: "Serrano", kateSurname: "Vance" },
      callDirection: "inbound",
      inboundCallbackHint,
      skyphoneSkills: [],
      allowOwnerEscalation: false,
      now: new Date("2026-12-29T09:00:00Z"),
    });
    expect(inboundCallbackHint).toContain("match_pending_callback");
    expect(instructions).toContain(inboundCallbackHint);
    expect(instructions).not.toContain("do not create another note");
    expect(instructions).not.toContain("prendi il messaggio e riferisci");
    // The host keeps the errand up to date, so a second booking would only be a duplicate.
    expect(instructions).toContain("non creare un altro appunto né un'altra prenotazione");
  },
);

describe("what an Italian venue said", () => {
  const context: PhoneOutcomeExtractionContext = {
    errandId: "errand_it",
    venueName: "Osteria della Civetta",
    phoneNumber: "+390550000000",
    goal: "Chiedi quanto costa il menù degustazione per due e se va ordinato prima.",
    language: "it-IT",
    mandate: { action: "information", partySize: 2, requested: ["price", "notice"] },
    observedAt: "2026-12-29T09:00:00.000Z",
    phoneSessionId: "phone-it",
  };
  type Review = NonNullable<PhoneOutcomeExtractionContext["review"]>;
  const outcomeOf = (
    said: readonly string[],
    review: Partial<Review>,
    mandate: PhoneOutcomeExtractionContext["mandate"] = context.mandate,
  ) =>
    extractSpeakerAttributedOutcome(
      said.map(
        (text, i) =>
          ({
            type: "UserTurnFinal",
            payload: { turnId: `voice:${i}`, text },
          }) as Parameters<typeof extractSpeakerAttributedOutcome>[0][number],
      ),
      true,
      {
        ...context,
        mandate,
        review: {
          evidence: 0,
          commitment: "none",
          ...review,
        } as Review,
      },
    );
  const notice = "va ordinato almeno ventiquattro ore prima.";
  const quote = `Quarantasei euro a testa, e ${notice}`;

  test("a price with the notice the review found is a whole answer", () => {
    const outcome = outcomeOf([quote], {
      verdict: "answered",
      stated: { price: 0 },
      conditions: { minimum: null, notice: { turn: 0, value: `e ${notice}` } },
    });
    expect(outcome.classification).toBe("confirmed");
    expect(outcome.missingAnswers).toEqual([]);
    expect(outcome.notes).toContain(quote);
  });

  test("a code reaches the owner as it was said, never as digits of ours", () => {
    const said =
      "Prenotazione confermata, codice 4702. Sono 100 euro a notte, a parte 3 euro di tassa di soggiorno.";
    const booked = (stated?: Review["stated"]) =>
      outcomeOf(
        [said],
        { verdict: "agreed", commitment: "made", ...(stated && { stated }) },
        { action: "transaction", requested: ["confirmationReference"] },
      );
    const given = booked({ confirmationReference: 0 });
    expect(given.missingAnswers).toEqual([]);
    const none = booked();
    expect(none.missingAnswers).toEqual(["reference number"]);
    for (const outcome of [given, none]) {
      expect(outcome.facts).toEqual([]);
      expect(outcome.confirmationReference).toBeUndefined();
      expect(mergeAcceptedTerms(null, outcome).summary).toBeUndefined();
      expect(outcome.notes).toContain(said);
      expect(outcome.notes).not.toContain("Codes");
    }

    // "Sei" is six and "you are": the code is 318.
    const box = "Il codice della cassettina è tre uno otto, sei a posto così.";
    expect(
      codeCandidates([{ speaker: "venue", text: box }], { goal: "", language: "it-IT" }),
    ).toEqual([]);
    // Nobody asked for it, and the review rests on another turn or could not settle the call.
    for (const verdict of ["answered", "unverified"] as const) {
      const { notes } = outcomeOf(["Certo, può arrivare a mezzanotte.", box, "A domani!"], {
        verdict,
      });
      expect(notes).toContain(box);
      expect(notes).not.toContain("318");
    }
  });

  test("what an earlier call was told is not repeated beside a correction", () => {
    const earlier = {
      price: "45 euros",
      minimum: "almeno quattro persone a 45 euro a testa",
      confirmationReference: "AB12",
    };
    const corrected = outcomeOf(["Mi correggo, sono 35 euro."], {
      verdict: "answered",
      stated: { price: 0 },
    });
    expect(mergeAcceptedTerms(earlier, corrected, "it-IT")).toEqual({});
    const unanswered = { ...corrected, classification: "unanswered" as const };
    expect(mergeAcceptedTerms(earlier, unanswered, "it-IT").price).toBe("45 euros");
  });

  test("a minimum is only one that the review chose, in the venue's words", () => {
    const mandate = {
      action: "information",
      partySize: 2,
      requested: ["price", "minimum"],
    } satisfies PhoneOutcomeExtractionContext["mandate"];
    for (const said of [
      "Ordine minimo 20,50 euro, consegna inclusa.",
      "Per la degustazione minimo 2, anzi no, scusi, minimo quattro persone. Sono 45 euro a testa.",
    ]) {
      const { acceptedTerms, notes } = outcomeOf([said], { verdict: "unverified" }, mandate);
      expect(acceptedTerms).toEqual({});
      expect(notes).toContain(said);
      const values = conditionCandidates([{ speaker: "venue", text: said }], true, true, "it-IT");
      expect(values.map(({ value }) => value)).not.toContain("minimo 20");
      expect(values.every((condition) => !condition.excerpt)).toBe(true);
    }
    const chosen = { turn: 0, value: "minimo quattro persone." };
    const reviewed = outcomeOf(
      ["Per la degustazione minimo 2, anzi no, scusi, minimo quattro persone. Sono 45 euro."],
      { verdict: "answered", stated: { price: 0 }, conditions: { minimum: chosen } },
      mandate,
    );
    expect(reviewed.missingAnswers).toEqual([]);
    expect(reviewed.notes).toContain(chosen.value);
  });

  test("a price reaches the owner in the venue's words, and never as a figure of ours", () => {
    for (const said of [
      "Di solito costa tra venti e trenta euro a persona.",
      "Di solito costa tra 20 e 30 euro a persona.",
      "Il menù viene trenta euro e dieci per il vino.",
      "Per tre notti la camera costa 100 euro a notte.",
      "La bistecca viene 55 euro al chilo.",
      "Sono 45 euro a testa, bevande escluse e coperto di 3 euro a persona.",
    ]) {
      const turns = [{ speaker: "venue", text: said }] as const;
      expect(quoteCandidates(turns, context.mandate, "it-IT")).toEqual([]);
      for (const [verdict, action] of [
        ["answered", "information"],
        ["partial", "information"],
        ["agreed", "transaction"],
      ] as const) {
        const outcome = outcomeOf(
          [said, "Confermato."],
          { verdict, stated: { price: 0 }, ...(verdict === "agreed" && { commitment: "made" }) },
          { action, partySize: 2, requested: ["price"] },
        );
        expect(outcome.missingAnswers).toEqual([]);
        expect(outcome.price).toBeUndefined();
        expect(outcome.acceptedTermsSummary).toBeUndefined();
        expect(mergeAcceptedTerms(null, outcome).summary).toBeUndefined();
        expect(outcome.notes).toContain(said);
        expect(outcome.notes).not.toMatch(/€|total/u);
      }
    }
  });

  test("a requested fact that the review did not find stays missing", () => {
    const outcome = outcomeOf(["Quarantasei euro a testa."], {
      verdict: "answered",
      stated: { price: 0 },
      conditions: { minimum: null, notice: null },
    });
    expect(outcome.classification).toBe("partial");
    expect(outcome.missingAnswers).toEqual(["advance notice"]);
    const part = outcomeOf(
      ["Confermato, venga giovedì alle cinque.", "Il codice del pezzo non glielo so dire."],
      { verdict: "agreed", commitment: "made", stated: { date: 0, etaOrTime: 0 } },
      { action: "transaction", requested: ["date", "etaOrTime", "partNumber"] },
    );
    expect(part.missingAnswers).toEqual(["part number"]);
    expect(part.classification).toBe("partial");
  });

  test("an old part number is not reported, whether or not the new one was given", () => {
    const mandate = { action: "transaction", requested: ["partNumber"] } as const;
    const said = "Prima era SKU AB123, adesso è CD456.";
    const settled = { verdict: "agreed", commitment: "made" } as const;
    const found = outcomeOf(
      [said],
      { ...settled, stated: { partNumber: 0 } },
      { ...mandate, requested: ["partNumber"] },
    );
    expect(found.missingAnswers).toEqual([]);
    expect(found.acceptedTerms?.partNumber).toBeUndefined();
    expect(found.notes).toContain(said);
    const missing = outcomeOf(
      ["Prima era SKU AB123, quello nuovo non glielo so dire."],
      { ...settled, stated: {} },
      { ...mandate, requested: ["partNumber"] },
    );
    expect(missing.missingAnswers).toEqual(["part number"]);
  });

  test("a day and a time given in another turn reach the owner in the venue's words", () => {
    const outcome = outcomeOf(
      ["Giovedì alle cinque è pronto.", "Allora siamo d'accordo."],
      {
        verdict: "agreed",
        commitment: "made",
        evidence: 1,
        stated: { date: 0, etaOrTime: 0 },
      },
      { action: "transaction", requested: ["date", "etaOrTime"] },
    );
    expect(outcome.missingAnswers).toEqual([]);
    expect(outcome.notes).toContain("Giovedì alle cinque è pronto.");
  });

  test("what an Italian venue named reaches the owner, whatever came of the call", () => {
    const room = "La camera costa centoventi euro, tassa di soggiorno esclusa.";
    const agreed = outcomeOf(
      [room, "Prenotazione confermata."],
      { verdict: "agreed", commitment: "made", evidence: 1, supportingTurns: [0, 1] },
      { action: "transaction", requested: ["price"] },
    );
    expect(agreed.notes).toContain(room);
    const day = "Il pezzo arriva giovedì, codice CD456.";
    const said = [day, "Un attimo.", "Eh.", "Sì, sì.", "Il prezzo non glielo so dire."];
    for (const verdict of ["partial", "callback", "changed", "declined", "answered"] as const) {
      const { notes } = outcomeOf(
        said,
        { verdict, evidence: 4, stated: { date: 0, partNumber: 0 } },
        { action: "status", requested: ["date", "price", "partNumber"] },
      );
      expect(notes).toContain(day);
      // Said once, not once for each fact it holds.
      expect(notes.split(day)).toHaveLength(2);
    }
  });

  test("the owner reads the call in the order it was spoken, each thing once", () => {
    for (const [first, asked, last, stated] of [
      [
        "No, aspetti, per venerdì alle nove non ho posto, solo alle otto.",
        "E in terrazza?",
        "In terrazza sì, le confermo il tavolo per due alle nove.",
        { date: 0, etaOrTime: 2 },
      ],
      [
        "Il pezzo costa ottanta euro.",
        "Ottanta euro con il montaggio?",
        "No, montato sono centoventi. Allora confermo.",
        { price: 0 },
      ],
    ] as const) {
      const turns = [first, asked, last];
      for (const review of [
        { verdict: "agreed", commitment: "made" },
        { verdict: "answered", commitment: "none" },
        { verdict: "declined", commitment: "none" },
        { verdict: "callback", commitment: "none" },
        { verdict: "changed", commitment: "possible" },
      ] as const) {
        const { notes } = extractSpeakerAttributedOutcome(
          turns.map(
            (text, i) =>
              ({
                type: i === 1 ? "AssistantTurnFinal" : "UserTurnFinal",
                payload: { turnId: `voice:${i}`, text },
              }) as Parameters<typeof extractSpeakerAttributedOutcome>[0][number],
          ),
          true,
          {
            ...context,
            mandate: { action: "transaction", requested: ["date", "etaOrTime", "price"] },
            review: { evidence: 2, supportingTurns: [2, 0], stated, ...review } as Review,
          },
        );
        expect(notes.indexOf(first)).toBeGreaterThanOrEqual(0);
        expect(notes.indexOf(last)).toBeGreaterThan(notes.indexOf(first));
        expect(notes.split(first)).toHaveLength(2);
        expect(notes.split(last)).toHaveLength(2);
        if (review.verdict === "agreed")
          expect(notes).toEndWith(`Venue: “${first}” Assistant: “${asked}” Venue: “${last}”`);
      }
    }
  });

  const quoted = (
    said: readonly (readonly [speaker: "V" | "A", text: string])[],
    evidence: number,
    supportingTurns: number[] = [],
  ) =>
    extractSpeakerAttributedOutcome(
      said.map(
        ([speaker, text], i) =>
          ({
            type: speaker === "V" ? "UserTurnFinal" : "AssistantTurnFinal",
            payload: { turnId: `voice:${i}`, text },
          }) as Parameters<typeof extractSpeakerAttributedOutcome>[0][number],
      ),
      true,
      {
        ...context,
        review: { verdict: "answered", commitment: "none", evidence, supportingTurns },
      },
    ).notes;

  test("pieces of one sentence are quoted as the sentence they are, whichever one was picked", () => {
    const tax = [
      ["V", "Buongiorno."],
      ["V", "La tassa di soggiorno è 2"],
      ["V", ",50 euro a persona a notte."],
    ] as const;
    const notConfirmed = [
      ["V", "La prenotazione non"],
      ["V", "è confermata. Serve la caparra."],
    ] as const;
    const around = [
      ["V", "La prenotazione non"],
      ["A", "Sì."],
      ["V", "è confermata."],
    ] as const;
    for (const evidence of [1, 2])
      expect(quoted(tax, evidence)).toStartWith(
        "Venue: “Buongiorno. La tassa di soggiorno è 2,50 euro a persona a notte.” Info",
      );
    for (const evidence of [0, 1])
      expect(quoted(notConfirmed, evidence)).toStartWith(
        "Venue: “La prenotazione non è confermata. Serve la caparra.”",
      );
    for (const evidence of [0, 2])
      expect(quoted(around, evidence)).toStartWith(
        "Venue: “La prenotazione non” Assistant: “Sì.” Venue: “è confermata.”",
      );
    // A capital letter after a short reply or trailing dots starts nothing new.
    for (const [first, reply, rest] of [
      ["La caparra non", "Sì.", "È rimborsabile."],
      ["La prenotazione non…", "Mhm.", "È confermata."],
      ["La caparra di 50 euro non…", "50, sì.", "È rimborsabile."],
      ["Il tavolo per le 20 non", "Alle 20, sì.", "È disponibile."],
      ["La prenotazione non...", undefined, "È confermata."],
    ] as const)
      expect(
        quoted([["V", first], ...(reply ? [["A", reply] as const] : []), ["V", rest]], 0),
      ).toStartWith(
        reply
          ? `Venue: “${first}” Assistant: “${reply}” Venue: “${rest}”`
          : `Venue: “${first} ${rest}”`,
      );
    // Whatever was said in between, and even after a full stop that nobody spoke.
    const again = "Mi scusi, la linea è disturbata, può ripetere?";
    for (const first of ["La prenotazione non", "La prenotazione non."])
      for (const evidence of [0, 2])
        expect(
          quoted(
            [
              ["V", first],
              ["A", again],
              ["V", "È confermata."],
            ],
            evidence,
          ),
        ).toContain(`Assistant: “${again}” Venue: “È confermata.”`);
    // An answer comes with its question.
    expect(
      quoted(
        [
          ["V", "Costa ottanta euro"],
          ["A", "Ottanta con il montaggio?"],
          ["V", "No, montato sono centoventi."],
        ],
        2,
      ),
    ).toStartWith(
      "Venue: “Costa ottanta euro” Assistant: “Ottanta con il montaggio?” Venue: “No, montato sono centoventi.” Info",
    );
    const { notes } = outcomeOf(["La prenotazione non", "è confermata."], {
      verdict: "unverified",
      evidence: undefined,
    });
    expect(notes).toContain("Venue: “La prenotazione non è confermata.”");
  });

  test("a yes is never read without what it was said to", () => {
    // The venue confirms that this code has expired.
    const expired = [
      ["V", "Pronto."],
      ["A", "Buonasera, mi conferma che è scaduto il codice della mail?"],
      ["V", "Mi legge cosa c'è scritto?"],
      ["A", "Per entrare digiti 4720."],
      ["V", "Sì, esatto, è quello."],
      ["A", "Grazie, buona serata."],
    ] as const;
    expect(quoted(expired, 4, [4])).toBe(
      expired
        .map(([speaker, text]) => `${speaker === "V" ? "Venue" : "Assistant"}: “${text}”`)
        .join(" ") + " Information only. No new commitment.",
    );

    const old = "Per entrare digiti 4720.";
    const yes = "Sì, esatto, confermo.";
    for (const asked of [
      [["A", "Nella mail invece leggo 4702. Mi conferma 4702?"]],
      [
        ["A", "Nella mail invece leggo 4702."],
        ["V", "Mhm."],
        ["A", "Me lo conferma?"],
      ],
    ] as const) {
      const said = [
        ["V", "Buongiorno."],
        ["A", "Buongiorno."],
        ["V", old],
        ...asked,
        ["V", yes],
      ] as const;
      // Also if the review overlooks the yes, or relies on something said after it.
      for (const picked of [[said.length - 1, 2], [2], [said.length, 2]]) {
        const notes = quoted([...said, ["V", "Colazione dalle otto."]], picked[0]!, picked);
        expect(notes).toContain(old);
        expect(notes.indexOf("4702")).toBeGreaterThan(notes.indexOf(old));
        expect(notes.indexOf(yes)).toBeGreaterThan(notes.indexOf("4702"));
      }
    }
  });

  test("a price that was corrected does not come back with the condition said beside it", () => {
    const old = "Il menù viene 45 euro a persona e va prenotato con almeno un giorno di anticipo.";
    const corrected = "Ah, per sabato mi correggo, sono 60 euro a persona.";
    const outcome = outcomeOf([old, corrected], {
      verdict: "answered",
      evidence: 1,
      stated: { price: 1 },
      conditions: { minimum: null, notice: { turn: 0, value: old } },
    });
    expect(outcome.classification).toBe("confirmed");
    expect(outcome.missingAnswers).toEqual([]);
    expect(outcome.notes).toContain(`Venue: “${old} ${corrected}”`);
    expect(outcome.acceptedTermsSummary).toBeUndefined();
    const partial = outcomeOf([old, corrected], {
      verdict: "partial",
      evidence: 0,
      supportingTurns: [0, 1],
    });
    expect(partial.notes).toContain(`Venue: “${old} ${corrected}”`);
    const alone = [
      outcome.facts,
      mergeAcceptedTerms(null, outcome, "it-IT"),
      partial.openQuestion,
      partial.followupEntry,
    ];
    expect(JSON.stringify(alone)).not.toContain("45");
  });

  const awaited = (callbackWithin?: number) =>
    outcomeOf(["Il codice è 4702. La richiamo tra venti minuti."], {
      verdict: "callback",
      ...(callbackWithin ? { callbackWithin } : {}),
    });

  test("a promised call back is awaited for as long as the review says", () => {
    const soon = awaited(20);
    expect(soon).toMatchObject({
      classification: "pending_callback",
      callbackExpectedUntil: "2026-12-29T09:20:00.000Z",
    });
    // The minutes are an estimate, so the owner reads what the venue said and no promise of ours.
    expect(soon.callbackWindowText).toBeUndefined();
    expect(soon.notes).toContain("La richiamo tra venti minuti.");
    expect(`${soon.openQuestion} ${soon.followupEntry}`).not.toMatch(/\d|within/u);
    expect(awaited(90).callbackExpectedUntil).toBe("2026-12-29T10:30:00.000Z");
    // Without a time from the venue the usual wait applies.
    expect(awaited().callbackExpectedUntil).toBe("2026-12-29T13:00:00.000Z");
  });

  test("the review looks for what no pattern finds in Italian", () => {
    const mandate = {
      action: "status",
      requested: ["date", "price", "partNumber", "confirmationReference"],
    } as const;
    expect(statedFields({ ...mandate, requested: [...mandate.requested] }, "it-IT")).toEqual([
      "date",
      "price",
      "partNumber",
      "confirmationReference",
    ]);
    // In the other languages it looks only for the day and the time.
    expect(
      statedFields({ ...mandate, requested: [...mandate.requested, "etaOrTime"] }, "es-ES"),
    ).toEqual(["date", "etaOrTime"]);
  });
});

const errandRules = (action: "information" | "transaction", maxBudgetEur?: number) =>
  italianConstraints(false, {
    mandate: { action },
    // Permission to book is there either way, and is no limit.
    policy: { permittedActions: ["booking"], maxBudgetEur },
  }).join("\n");

test("ordinary charges are accepted only where the owner set no limits", () => {
  expect(errandRules("transaction")).toContain("coperto");
  expect(errandRules("transaction", 30)).not.toContain("coperto");
  expect(errandRules("transaction", 30)).toContain("Prima di accettare un prezzo, un supplemento");
  // An enquiry accepts nothing.
  expect(errandRules("information")).not.toContain("coperto");
});

test("a booking may get the owner's contact details, an enquiry may not", () => {
  expect(errandRules("transaction")).toContain("read_personal_reference");
  expect(errandRules("transaction", 30)).toContain("read_personal_reference");
  expect(errandRules("information")).not.toContain("read_personal_reference");
});
