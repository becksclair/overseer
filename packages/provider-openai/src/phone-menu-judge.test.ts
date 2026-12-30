import { expect, test } from "bun:test";
import { createPhoneMenuJudge } from "./intent.ts";

/** `beside` is another choice that it did not take, and how likely that was. */
type Answer = [choice: string, confidence: number, beside?: [choice: string, probability: number]];

/** What the judge makes of these answers to its questions. */
async function judge(
  key: Answer,
  fit: Answer,
  menu: Answer,
  line: Answer,
  next?: Answer,
  effect: Answer = ["leads", 0.9],
  /** The key that was pressed last. */
  pressed?: string,
) {
  let asked = "";
  const verdict = await createPhoneMenuJudge({
    apiKey: "fixture",
    fetch: (async (_url, options) => {
      asked = String(options?.body);
      return Response.json({
        answers: [key, fit, effect, menu, line, ...(next ? [next] : [])].map(
          ([choice, confidence, beside]) => ({
            choice,
            confidence,
            probabilities: [[choice, confidence], ...(beside ? [beside] : [])].map(
              ([value, probability]) => ({ value, probability }),
            ),
          }),
        ),
      });
    }) as typeof fetch,
  })({
    errand: "Ask for the opening hours.",
    language: "it-IT",
    before: next ? ["other end: Per i biglietti, uno.", "note: The assistant pressed 1."] : [],
    now: ["other end: Per gli orari, due."],
    pressed,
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

test("a key that was clear a moment ago needs to be less sure to hold, but nothing else", async () => {
  type Reading = Partial<Record<"key" | "fit" | "menu" | "line" | "effect" | "next", Answer>>;
  const holds = async (of: Reading = {}) => {
    const { key = ["2", 0.4], fit = ["exact", 0.5], menu = ["waits", 0.4] } = of;
    const { line = ["machine", 0.6], effect = ["leads", 0.7], next } = of;
    const verdict = await judge(key, fit, menu, line, next, effect);
    expect(verdict?.press).toBeUndefined();
    return verdict?.holds;
  };
  expect(await holds()).toBe("2");
  expect(await holds({ menu: ["tells", 0.4] })).toBe("2");
  for (const next of ["another", "refused"]) expect(await holds({ next: [next, 0.7] })).toBe("2");

  const against: Reading[] = [
    { key: ["2", 0.3] },
    { fit: ["general", 0.9] },
    { menu: ["number", 0.9] },
    { line: ["person", 0.9] },
    { line: ["machine", 0.5] },
    // The words after a key can be what it costs.
    { effect: ["commits", 0.9] },
    { effect: ["leads", 0.6] },
    { next: ["repeat", 0.9] },
    { next: ["rest", 0.9] },
    { next: ["another", 0.6] },
  ];
  for (const one of against) expect(await holds(one)).toBeUndefined();
});

test("the key that a menu turned down needs to be less sure to go out again, and no other", async () => {
  type Reading = Partial<
    Record<"key" | "fit" | "menu" | "line" | "effect" | "next" | "pressed", Answer>
  >;
  // Two questions are open, so the menu has a key for each.
  const press = async (of: Reading = {}) => {
    const { key = ["3", 0.35], fit = ["general", 0.5], menu = ["waits", 0.5] } = of;
    const { line = ["machine", 0.6], effect = ["leads", 0.6], pressed = ["2", 0.2] } = of;
    const verdict = await judge(
      [key[0], key[1], [pressed[0], pressed[1]]],
      fit,
      menu,
      line,
      of.next ?? ["refused", 0.7],
      effect,
      pressed[0],
    );
    expect(verdict?.holds).toBe(verdict?.press);
    return verdict?.press;
  };
  expect(await press()).toBe("2");
  expect(await press({ effect: ["commits", 0.2] })).toBe("2");
  expect(await press({ key: ["2", 0.3], pressed: ["2", 0.3] })).toBe("2");

  const against: Reading[] = [
    { pressed: ["2", 0.1] },
    { menu: ["waits", 0.4] },
    { menu: ["tells", 0.9] },
    { line: ["machine", 0.5] },
    { line: ["person", 0.9] },
    { next: ["refused", 0.6] },
    // It may have taken that one.
    { next: ["repeat", 0.9] },
    { next: ["another", 0.9] },
    { effect: ["commits", 0.3] },
    // Something else is clear by now.
    { key: ["3", 0.6] },
  ];
  for (const one of against) expect(await press(one)).toBeUndefined();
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

  // The same menu once more either way, so no more is said of the key than that.
  expect(await nextOf(["refused", 0.4, ["repeat", 0.3]])).toBe("repeat");
  expect(await nextOf(["repeat", 0.4, ["refused", 0.3]])).toBe("repeat");
  expect(await nextOf(["refused", 0.4, ["repeat", 0.2]])).toBeUndefined();
  expect(await nextOf(["refused", 0.4, ["another", 0.4]])).toBeUndefined();
  expect(await nextOf(["refused", 0.4, ["repeat", 0.3]], ["person", 0.9])).toBeUndefined();
});
