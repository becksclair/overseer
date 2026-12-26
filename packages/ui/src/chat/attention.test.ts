import type { ConversationAttention } from "@overseer/protocol";
import { ownClock } from "@overseer/test-support/clock";
import { expect, test } from "bun:test";
import { createAttentionReporter } from "./attention.ts";

ownClock();

function device() {
  const now = { here: true, cards: [] as string[], sent: true };
  const told: ConversationAttention[] = [];
  const attention = createAttentionReporter({
    isHere: () => now.here,
    cards: () => now.cards,
    send: async (message) => {
      told.push(message);
      return { sent: now.sent };
    },
  });
  return { now, told, attention };
}

test("it tells each change once, and nothing of the cards behind a closed app", () => {
  const { now, told, attention } = device();
  attention.check();
  expect(told).toEqual([]);
  attention.connected();
  now.cards = ["lamps"];
  attention.check();
  attention.check();
  now.here = false;
  attention.check();
  expect(told.map(({ here, cards }) => [here, cards])).toEqual([
    [true, []],
    [true, ["lamps"]],
    [false, []],
  ]);
});

test("it goes on telling while the owner is here, and stops when they are not", async () => {
  const { now, told, attention } = device();
  attention.connected();
  await Bun.sleep(65_000);
  expect(told).toHaveLength(3);
  now.here = false;
  await Bun.sleep(120_000);
  expect(told).toHaveLength(4);
  attention.disconnected();
  now.here = true;
  await Bun.sleep(120_000);
  expect(told).toHaveLength(4);
});

test("what was not sent is told with the next check", async () => {
  const { now, told, attention } = device();
  now.sent = false;
  attention.connected();
  await Bun.sleep(1);
  now.sent = true;
  attention.check();
  expect(told).toHaveLength(2);
  await Bun.sleep(1);
  attention.check();
  expect(told).toHaveLength(2);
});
