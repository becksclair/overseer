import { describe, expect, test } from "bun:test";
import type { PhoneErrandPolicy } from "@overseer/protocol";
import {
  authorizeProposalByStandingPolicy,
  formatPolicyPromptConstraints,
  openingEnds,
} from "./phone-errand-policy.ts";
import type { PhoneErrandProposal } from "./phone-escalation-tool.ts";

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

  test("a budget alone never authorizes a commitment", () => {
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
    expect(formatPolicyPromptConstraints(booking, "en")).toEqual([]);
    for (const limit of [
      { permittedActions: ["purchase"] },
      { maxBudgetEur: 0 },
      { maxFeeEur: 0 },
      { standingPreferences: ["Near the window"] },
      { approvedSubstitutions: ["organic pads"] },
      { allowSubstitutions: false },
    ] satisfies PhoneErrandPolicy[])
      expect(formatPolicyPromptConstraints({ ...booking, ...limit }, "en")).toHaveLength(1);
  });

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
      authorized({ fees: [{ description: "Delivery", amountEur: 5 }] }, { maxFeeEur: undefined }),
    ).toBe(false);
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
