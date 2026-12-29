import { expect, test } from "bun:test";
import { matchReading } from "./reading-match.ts";

const LETTER =
  "The plumber can come on Tuesday morning. He wants somebody at home to open the door and show him the boiler. Please tell him whether that works for you.";

test.each([
  ["the same words", LETTER, LETTER],
  ["other case, accents and marks", "Mañana, ¿vienes?", "manana vienes"],
  [
    "a percent sign",
    "The bill is 12% lower than in May.",
    "The bill is 12 percent lower than in May.",
  ],
  ["an address", "The form is on example.org today.", "The form is on example dot org today."],
  ["a number said in words", "Take 2 lemons and leave.", "Take two lemons and leave."],
  ["a name spelled another way at the end", "Ask for Siobhán", "Ask for Shivaun"],
  ["an emoji that is described", "👍", "Thumbs up."],
  ["an emoji that is left out", "Well done 🎉", "Well done"],
])("a text is complete with %s", (_, text, said) => {
  expect(matchReading(text, said)).toMatchObject({ complete: true, strayed: false });
});

test("a text is not complete before its end, and says how far it got", () => {
  const said = "The plumber can come on Tuesday morning. He wants somebody";
  const match = matchReading(LETTER, said);
  expect(match).toMatchObject({ complete: false, strayed: false });
  expect(LETTER.slice(0, match.reach)).toBe(said);
});

test("nothing said is neither complete nor astray", () => {
  expect(matchReading(LETTER, "")).toEqual({ reach: 0, complete: false, strayed: false });
  expect(matchReading("👍", " ")).toMatchObject({ complete: false, strayed: false });
});

test("an answer in place of the text is astray", () => {
  const answer =
    "Sure, I can help with that! Let me have a look at your calendar and see which afternoon would suit you best this week.";
  expect(matchReading(LETTER, answer).strayed).toBe(true);
});

test("leaving out much of the text is astray", () => {
  const letter = `${LETTER} ${LETTER.replaceAll("e", "ee")} Goodbye then.`;
  expect(matchReading(letter, "The plumber can come. Goodbye then.").strayed).toBe(true);
});
