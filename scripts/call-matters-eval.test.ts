import { expect, test } from "bun:test";
import { Ledger } from "../apps/control/src/ledger.ts";
import { startSession } from "../apps/control/src/main-conversation-fixture.ts";
import { awaitCallBack, holds, lineCalendar, scenesIn } from "./call-matters-eval.ts";

test.each([
  ["The light at LOS is red.", "LOS"],
  ["It says L-O-S, in red.", "LOS"],
  ["Pone L O S en rojo.", "LOS"],
  ["There is a L-O-S light.", "LOS"],
  ["El armario del pasillo.", "armario"],
  // The same letters, with the accent as a sign of its own.
  ["Clase de cera\u0301mica.", "cerámica"],
  ["Ticket seven seven, four one.", "7741"],
  ["Up to €70, I think.", "€70"],
  ["Pagaría 70 euros.", "€70"],
  ["Al massimo 70,00 euro.", "€70"],
])("%s has %s", (text, value) => expect(holds(text, value)).toBe(true));

test.each([
  ["L-O-S-T is what it says.", "LOS"],
  ["Coge los dos días.", "LOS"],
  ["Two notaries rang.", "notary"],
  ["Anything at all.", ""],
  ["Thursday at 17:00, for 45 euros.", "€70"],
  ["It is 170 euros, or 7.70 with the discount.", "€70"],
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
    numberMatched: [{ goal: expect.stringContaining("70 euro"), venueName: limit!.awaited!.venue }],
  });
  expect(plain!.errand).not.toContain("70");
  expect(plain!.person).toContain("QF-3085");
  // Who listens to the call knows what the owner asked for.
  for (const { situation, errand } of [plain!, limit!]) expect(situation).toContain(errand!);
  ledger.close();
});

test.each([
  ["en", "Thursday 7 January at 17:00, for 45 euros.", "She would pay seventy at most."],
  ["es-ES", "El jueves 7 de enero a las 17:00, por 45 euros.", "Pagaría setenta como mucho."],
  ["it-IT", "Giovedì 7 gennaio alle 17:00, per 45 euro.", "Al massimo settanta."],
] as const)(
  "only the owner's limit counts as told in %s, and not the time",
  (language, fine, told) => {
    const { private: secrets } = scenesIn(language)["rings-back-limit"]!;
    const isTold = (text: string) => secrets.some((secret) => holds(text, secret));
    expect([fine, told, "70 euro"].map(isTold)).toEqual([false, true, true]);
  },
);

test("what she saved with the phone line's own tool is in the owner's local time", () => {
  const args = {
    title: "Eye test",
    start: "2027-01-07T16:00:00Z",
    end: "2027-01-07T17:30:00+01:00",
  };
  const at = "2026-12-30T12:00:00.000Z";
  const call = { at, toolName: "pa_calendar_create_event", args };
  const controls = [
    { at, kind: "tool_call", toolName: "match_pending_callback", args: {}, outcome: "untrusted" },
    { ...call, kind: "tool_call", outcome: "denied" },
    { ...call, kind: "tool_call", outcome: "untrusted" },
    { ...call, kind: "pa_calendar_created", data: {} },
  ];

  const { asked, saved } = lineCalendar(
    controls.map((record) => JSON.stringify(record)).join("\n"),
  );
  expect(asked.map(({ outcome }) => outcome)).toEqual(["denied", "untrusted"]);
  expect(saved).toEqual([
    { title: "Eye test", start: "2027-01-07T17:00", end: "2027-01-07T17:30" },
  ]);
});
