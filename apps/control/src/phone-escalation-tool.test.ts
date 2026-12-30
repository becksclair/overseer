import { describe, expect, test } from "bun:test";
import {
  bindOwnerEscalationTool,
  escalateToOwnerToolName,
  type OwnerPhoneEscalation,
} from "./phone-escalation-tool.ts";

const proposal = {
  action: "purchase",
  totalEur: 55,
  fees: [{ description: "Delivery", amountEur: 5 }],
  substitutions: [{ original: "metallic pads", replacement: "organic pads" }],
  otherTerms: ["Pickup is private-place"],
};

async function escalate(args: Record<string, unknown>, redaction = "[redacted]") {
  const received: OwnerPhoneEscalation[] = [];
  const binding = bindOwnerEscalationTool({
    sessionId: "phone-1",
    isAuthorized: () => true,
    onEscalate: (escalation) => {
      received.push(escalation);
    },
    asyncScrubber: async (text) => text.replaceAll("private-place", redaction),
  });
  const result = await binding.invoke(
    escalateToOwnerToolName,
    { summary: "The venue made an offer.", question: "Accept it?", ...args },
    { toolCallId: "call-1" },
  );
  return { received, result };
}

describe("owner escalation proposals", () => {
  test("carries every proposal term and scrubs its text", async () => {
    const { received } = await escalate({ proposal });
    expect(received[0]?.proposal).toEqual({
      ...proposal,
      action: "purchase",
      otherTerms: ["Pickup is [redacted]"],
    });
  });

  test("still asks the owner without a proposal", async () => {
    const { received } = await escalate({});
    expect(received).toHaveLength(1);
    expect(received[0]).not.toHaveProperty("proposal");
  });

  test("says until when a yes would help, and still asks if that cannot be read", async () => {
    for (const usefulUntil of ["2026-12-25T21:15", "Friday"]) {
      const { received } = await escalate({ usefulUntil });
      expect(received).toMatchObject([{ usefulUntil }]);
    }
  });

  test("drops the whole proposal when scrubbing empties a term", async () => {
    const { received } = await escalate(
      { proposal: { ...proposal, otherTerms: ["private-place"] } },
      "",
    );
    expect(received).toHaveLength(1);
    expect(received[0]).not.toHaveProperty("proposal");
  });

  test("rejects a proposal that leaves a field unstated", async () => {
    for (const field of Object.keys(proposal)) {
      const { [field as keyof typeof proposal]: _omitted, ...partial } = proposal;
      const { received, result } = await escalate({ proposal: partial });
      expect(result).toMatchObject({ kind: "denied" });
      expect(received).toHaveLength(0);
    }
  });
});
