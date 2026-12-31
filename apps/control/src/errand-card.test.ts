import { expect, test } from "bun:test";
import {
  type PhoneErrandMandate,
  type PhoneErrandPolicy,
  phoneErrandPolicySchema,
  SUPPORTED_VOICE_LOCALES,
  type VoiceLocale,
} from "@overseer/protocol";
import { errandCard } from "./errand-card.ts";

const RETRIES = { most: 2, minutesApart: 15 };
const POLICY: Required<PhoneErrandPolicy> = {
  permittedActions: ["purchase", "booking"],
  maxBudgetEur: 45.5,
  maxFeeEur: 3,
  allowSubstitutions: true,
  approvedSubstitutions: ["Almond cake", "Lemon cake"],
  allowAlternateVenues: true,
  alternateVenues: [
    { venueName: "Second Bakery", phoneNumber: "+34910000002", priority: 2 },
    { venueName: "First Bakery", phoneNumber: "+34910000001", priority: 1 },
  ],
  standingPreferences: ["No nuts"],
  businessHoursWindow: {
    timezone: "Europe/Madrid",
    openMinuteOfDay: 570,
    closeMinuteOfDay: 1200,
    daysOfWeek: [1, 2],
  },
  maxRetryAttempts: 4,
  callbackDeadlineAt: "2030-01-07T16:00:00.000Z",
};

function card(
  policy: PhoneErrandPolicy = {},
  mandate: Partial<PhoneErrandMandate> = {},
  brief: Partial<Parameters<typeof errandCard>[0]> = {},
  language: VoiceLocale = "en",
) {
  const details = errandCard(
    {
      errandId: "errand",
      originatingGeneration: 1,
      goal: "Order a cake for Friday",
      venueName: "Bakery",
      phoneNumber: "+34910000000",
      targetLanguage: "es-ES",
      personaId: "marta-public",
      personaDisplayName: "Marta",
      voice: "voice",
      orderOrDetails: "Chocolate, for eight. Ring the lower bell.",
      preferredTime: "after five",
      officialBusiness: false,
      clientNameForExternalParty: "Ana Example",
      fallbackConstraints: [],
      sourcesConsulted: [],
      evidenceSummary: [],
      ...brief,
      mandate: { action: "transaction", ...mandate },
    } as Parameters<typeof errandCard>[0],
    { ...RETRIES, most: policy.maxRetryAttempts ?? RETRIES.most },
    policy,
    language,
  );
  return Object.fromEntries(details.map(({ label, value }) => [label, value]));
}

test("an errand card shows all that the call may do, and what binds the owner first", () => {
  const { standingPreferences: _, ...policy } = POLICY;
  const shown = card(policy, { requested: ["price", "notice"], partySize: 8 });
  expect(Object.entries(shown)).toEqual([
    ["Calls", "Bakery, +34910000000"],
    ["Goal", "Order a cake for Friday"],
    [
      "May agree to",
      "What the goal says, and a purchase or a booking within the limits below, without asking you again. Anything else comes back to you first.",
    ],
    ["Spend at most", "€45.50"],
    ["Of that in fees", "€3.00"],
    ["Replacements", "Almond cake\nLemon cake\nAny other comes back to you first."],
    [
      "May call instead, if they decline or nobody answers",
      "First Bakery, +34910000001\nSecond Bakery, +34910000002",
    ],
    ["Order and notes", "Chocolate, for eight. Ring the lower bell."],
    ["Preferred time", "after five"],
    ["Party size", "8"],
    ["Asks for", "the price, how much notice they need"],
    ["If they need your name", "Ana Example"],
    [
      "When",
      "Once you approve, but only from 09:30 to 20:00 (Europe/Madrid), Monday, Tuesday. Otherwise when those hours next begin.",
    ],
    ["If nobody answers", "Up to 4 more calls to each number, about 15 minutes apart."],
    ["If they promise to call back and do not", "Up to 4 calls to ask how it stands."],
    ["Latest time for their call back", expect.stringMatching(/^Monday.*7 January 2030.*17:00/u)],
    ["Speaks", "Spanish, as Marta"],
  ]);
});

const { standingPreferences: _preferences, ...withoutPreferences } = POLICY;
test.each(phoneErrandPolicySchema.keyof().options)("the card depends on the policy's %s", (key) => {
  const base = key === "standingPreferences" ? POLICY : withoutPreferences;
  const { [key]: _, ...without } = base as PhoneErrandPolicy;
  // Leaving it out allows what is on the list, so only the refusal changes something.
  const other = key === "allowSubstitutions" ? { ...without, [key]: false } : without;
  expect(card(other)).not.toEqual(card(base));
});

test("without a word on what it may accept, everything that costs more comes back first", () => {
  // Permission to book says no more than the goal does, so it limits nothing.
  expect(card({ permittedActions: ["booking"] })).toEqual(card());
  expect(card()).toMatchObject({
    "May agree to":
      "What the goal says. A deposit, a card guarantee, a cancellation charge, an unexpected fee or a replacement comes back to you first.",
    "Spend at most":
      "No amount was set. The price of what the goal says is fine if it is paid there. Anything to pay in advance comes back to you first.",
    Replacements: "Each one comes back to you first.",
    When: "Once you approve.",
    "If nobody answers": "No further call to that number.",
    "If they promise to call back and do not": "Up to 2 calls to ask how it stands.",
  });
  expect(card()).not.toContainKey("Of that in fees");
  // Preferences are for the owner to weigh, so no price is fine without asking.
  expect(card({ standingPreferences: ["No nuts"] })["Spend at most"]).toBe(
    "No amount was set. Every price comes back to you first.",
  );
  // The check of an offer accepts neither of these without the owner.
  for (const policy of [{ ...POLICY, permittedActions: undefined }, POLICY])
    expect(card(policy)).toMatchObject({
      "May agree to":
        "What the goal says. Every price, fee and replacement comes back to you first.",
      Replacements: "Each one comes back to you first, also these:\nAlmond cake\nLemon cake",
    });
  // Without a mandate to act, the check of an offer leaves each one to the owner.
  const { standingPreferences: _, ...permitted } = POLICY;
  expect(card(permitted, { action: undefined })).toMatchObject({
    "May agree to": "What the goal says. Every price, fee and replacement comes back to you first.",
  });
  // An amount that is not set counts as none there.
  for (const policy of [
    { permittedActions: ["purchase"] },
    { permittedActions: ["booking"], maxFeeEur: 5 },
  ] satisfies PhoneErrandPolicy[])
    expect(card(policy)["Spend at most"]).toStartWith("Nothing.");
});

test.each(["information", "status"] as const)("a call for %s agrees to nothing", (action) => {
  const shown = card(POLICY, { action });
  expect(shown["May agree to"]).toStartWith("Nothing.");
  expect(shown).not.toContainKeys(["Spend at most", "Of that in fees", "Replacements"]);
  expect(shown["If they need your name"]).toBe(action === "status" ? "Ana Example" : undefined!);
});

test("the usual order goes to no other venue, and an unknown zone is read as UTC", () => {
  expect(Object.keys(card(POLICY, {}, { theUsual: "Chocolate" })).join()).not.toContain("instead");
  const businessHoursWindow = { ...POLICY.businessHoursWindow, timezone: "Nowhere/Else" };
  const shown = card({ ...POLICY, businessHoursWindow });
  expect(shown.When).toContain("(UTC)");
  expect(shown["Latest time for their call back"]).toContain("16:00");
});

test.each(SUPPORTED_VOICE_LOCALES.filter((language) => language !== "en"))(
  "a card in %s says as much as the English one, with the same facts and limits",
  (language) => {
    const { standingPreferences: _, ...permitted } = POLICY;
    const facts =
      /[€\d](?:[\d.:+]*\d)?|Order a cake for Friday|Chocolate, for eight\. Ring the lower bell\.|after five|Almond cake|Lemon cake|No nuts|(?:First |Second )?Bakery|Ana Example|Marta/gu;
    for (const [policy, mandate] of [
      [permitted, { requested: ["price", "notice"], partySize: 8 }],
      [{ ...permitted, maxRetryAttempts: 1 }, {}],
      [POLICY, {}],
      [undefined, {}],
      [{ permittedActions: ["purchase"] }, {}],
      [POLICY, { action: "information" }],
      [POLICY, { action: "status" }],
    ] as [PhoneErrandPolicy | undefined, Partial<PhoneErrandMandate>][]) {
      const english = Object.entries(card(policy, mandate));
      const here = Object.entries(card(policy, mandate, {}, language));
      expect(here).toHaveLength(english.length);
      here.forEach(([label, value], line) => {
        const [englishLabel, englishValue] = english[line]!;
        expect(label).not.toBe(englishLabel);
        // A single number can be a word.
        const factsOf = (text: string) => (text.match(facts) ?? []).filter((fact) => fact !== "1");
        if (englishValue.startsWith("€"))
          expect(value.replace(/\s/g, " ")).toBe(englishValue.slice(1).replace(".", ",") + " €");
        else expect(factsOf(value)).toEqual(factsOf(englishValue));
        // Whatever is not a fact alone is in words of that language.
        if (/\p{L}{4}/u.test(englishValue.replace(facts, ""))) expect(value).not.toBe(englishValue);
      });
    }
  },
);
