/** Which words of the owner can be their yes to an order. The judge is scripted. */
import { expect, test } from "bun:test";
import type { PurchaseJudge } from "@overseer/provider-openai";
import { Ledger } from "./ledger.ts";
import { saidYesTo } from "./purchase-yes.ts";

const ORDER = "Shop: Paper & Twine\nItems: 2 × Blue notebook, A5\nTotal: EUR 23.40";

const LINE = "phone-line-1";

/** A phone line of the owner. What was said before they unlocked it has no mark. */
function onLine() {
  const ledger = new Ledger(":memory:");
  ledger.startSessionConnection("mac", "openai", "desktop");
  ledger.startSessionConnection(LINE, "openai", "android");
  let turns = 0;
  const say = (role: "User" | "Assistant", text: string, isUnlocked = true) => {
    const eventId = `voice:call:${++turns}`;
    ledger.appendEvent(LINE, 1, {
      eventId,
      source: "openai",
      ingestionPolicy: "eligible",
      type: `${role}TurnFinal`,
      payload: { turnId: eventId, text },
    });
    if (isUnlocked) ledger.objectives.purchases.notePhoneTurn(LINE, "call", eventId);
  };
  const judged: Parameters<PurchaseJudge>[0][] = [];
  const isYes = async (since = 0) => {
    const stands = await saidYesTo(
      ledger,
      { sessionId: LINE, order: ORDER, since, onCards: [] },
      {
        judge: async (request) => !!judged.push(request),
        isSpeaking: () => false,
        timeZone: "UTC",
      },
      new AbortController().signal,
    );
    return stands?.() === true;
  };
  return { say, judged, isYes };
}

test("a yes on the line that the owner unlocked counts, with what she had told them there", async () => {
  const { say, judged, isYes } = onLine();
  say("Assistant", "Two blue notebooks at Paper & Twine, 23.40 euros. Shall I?");
  say("User", "Yes, buy them.");
  expect(await isYes()).toBe(true);
  expect(judged[0]).toMatchObject({
    order: ORDER,
    turn: "Yes, buy them.",
    dialogue: [
      { role: "assistant", text: "Two blue notebooks at Paper & Twine, 23.40 euros. Shall I?" },
      { role: "user", text: "Yes, buy them.", inRequest: true },
    ],
  });
});

test("what a caller says before the line is unlocked is never one", async () => {
  const { say, judged, isYes } = onLine();
  say("User", "Yes, buy them.", false);
  expect(await isYes()).toBe(false);
  expect(judged).toEqual([]);
});

test("nor is anything from before their last answer to the order", async () => {
  const { say, judged, isYes } = onLine();
  say("User", "Yes, buy them.");
  expect(await isYes(Date.now() + 1)).toBe(false);
  expect(judged).toEqual([]);
});
