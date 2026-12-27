import { expect, test } from "bun:test";
import type { AmbientSource } from "./ambient-context.ts";
import { callCalendarContext } from "./call-calendars.ts";

const told = (complete: AmbientSource[], { hasStopped = false, isTyped = false } = {}) =>
  callCalendarContext(
    {
      knowledge: () => ({ complete, partial: [] }),
      withdrawn: (source) => hasStopped && source === "deviceCalendar",
    },
    isTyped ? undefined : "for-voice",
  );

test("the operator hears of every calendar that the voice holds, and how far it reaches", () => {
  const both = told(["now", "calendar", "deviceCalendar"])!;
  expect(both).toContain("from two days before to three days after, and the one Google");
  expect(both).toContain("as it was last read, for the 36 hours after. It was told when that was.");
  expect(told(["calendar"])).not.toContain("this device");
  expect(both).toContain(
    "Word it as what the owner asked, such as whether 10:15 on Sunday works for the roofer: if the call ends before it is answered, the owner reads it in the chat.",
  );
  expect(told([])).toBeUndefined();
  expect(callCalendarContext(undefined, "for-voice")).toBeUndefined();
  // A typed request is not answered by the voice.
  expect(told(["calendar"], { isTyped: true })).toBeUndefined();
});

test("a calendar that is no longer shared leaves only the other one to answer from", () => {
  const other = told(["calendar"], { hasStopped: true })!;
  expect(other).toStartWith("This device has stopped sharing its calendar");
  expect(other).toContain("already has the one Google calendar that the owner selected");
  // The first thread of the chat leaves out only the paragraph that names the tag.
  expect(other.split("\n\n").map((paragraph) => paragraph.includes("for-voice"))).toEqual([
    false,
    true,
  ]);
  const none = told([], { hasStopped: true })!;
  expect(none).toContain("say right away that the plans cannot be checked now");
  expect(none).not.toContain("for-voice");
});
