import { expect, test } from "bun:test";
import { callClock } from "./call-clock.ts";

test("the call's clock gives the day, the time and the offset in force where the line is", () => {
  expect(callClock("2026-12-24T23:30:00Z", "Europe/Madrid")).toBe(
    "Friday, 25 December 2026 at 00:30, Europe/Madrid (UTC+01:00)",
  );
  expect(callClock("2026-07-01T10:00:00Z", "Europe/Madrid")).toEndWith("Europe/Madrid (UTC+02:00)");
  // Nobody chose this computer's zone, so the place it is in stays out.
  expect(callClock("2026-07-01T10:00:00Z")).toMatch(/2026 at \d\d:\d\d, UTC[+-]\d\d:\d\d$/u);
  expect(callClock("2026-07-01T10:00:00Z", "UTC")).toEndWith("10:00, UTC (UTC+00:00)");
  expect(callClock("2026-12-24T23:30:00Z", "Europe/Madrid", "es-ES")).toBe(
    "viernes, 25 de diciembre de 2026, 0:30, Europe/Madrid (UTC+01:00)",
  );
});
