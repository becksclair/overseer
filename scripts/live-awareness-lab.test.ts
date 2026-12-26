import { expect, test } from "bun:test";
import { typedOutcome } from "./live-awareness-lab.ts";

/** An app connection that has heard only what it is given. It never waits. */
function app(card?: string) {
  const control: { message: Record<string, unknown> }[] = [];
  const tapped: string[] = [];
  const hear = (type: string, taskId: string, payload = {}) =>
    control.push({ message: { type: "event", event: { type, taskId, payload } } });
  return {
    control,
    tapped,
    hear,
    newestCard: () =>
      card === undefined
        ? undefined
        : {
            approvalId: card,
            // A tap lets the work that waited on the card end, and the message behind it.
            approve: () => {
              tapped.push(card!);
              card = undefined;
              hear("TaskCompleted", "second");
            },
          },
    async awaited<T>(what: string, found: () => T | undefined) {
      const value = found();
      if (value === undefined) throw new Error(`Still waiting for ${what}`);
      return value;
    },
  };
}

test("a card that comes up for a message without their okay stays up", async () => {
  const phone = app("early");
  const outcome = await typedOutcome(phone, "first", { before: undefined, approve: undefined });
  expect([outcome, phone.tapped]).toEqual(["card_waiting", []]);
});

test("their okay taps the card that an earlier message left up", async () => {
  const phone = app("early");
  phone.hear("TaskAccepted", "second", { queued: true });
  const outcome = await typedOutcome(phone, "second", { before: "early", approve: true });
  expect([outcome, phone.tapped]).toEqual(["TaskCompleted", ["early"]]);
});

test("a message behind a card they leave up is not waited for", async () => {
  const phone = app("early");
  phone.hear("TaskAccepted", "second", { queued: true });
  const outcome = await typedOutcome(phone, "second", { before: "early", approve: undefined });
  expect([outcome, phone.tapped]).toEqual(["card_waiting", []]);
});

test("a card that holds nothing up does not end the wait for her answer", async () => {
  const phone = app("early");
  phone.hear("TaskAccepted", "second");
  await expect(
    typedOutcome(phone, "second", { before: "early", approve: undefined }),
  ).rejects.toThrow("her answer");
  phone.hear("TaskCompleted", "second");
  const outcome = await typedOutcome(phone, "second", { before: "early", approve: undefined });
  expect([outcome, phone.tapped]).toEqual(["TaskCompleted", []]);
});
