import { describe, expect, test } from "bun:test";
import { applyPublicPersonaSurname, loadBundledPersonas } from "@overseer/personas";
import { settingsCapabilitiesSchema } from "@overseer/protocol";
import { italianAmounts } from "./italian-speech.ts";
import {
  extractVenuePhoneNumber,
  inferLanguageFromPhoneNumber,
  isPremiumRatePhoneNumber,
  resolveOutboundTargetPersona,
} from "./outbound-errand.ts";
import { buildExternalPublicPhoneInstructions } from "./phone-call-prompt.ts";
import {
  extractSpeakerAttributedOutcome,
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

const find = (text: string) => extractVenuePhoneNumber(text, [], "it-IT");

describe("Italian numbers", () => {
  test("a landline keeps the zero it is dialled with, a mobile has none", () => {
    expect(find("Prenotazioni allo 055 000 0000")).toBe("+390550000000");
    expect(find("Cell. 333 000 0000")).toBe("+393330000000");
    expect(find("Tel. +39 055 0000000")).toBe("+390550000000");
    expect(find("055/0000000")).toBe("+390550000000");
    expect(find("06 00 00 00 00")).toBe("+390600000000");
  });

  test("what stands beside a number is not taken for part of it", () => {
    expect(find("333 0000000 24 ore su 24")).toBe("+393330000000");
    expect(find("055 000000 24 ore su 24")).toBe("+39055000000");
    expect(find("Aperto 09.00-18.00, tel. 333 0000000")).toBe("+393330000000");
    expect(find("Aperto 09.00 18.00")).toBeUndefined();
    expect(find("Chiusi dal 02/01/2027, riapriamo il 07.01.2027")).toBeUndefined();
  });

  test("a number is only read when it is certain where it ends", () => {
    for (const [text, number] of [
      ["+39 055 1234567 09.00-18.00", "+390551234567"],
      ["+39 055 123456 9-13 15-19", "+39055123456"],
      ["+39 055 12345 10-13 15-19", "+3905512345"],
      ["+39 055 123456 24 ore su 24", "+39055123456"],
      ["+39 055 123456 24/7", "+39055123456"],
      ["+39 055 1234567 12/01/2027", "+390551234567"],
      ["+39 333 1234567 055 1234567", "+393331234567"],
      ["055 1234567 333 1234567", "+390551234567"],
      ["+39 (055) 1234567", "+390551234567"],
      ["+39 055/1234567", "+390551234567"],
      ["Numero verde 800 000 000", "+39800000000"],
      ["+39 055 123456 3 piani", undefined],
      ["+39 055 123456 50122 Firenze", undefined],
      ["+39 055 1234567/8", undefined],
      ["+39 333 1234", undefined],
      ["Ordine 055-2026-12-29", undefined],
    ] as const)
      expect([text, find(text)]).toEqual([text, number]);
    expect(extractVenuePhoneNumber("+39 055 1234567 09.00-18.00", [])).toBe("+390551234567");
    expect(extractVenuePhoneNumber("+34 912 345 678", [], "it-IT")).toBe("+34912345678");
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

describe("what an Italian venue said", () => {
  test("amounts are read with what they are for", () => {
    for (const [said, amount] of [
      ["sono ventiquattro e cinquanta a testa", "24,50 euro per person"],
      ["la bistecca viene cinquantacinque euro al chilo", "55 euro per kilo"],
      ["il tartufo fa sei euro all'etto", "6 euro per 100 g"],
      ["sei euro l'etto", "6 euro per 100 g"],
      ["cinquantacinque euro per chilo", "55 euro per kilo"],
      ["centoventi euro in tutto", "120 euro"],
      ["milleduecento euro in tutto", "1200 euro"],
      ["duemila e cinquanta euro", "2050 euro"],
      ["mille euro e cinquanta", "1000,50 euro"],
      ["Grazie mille, sono venti euro", "Grazie mille, sono 20 euro"],
      ["quarantacinque euro e cinquanta per il menù", "45,50 euro"],
      ["quarantacinque euro e due coperti inclusi", "45 euro e 2 coperti"],
      ["quarantacinque euro e dieci minuti di attesa", "45 euro e 10 minuti"],
    ] as const)
      expect(italianAmounts(said)).toContain(amount);
  });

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
          price:
            quoteCandidates(
              said.map((text) => ({ speaker: "venue", text })),
              mandate,
              "it-IT",
            )[0] ?? null,
          ...review,
        } as Review,
      },
    );
  const notice = "va ordinato almeno ventiquattro ore prima.";
  const quote = `Quarantasei euro a testa, e ${notice}`;

  test("a price with the notice the review found is a whole answer", () => {
    const outcome = outcomeOf([quote], {
      verdict: "answered",
      priceBasis: "each",
      conditions: { minimum: null, notice: { turn: 0, value: `e ${notice}` } },
    });
    expect(outcome.classification).toBe("confirmed");
    expect(outcome.missingAnswers).toEqual([]);
    expect(outcome.notes).toContain("€92 for 2");
    expect(outcome.notes).toContain(notice);
  });

  test("a requested fact that the review did not find stays missing", () => {
    const outcome = outcomeOf(["Quarantasei euro a testa."], {
      verdict: "answered",
      priceBasis: "each",
      conditions: { minimum: null, notice: null },
    });
    expect(outcome.classification).toBe("partial");
    expect(outcome.missingAnswers).toEqual(["advance notice"]);
    const part = outcomeOf(
      ["Confermato, venga giovedì alle cinque.", "Il codice del pezzo non glielo so dire."],
      { verdict: "agreed", commitment: "made", price: null, stated: { date: 0, etaOrTime: 0 } },
      { action: "transaction", requested: ["date", "etaOrTime", "partNumber"] },
    );
    expect(part.missingAnswers).toEqual(["part number"]);
    expect(part.classification).toBe("partial");
  });

  test("an old part number is not reported, whether or not the new one was given", () => {
    const mandate = { action: "transaction", requested: ["partNumber"] } as const;
    const said = "Prima era SKU AB123, adesso è CD456.";
    const settled = { verdict: "agreed", commitment: "made", price: null } as const;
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

  test("a cover charge named with the price reaches the owner", () => {
    const said = "Quarantacinque euro a testa, bevande escluse e coperto di tre euro a persona.";
    for (const verdict of ["answered", "partial"] as const)
      expect(
        outcomeOf(
          [said],
          { verdict, priceBasis: "each" },
          {
            action: "information",
            partySize: 2,
            requested: ["price"],
          },
        ).notes,
      ).toContain(said);
  });

  test("a day and a time given in another turn reach the owner in the venue's words", () => {
    const outcome = outcomeOf(
      ["Giovedì alle cinque è pronto.", "Allora siamo d'accordo."],
      {
        verdict: "agreed",
        commitment: "made",
        evidence: 1,
        price: null,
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
        { verdict, evidence: 4, price: null, stated: { date: 0, partNumber: 0 } },
        { action: "status", requested: ["date", "price", "partNumber"] },
      );
      expect(notes).toContain(day);
      // Said once, not once for each fact it holds.
      expect(notes.split(day)).toHaveLength(2);
    }
  });

  const awaited = (callbackWithin?: number) =>
    outcomeOf(["Il codice è 4702. La richiamo tra venti minuti."], {
      verdict: "callback",
      price: null,
      ...(callbackWithin ? { callbackWithin } : {}),
    });

  test("a promised call back is awaited for as long as the review says", () => {
    expect(awaited(20)).toMatchObject({
      classification: "pending_callback",
      callbackWindowText: "within 20 minutes",
      callbackExpectedUntil: "2026-12-29T09:20:00.000Z",
    });
    expect(awaited(90).callbackExpectedUntil).toBe("2026-12-29T10:30:00.000Z");
    expect(awaited(2_880).callbackWindowText).toBe("within 2 days");
    // Without a time from the venue the usual wait applies, and no window is claimed.
    expect(awaited().callbackExpectedUntil).toBe("2026-12-29T13:00:00.000Z");
    expect(awaited().callbackWindowText).toBeUndefined();
  });

  test("a price by weight is never multiplied by the party", () => {
    for (const priceBasis of ["each", "total", undefined] as const) {
      const { notes } = outcomeOf(
        ["La bistecca viene cinquantacinque euro al chilo."],
        { verdict: "answered", priceBasis },
        { action: "information", partySize: 2, requested: ["price"] },
      );
      expect(notes).toContain("55 euro per kilo");
      expect(notes).not.toMatch(/110|per person|for 2/u);
    }
  });

  test("the review looks for what no pattern finds in Italian", () => {
    const mandate = { action: "status", requested: ["date", "price", "partNumber"] } as const;
    expect(statedFields({ ...mandate, requested: [...mandate.requested] }, "it-IT")).toEqual([
      "date",
      "partNumber",
    ]);
    expect(statedFields({ ...mandate, requested: [...mandate.requested] }, "es-ES")).toEqual([]);
  });
});
