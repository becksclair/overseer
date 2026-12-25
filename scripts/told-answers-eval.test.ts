import { expect, test } from "bun:test";
import { longCalls, turnsOf } from "./told-answers-eval.ts";
import { type HowTold, TOLD_CALLS, wasTold } from "./told-answers-set.ts";

test("both halves have answers of every kind in both languages", () => {
  const kinds: HowTold[] = [
    "in full",
    "in other words",
    "without a trifle",
    "in part",
    "wrongly",
    "only announced",
    "not at all",
  ];
  for (const group of ["tuning", "held"] as const) {
    const calls = TOLD_CALLS.filter((call) => call.group === group);
    const all = calls.flatMap(({ answers }) => answers);
    expect(new Set(all.map(({ how }) => how))).toEqual(new Set(kinds));
    expect(all.filter(({ how }) => !wasTold(how)).length).toBeGreaterThanOrEqual(10);
    for (const locale of ["en", "es-ES"] as const) {
      const spoken = calls.filter((call) => call.locale === locale);
      const said = spoken.flatMap(({ answers }) => answers.map(({ how }) => wasTold(how)));
      expect(new Set(said)).toEqual(new Set([true, false]));
    }
  }
  expect(TOLD_CALLS.flatMap(({ answers }) => answers).length).toBeGreaterThanOrEqual(30);
  expect(new Set(TOLD_CALLS.map(({ id }) => id)).size).toBe(TOLD_CALLS.length);
});

test("every line of a call is somebody's turn", () => {
  for (const call of TOLD_CALLS) {
    expect(
      call.lines
        .trim()
        .split("\n")
        .every((line) => /^[BK]: \S/u.test(line)),
    ).toBe(true);
    expect(new Set(turnsOf(call).map(({ role }) => role)).size).toBe(2);
  }
});

test("a long call has every line of its language, and no answer that is there twice", () => {
  const [english, spanish] = longCalls(TOLD_CALLS);
  expect(turnsOf(english!).length + turnsOf(spanish!).length).toBe(
    TOLD_CALLS.flatMap(turnsOf).length,
  );
  const texts = [...english!.answers, ...spanish!.answers].map(({ text }) => text);
  expect(new Set(texts).size).toBe(texts.length);
  expect(texts.length).toBeGreaterThanOrEqual(30);
});
