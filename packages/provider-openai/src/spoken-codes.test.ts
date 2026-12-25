import { expect, test } from "bun:test";
import { growth } from "@overseer/test-support";
import { withMarkedCodes, withSpokenCodes } from "./spoken-codes.ts";

test("puts the exact words beside each code, with every repeated digit", () => {
  expect(withSpokenCodes("Referencia 00745218, original.", "es-ES")).toBe(
    "Referencia 00745218 (se dice así: cero cero siete, cuatro cinco dos, uno ocho), original.",
  );
  expect(withSpokenCodes("Order 20418877.")).toBe(
    "Order 20418877 (say it as: two zero four, one eight eight, seven seven).",
  );
  expect(withSpokenCodes("Microondas Balay 3CG5172B0, código RES-408", "es-ES")).toBe(
    "Microondas Balay 3CG5172B0 (se dice así: tres, ce de Cáceres, ge de Granada, cinco uno, siete dos, be de Barcelona, cero), código RES-408 (se dice así: erre, e de España, ese de Sevilla, guion cuatro cero ocho)",
  );
  expect(withSpokenCodes("Llama al +34 612 345 678.", "es-ES")).toBe(
    "Llama al +34 612 345 678 (se dice así: más tres cuatro, seis uno dos, tres cuatro cinco, seis siete ocho).",
  );
  expect(withSpokenCodes("+34912345678")).toBe(
    "+34912345678 (say it as: plus three four nine, one two three, four five six, seven eight)",
  );
  expect(withSpokenCodes("+34 612345678")).toBe(
    "+34 612345678 (say it as: plus three four, six one two, three four five, six seven eight)",
  );
  expect(withSpokenCodes("#ORD-2026-0042")).toBe(
    "#ORD-2026-0042 (say it as: O R, D for Delta, dash two zero, two six, dash zero zero, four two)",
  );
  for (const text of ["#00745218", "ref:00745218", "(00745218)"])
    expect(withSpokenCodes(text)).toContain(
      "00745218 (say it as: zero zero seven, four five two, one eight)",
    );
});

test("gives each letter that a phone line garbles its word", () => {
  expect(withSpokenCodes("Fridge 5WB2203K7, ticket HJK-408")).toBe(
    "Fridge 5WB2203K7 (say it as: five W, B for Bravo, two two, zero three, K seven), ticket HJK-408 (say it as: H J K, dash four zero eight)",
  );
  expect(withSpokenCodes("Nevera 5WB2203K7", "es-ES")).toBe(
    "Nevera 5WB2203K7 (se dice así: cinco, uve doble de Washington, be de Barcelona, dos dos, cero tres, ka de Kilo, siete)",
  );
});

const said = (code: string) => withSpokenCodes(code).match(/: (.*)\)$/)?.[1];

test("keeps a repeated digit in one group, where a cut would lose it", () => {
  expect(said("2266600")).toBe("two two, six six six, zero zero");
  expect(said("33119004")).toBe("three three, one one nine, zero zero four");
  expect(said("88808880")).toBe("eight eight eight zero, eight eight eight zero");
  expect(said("73352222")).toBe("seven three three five, two two, two two");
  expect(said("0999955")).toBe("zero, nine nine, nine nine, five five");
  expect(said("1000300422")).toBe("one zero zero zero, three zero zero, four two two");
  expect(said("+34 612 255 577")).toBe(
    "plus three four, six one, two two, five five five, seven seven",
  );
});

test("leaves prices, sizes, dates, times, links and ordinary numbers alone", () => {
  for (const text of [
    "24,90 € IVA incluido, 28,5 cm, 1.250.000 euros, 1,250,000 people, 125000 €, 125000 euros",
    "$125000, €125000, € 125000, £125000",
    "2026-12-23, 23-12-2026, 12-23-2026, 23/12/2026, 19:30, L-V 09:30-19:30, 2026, 28014 Madrid, PR 422, v14.18.0",
    "https://shop.example/ref/00745218?x=12345678 and rebecca123456@example.com and /tmp/00745218",
    "commit 7a7ea6a6, 0.00745218, 100000%, MP3, 4K, COVID-19, GPT-5",
    "ES2114650100722030876293999",
  ])
    expect(withSpokenCodes(text, "es-ES")).toBe(text);
});

test("reads a long unbroken string quickly", async () => {
  const text = "a".repeat(100_000);
  expect(withSpokenCodes(text)).toBe(text);
  expect(await growth((length) => withSpokenCodes("a".repeat(length)), 25_000)).toBeLessThan(8);
});

test("spells a code of letters only where it is marked as one", () => {
  const brief = "Rebecca's bookings: HBNVDT and CEMENT. ACME sent the cement for MARTA.";
  expect(withSpokenCodes(brief)).toBe(brief);
  expect(withMarkedCodes(brief, ["HBNVDT", "CEMENT"])).toBe(
    "Rebecca's bookings: HBNVDT (say it as: H for Hotel, B for Bravo, N for November, V for Victor, D for Delta, T for Tango) and CEMENT (say it as: C for Charlie, E for Echo, M for Mike, E for Echo, N for November, T for Tango). ACME sent the cement for MARTA.",
  );
  expect(withMarkedCodes("Localizador X7KPTM.", ["X7KPTM"], "es-ES")).toBe(
    "Localizador X7KPTM (se dice así: equis de Xilófono, siete, ka de Kilo, pe de París, te de Toledo, eme de Madrid).",
  );
});

const spelt = (code: string, codes = [code]) =>
  withMarkedCodes(`Give them ${code}.`, codes).slice("Give them ".length, -1);

test("spells a marked code however it is written", () => {
  expect(spelt("hbn vdt")).toBe(
    "hbn \u2060vdt (say it as: H for Hotel, B for Bravo, N for November, V for Victor, D for Delta, T for Tango)",
  );
  expect(spelt("#AB/1234")).toBe(
    "#AB/1234 (say it as: A, B for Bravo, slash, one two, three four)",
  );
  expect(spelt("HB/VD", ["HB", "VD"])).toBe(
    "HB (say it as: H for Hotel, B for Bravo)/VD (say it as: V for Victor, D for Delta)",
  );
  expect(spelt("Iberia/HBK", ["HBK"])).toBe(
    "Iberia/HBK (say it as: H for Hotel, B for Bravo, K for Kilo)",
  );
  expect(spelt("ES0021000000000001AA0F")).toContain("(say it as: E for Echo, S for Sierra,");
  expect(spelt("RES-408")).toBe(withSpokenCodes("RES-408"));
  // A no-break space from a web page is no part of a code.
  expect(withSpokenCodes("Pedido\u00a000745218\u00a0(pagado)")).toContain("(say it as: zero zero");
  expect(withMarkedCodes("PNR\u00a0HBNVDT", ["HBNVDT"])).toContain("(say it as: H for Hotel,");
  expect(spelt("+44 20 7946 0001")).toContain("(say it as: plus four four,");
  for (const code of ["123456 HBN", "123456 hbn", "123456 HBN/2", "0075 1234", "AB1234 567890"])
    expect(withSpokenCodes(spelt(code))).toBe(spelt(code));
  for (const code of ["PEÑA", "(+*", "AB_12", "AB.123", "A+", "+AB123", "https://example.com/HBK"])
    expect(spelt(code, [code, "HBK"])).toBe(code);
  for (const other of ["HBKS", "HBK@example.com", "HBK-123456", "€4567.50"])
    expect(spelt(other, ["HBK", "4567"])).toBe(other);
});

test("gives every letter a word in a code that is mostly letters", () => {
  expect(spelt("VE3GDP")).toBe(
    "VE3GDP (say it as: V for Victor, E for Echo, three, G for Golf, D for Delta, P for Papa)",
  );
  expect(spelt("QAUXBL")).toBe(
    "QAUXBL (say it as: Q for Quebec, A for Alpha, U for Uniform, X for X-ray, B for Bravo, L for Lima)",
  );
  // These come through without words, and an order number is mostly digits.
  expect(spelt("KLXJRQ")).toBe("KLXJRQ (say it as: K L X J R Q)");
  expect(spelt("5WB2203K7")).toContain("five W, B for Bravo, two two");
  for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZ")
    for (const language of ["en", "es-ES"] as const) {
      const words = withMarkedCodes(`${letter}TT`, [`${letter}TT`], language);
      const [, word = ""] = / (?:for|de) (\p{Lu}[\p{L}-]+)/u.exec(words)!;
      expect(word.normalize("NFD")[0]).toBe(letter);
    }
});

test("puts the words beside a code once", () => {
  const marked = withMarkedCodes("Order 5WB2203K7, booking B4DV2N.", ["5WB2203K7", "B4DV2N"]);
  expect(marked.match(/say it as/g)).toHaveLength(2);
  expect(withSpokenCodes(marked)).toBe(marked);
  expect(
    withSpokenCodes(withMarkedCodes("Booking 00745218 PNR HBNVDT", ["HBNVDT"])).match(/say it as/g),
  ).toHaveLength(2);
});
