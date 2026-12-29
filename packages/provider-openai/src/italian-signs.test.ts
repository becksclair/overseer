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

test("only a call in Italian is read as Italian", () => {
  for (const language of ["en", "es-ES", undefined])
    expect(readableSigns("due at six, sei", language)).toBe("due at six, sei");
});
