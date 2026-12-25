import { expect, test } from "bun:test";
import { ownClock } from "../packages/test-support/src/clock.ts";
import { converse } from "./live-awareness-eval.ts";

ownClock();

test("gives her the time to answer about the screen from when it is asked, not from the cue", async () => {
  // She is still talking when the cue is handed over, so the caller asks twenty seconds later.
  const asked = Date.now() + 20_000;
  let shown = 0;
  const lab = {
    cardSeen: () => false,
    showScreen: () => {
      shown = Date.now();
    },
  };
  const call = {
    tellCaller: async () => {},
    muteCaller: async () => {},
    evidence: async () => ({
      events: [],
      assistantSpeech: [],
      callerSpeech: Date.now() < asked ? [] : [{ startAt: asked, endAt: asked + 5_000 }],
    }),
  };
  await converse(
    lab as never,
    call as never,
    [{ do: "cue", text: "Ask when you arrive.", seconds: 25, screen: "Booking" }],
    [],
  );
  expect(shown).toBeGreaterThanOrEqual(asked);
  expect(Date.now()).toBeGreaterThanOrEqual(asked + 25_000);
});
