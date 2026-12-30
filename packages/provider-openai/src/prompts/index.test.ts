import { expect, test } from "bun:test";
import { untranslated } from "@overseer/test-support/untranslated";
import { OPENAI_LIVE_PROMPTS } from "./index.ts";

/** One sound, and the marks around what she reads. They are the same in every language. */
const NOT_IN_WORDS = ["addBackgroundFooter", "addMemoryFooter", "desktopRetired", "watchFooter"];

test("no language leaves her a note in English", () => {
  const kept = Object.entries(untranslated(OPENAI_LIVE_PROMPTS));
  expect(kept.length).toBeGreaterThan(1);
  for (const [locale, keys] of kept)
    expect({ locale, keys: keys.toSorted() }).toEqual({ locale, keys: NOT_IN_WORDS });
});
