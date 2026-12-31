import type { VoiceLocale } from "@overseer/protocol";
import { controlPrompts } from "./prompts/index.ts";
import { formatSpokenLocalDateTime } from "./spoken-clock.ts";

const DAY_MS = 86_400_000;

const offsetFormats = new Map<string, Intl.DateTimeFormat>();

/** How far a zone's clock is from UTC at a moment, such as "UTC+01:00". */
export function utcOffset(atMs: number, zone: string): string {
  let format = offsetFormats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" });
    offsetFormats.set(zone, format);
  }
  const name = format.formatToParts(atMs).find(({ type }) => type === "timeZoneName")!.value;
  const offset = name.replace("GMT", "UTC");
  return offset === "UTC" ? "UTC+00:00" : offset;
}

type OffsetChange = { at: string; offset: string };

/** The nearest clock change within a year, looking back (-1) or ahead (1), and the offset beyond it. */
function offsetChange(nowMs: number, zone: string, direction: -1 | 1): OffsetChange | undefined {
  const current = utcOffset(nowMs, zone);
  let near = nowMs;
  for (let day = 1; day <= 366; day += 1) {
    let far = nowMs + direction * day * DAY_MS;
    const offset = utcOffset(far, zone);
    if (offset === current) {
      near = far;
      continue;
    }
    while (Math.abs(far - near) > 1_000) {
      const middle = Math.trunc((near + far) / 2);
      if (utcOffset(middle, zone) === current) near = middle;
      else far = middle;
    }
    const at = Math.round(Math.max(near, far) / 60_000) * 60_000;
    return { at: new Date(at).toISOString().replace(":00.000Z", "Z"), offset };
  }
}

export type LocalClock = {
  formatted: string;
  zone?: string;
  offset?: string;
  previous?: OffsetChange;
  next?: OffsetChange;
};

export function localClock(
  nowMs: number,
  { timeZone, locale }: { timeZone?: string | undefined; locale?: VoiceLocale | undefined } = {},
): LocalClock {
  const { formatted, resolvedZone: zone } = formatSpokenLocalDateTime(nowMs, {
    ...(timeZone && { timeZone }),
    ...(locale && { locale }),
    includeYear: true,
  });
  if (!zone) return { formatted };
  const previous = offsetChange(nowMs, zone, -1);
  const next = offsetChange(nowMs, zone, 1);
  return {
    formatted,
    zone,
    offset: utcOffset(nowMs, zone),
    ...(previous && { previous }),
    ...(next && { next }),
  };
}

/**
 * What time it is where the owner is. Their devices say which zone they are in, so it moves when
 * they travel. Until one has connected, this computer's zone stands in.
 */
export class OwnerClock {
  #timeZone: string | undefined;

  /** The zone last reported by a device of the owner. */
  get timeZone() {
    return this.#timeZone;
  }

  seenIn(timeZone: string | undefined) {
    if (timeZone) this.#timeZone = timeZone;
  }

  /** The day it is or was there, such as "Saturday, December 26, 2026". */
  today(atMs = Date.now(), timeZone = this.#timeZone): string {
    return new Intl.DateTimeFormat("en-US", { dateStyle: "full", timeZone }).format(atMs);
  }

  /** For a model that reads mail, calendars and logs, whose times can lie across a clock change. */
  describe(timeZone = this.#timeZone, locale?: VoiceLocale): string {
    const clock = localClock(Date.now(), { timeZone, locale });
    const prompts = controlPrompts(locale);
    return prompts.localClock(clock) + prompts.clockChanges(clock);
  }
}

const formats = new Map<string, { day: Intl.DateTimeFormat; time: Intl.DateTimeFormat }>();
/** How times are written for a model, beside what the owner said, by the same clock. */
export function clockIn(
  timeZone: string | undefined,
  withSeconds = false,
  locale: VoiceLocale = "en",
) {
  const language = locale === "en" ? "en-GB" : locale;
  const key = `${language}:${timeZone ?? ""}${withSeconds ? " s" : ""}`;
  let format = formats.get(key);
  if (!format) {
    const zone = timeZone ? { timeZone } : {};
    format = {
      day: new Intl.DateTimeFormat(language, {
        ...zone,
        weekday: "short",
        day: "numeric",
        month: "short",
        year: "numeric",
      }),
      time: new Intl.DateTimeFormat(language, {
        ...zone,
        hour: "2-digit",
        minute: "2-digit",
        ...(withSeconds && { second: "2-digit" }),
      }),
    };
    formats.set(key, format);
  }
  const { day, time } = format;
  const dayAndTime = (at: string) => `${day.format(new Date(at))}, ${time.format(new Date(at))}`;
  return {
    zone: day.resolvedOptions().timeZone,
    day: (at: string) => day.format(new Date(at)),
    time: (at: string) => time.format(new Date(at)),
    dayAndTime,
    /** With the zone, where nothing beside it names that. */
    full: (at: string) => `${dayAndTime(at)} (${day.resolvedOptions().timeZone})`,
    /** From the first of these times to the last. */
    span(times: readonly string[]) {
      const sorted = times.toSorted();
      return [...new Set([sorted[0]!, sorted.at(-1)!].map(dayAndTime))].join(" – ");
    },
  };
}
export type Clock = ReturnType<typeof clockIn>;

/** A day and time as the owner writes them, in the zone that it names. */
export function writtenTime(
  at: string,
  timeZone?: string,
  locale?: VoiceLocale,
  withSeconds = false,
): string {
  const clock = clockIn(timeZone, withSeconds);
  if (!locale || locale === "en") return clock.full(at);
  const style = {
    dateStyle: "full",
    timeStyle: withSeconds ? "medium" : "short",
    timeZone: clock.zone,
  } as const;
  return `${new Intl.DateTimeFormat(locale, style).format(new Date(at))} (${clock.zone})`;
}
