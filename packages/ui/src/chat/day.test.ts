import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { followDay } from "./day.ts";
import { calendarDayIndex } from "./model.ts";

const evening = new Date(2026, 10, 28, 23, 59);
const today = calendarDayIndex(evening);
const known = globalThis.document;
const page = new EventTarget();

beforeEach(() => {
  jest.useFakeTimers({ now: evening.getTime() });
  globalThis.document = page as Document;
});
afterEach(() => {
  jest.useRealTimers();
  globalThis.document = known;
});

test("a day begins at midnight while the app is open", () => {
  const days: number[] = [];
  const stop = followDay((day) => days.push(day));
  jest.advanceTimersByTime(59_000);
  expect(days).toEqual([today]);
  jest.advanceTimersByTime(2_000);
  expect(days).toEqual([today, today + 1]);

  stop();
  jest.advanceTimersByTime(48 * 60 * 60_000);
  expect(days).toHaveLength(2);
});

test("a device that slept over midnight knows the day when it is looked at again", () => {
  const days: number[] = [];
  const stop = followDay((day) => days.push(day));
  jest.setSystemTime(new Date(2026, 10, 30, 7));
  page.dispatchEvent(new Event("visibilitychange"));
  expect(days).toEqual([today, today + 2]);
  stop();
});
