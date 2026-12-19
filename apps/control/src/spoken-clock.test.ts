import { describe, expect, test } from "bun:test";
import { formatNaturalSpokenTime, formatSpokenLocalDateTime } from "./spoken-clock.ts";

describe("natural spoken clock formatting", () => {
  test("formats English times across every period of the day without AM/PM or 24-hour notation", () => {
    expect(formatNaturalSpokenTime(0, 0, "en")).toBe("midnight");
    expect(formatNaturalSpokenTime(0, 15, "en")).toBe("12:15 at night");
    expect(formatNaturalSpokenTime(1, 0, "en")).toBe("1 in the morning");
    expect(formatNaturalSpokenTime(9, 45, "en")).toBe("9:45 in the morning");
    expect(formatNaturalSpokenTime(12, 0, "en")).toBe("noon");
    expect(formatNaturalSpokenTime(12, 30, "en")).toBe("12:30 in the afternoon");
    expect(formatNaturalSpokenTime(14, 29, "en")).toBe("2:29 in the afternoon");
    expect(formatNaturalSpokenTime(17, 0, "en")).toBe("5 in the afternoon");
    expect(formatNaturalSpokenTime(19, 0, "en")).toBe("7 in the evening");
    expect(formatNaturalSpokenTime(20, 45, "en")).toBe("8:45 in the evening");
    expect(formatNaturalSpokenTime(21, 0, "en")).toBe("9 at night");
    expect(formatNaturalSpokenTime(23, 5, "en")).toBe("11:05 at night");
  });

  test("formats Peninsular Spanish times with singular la 1, natural periods, and no 24-hour clock", () => {
    expect(formatNaturalSpokenTime(0, 0, "es-ES")).toBe("medianoche");
    expect(formatNaturalSpokenTime(0, 15, "es-ES")).toBe("las 12:15 de la noche");
    expect(formatNaturalSpokenTime(1, 0, "es-ES")).toBe("la 1 de la madrugada");
    expect(formatNaturalSpokenTime(3, 30, "es-ES")).toBe("las 3:30 de la madrugada");
    expect(formatNaturalSpokenTime(9, 45, "es-ES")).toBe("las 9:45 de la mañana");
    expect(formatNaturalSpokenTime(12, 0, "es-ES")).toBe("las 12 del mediodía");
    expect(formatNaturalSpokenTime(12, 20, "es-ES")).toBe("las 12:20 del mediodía");
    expect(formatNaturalSpokenTime(13, 0, "es-ES")).toBe("la 1 de la tarde");
    expect(formatNaturalSpokenTime(14, 29, "es-ES")).toBe("las 2:29 de la tarde");
    expect(formatNaturalSpokenTime(19, 0, "es-ES")).toBe("las 7 de la tarde");
    expect(formatNaturalSpokenTime(20, 15, "es-ES")).toBe("las 8:15 de la tarde");
    expect(formatNaturalSpokenTime(21, 0, "es-ES")).toBe("las 9 de la noche");
    expect(formatNaturalSpokenTime(23, 5, "es-ES")).toBe("las 11:05 de la noche");
  });

  test("formats date first followed by natural spoken time without city or timezone boilerplate", () => {
    const instant = Date.parse("2026-12-19T13:29:00.000Z");

    const enShort = formatSpokenLocalDateTime(instant, {
      timeZone: "Europe/Madrid",
      locale: "en",
    });
    expect(enShort.formatted).toBe("Saturday, December 19, 2:29 in the afternoon");
    expect(enShort.formatted).not.toMatch(/Madrid|Europe|PM|AM|14:29/i);

    const enFull = formatSpokenLocalDateTime(instant, {
      timeZone: "Europe/Madrid",
      locale: "en",
      includeYear: true,
    });
    expect(enFull.formatted).toBe("Saturday, December 19, 2026, 2:29 in the afternoon");

    const esShort = formatSpokenLocalDateTime(instant, {
      timeZone: "Europe/Madrid",
      locale: "es-ES",
    });
    expect(esShort.formatted).toBe("sábado, 19 de diciembre, las 2:29 de la tarde");
    expect(esShort.formatted).not.toMatch(/Madrid|Europe|peninsular|14:29/i);

    const esFull = formatSpokenLocalDateTime(instant, {
      timeZone: "Europe/Madrid",
      locale: "es-ES",
      includeYear: true,
    });
    expect(esFull.formatted).toBe("sábado, 19 de diciembre de 2026, las 2:29 de la tarde");

    const evening = Date.parse("2026-12-19T18:00:00.000Z");
    expect(
      formatSpokenLocalDateTime(evening, { timeZone: "Europe/Madrid", locale: "en" }).formatted,
    ).toBe("Saturday, December 19, 7 in the evening");
    expect(
      formatSpokenLocalDateTime(evening, { timeZone: "Europe/Madrid", locale: "es-ES" }).formatted,
    ).toBe("sábado, 19 de diciembre, las 7 de la tarde");
  });

  test("falls back gracefully when an invalid timezone is supplied", () => {
    const instant = Date.parse("2026-12-19T13:29:00.000Z");
    const result = formatSpokenLocalDateTime(instant, {
      timeZone: "Not/A_Real_Zone",
      locale: "en",
    });
    expect(result.formatted.length).toBeGreaterThan(0);
    expect(result.formatted).not.toContain("Not/A_Real_Zone");
  });
});
