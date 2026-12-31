import { expect, test } from "bun:test";
import { localWeatherBrief, callWeatherData, fetchLocalWeather } from "./local-weather.ts";

test("requests only a coarse weather area and returns timestamped conditions without coordinates", async () => {
  const time = Math.floor(Date.now() / 1000);
  const current = { temperature_2m: 17, apparent_temperature: 16, weather_code: 61, time };
  const response = (data: typeof current) =>
    Response.json({
      current: data,
      current_units: { temperature_2m: "°C", apparent_temperature: "°C" },
    });
  const fetcher = async (url: URL) => {
    expect(url.searchParams.get("latitude")).toBe("12.3");
    expect(url.searchParams.get("longitude")).toBe("-4.6");
    return response(current);
  };
  const center = { latitude: 12.30123, longitude: -4.60045 };
  const sample = await fetchLocalWeather(center, fetcher);
  expect(localWeatherBrief("Roma", sample!, Date.now(), "it-IT", "Europe/Rome").brief).toContain(
    "percepiti 16 °C), pioggia debole",
  );
  expect(
    localWeatherBrief("Madrid", sample!, Date.now(), "es-ES", "Europe/Madrid").brief,
  ).toContain("sensación térmica de 16 °C), lluvia débil");
  expect(sample).toEqual({
    observedAt: time * 1000,
    readings: { temperatureC: 17, apparentTemperatureC: 16, wmoCode: 61 },
    brief: `Open-Meteo current conditions at ${new Date(time * 1000).toISOString()}: 17 °C (feels like 16 °C), light rain.`,
  });
  expect(
    await fetchLocalWeather(center, async () => response({ ...current, time: time - 7200 })),
  ).toBeUndefined();
});

test("call weather projects only current numeric observations with strict age limits", () => {
  const now = Date.UTC(2026, 0, 1);
  const readings = { temperatureC: 17, apparentTemperatureC: 16, wmoCode: 61, locality: "omitted" };
  const sample = {
    readings,
    fetchedAt: now - 1_799_999,
    observedAt: now - 3_599_999,
    brief: "rewrite",
  };
  expect(callWeatherData(sample, now)).toEqual({
    observedAt: new Date(sample.observedAt).toISOString(),
    temperatureC: 17,
    apparentTemperatureC: 16,
    wmoCode: 61,
  });
  expect(
    callWeatherData({ ...sample, readings: { ...readings, wmoCode: 900 } }, now),
  ).not.toHaveProperty("wmoCode");
  for (const change of [
    { fetchedAt: now - 1_800_000 },
    { observedAt: now - 3_600_000 },
    { fetchedAt: now + 1 },
    { observedAt: now + 1 },
    { fetchedAt: NaN },
    { observedAt: Infinity },
    { readings: undefined },
    { readings: { ...readings, temperatureC: NaN } },
    { readings: { ...readings, apparentTemperatureC: 500 } },
  ])
    expect(callWeatherData({ ...sample, ...change }, now)).toEqual({ status: "unavailable" });
});
