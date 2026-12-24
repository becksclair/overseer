import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAppearance, readAppearance, writeAppearance } from "./appearance-preference.ts";

const directory = mkdtempSync(join(tmpdir(), "overseer-appearance-"));
afterEach(() => rmSync(directory, { recursive: true, force: true }));

test("desktop starts dark and remembers the chosen appearance", () => {
  expect(readAppearance(directory)).toBe("dark");
  writeAppearance(directory, "light");
  expect(readAppearance(directory)).toBe("light");
  writeAppearance(directory, "dark");
  expect(readAppearance(directory)).toBe("dark");

  writeFileSync(join(directory, "desktop-appearance.json"), "not json");
  expect(readAppearance(directory)).toBe("dark");
});

test("only the two appearances cross the desktop bridge", () => {
  expect(
    ["light", "dark", "system", "", undefined, { appearance: "dark" }].map(isAppearance),
  ).toEqual([true, true, false, false, false, false]);
});
