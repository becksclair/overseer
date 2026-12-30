import type { CallLanguage } from "@overseer/protocol";

/**
 * The day, time and offset of a phone call, for whoever has to turn "tomorrow" into a date. Pass the
 * zone the phone line works in. Without one it uses this computer's, which may travel with the
 * owner, so it leaves out the name of the place.
 */
export function callClock(
  at: string | Date,
  timeZone?: string,
  locale: CallLanguage = "en",
): string {
  const date = new Date(at);
  const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const spoken = new Intl.DateTimeFormat(locale === "en" ? "en-GB" : locale, {
    dateStyle: "full",
    timeStyle: "short",
    timeZone: zone,
  }).format(date);
  const offset = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
    .formatToParts(date)
    .find(({ type }) => type === "timeZoneName")!
    .value.replace(/^GMT$/u, "GMT+00:00")
    .replace("GMT", "UTC");
  return `${spoken}, ${timeZone ? `${zone} (${offset})` : offset}`;
}
