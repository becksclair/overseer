import { callWeatherData, fetchLocalWeather } from "./local-weather.ts";
import type { PhoneReadings } from "./phone-readings.ts";
import { resolveArea } from "./voice-places.ts";

export type WeatherSources = {
  phoneReadings?: PhoneReadings;
  resolveArea?: typeof resolveArea;
  fetchLocalWeather?: typeof fetchLocalWeather;
};

/**
 * The weather at a place that is named, or where the owner's phone is. Nothing once the work that
 * asks is over.
 */
export async function currentWeather(
  sources: WeatherSources,
  { area, mayLocate, signal }: { area?: string; mayLocate: boolean; signal?: AbortSignal },
  isCurrent: () => boolean,
) {
  const isOver = () => !isCurrent() || signal?.aborted;
  const point = area
    ? await (sources.resolveArea ?? resolveArea)(area, signal).catch(() => undefined)
    : mayLocate
      ? await sources.phoneReadings?.currentLocation()
      : undefined;
  if (isOver()) return;
  if (!point)
    return {
      kind: "unavailable",
      reason: "No fresh location. Ask which place they mean.",
    } as const;

  const measured = await (sources.fetchLocalWeather ?? fetchLocalWeather)(point).catch(
    () => undefined,
  );
  if (isOver()) return;
  return {
    kind: "untrusted",
    source: "weather",
    data: callWeatherData(measured && { ...measured, fetchedAt: Date.now() }),
  } as const;
}
