import { describe, expect, test } from "bun:test";
import {
  bindOwnerEscalationTool,
  escalateToOwnerToolName,
  type OwnerPhoneEscalation,
  type OwnerPhoneEscalationResult,
} from "./phone-escalation-tool.ts";

const proposal = {
  action: "purchase",
  totalEur: 55,
  fees: [{ description: "Delivery", amountEur: 5 }],
  substitutions: [{ original: "metallic pads", replacement: "organic pads" }],
  otherTerms: ["Pickup is private-place"],
};

async function escalate(
  args: Record<string, unknown>,
  redaction = "[redacted]",
  delivery?: OwnerPhoneEscalationResult,
  said = "",
) {
  const received: OwnerPhoneEscalation[] = [];
  const binding = bindOwnerEscalationTool({
    sessionId: "phone-1",
    isAuthorized: () => true,
    saidOnCall: () => said,
    ownerLanguage: "en",
    onEscalate: (escalation) => {
      received.push(escalation);
      return delivery;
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

const read = async (delivery: OwnerPhoneEscalationResult) => {
  const { result } = await escalate({}, undefined, delivery);
  const { data } = result as { data: { decision?: string; guidance: string; note?: string } };
  return data;
};

test.each([
  ["en", "English"],
  ["es-ES", "Spanish"],
  ["it-IT", "Italian"],
] as const)("the work behind the call knows that the owner reads %s", (ownerLanguage, language) => {
  const { tools } = bindOwnerEscalationTool({
    sessionId: "phone-1",
    isAuthorized: () => true,
    ownerLanguage,
    onEscalate: () => undefined,
  });
  expect(tools[0]!.description).toContain(`Bex reads all of it in ${language}`);
  // It once sent a missing detail straight to the owner, without a look at the notes first.
  expect(tools[0]!.description).toContain("in none of the places you can look");
});

describe("what the work behind the call reads after a question", () => {
  const onTheLine = "The venue still waits on the line and has heard none of this.";

  test("an open question waits for the owner", async () => {
    const open = await read({ delivered: true, status: "delivered", isPending: true });
    expect(open.decision).toBe("pending");
    expect(open.guidance).toStartWith("The question now waits for the owner");
    expect(open.guidance).toContain(onTheLine);
  });

  test.each<[string, OwnerPhoneEscalationResult]>([
    [
      "the owner answered during the call",
      {
        delivered: true,
        channel: "overseer_owner_chat",
        isPending: false,
        note: "Owner replied in Overseer chat: Yes, proceed",
      },
    ],
    [
      "nobody was asked",
      { delivered: false, status: "recorded", channel: "none", note: "Status inquiry only." },
    ],
    ["a standing policy covers it", { delivered: true, channel: "standing_policy", note: "Yes." }],
  ])("nothing waits if %s", async (_what, delivery) => {
    const settled = await read(delivery);
    expect(settled).not.toHaveProperty("decision");
    expect(settled.guidance).toStartWith(onTheLine);
    expect(settled.guidance).toContain("Never read the private question or calendar to them.");
    expect(settled.note).toBe(delivery.note!);
  });
});

test("the owner is asked with all that the place said, codes too", async () => {
  const summary = "Their verification code: 4471. It holds until Thursday.";
  const term = "PIN: 4802, for the gate on Thursday";
  const { received } = await escalate({
    summary,
    proposal: { ...proposal, otherTerms: [term, "Password: harbour7, at the door"] },
  });
  expect(received).toMatchObject([
    { summary, proposal: { otherTerms: [term, "Password: [REDACTED], at the door"] } },
  ]);
});

test("numbers of a card that was talked of before stay out of the question", async () => {
  const summary = "They read back verification code: 7 3 9 and PIN: 4802 for Thursday.";
  const said = "My number is 4111 1111 1111 1111.";
  const { received } = await escalate({ summary }, undefined, undefined, said);
  expect(received).toMatchObject([
    {
      summary: "They read back verification code: [REDACTED] and PIN: [REDACTED] for Thursday.",
    },
  ]);
});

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
