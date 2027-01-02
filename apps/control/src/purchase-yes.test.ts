/** Which words of the owner can be their yes to an order. The judge is scripted. */
import { expect, test } from "bun:test";
import { voiceTurnId } from "@overseer/protocol";
import { HIDDEN_QUESTION, type PurchaseJudge } from "@overseer/provider-openai";
import { Ledger } from "./ledger.ts";
import { connectCall } from "./conversation-fixture.ts";
import { saidYesTo } from "./purchase-yes.ts";

const ORDER = "Shop: Paper & Twine\nItems: 2 × Blue notebook, A5\nTotal: EUR 23.40";

const LINE = "phone-line-1";

type How = {
  isUnlocked?: boolean;
  /** When it was begun, on the clock of the call. */
  startMs?: number;
  spokenOver?: true;
  afterHiddenQuestion?: true;
};

/** A phone line of the owner. What was said before they unlocked it has no mark. */
function onLine() {
  const ledger = new Ledger(":memory:");
  ledger.startSessionConnection("mac", "openai", "desktop");
  ledger.startSessionConnection(LINE, "openai", "android");
  connectCall(ledger, LINE, "call", new Date().toISOString());
  let turns = 0;
  const say = (
    role: "User" | "Assistant",
    text: string,
    { isUnlocked = true, startMs = ++turns * 1_000, ...how }: How = {},
  ) => {
    const eventId = voiceTurnId("call", role === "User" ? "user" : "assistant", startMs);
    ledger.appendEvent(LINE, 1, {
      eventId,
      source: "openai",
      ingestionPolicy: "eligible",
      type: `${role}TurnFinal`,
      payload: { turnId: eventId, text, ...how },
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
  say("User", "Yes, buy them.", { isUnlocked: false });
  expect(await isYes()).toBe(false);
  expect(judged).toEqual([]);
});

test("nor is anything from before their last answer to the order", async () => {
  const { say, judged, isYes } = onLine();
  say("User", "Yes, buy them.");
  expect(await isYes(Date.now() + 1)).toBe(false);
  expect(judged).toEqual([]);
});

test("words that were written down late are judged in the order in which they were said", async () => {
  const { say, judged, isYes } = onLine();
  say("User", "Yes, buy them.", { startMs: 9_000 });
  say("Assistant", "Two blue notebooks at Paper & Twine, 23.40 euros. Shall I?", {
    startMs: 5_000,
  });
  say("User", "Anything else you found?", { startMs: 2_000 });
  expect(await isYes()).toBe(true);
  expect(judged[0]!.turn).toBe("Yes, buy them.");
  expect(judged[0]!.dialogue.map((line) => "text" in line && line.text)).toEqual([
    "Anything else you found?",
    "Two blue notebooks at Paper & Twine, 23.40 euros. Shall I?",
    "Yes, buy them.",
  ]);
});

test("a yes that they had begun before their no on the card does not count after it", async () => {
  const { say, judged, isYes } = onLine();
  say("User", "Yes, buy them.", { startMs: -60_000 });
  say("Assistant", "All right.", { startMs: 0 });
  expect(await isYes(Date.now() - 30_000)).toBe(false);
  expect(judged).toEqual([]);
});

test("the judge knows what their yes may answer, and what they may not have heard", async () => {
  const { say, judged, isYes } = onLine();
  say("Assistant", "Two blue notebooks, 23.40 euros. Shall I?", { spokenOver: true });
  say("User", "Yes.", { afterHiddenQuestion: true });
  await isYes();
  expect(judged[0]!.dialogue).toMatchObject([
    { role: "assistant", spokenOver: true },
    { role: "assistant", text: HIDDEN_QUESTION },
    { role: "user", text: "Yes.", inRequest: true },
  ]);
});
