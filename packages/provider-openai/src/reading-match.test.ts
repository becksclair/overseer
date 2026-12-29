import { expect, test } from "bun:test";
import { matchReading } from "./reading-match.ts";

const LETTER =
  "The plumber can come on Tuesday morning. He wants somebody at home to open the door and show him the boiler. Please tell him whether that works for you.";

/** What it makes of a voice that said this and then stopped. */
function verdict(text: string, said: string) {
  const { complete, strayed, strayedAtEnd } = matchReading(text, said);
  if (strayed || strayedAtEnd) return "misread";
  return complete ? "complete" : "stopped early";
}

test.each([
  ["the same words", LETTER, LETTER],
  ["other case, accents and marks", "Mañana, ¿vienes?", "manana vienes"],
  ["a hyphen that is not said", "The well-known case.", "The well known case."],
  ["no spaces between words", "我已经给你订了明天的火车票。", "我已经给你订了明天的火车票。"],
  ["an emoji that is described", "Well done 🎉 my love", "Well done party popper my love"],
  ["nothing but an emoji", "👍", "Thumbs up."],
  ["an emoji that is left out", "Well done 🎉", "Well done"],
])("a text is complete with %s", (_, text, said) => {
  expect(verdict(text, said)).toBe("complete");
});

test.each([
  ["It is 12% off today.", "It is 12 percent off today."],
  ["Il fait 12 % de moins.", "Il fait douze pour cent de moins."],
  ["Take 2 lemons and leave.", "Take two lemons and leave."],
  ["The bill is $1,284.50 for May.", "The bill is 1,284 dollars and 50 cents for May."],
  ["Der Preis ist 1.284,50 €.", "Der Preis ist eintausendzweihundertvierundachtzig Euro fünfzig."],
  ["السعر 25 ريال", "السعر ٢٥ ريال"],
  ["明日の会議は午後3時です。", "明日の会議は午後三時です。"],
  ["Call 480913 now.", "Call 480 913 now."],
  ["It weighs 5 lb now.", "It weighs five pounds now."],
  ["It was −3 °C at noon.", "It was minus 3 degrees Celsius at noon."],
  ["See e.g. the list.", "See for example the list."],
  ["Dr. Diaz vs Dr. Poe", "Doctor Diaz versus Doctor Poe"],
  ["The form is on example.org today.", "The form is on example dot org today."],
  ["Boards at 06:05.", "Boards at 6 05."],
  ["It weighs 5kg.", "It weighs 5 kilograms."],
  ["On the 3rd of May.", "On the third of May."],
  ["Add 3 oz of rum.", "Add 3 ounces of rum."],
  ["Drive 90 km/h for 3 hrs, vs. 2.", "Drive 90 kilometers per hour for 3 hours, versus 2."],
  ["Due 2026-01-05.", "Due 2026 dash 01 dash 05."],
  ["Take X123 now.", "Take x 123 now."],
])("%p can be said as %p", (text, said) => {
  expect(verdict(text, said)).toBe("complete");
});

test.each([
  ["Do not send the money.", "Do send the money."],
  ["Do send the money.", "Do not send the money."],
  ["Do not send.", "Do send."],
  ["It is legal.", "It is illegal."],
  ["The code is 1234.", "The code is 9876."],
  ["The code is 1234.", "The code is 1243."],
  ["The bill is 1,284 dollars.", "The bill is 1 dollars."],
  ["Take 2 lemons and leave.", "Take 3 lemons and leave."],
  ["Please do.", "Please don't."],
  ["Please DO.", "Please DON'T."],
  ["Please do 👍", "Please don't 👍"],
  ["I can.", "I cannot."],
  ["I can. We go now.", "I cannot. We go now."],
  ["The amount was 1.05.", "The amount was 1.5."],
  ["The amount was 1.5.", "The amount was 1.05."],
  ["The amount was 1.05.", "The amount was 10.5."],
  ["The amount was 1.5.", "The amount was 15."],
  ["The code is X123.", "The code is C123."],
  ["The code is 123.", "The code is X123."],
  ["我没有订票。", "我有订票。"],
  ["Это не так.", "Это так."],
  ["No me llames mañana.", "Me llames mañana."],
  ["我已经给你订了明天的火车票。", "I just booked your hotel."],
  ["See you at eight.", "I will be late."],
  ["See you at eight.", "See you at eight. Shall I book it?"],
  ["See you at eight.", "Sure! See you at eight."],
  ["Ask for Siobhán.", "Ask for Susan."],
])("%p is misread as %p", (text, said) => {
  expect(verdict(text, said)).toBe("misread");
});

test("a changed word is known a few words later, long before the end", () => {
  const changed = LETTER.replace("can come on", "cannot come on");
  expect(matchReading(LETTER, "The plumber cannot").strayed).toBe(false);
  expect(matchReading(LETTER, changed.slice(0, 40)).strayed).toBe(true);
});

test("a text is not complete before its end, and says how far it got", () => {
  const said = "The plumber can come on Tuesday morning. He wants somebody";
  expect(verdict(LETTER, said)).toBe("stopped early");
  expect(LETTER.slice(0, matchReading(LETTER, said).reach)).toBe(said);
});

test("no part of a good reading looks astray while it is being said", () => {
  const text = `${LETTER} It costs $1,284.50, which is 12% more. Call 480913 at 6:45 p.m., e.g. on Monday.`;
  const said = `${LETTER} It costs 1,284 dollars and 50 cents, which is 12 percent more. Call 480 913 at six forty-five p.m., for example on Monday.`;
  for (let end = 0; end <= said.length; end += 1)
    if (said[end] === " ") expect(matchReading(text, said.slice(0, end)).strayed).toBe(false);
  expect(verdict(text, said)).toBe("complete");
});

test("nothing said is neither complete nor astray", () => {
  expect(verdict(LETTER, "")).toBe("stopped early");
  expect(verdict("👍", " ")).toBe("stopped early");
  expect(matchReading(LETTER, "").reach).toBe(0);
});

test("an answer in place of the text is astray before it ends", () => {
  const answer = "Sure, I can help with that! Let me have a look at your calendar and see";
  expect(matchReading(LETTER, answer).strayed).toBe(true);
});

test("leaving out much of the text is astray", () => {
  const said = `${LETTER.slice(0, 40)} ${LETTER.slice(-40)}`;
  expect(matchReading(LETTER, said).strayed).toBe(true);
});
