import { expect, test } from "bun:test";
import { reminderInput } from "./reminder-input.ts";

const request = {
  title: "Synthetic dentist call",
  dueAt: "2030-01-03T09:30:00-05:00",
  timezone: "America/New_York",
};

test("only an exact instant, a named zone and visible title text are accepted", () => {
  const parse = (patch: Partial<typeof request>) =>
    reminderInput.safeParse({ ...request, ...patch }).success;
  expect(parse({})).toBe(true);
  expect(parse({ dueAt: "2030-01-03T14:30:00Z" })).toBe(true);
  expect(parse({ dueAt: "2030-01-03T14:30:05.250Z" })).toBe(true);
  expect(parse({ dueAt: "9999-12-31T23:59:59.999Z" })).toBe(true);
  for (const dueAt of [
    "2030-02-31T10:00:00Z",
    "2030-01-03T14:30:00",
    "2030-01-03T14:30Z",
    "2030-01-03T14:30:00.1234Z",
    "2030-01-03T14:30:00+0530",
    "2030-01-03t14:30:00z",
    "tomorrow at nine",
    "9999-12-31T23:59:59-12:00",
  ])
    expect([dueAt, parse({ dueAt })]).toEqual([dueAt, false]);

  expect(parse({ timezone: "UTC" })).toBe(true);
  expect(parse({ timezone: "Europe/Madrid" })).toBe(true);
  for (const timezone of ["america/new_york", "+05:00", "EST", "Mars/Base", ""])
    expect([timezone, parse({ timezone })]).toEqual([timezone, false]);

  expect(parse({ title: "Call 👨‍👩‍👧 back" })).toBe(true);
  expect(parse({ title: "\u{1F600}".repeat(250) })).toBe(true);
  expect(parse({ title: "Check on \u{1F469}‍⚕️" })).toBe(true);
  expect(parse({ title: "Gate  B  then  C" })).toBe(true);
  for (const title of [
    "",
    " padded",
    "padded ",
    "two\nlines",
    "hidden​space",
    "reversed‮text",
    "isolate⁦text",
    "lone\uD800half",
    "x".repeat(501),
    "\u{1F600}".repeat(251),
    "private\uE000use",
    "unassigned\u0378code",
    "hangul\u3164filler",
    "grapheme\u034Fjoiner",
    "\u200D",
    "\uFE0F",
    "\u200D\uFE0F\u200C",
    " \u200D ",
  ])
    expect([title, parse({ title })]).toEqual([title, false]);
  expect(reminderInput.safeParse({ ...request, cron: "0 9 * * *" }).success).toBe(false);
});
