import type { VoiceLocale } from "@overseer/protocol";
import { clockIn } from "./owner-clock.ts";
import { isCoordinates, type Coordinates } from "./phone-places.ts";

// WMO weather interpretation codes returned by Open-Meteo.
const conditions: Record<number, Record<VoiceLocale, string>> = {
  0: { en: "clear", "es-ES": "despejado", "it-IT": "sereno" },
  1: { en: "mostly clear", "es-ES": "casi despejado", "it-IT": "quasi sereno" },
  2: { en: "partly cloudy", "es-ES": "intervalos nubosos", "it-IT": "parzialmente nuvoloso" },
  3: { en: "overcast", "es-ES": "cubierto", "it-IT": "coperto" },
  45: { en: "fog", "es-ES": "niebla", "it-IT": "nebbia" },
  48: { en: "rime fog", "es-ES": "niebla con escarcha", "it-IT": "nebbia con galaverna" },
  51: { en: "light drizzle", "es-ES": "llovizna débil", "it-IT": "pioviggine leggera" },
  53: { en: "drizzle", "es-ES": "llovizna", "it-IT": "pioviggine" },
  55: { en: "heavy drizzle", "es-ES": "llovizna intensa", "it-IT": "pioviggine intensa" },
  56: {
    en: "light freezing drizzle",
    "es-ES": "llovizna engelante débil",
    "it-IT": "pioviggine gelata leggera",
  },
  57: {
    en: "heavy freezing drizzle",
    "es-ES": "llovizna engelante intensa",
    "it-IT": "pioviggine gelata intensa",
  },
  61: { en: "light rain", "es-ES": "lluvia débil", "it-IT": "pioggia debole" },
  63: { en: "rain", "es-ES": "lluvia", "it-IT": "pioggia" },
  65: { en: "heavy rain", "es-ES": "lluvia intensa", "it-IT": "pioggia intensa" },
  66: {
    en: "light freezing rain",
    "es-ES": "lluvia engelante débil",
    "it-IT": "pioggia gelata debole",
  },
  67: {
    en: "heavy freezing rain",
    "es-ES": "lluvia engelante intensa",
    "it-IT": "pioggia gelata intensa",
  },
  71: { en: "light snow", "es-ES": "nevada débil", "it-IT": "neve debole" },
  73: { en: "snow", "es-ES": "nieve", "it-IT": "neve" },
  75: { en: "heavy snow", "es-ES": "nevada intensa", "it-IT": "neve intensa" },
  77: { en: "snow grains", "es-ES": "nieve granulada", "it-IT": "neve granulosa" },
  80: { en: "light rain showers", "es-ES": "chubascos débiles", "it-IT": "rovesci deboli" },
  81: { en: "rain showers", "es-ES": "chubascos", "it-IT": "rovesci" },
  82: { en: "heavy rain showers", "es-ES": "chubascos fuertes", "it-IT": "rovesci intensi" },
  85: {
    en: "light snow showers",
    "es-ES": "chubascos débiles de nieve",
    "it-IT": "rovesci deboli di neve",
  },
  86: {
    en: "heavy snow showers",
    "es-ES": "chubascos fuertes de nieve",
    "it-IT": "rovesci intensi di neve",
  },
  95: { en: "thunderstorms", "es-ES": "tormentas", "it-IT": "temporali" },
  96: {
    en: "thunderstorms with light hail",
    "es-ES": "tormentas con granizo pequeño",
    "it-IT": "temporali con grandine piccola",
  },
  99: {
    en: "thunderstorms with heavy hail",
    "es-ES": "tormentas con granizo grande",
    "it-IT": "temporali con grandine grossa",
  },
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
    const condition = conditions[current.weather_code]?.en;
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

export function localWeatherBrief(
  locality: string,
  measured: WeatherObservation,
  fetchedAt: number,
  locale: VoiceLocale = "en",
  zone?: string,
  summary?: string,
) {
  const { observedAt, readings } = measured;
  const clock = clockIn(zone, false, locale);
  const checked =
    locale === "en"
      ? new Date(fetchedAt).toISOString()
      : clock.full(new Date(fetchedAt).toISOString());
  const prefix = {
    en: `Weather for ${locality} (checked ${checked}): `,
    "es-ES": `Tiempo en ${locality} (consultado el ${checked}): `,
    "it-IT": `Meteo a ${locality} (controllato il ${checked}): `,
  }[locale];
  let observation = measured.brief;
  if (readings && locale !== "en") {
    const condition = conditions[readings.wmoCode]?.[locale];
    const at = clock.full(new Date(observedAt).toISOString());
    const temperature = readings.temperatureC.toLocaleString(locale);
    const apparent = readings.apparentTemperatureC.toLocaleString(locale);
    observation =
      (locale === "es-ES"
        ? `Open-Meteo, ${at}: ${temperature} °C (sensación térmica de ${apparent} °C)`
        : `Open-Meteo, ${at}: ${temperature} °C (percepiti ${apparent} °C)`) +
      (condition ? ", " + condition : "") +
      ".";
  }
  return { fetchedAt, observedAt, observation, brief: prefix + (summary ?? observation) };
}
