import { describe, expect, setSystemTime, test } from "bun:test";
import type { AmbientSource } from "./ambient-context.ts";
import { callCalendarContext, callCalendarRead, callCalendarTool } from "./call-calendars.ts";
import type { DeviceCalendar } from "./device-calendar.ts";
import { wallClock } from "./reminders.ts";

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

const on = (date: string) => ({
  title: `On ${date}`,
  allDay: true,
  start: date,
  endExclusive: new Date(Date.parse(date) + 86_400_000).toISOString().slice(0, 10),
});
const isRoofer = (version: string) => version.endsWith("roofer");

describe("what the chat reads of the calendar that a call has", () => {
  const sentAtMs = Date.now();
  const today = new Date(sentAtMs).toISOString().slice(0, 10);
  const plan = (title: string) =>
    ({
      title,
      allDay: false,
      start: `${today}T10:00:00Z`,
      endExclusive: `${today}T11:00:00Z`,
    }) as const;
  const read = (
    snapshot: DeviceCalendar,
    {
      isReplaced,
      isAuthorized = true,
      args = {},
    }: { isReplaced?: (version: string) => boolean; isAuthorized?: boolean; args?: object } = {},
  ) =>
    callCalendarRead(() => ({ snapshot, sentAtMs, timeZone: "UTC" }), isReplaced)
      .bind(() => isAuthorized)
      .invoke(callCalendarTool.name, args, { toolCallId: "read" });

  test("names each event, and one that another calendar has changed since", async () => {
    const events = [plan("Pottery class"), plan("Roofer")];
    expect(await read({ events }, { isReplaced: isRoofer })).toEqual({
      kind: "untrusted",
      source: "call-calendar",
      data: {
        sentAt: wallClock(sentAtMs, "UTC"),
        timeZone: "UTC",
        covers: "From two days before sentAt to three days after. A later change can be missing.",
        events: [
          expect.stringMatching(/ · Pottery class$/u),
          expect.stringMatching(/ · Roofer \(since moved or cancelled in another calendar/u),
        ],
      },
    });
  });

  test("says that there are none, and never takes too many for none", async () => {
    expect(await read({ events: [] })).toMatchObject({ kind: "untrusted", data: { events: [] } });
    expect(await read({ events: [], overflow: true })).toMatchObject({
      kind: "unavailable",
      reason: expect.stringContaining("unknown, not empty"),
    });
  });

  test("covers the days that it says, also once a new day has begun for the owner", async () => {
    const timeZone = "Pacific/Auckland";
    // 23:50 on 9 June where the owner is, and still the morning of that day in UTC.
    const lateMs = Date.parse("2026-06-09T11:50:00Z");
    const days = ["06-06", "06-07", "06-09", "06-10", "06-12", "06-13"].map((day) => `2026-${day}`);
    const { invoke } = callCalendarRead(() => ({
      snapshot: { events: days.map(on) },
      sentAtMs: lateMs,
      timeZone,
    })).bind(() => true);
    try {
      for (const nowMs of [lateMs, lateMs + 20 * 60_000]) {
        setSystemTime(nowMs);
        const result = await invoke(callCalendarTool.name, {}, { toolCallId: "read" });
        const { sentAt, events } = (result as { data: { sentAt: string; events: string[] } }).data;
        expect(sentAt).toStartWith("2026-06-09");
        // Two days before that to three days after it, and nothing beyond.
        expect(events.map((event) => event.slice(-10)).toSorted()).toEqual(days.slice(1, 5));
      }
    } finally {
      setSystemTime();
    }
  });

  test("is nothing without the right to it", async () => {
    const events = [plan("Pottery class")];
    expect(await read({ events }, { isAuthorized: false })).toMatchObject({ kind: "denied" });
    expect(await read({ events }, { args: { day: today } })).toMatchObject({ kind: "denied" });
  });
});
