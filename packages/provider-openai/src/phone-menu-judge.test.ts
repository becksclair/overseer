import { expect, test } from "bun:test";
import { createPhoneMenuJudge } from "./intent.ts";

type Answer = [choice: string, confidence: number];

/** What the judge makes of these answers to its questions. */
async function judge(
  key: Answer,
  fit: Answer,
  menu: Answer,
  line: Answer,
  next?: Answer,
  effect: Answer = ["leads", 0.9],
) {
  let asked = "";
  const verdict = await createPhoneMenuJudge({
    apiKey: "fixture",
    fetch: (async (_url, options) => {
      asked = String(options?.body);
      return Response.json({
        answers: [key, fit, effect, menu, line, ...(next ? [next] : [])].map(
          ([choice, confidence]) => ({
            choice,
            confidence,
            probabilities: [{ value: choice, probability: confidence }],
          }),
        ),
      });
    }) as typeof fetch,
  })({
    errand: "Ask for the opening hours.",
    language: "it-IT",
    before: next ? ["other end: Per i biglietti, uno.", "note: The assistant pressed 1."] : [],
    now: ["other end: Per gli orari, due."],
  });
  expect(asked).toContain("Ask for the opening hours.");
  expect(asked).toContain("Per gli orari, due.");
  return verdict;
}

test("a key is pressed only if it is the very one, and a machine waits for it", async () => {
  const sure = 0.9;
  const waits: Answer = ["waits", sure];
  const machine: Answer = ["machine", sure];
  expect(await judge(["2", sure], ["exact", sure], waits, machine)).toMatchObject({
    press: "2",
    line: "machine",
  });

  // What may be better answered by an option that is still to come waits for the end of the menu.
  expect((await judge(["2", sure], ["general", sure], waits, machine))?.press).toBeUndefined();
  expect((await judge(["2", 0.4], ["exact", sure], waits, machine))?.press).toBeUndefined();
  expect((await judge(["none", sure], ["exact", sure], waits, machine))?.press).toBeUndefined();
  for (const menu of ["has_key", "tells", "number", "other"])
    expect(
      (await judge(["2", sure], ["exact", sure], [menu, sure], machine))?.press,
    ).toBeUndefined();
  for (const line of ["person", "unknown"])
    expect((await judge(["2", sure], ["exact", sure], waits, [line, sure]))?.press).toBeUndefined();
  expect(
    (await judge(["2", sure], ["exact", sure], waits, ["machine", 0.4]))?.press,
  ).toBeUndefined();

  // What pays, orders or cancels is for her work, which knows what was asked for.
  const does = async (effect: Answer) =>
    (await judge(["2", sure], ["exact", sure], waits, machine, undefined, effect))?.press;
  expect(await does(["leads", sure])).toBe("2");
  expect(await does(["leads", 0.5])).toBeUndefined();
  expect(await does(["commits", sure])).toBeUndefined();

  // Once a key was pressed, the options have to be those of a menu that has not had one yet.
  const press = async (next: Answer) =>
    (await judge(["2", sure], ["exact", sure], waits, machine, next))?.press;
  expect(await press(["another", sure])).toBe("2");
  expect(await press(["refused", sure])).toBe("2");
  // A menu that only begins again may have taken the key just now.
  expect(await press(["repeat", sure])).toBeUndefined();
  expect(await press(["another", 0.5])).toBeUndefined();
  expect(await press(["rest", sure])).toBeUndefined();
});

/** The key that holds, with all but itself at even odds. */
const holds = async (key: Answer, fit: string, menu: string, line: string, effect = "leads") =>
  (await judge(key, [fit, 0.5], [menu, 0.5], [line, 0.5], undefined, [effect, 0.5]))?.holds;

test("a key that was clear a moment ago needs less to hold, but nothing against it", async () => {
  expect(await holds(["2", 0.4], "exact", "waits", "machine")).toBe("2");
  expect(await holds(["2", 0.4], "exact", "tells", "machine")).toBe("2");

  expect(await holds(["2", 0.3], "exact", "waits", "machine")).toBeUndefined();
  expect(await holds(["2", 0.9], "general", "waits", "machine")).toBeUndefined();
  expect(await holds(["2", 0.9], "exact", "number", "machine")).toBeUndefined();
  expect(await holds(["2", 0.9], "exact", "waits", "person")).toBeUndefined();
  expect(await holds(["2", 0.9], "exact", "waits", "machine", "commits")).toBeUndefined();
});

const nextOf = async (answer: Answer, line: Answer = ["machine", 0.9]) =>
  (await judge(["2", 0.9], ["exact", 0.9], ["waits", 0.9], line, answer))?.next;

test("what a menu made of the last key is told only if that is clear, and of a machine", async () => {
  for (const what of ["refused", "repeat", "another"]) {
    expect(await nextOf([what, 0.7])).toBe(what);
    expect(await nextOf([what, 0.6])).toBeUndefined();
    expect(await nextOf([what, 0.9], ["machine", 0.5])).toBeUndefined();
    expect(await nextOf([what, 0.9], ["person", 0.9])).toBeUndefined();
  }
});
