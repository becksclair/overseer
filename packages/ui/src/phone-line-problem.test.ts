import { expect, test } from "bun:test";
import {
  DEFAULT_PHONE_LINE_SETTINGS,
  phoneLinePassphraseInputSchema,
  phoneLineSettingsUpdateSchema,
} from "@overseer/protocol";
import { phoneLineDraftProblem, readPhoneLineSettings } from "./phone-line-problem.ts";

const problem = (change: Record<string, unknown>) =>
  phoneLineDraftProblem(
    phoneLineSettingsUpdateSchema.safeParse({
      ...DEFAULT_PHONE_LINE_SETTINGS,
      expectedRevision: 1,
      ...change,
    }).error,
  );

test("names each field that needs attention", () => {
  expect(problem({ kateSurname: " " })).toBe("Enter Kate's surname, up to 64 characters.");
  expect(problem({ paCalendarName: "", answerRingDelay: 99 })).toBe(
    "Enter a calendar name, up to 120 characters. Choose a ring delay from 0 to 10.",
  );
  expect(problem({ martaSurname: "a\u0007b" })).toBe(
    "Surname must not contain control characters.",
  );
});

test("explains a passphrase once, whichever limit it breaks", () => {
  const sentence = "Use at least 4 letters or numbers in the passphrase, up to 128 characters.";
  for (const bad of ["ab", "!!!!", "a".repeat(129)]) {
    expect(phoneLineDraftProblem(phoneLinePassphraseInputSchema.safeParse(bad).error)).toBe(
      sentence,
    );
    expect(problem({ ownerPassphrase: bad })).toContain("letters or numbers");
  }
});

test("never shows a schema dump", () => {
  for (const change of [{ inboundPersonaId: 4 }, { surprise: true }, { expectedRevision: "x" }]) {
    expect(problem(change)).toBe("Check the phone line settings and try again.");
  }
  expect(phoneLineDraftProblem(new Error("Offline"))).toBe("Offline");
  expect(() => readPhoneLineSettings({ revision: "new" })).toThrow(
    "The service sent phone line settings this version cannot read.",
  );
});

test("reads valid settings", () => {
  const settings = { ...DEFAULT_PHONE_LINE_SETTINGS, revision: 3, hasOwnerPassphrase: true };
  expect(readPhoneLineSettings(settings)).toMatchObject({ revision: 3, hasOwnerPassphrase: true });
});
