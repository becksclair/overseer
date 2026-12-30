import { expect, test } from "bun:test";
import { untranslated } from "@overseer/test-support/untranslated";
import { CONTROL_PROMPTS_BY_LOCALE } from "./index.ts";

test("a text stays in English only by choice", () => {
  expect(untranslated(CONTROL_PROMPTS_BY_LOCALE)).toEqual({
    // A name, and the same one in every language.
    "es-ES": ["surfaceIpad"],
    // The operator alone reads the other two.
    "it-IT": ["surfaceIpad", "visitHours", "hoursOnTheLine"],
  });
});
