import { expect, test } from "bun:test";
import type { AmbientSource } from "./ambient-context.ts";
import { callCalendarContext } from "./call-calendars.ts";

const told = (complete: AmbientSource[], hasStopped = false) =>
  callCalendarContext(
    {
      knowledge: () => ({ complete, partial: [] }),
      withdrawn: (source) => hasStopped && source === "deviceCalendar",
    },
    "for-voice",
  );

test("the operator hears of every calendar that the voice holds, and how far it reaches", () => {
  const both = told(["now", "calendar", "deviceCalendar"])!;
  expect(both).toContain("from two days ago to three days ahead, and what the owner's Google");
  expect(both).toContain("in the next 36 hours");
  expect(told(["calendar"])).not.toContain("this device");
  expect(told([])).toBeUndefined();
  expect(callCalendarContext(undefined, "for-voice")).toBeUndefined();
});

test("a calendar that is no longer shared leaves only the other one to answer from", () => {
  const other = told(["calendar"], true)!;
  expect(other).toStartWith("This device has stopped sharing its calendar");
  expect(other).toContain("already has what the owner's Google calendar has");
  const none = told([], true)!;
  expect(none).toContain("say right away that the plans cannot be checked now");
  expect(none).not.toContain("for-voice");
});
