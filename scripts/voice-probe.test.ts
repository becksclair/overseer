import { expect, test } from "bun:test";
import { misread } from "../packages/provider-openai/src/code-ear.ts";
import { sameWords, spelled } from "./performed-lines.ts";
import { codeSet } from "./spoken-code-set.ts";
import { parseSpec, wordingOf, worthGoingOn, type Reading } from "./voice-probe.ts";

test("a seed always gives the same codes, and another one gives others", () => {
  expect(codeSet("en", 7)).toEqual(codeSet("en", 7));
  expect(codeSet("en", 8)).not.toEqual(codeSet("en", 7));
  for (const locale of ["en", "es-ES"] as const)
    for (let seed = 0; seed < 200; seed += 1) {
      const { lines, brief } = codeSet(locale, seed);
      const codes = lines.flatMap(({ says }) => says ?? []);
      expect(codes).toHaveLength(15);
      for (const code of codes.slice(0, 10)) expect(brief).toContain(code);
      // What is dictated must be the code it is checked against.
      for (const { text, code } of lines)
        if (code) expect(misread(spelled(code), text)).toEqual([]);
    }
});

test("every wrong digit of a drawn code is noticed", () => {
  for (const { says } of codeSet("en", 3).lines) {
    if (!says) continue;
    const at = says.search(/\d/u);
    const other = says.slice(0, at) + String((Number(says[at]) + 1) % 10) + says.slice(at + 1);
    expect(misread(spelled(says), spelled(says))).toEqual([]);
    expect(misread(spelled(says), spelled(other))).not.toEqual([]);
  }
});

test("a performed line may write its numbers as figures but not lose or add words", () => {
  const line = "Now the order number: seven seven six, nine five. Read that back?";
  expect(sameWords(line, "Now the order number, 776-95. Read that back?")).toBe(true);
  expect(sameWords(line, "776-95.")).toBe(false);
  expect(
    sameWords(
      "Got it. And the fridge?",
      "Got it. And the fridge? Is there anything else that I can do for you?",
    ),
  ).toBe(false);
});

const readings = (wrong: number, of: number) =>
  Array.from({ length: of }, (_, index) => ({ wrong: index < wrong }) as Reading);

test("the others are not opened after a bad first session", () => {
  expect(worthGoingOn(readings(1, 15))).toBe(true);
  expect(worthGoingOn(readings(5, 15))).toBe(false);
  expect(worthGoingOn([])).toBe(true);
});

test("wording is told apart by persona and does not change with the clock", async () => {
  const before = wordingOf("kate-public");
  await Bun.sleep(5);
  expect(wordingOf("kate-public")).toBe(before);
  expect(wordingOf("marta-public")).not.toBe(before);
});

test("a spec needs a persona, a brief and lines", () => {
  const spec = {
    persona: "kate-public",
    brief: "Call.",
    lines: [{ text: "Hello?", says: "12345" }],
  };
  expect(parseSpec(spec)).toEqual(spec as never);
  for (const bad of [
    null,
    { ...spec, persona: "kate" },
    { ...spec, brief: "" },
    { ...spec, lines: [] },
    { ...spec, lines: [{ text: "" }] },
    { ...spec, lines: [{ text: "a", says: 1 }] },
  ])
    expect(() => parseSpec(bad)).toThrow("A probe");
});
