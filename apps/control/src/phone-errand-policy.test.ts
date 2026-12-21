import { describe, expect, test } from "bun:test";
import type { PhoneErrandPolicy } from "@overseer/protocol";
import { authorizeProposalByStandingPolicy } from "./phone-errand-policy.ts";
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
