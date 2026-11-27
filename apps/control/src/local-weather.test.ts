import { expect, test } from "bun:test";
import { fetchLocalWeather } from "./local-weather.ts";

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
  expect(await fetchLocalWeather(center, fetcher)).toEqual({
    observedAt: time * 1000,
    brief: `Open-Meteo current conditions at ${new Date(time * 1000).toISOString()}: 17 °C (feels like 16 °C), light rain.`,
  });
  expect(
    await fetchLocalWeather(center, async () => response({ ...current, time: time - 7200 })),
  ).toBeUndefined();
});
