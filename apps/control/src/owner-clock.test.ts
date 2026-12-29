import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { localClock, OwnerClock } from "./owner-clock.ts";

afterEach(() => {
  setSystemTime();
});

const at = (iso: string, timeZone: string) => localClock(Date.parse(iso), { timeZone });

describe("local clock", () => {
  test("a winter moment just after midnight keeps the owner's date, zone and offset", () => {
    expect(at("2026-12-23T23:46:00Z", "Europe/Madrid")).toEqual({
      formatted: "Thursday, December 24, 2026, 12:46 at night",
      zone: "Europe/Madrid",
      offset: "UTC+01:00",
      previous: { at: "2026-10-25T01:00Z", offset: "UTC+02:00" },
      next: { at: "2027-03-28T01:00Z", offset: "UTC+02:00" },
    });
  });

  test("the offset changes at the exact moment the clocks do", () => {
    expect(at("2026-10-25T00:59:00Z", "Europe/Madrid")).toMatchObject({
      offset: "UTC+02:00",
      next: { at: "2026-10-25T01:00Z", offset: "UTC+01:00" },
    });
    expect(at("2026-10-25T01:00:00Z", "Europe/Madrid")).toMatchObject({
      offset: "UTC+01:00",
      previous: { at: "2026-10-25T01:00Z", offset: "UTC+02:00" },
    });
  });

  test("zones west of UTC, with partial hours, in the south and without clock changes", () => {
    expect(at("2026-12-24T03:00:00Z", "America/New_York")).toMatchObject({
      formatted: "Wednesday, December 23, 2026, 10 at night",
      offset: "UTC-05:00",
      previous: { at: "2026-11-01T06:00Z", offset: "UTC-04:00" },
    });
    expect(at("2026-12-24T03:00:00Z", "Australia/Lord_Howe")).toMatchObject({
      offset: "UTC+11:00",
      next: { at: "2027-04-03T15:00Z", offset: "UTC+10:30" },
    });
    expect(at("2026-12-24T03:00:00Z", "Asia/Kolkata")).toEqual({
      formatted: "Thursday, December 24, 2026, 8:30 in the morning",
      zone: "Asia/Kolkata",
      offset: "UTC+05:30",
    });
    expect(at("2026-12-24T03:00:00Z", "UTC").offset).toBe("UTC+00:00");
  });
});

test("the owner's clock follows the device they last used", () => {
  setSystemTime(new Date("2026-12-23T23:46:00Z"));
  const clock = new OwnerClock();
  clock.seenIn("Europe/Madrid");
  expect(clock.describe()).toBe(
    " Local date and time when this context was prepared: Thursday, December 24, 2026, 12:46 at night. Time zone: Europe/Madrid (UTC+01:00). Before 2026-10-25T01:00Z the offset there was UTC+02:00. From 2027-03-28T01:00Z it is UTC+02:00. Mail and tools often give times in UTC.",
  );

  // There the day has begun already.
  expect(clock.today()).toBe("Thursday, December 24, 2026");
  clock.seenIn("America/New_York");
  expect(clock.today()).toBe("Wednesday, December 23, 2026");
  // On a call that is somewhere else, and at a time that has passed.
  expect(clock.today(undefined, "Europe/Madrid")).toBe("Thursday, December 24, 2026");
  expect(clock.today(Date.now() - 60 * 60_000, "Europe/Madrid")).toBe(
    "Wednesday, December 23, 2026",
  );

  clock.seenIn("Asia/Tokyo");
  clock.seenIn(undefined);
  expect(clock.describe()).toContain("8:46 in the morning. Time zone: Asia/Tokyo (UTC+09:00).");
  expect(clock.describe(undefined, "es-ES")).toContain("Zona horaria: Asia/Tokyo (UTC+09:00).");
});
