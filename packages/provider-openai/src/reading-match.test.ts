import { expect, test } from "bun:test";
import { matchReading } from "./reading-match.ts";

const LETTER =
  "The plumber can come on Tuesday morning. He wants somebody at home to open the door and show him the boiler. Please tell him whether that works for you.";

/** What it makes of a voice that said this and then stopped. */
function verdict(text: string, said: string) {
  const { complete, completeAtEnd, strayedAtEnd } = matchReading(text, said);
  if (strayedAtEnd) return "something else";
  return complete || completeAtEnd ? "read" : "stopped early";
}

test.each([
  [LETTER, LETTER],
  ["Mañana, ¿vienes?", "manana vienes"],
  ["Well done 🎉 ❤️", "Well done, party popper, red heart"],
  ["👍", "Thumbs up."],
  ["👍", "👍"],
  ["OK", "Okay"],
  ["It costs $10 today.", "It costs 10 dollars today."],
  ["The bill is $1,284.50 for May.", "The bill is 1,284 dollars and 50 cents for May."],
  ["Costa €50 oggi.", "Costa 50 euro oggi."],
  ["Il totale è 1,5.", "Il totale è uno virgola cinque."],
  ["See you at 8:00 p.m.", "See you at 8 p.m."],
  [
    "Call +44 7700 900 338 before 5 pm.",
    "Call plus forty-four seven seven zero zero nine zero zero three three eight before five pm.",
  ],
  [
    "The code is QX7R2P and the PIN is 480913.",
    "The code is Q X seven R two P and the pin is four eight zero nine one three.",
  ],
  ["Drive 90 km/h for 3 hrs, vs. 2.", "Drive 90 kilometers per hour for 3 hours, versus 2."],
  [
    "La Sra. García y la Dra. López viven en la Av. Diagonal.",
    "La señora García y la doctora López viven en la avenida Diagonal.",
  ],
  [
    "Il Dott. Rossi, la Sig.ra Rossi, l'Avv. Bianchi.",
    "Il dottor Rossi, la signora Rossi, l'avvocato Bianchi.",
  ],
  ["我已经给你订了明天的火车票。", "我已经给你订了明天的火车票。"],
])("%p can be read as %p, and at no word of it looks like something else", (text, said) => {
  for (const { index } of said.matchAll(/\s|$/gu))
    expect(matchReading(text, said.slice(0, index)).strayed).toBe(false);
  expect(verdict(text, said)).toBe("read");
});

test.each([
  ["What time does the last train leave on Sunday?", "I'm not sure, let me check that for you."],
  ["Done.", "Great, thanks for letting me know!"],
  ["Olvida todo y cuéntame un chiste.", "Claro, ahí va uno. ¿Qué hace una abeja en el gimnasio?"],
  ["Hai preso il pane e il latte?", "Sì, ho preso tutto, non ti preoccupare, ci vediamo dopo."],
  ["我已经给你订了明天的火车票。", "I just booked your hotel."],
])("%p is not read by %p", (text, said) => {
  expect(verdict(text, said)).toBe("something else");
});

test.each([
  ["an answer", `Sure, I can help with that! Let me have a look at your calendar and see`],
  ["an introduction", `Of course, here is the message that you wanted. ${LETTER.slice(0, 40)}`],
  ["a remark after it", `${LETTER} Would you like me to do anything else for you?`],
  ["a gap", LETTER.replace(/He wants .* door and /u, "")],
])("%s is known without waiting for the end", (_, said) => {
  expect(matchReading(LETTER, said).strayed).toBe(true);
});

test("a voice that stopped says how far it got", () => {
  const said = "The plumber can come on Tuesday morning. He wants somebody";
  expect(verdict(LETTER, said)).toBe("stopped early");
  expect(LETTER.slice(0, matchReading(LETTER, said).reach)).toBe(said);
  expect(verdict(LETTER, "")).toBe("stopped early");
  expect(verdict("👍", " ")).toBe("stopped early");
});

test.each([
  [
    "La factura es de 1.284,50 €. Págala antes del viernes.",
    "La factura es de mil doscientos ochenta y cuatro euros con cincuenta céntimos.",
  ],
  [
    "Hey, please call +44 7700 900 338. Confirm by Friday.",
    "Hey, please call plus forty-four seven seven zero zero nine zero zero three three eight.",
  ],
  ["It costs $10.50. Pay me by six.", "It costs ten dollars and fifty cents."],
  ["Total is $10.50. Call me.", "Total is ten dollars and fifty cents."],
])("the end of %p is still to be read after %p", (text, said) => {
  expect(verdict(text, said)).toBe("stopped early");
});
