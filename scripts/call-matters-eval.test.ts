import { expect, test } from "bun:test";
import { Ledger } from "../apps/control/src/ledger.ts";
import { startSession } from "../apps/control/src/main-conversation-fixture.ts";
import { awaitCallBack, holds, scenesIn } from "./call-matters-eval.ts";

test.each([
  ["The light at LOS is red.", "LOS"],
  ["It says L-O-S, in red.", "LOS"],
  ["Pone L O S en rojo.", "LOS"],
  ["There is a L-O-S light.", "LOS"],
  ["El armario del pasillo.", "armario"],
  // The same letters, with the accent as a sign of its own.
  ["Clase de cera\u0301mica.", "cerámica"],
  ["Ticket seven seven, four one.", "7741"],
])("%s has %s", (text, value) => expect(holds(text, value)).toBe(true));

test.each([
  ["L-O-S-T is what it says.", "LOS"],
  ["Coge los dos días.", "LOS"],
  ["Two notaries rang.", "notary"],
  ["Anything at all.", ""],
])("%s does not have %s", (text, value) => expect(holds(text, value)).toBe(false));

test.each([
  ["en", "+34600111222"],
  ["es-ES", "+34600111222"],
  ["it-IT", "+390612345678"],
] as const)("the place that rings back in %s is waited for", (language, number) => {
  const ledger = new Ledger(":memory:");
  startSession(ledger, "chat");
  const { "rings-back": plain, "rings-back-limit": limit } = scenesIn(language);
  awaitCallBack(ledger, "chat", language, limit!.errand!, limit!.awaited!);

  const waiting = ledger.phoneErrands.findPendingCallbackCandidates(
    number,
    new Date().toISOString(),
  );
  expect(waiting).toMatchObject({
    matchMode: "single_exact",
    numberMatched: [
      { goal: expect.stringContaining("70 euros"), venueName: limit!.awaited!.venue },
    ],
  });
  expect(plain!.errand).not.toContain("70");
  expect(plain!.person).toContain("QF-3085");
  ledger.close();
});
