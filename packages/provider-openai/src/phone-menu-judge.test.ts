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
    return verdict?.holds?.[0];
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
    expect(verdict?.holds?.[0]).toBe(verdict?.press);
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

const HOURS = "The opening hours";
const PRICE = "The price of a ticket";
type Points = NonNullable<Parameters<ReturnType<typeof createPhoneMenuJudge>>[0]["points"]>;

/** The same for an errand that is known as points. What `of` leaves out is as in a plain menu. */
async function judgePoints(
  of: Record<string, Answer>,
  points: Partial<Points> = {},
  isFirst = true,
) {
  const asked: string[][] = [];
  const plain: Record<string, Answer> = {
    gate: ["none", 0.9],
    onward: ["0", 0.9],
    offers: ["matters", 0.9],
    effect: ["leads", 0.9],
    menu: ["waits", 0.9],
    line: ["machine", 0.9],
    next: ["another", 0.9],
  };
  const verdict = await createPhoneMenuJudge({
    apiKey: "fixture",
    fetch: (async (_url, options) => {
      const names = (JSON.parse(String(options?.body)).questions as { name: string }[]).map(
        ({ name }) => name,
      );
      asked.push(names);
      return Response.json({
        answers: names.map((name) => {
          const [choice, confidence, beside] = of[name] ??
            plain[name] ?? [name.startsWith("answered") ? "no" : "none", 0.9];
          return {
            choice,
            confidence,
            probabilities: [[choice, confidence], ...(beside ? [beside] : [])].map(
              ([value, probability]) => ({ value, probability }),
            ),
          };
        }),
      });
    }) as typeof fetch,
  })({
    errand: "Ask for the opening hours and the price.",
    points: { all: [HOURS, PRICE], open: [HOURS, PRICE], ...points },
    language: "it-IT",
    before: isFirst ? [] : ["other end: Per gli orari, uno.", "note: The assistant pressed 1."],
    now: ["other end: Per gli orari, uno. Per i prezzi, due."],
  });
  return { ...verdict, asked };
}

test("each open point has its own key, and the surest goes out", async () => {
  const both = await judgePoints({ key_0: ["1", 0.7], key_1: ["2", 0.8] });
  expect(both).toMatchObject({
    press: "2",
    holds: ["2", "1"],
    open: [HOURS, PRICE],
    leads: [
      { point: HOURS, key: "1" },
      { point: PRICE, key: "2" },
    ],
  });

  // Only what is open by the last reading is looked for, and each reading looks at all again.
  const rest = await judgePoints(
    { answered_0: ["yes", 0.9], key_0: ["2", 0.8] },
    { open: [PRICE] },
  );
  expect(rest).toMatchObject({ press: "2", open: [PRICE], leads: [{ point: PRICE, key: "2" }] });
  expect(rest.asked.flat()).toContain("answered_1");
  expect(rest.asked.flat()).not.toContain("key_1");
});

test("a point stays open until it is clear that it was answered", async () => {
  expect((await judgePoints({ answered_0: ["yes", 0.9] })).open).toEqual([PRICE]);
  // It was touched on.
  expect((await judgePoints({ answered_0: ["yes", 0.5] })).open).toEqual([HOURS, PRICE]);
});

const pressForPrice = async (of: Record<string, Answer>) =>
  (await judgePoints({ key_1: ["2", 0.8], ...of })).press;

test("a key that may bind her is left to her work, and so is one that is not clear", async () => {
  expect(await pressForPrice({})).toBe("2");
  // Whether it helps at all is asked for each point already.
  expect(await pressForPrice({ effect: ["none", 0.5, ["leads", 0.45]] })).toBe("2");
  expect(await pressForPrice({ effect: ["commits", 0.9] })).toBeUndefined();
  expect(await pressForPrice({ effect: ["leads", 0.6, ["commits", 0.3]] })).toBeUndefined();
  expect(await pressForPrice({ key_1: ["2", 0.5] })).toBeUndefined();
  expect(await pressForPrice({ line: ["person", 0.9] })).toBeUndefined();
  expect(await pressForPrice({ menu: ["tells", 0.9] })).toBeUndefined();
});

test("the language and the consent to go on come before any point", async () => {
  const language = await judgePoints({ gate: ["1", 0.8] });
  expect(language).toMatchObject({ press: "1", open: [HOURS, PRICE] });
  expect(language.holds).toContain("1");
  // It is for all of them, so none of them counts as passed over in the menu after it.
  expect(language.leads).toHaveLength(2);
});

test("the way back goes out only where nothing else is offered, and is never held to", async () => {
  const back: Record<string, Answer> = { offers: ["ways", 0.9] };
  expect(await judgePoints(back, {}, false)).toMatchObject({ press: "0", holds: [], way: "0" });
  expect((await judgePoints({}, {}, false)).press).toBeUndefined();
  // A key for a point is none that was offered then.
  expect(await judgePoints({ ...back, key_1: ["2", 0.9] }, {}, false)).toMatchObject({
    press: "0",
    leads: [],
  });
  // All was answered.
  expect((await judgePoints(back, { open: [] }, false)).press).toBeUndefined();
  // The menu turned it down. The reader then sends it as a tone.
  expect(await judgePoints({ ...back, next: ["refused", 0.9] }, {}, false)).toMatchObject({
    press: "0",
    isRefused: true,
  });
  // It led nowhere for any of them before.
  const spent = [HOURS, PRICE].map((point) => ({ point, key: "0" }));
  expect((await judgePoints(back, { spent }, false)).press).toBeUndefined();
  expect((await judgePoints(back, { spent: spent.slice(1) }, false)).press).toBe("0");
});

test("a key that led to nothing for a point is not pressed for it again", async () => {
  const spent = [{ point: PRICE, key: "2" }];
  expect((await judgePoints({ key_1: ["2", 0.9] }, { spent }, false)).press).toBeUndefined();
  expect((await judgePoints({ key_0: ["2", 0.9] }, { spent }, false)).press).toBe("2");
});

test("what is left of a menu that had its key gets no second one", async () => {
  const taken = [{ point: HOURS, key: "1" }];
  const press = async (of: Record<string, Answer>, points: Partial<Points> = { taken }) =>
    (await judgePoints({ key_1: ["2", 0.9], ...of }, points, false)).press;
  expect(await press({})).toBeUndefined();
  // It told them, or this menu has the hours too.
  expect(await press({ answered_0: ["yes", 0.9] })).toBe("2");
  expect(await press({ key_0: ["1", 0.5] })).toBe("2");
  // The way back out of what had no hours is no second key for the same menu.
  expect(await press({ offers: ["ways", 0.9] })).toBe("0");
});
