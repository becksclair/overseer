import { isCoordinates, type Coordinates } from "./phone-places.ts";

// WMO weather interpretation codes returned by Open-Meteo.
const conditions: Record<number, string> = {
  0: "clear",
  1: "mostly clear",
  2: "partly cloudy",
  3: "overcast",
  45: "fog",
  48: "rime fog",
  51: "light drizzle",
  53: "drizzle",
  55: "heavy drizzle",
  56: "light freezing drizzle",
  57: "heavy freezing drizzle",
  61: "light rain",
  63: "rain",
  65: "heavy rain",
  66: "light freezing rain",
  67: "heavy freezing rain",
  71: "light snow",
  73: "snow",
  75: "heavy snow",
  77: "snow grains",
  80: "light rain showers",
  81: "rain showers",
  82: "heavy rain showers",
  85: "light snow showers",
  86: "heavy snow showers",
  95: "thunderstorms",
  96: "thunderstorms with light hail",
  99: "thunderstorms with heavy hail",
};

export const WEATHER_TTL_MS = 30 * 60_000;
const MAX_OBSERVATION_AGE_MS = 60 * 60_000;
export type WeatherObservation = {
  brief: string;
  observedAt: number;
  readings?: { temperatureC: number; apparentTemperatureC: number; wmoCode: number };
};
export type CallWeatherSample = Omit<WeatherObservation, "brief"> & { fetchedAt: number };

/** Project the measurement explicitly. Never expose a device or operator's description. */
export function callWeatherData(sample?: CallWeatherSample, now = Date.now()) {
  const unavailable = { status: "unavailable" } as const;
  if (!sample?.readings) return unavailable;
  const { fetchedAt, observedAt, readings } = sample;
  const { temperatureC, apparentTemperatureC, wmoCode } = readings;
  if (
    !Number.isSafeInteger(fetchedAt) ||
    fetchedAt > now ||
    now - fetchedAt >= WEATHER_TTL_MS ||
    !Number.isSafeInteger(observedAt) ||
    observedAt > now ||
    now - observedAt >= MAX_OBSERVATION_AGE_MS ||
    ![temperatureC, apparentTemperatureC].every((c) => Number.isFinite(c) && c >= -120 && c <= 100)
  )
    return unavailable;
  return {
    observedAt: new Date(observedAt).toISOString(),
    temperatureC,
    apparentTemperatureC,
    ...(Number.isInteger(wmoCode) && conditions[wmoCode] ? { wmoCode } : {}),
  };
}

export function isCurrentObservation(observedAt: number, now = Date.now()) {
  return Math.abs(now - observedAt) <= MAX_OBSERVATION_AGE_MS;
}

/** Current model estimate for a coarse area. The summary contains no coordinates. */
export async function fetchLocalWeather(
  center: Coordinates,
  fetcher: (url: URL, options: RequestInit) => Promise<Response> = fetch,
): Promise<WeatherObservation | undefined> {
  if (!isCoordinates(center)) return;
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.search = new URLSearchParams({
    latitude: center.latitude.toFixed(1),
    longitude: center.longitude.toFixed(1),
    current: "temperature_2m,apparent_temperature,weather_code",
    timeformat: "unixtime",
  }).toString();
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(8_000), redirect: "error" });
    if (!response.ok) return;
    const { current, current_units: units } = await response.json();
    if (
      !current ||
      units?.temperature_2m !== "°C" ||
      units?.apparent_temperature !== "°C" ||
      !Number.isFinite(current.temperature_2m) ||
      !Number.isFinite(current.apparent_temperature) ||
      !Number.isInteger(current.time) ||
      !Number.isInteger(current.weather_code)
    )
      return;
    const time = current.time * 1_000;
    if (!isCurrentObservation(time)) return;
    const condition = conditions[current.weather_code];
    return {
      observedAt: time,
      readings: {
        temperatureC: current.temperature_2m,
        apparentTemperatureC: current.apparent_temperature,
        wmoCode: current.weather_code,
      },
      brief: `Open-Meteo current conditions at ${new Date(time).toISOString()}: ${current.temperature_2m} °C (feels like ${current.apparent_temperature} °C)${condition ? ", " + condition : ""}.`,
    };
  } catch {
    // Weather enrichment is best effort. Network errors can include the request coordinates.
    return;
  }
}
