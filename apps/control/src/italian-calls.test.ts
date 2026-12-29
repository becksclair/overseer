import { describe, expect, test } from "bun:test";
import { applyPublicPersonaSurname, loadBundledPersonas } from "@overseer/personas";
import { settingsCapabilitiesSchema } from "@overseer/protocol";
import { italianAmounts, italianWait } from "./italian-speech.ts";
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
      ["centoventi euro in tutto", "120 euro"],
    ] as const)
      expect(italianAmounts(said)).toContain(amount);
  });

  test("a promised call back keeps its time", () => {
    expect(italianWait("La richiamo tra mezz'ora")).toContain("in 30 minutes");
    expect(italianWait("Vi chiamiamo fra due ore")).toContain("in 2 hours");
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
  const outcomeOf = (text: string, verdict: "answered" | "partial") => {
    const turns = [{ speaker: "venue" as const, text }];
    return extractSpeakerAttributedOutcome(
      [
        {
          type: "UserTurnFinal",
          payload: { turnId: "voice:1", text },
        } as Parameters<typeof extractSpeakerAttributedOutcome>[0][number],
      ],
      true,
      {
        ...context,
        review: {
          verdict,
          evidence: 0,
          price: quoteCandidates(turns, context.mandate, "it-IT")[0] ?? null,
          priceBasis: "each",
          conditions: { minimum: null, notice: null },
        },
      },
    );
  };

  test("an answered enquiry is not called incomplete because a condition was not found by its wording", () => {
    const said = "Quarantasei euro a testa, e va ordinato almeno ventiquattro ore prima.";
    const outcome = outcomeOf(said, "answered");
    expect(outcome.classification).toBe("confirmed");
    expect(outcome.missingAnswers).toEqual([]);
    expect(outcome.notes).toContain(said);
    expect(outcome.notes).not.toContain("unconfirmed");
  });

  test("one that the review calls partial stays partial", () => {
    expect(outcomeOf("Quarantasei euro a testa.", "partial").classification).toBe("partial");
  });
});
