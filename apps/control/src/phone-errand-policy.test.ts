import { describe, expect, test } from "bun:test";
import type { PhoneErrandPolicy } from "@overseer/protocol";
import { buildFallbackConstraints } from "./outbound-errand.ts";
import {
  authorizeProposalByStandingPolicy,
  callableFrom,
  CONTACT_RULE,
  formatPolicyPromptConstraints,
  momentOf,
  openingEnds,
  ORDINARY_CHARGES,
} from "./phone-errand-policy.ts";
import type { PhoneErrandProposal } from "./phone-escalation-tool.ts";

const inMadrid = (time: string) => new Date(`${time}+01:00`);

describe("when a venue can be called", () => {
  const zone = "Europe/Madrid";
  const lunch = inMadrid("2026-12-23T13:00");
  const lateNight = inMadrid("2026-12-23T23:40");
  test.each([
    ["by day", "2026-12-28T12:00", lunch, undefined],
    ["at night", "2026-12-28T03:00", lunch, "2026-12-28T09:00:00.000Z"],
    ["in the evening after it closed", "2026-12-28T22:00", lunch, "2026-12-29T09:00:00.000Z"],
    ["late, as when it answered", "2026-12-28T00:30", lateNight, undefined],
  ])("%s, if its hours are not known", (_name, now, spokeAt, expected) => {
    expect(callableFrom(inMadrid(now), undefined, spokeAt, zone)).toBe(expected);
  });

  test("goes by its hours if they are known", () => {
    const hours = { openMinuteOfDay: 13 * 60, closeMinuteOfDay: 16 * 60, timezone: zone };
    const late = inMadrid("2026-12-28T20:00");
    expect(callableFrom(late, hours, late, zone)).toBe("2026-12-29T12:00:00.000Z");
    expect(callableFrom(inMadrid("2026-12-28T14:00"), hours, late, zone)).toBeUndefined();
  });
});

test.each([
  ["2026-12-25T21:15", "2026-12-25T20:15:00.000Z"],
  ["2026-07-25T21:15:30", "2026-07-25T19:15:00.000Z"],
  ["2026-12-25T21:15:00-05:00", "2026-12-26T02:15:00.000Z"],
  ["2026-12-25T21:15:00Z", "2026-12-25T21:15:00.000Z"],
  ["2026-12-25", "2026-12-25T22:59:00.000Z"],
  ["Friday at nine", undefined],
  [undefined, undefined],
])("reads %s as the moment that it is at the venue", (written, moment) => {
  expect(momentOf(written, "Europe/Madrid")).toBe(moment);
});

const policy: PhoneErrandPolicy = {
  permittedActions: ["purchase"],
  maxBudgetEur: 70,
  maxFeeEur: 10,
  approvedSubstitutions: ["organic pads"],
};

const proposal: PhoneErrandProposal = {
  action: "purchase",
  totalEur: 55,
  fees: [],
  substitutions: [],
  otherTerms: [],
};

function authorized(
  proposalPatch: Partial<PhoneErrandProposal> = {},
  policyPatch: Partial<PhoneErrandPolicy> = {},
  mandateAction: "information" | "transaction" | "status" | undefined = "transaction",
) {
  return authorizeProposalByStandingPolicy({
    mandateAction,
    policy: { ...policy, ...policyPatch },
    proposal: { ...proposal, ...proposalPatch },
  }).authorized;
}

test.each([
  ["during opening hours", "2027-01-08T12:00:00Z", "2027-01-08T19:00:00.000Z"],
  ["before opening", "2027-01-08T06:00:00Z", "2027-01-08T19:00:00.000Z"],
  ["after closing, on Friday", "2027-01-08T20:00:00Z", "2027-01-11T19:00:00.000Z"],
  ["after the clocks change", "2027-03-29T10:00:00Z", "2027-03-29T18:00:00.000Z"],
])("a call planned %s has until closing time", (_, plannedAt, ends) => {
  const hours = {
    openMinuteOfDay: 9 * 60,
    closeMinuteOfDay: 20 * 60,
    timezone: "Europe/Madrid",
    daysOfWeek: [1, 2, 3, 4, 5],
  };
  expect(openingEnds(new Date(plannedAt), hours, "UTC").toISOString()).toBe(ends);
});

test("a call without known hours has until the end of the day", () => {
  const ends = openingEnds(new Date("2027-01-08T23:30:00Z"), undefined, "Europe/Madrid");
  expect(ends.toISOString()).toBe("2027-01-09T23:00:00.000Z");
});

describe("standing errand policy", () => {
  test("accepts a complete proposal at each limit", () => {
    expect(authorized()).toBe(true);
    expect(authorized({}, { standingPreferences: ["No replacements unless I confirm."] })).toBe(
      false,
    );
    expect(
      authorized({
        booking: { fits: true, payment: "none" },
        totalEur: 70,
        fees: [
          { description: "Delivery", amountEur: 6.4 },
          { description: "Handling", amountEur: 3.6 },
        ],
        substitutions: [{ original: "metallic pads", replacement: "Organic pads" }],
      }),
    ).toBe(true);
    expect(
      authorized(
        { action: "booking", totalEur: 0 },
        { permittedActions: ["booking"], maxBudgetEur: undefined, maxFeeEur: undefined },
      ),
    ).toBe(true);
  });

  test("a table within €60 includes cover, a sitting and ordinary no-show terms", () => {
    const offer = {
      action: "booking" as const,
      totalEur: 60,
      fees: [{ description: "Cover", amountEur: 2 }],
      otherTerms: ["90 minutes", "€10 no-show fee"],
      booking: { fits: true, payment: "none" as const },
    };
    const limits: PhoneErrandPolicy = {
      permittedActions: ["booking"],
      maxBudgetEur: 60,
      maxFeeEur: undefined,
      standingPreferences: ["By the window"],
    };
    expect(authorized(offer, limits)).toBe(true);
    const smallChange = {
      ...offer,
      substitutions: [{ original: "terrace", replacement: "garden terrace" }],
    };
    expect(authorized(smallChange, { ...limits, approvedSubstitutions: undefined })).toBe(true);
    expect(authorized(smallChange, { ...limits, allowSubstitutions: false })).toBe(false);
    expect(authorized({ ...offer, totalEur: 60.01 }, limits)).toBe(false);
    expect(authorized(offer, { ...limits, maxFeeEur: 1 })).toBe(false);
    for (const payment of ["charge", "guarantee"] as const)
      expect(authorized({ ...offer, booking: { fits: true, payment } }, limits)).toBe(false);
    expect(authorized({ ...offer, booking: { fits: false, payment: "none" } }, limits)).toBe(false);
  });

  test("Book a table, up to €60 a head.", () => {
    const offer = {
      action: "booking" as const,
      totalEur: null,
      fees: [{ description: "Cover", amountEur: 2 }],
      otherTerms: ["90-minute table"],
      booking: { fits: true, payment: "none" as const },
    };
    const limits = { permittedActions: undefined, maxBudgetEur: 60, maxFeeEur: undefined };
    expect(authorized(offer, limits)).toBe(true);
    expect(authorized(offer, { ...limits, permittedActions: ["booking"] })).toBe(true);
    expect(authorized(offer, { ...limits, permittedActions: [] })).toBe(false);
    expect(authorized(offer, { ...limits, maxBudgetEur: 1 })).toBe(false);
    expect(
      authorized({ ...offer, booking: { ...offer.booking, total: 61, currency: "EUR" } }, limits),
    ).toBe(false);
    expect(authorized({ ...offer, action: "purchase" }, { maxBudgetEur: 60 })).toBe(false);
  });

  test("a deposit listed only as a fee has no authority for payment", () => {
    const fees = [{ description: "Deposit", amountEur: 2 }];
    expect(authorized({ fees })).toBe(false);
    expect(authorized({ fees, action: "booking" }, { permittedActions: ["booking"] })).toBe(false);
  });

  test("a budget alone never authorizes a purchase", () => {
    expect(authorized({}, { permittedActions: undefined })).toBe(false);
    expect(authorized({}, { permittedActions: [] })).toBe(false);
    expect(authorized({ action: "booking" })).toBe(false);
    expect(
      authorizeProposalByStandingPolicy({ mandateAction: "transaction", policy: null, proposal })
        .authorized,
    ).toBe(false);
  });

  test("permission to book is no limit, while a purchase, an amount or a preference is", () => {
    const booking: PhoneErrandPolicy = { permittedActions: ["booking"] };
    expect(formatPolicyPromptConstraints(booking, "en")).toEqual([ORDINARY_CHARGES.en]);
    for (const limit of [
      { permittedActions: ["purchase"] },
      { maxBudgetEur: 0 },
      { maxFeeEur: 0 },
      { standingPreferences: ["Near the window"] },
      { approvedSubstitutions: ["organic pads"] },
      { allowSubstitutions: false },
    ] satisfies PhoneErrandPolicy[])
      expect(formatPolicyPromptConstraints({ ...booking, ...limit }, "en")).toEqual(
        expect.arrayContaining([
          ORDINARY_CHARGES.en,
          expect.stringContaining("private limits"),
          expect.stringContaining("Never disclose limits"),
        ]),
      );
  });

  test.each([
    [
      "en",
      [
        "clearly different product",
        "deposit",
        "full price in advance",
        "card guarantee",
        "in none of the places you can look",
      ],
    ],
    [
      "es-ES",
      [
        "otro producto o servicio",
        "señal",
        "pago completo por adelantado",
        "tarjeta como garantía",
        "no está en ningún sitio donde puedas mirar",
      ],
    ],
    [
      "it-IT",
      [
        "prodotto o un servizio diverso",
        "caparra",
        "intero prezzo in anticipo",
        "carta a garanzia",
        "non è in nessuno dei posti dove puoi guardare",
      ],
    ],
  ] as const)("the rule in %s names what goes to the owner first", (language, named) => {
    for (const limits of [{}, { maxBudgetEur: 40 }]) {
      const rules = buildFallbackConstraints(language, {
        goal: "Book an eye test",
        policy: { permittedActions: ["booking"], ...limits },
      });
      expect(
        rules.filter((rule) => ["escalate_to_owner", ...named].every((it) => rule.includes(it))),
      ).toHaveLength(1);
    }
  });

  // A call that only asks is told to promise no further one, so nothing on it may say the opposite.
  test.each([
    ["en", "ring the venue again", "promises to call back"],
    ["es-ES", "vuelves a llamar tú", "prometas volver a llamar"],
    ["it-IT", "richiami tu", "promettere di richiamare"],
  ] as const)(
    "in %s only a call that settles something accepts charges and rings again",
    (locale, again, promise) => {
      const told = (options: Partial<Parameters<typeof buildFallbackConstraints>[1]>) =>
        buildFallbackConstraints(locale, { goal: "An eye test", ...options }).join("\n");
      const [charges, contact] = [ORDINARY_CHARGES[locale], CONTACT_RULE[locale]];
      for (const options of [
        { mandate: { action: "information" } },
        { mandate: { action: "status" } },
        { checkStatusFirst: true },
      ] as const) {
        expect(told(options)).toContain(promise);
        expect(told(options)).not.toContain(again);
        expect(told(options)).not.toContain(charges);
      }
      expect(told({ mandate: { action: "information" } })).not.toContain(contact);
      const mandate = { action: "transaction" } as const;
      for (const maxBudgetEur of [undefined, 30]) {
        const settles = told({ mandate, policy: { maxBudgetEur } });
        expect(settles).toContain(again);
        expect(settles).not.toContain(promise);
        expect(settles).toContain(contact);
        expect(settles).toContain(charges);
      }
    },
  );

  test("only a transaction errand can commit", () => {
    for (const action of ["information", "status"] as const)
      expect(authorized({}, {}, action)).toBe(false);
    expect(
      authorizeProposalByStandingPolicy({ mandateAction: undefined, policy, proposal }).authorized,
    ).toBe(false);
  });

  test("price and fees must each fit their limits", () => {
    expect(authorized({ totalEur: 70.01 })).toBe(false);
    expect(authorized({ totalEur: 1_250 })).toBe(false);
    expect(authorized({}, { maxBudgetEur: undefined })).toBe(false);
    expect(authorized({ fees: [{ description: "Express", amountEur: 15 }] })).toBe(false);
    expect(
      authorized({
        fees: [
          { description: "Delivery", amountEur: 6 },
          { description: "Handling", amountEur: 6 },
        ],
      }),
    ).toBe(false);
    expect(
      authorized(
        {
          booking: { fits: true, payment: "none" },
          fees: [{ description: "Delivery", amountEur: 5 }],
        },
        { maxFeeEur: undefined },
      ),
    ).toBe(true);
  });

  test("every substitution must be on the approved list", () => {
    const organic = { original: "metallic pads", replacement: "organic pads" };
    expect(authorized({ substitutions: [organic] })).toBe(true);
    expect(authorized({ substitutions: [organic] }, { allowSubstitutions: false })).toBe(false);
    expect(
      authorized({
        substitutions: [organic, { original: "steel cable", replacement: "nylon cable" }],
      }),
    ).toBe(false);
    expect(
      authorized({
        substitutions: [{ original: "metallic pads", replacement: "non-organic pads" }],
      }),
    ).toBe(false);
  });

  test("unknown, inconsistent or additional terms go to the owner", () => {
    expect(authorized({ totalEur: null })).toBe(false);
    expect(authorized({ otherTerms: ["They want to keep the card on file"] })).toBe(false);
    expect(authorized({ totalEur: 4, fees: [{ description: "Delivery", amountEur: 5 }] })).toBe(
      false,
    );
    expect(
      authorizeProposalByStandingPolicy({
        mandateAction: "transaction",
        policy,
        proposal: undefined,
      }).authorized,
    ).toBe(false);
  });
});
