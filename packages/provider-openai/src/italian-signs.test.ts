import { expect, test } from "bun:test";
import { writtenCodes } from "./code-ear.ts";
import { readableSigns } from "./italian-signs.ts";

test("a code dictated in Italian reads as the code it is", () => {
  for (const [said, code] of [
    ["Il codice è quattro sette zero due", "4702"],
    ["bi come Bologna, erre come Roma, sette, zero, tre", "BR703"],
    ["quarantasette zero due", "4702"],
  ] as const)
    expect(writtenCodes(readableSigns(said, "it-IT")).join(" ")).toContain(code);
});

const read = (said: string) => writtenCodes(readableSigns(said, "it-IT"));

test("a little word beside a code is no letter of it, and a letter with its city is", () => {
  expect(read("Quello giusto è quattro sette zero due. E se arriva dopo?")).toEqual(["4702"]);
  expect(read("Il 4702 o il 4720, a scelta")).toEqual(["4702", "4720"]);
  expect(read("E come Empoli, a come Ancona, 4702")).toEqual(["EA4702"]);
  expect(read("il pezzo a4702")).toContain("A4702");
  expect(read("il codice è4702")).toEqual(["4702"]);
  // Nobody can tell a letter from a word here, so both readings go to the reviewer.
  expect(read("E quattro sette zero due")).toEqual(["E4702", "4702"]);
});

test("only a call in Italian is read as Italian", () => {
  for (const language of ["en", "es-ES", undefined])
    expect(readableSigns("due at six, sei", language)).toBe("due at six, sei");
});
