import type { VoiceLocale } from "@overseer/protocol";

export type SpokenLocalDateTime = {
  formatted: string;
  resolvedZone?: string;
};

export const spokenTime = (instant: number, timeZone: string, locale = "en-GB") =>
  new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "full", timeStyle: "short" }).format(
    instant,
  );

function resolveHostTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Formats a wall-clock hour (0..23) and minute (0..59) in natural spoken time-of-day phrasing
 * instead of clipped AM/PM or 24-hour digital notation.
 */
export function formatNaturalSpokenTime(
  hour24: number,
  minute: number,
  locale: VoiceLocale = "en",
): string {
  const hour = ((Math.trunc(hour24) % 24) + 24) % 24;
  const min = ((Math.trunc(minute) % 60) + 60) % 60;
  const hour12 = hour % 12 || 12;
  const clock = min === 0 ? String(hour12) : `${hour12}:${String(min).padStart(2, "0")}`;

  if (locale === "it-IT") {
    if (!min && !hour) return "mezzanotte";
    if (!min && hour === 12) return "mezzogiorno";
    const hourName = hour === 1 ? "l’una" : hour === 0 ? "mezzanotte" : `le ${hour}`;
    return min ? `${hourName} e ${min}` : hourName;
  }
  if (locale === "es-ES") {
    if (hour === 0 && min === 0) return "medianoche";
    const article = hour12 === 1 ? "la" : "las";
    const period =
      hour === 0
        ? "de la noche"
        : hour < 6
          ? "de la madrugada"
          : hour < 12
            ? "de la mañana"
            : hour === 12
              ? "del mediodía"
              : hour < 21
                ? "de la tarde"
                : "de la noche";
    return `${article} ${clock} ${period}`;
  }

  if (hour === 0 && min === 0) return "midnight";
  if (hour === 12 && min === 0) return "noon";
  const period =
    hour === 0
      ? "at night"
      : hour < 12
        ? "in the morning"
        : hour < 18
          ? "in the afternoon"
          : hour < 21
            ? "in the evening"
            : "at night";
  return `${clock} ${period}`;
}

/**
 * Formats an instant into a date-first, natural spoken local date and time (without city or
 * timezone suffixes).
 */
export function formatSpokenLocalDateTime(
  nowMs: number,
  options: {
    timeZone?: string;
    locale?: VoiceLocale;
    includeYear?: boolean;
  } = {},
): SpokenLocalDateTime {
  const locale: VoiceLocale = options.locale ?? "en";
  const dateLocale = locale === "en" ? "en-US" : locale;
  const hostZone = resolveHostTimeZone();
  const preferredZone = options.timeZone || hostZone;
  const safeMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const now = new Date(safeMs);

  const formatForZone = (zone?: string): SpokenLocalDateTime => {
    const zoneOpt = zone ? { timeZone: zone } : {};
    const parts = new Intl.DateTimeFormat("en-US", {
      ...zoneOpt,
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23",
    }).formatToParts(now);
    const hourPart = Number(parts.find((part) => part.type === "hour")?.value);
    const minutePart = Number(parts.find((part) => part.type === "minute")?.value);
    const hour = Number.isFinite(hourPart) ? hourPart % 24 : now.getHours();
    const minute = Number.isFinite(minutePart) ? minutePart % 60 : now.getMinutes();

    const date = new Intl.DateTimeFormat(
      dateLocale,
      options.includeYear
        ? { ...zoneOpt, dateStyle: "full" }
        : { ...zoneOpt, weekday: "long", month: "long", day: "numeric" },
    ).format(now);
    const time = formatNaturalSpokenTime(hour, minute, locale);
    return {
      formatted: `${date}, ${time}`,
      ...(zone ? { resolvedZone: zone } : {}),
    };
  };

  try {
    return formatForZone(preferredZone);
  } catch {
    try {
      return formatForZone(preferredZone !== hostZone ? hostZone : undefined);
    } catch {
      return { formatted: now.toISOString() };
    }
  }
}
