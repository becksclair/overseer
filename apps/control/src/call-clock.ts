/**
 * The day, time and zone of a phone call, for whoever has to turn "tomorrow" into a date. It uses
 * the zone the phone line works in, never the zone of the owner's device, which would tell a call
 * with a stranger where the owner is.
 */
export function callClock(at: string | Date, timeZone?: string): string {
  const date = new Date(at);
  const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const spoken = new Intl.DateTimeFormat("en-GB", {
    dateStyle: "full",
    timeStyle: "short",
    timeZone: zone,
  }).format(date);
  const offset = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
    .formatToParts(date)
    .find(({ type }) => type === "timeZoneName")!
    .value.replace(/^GMT$/u, "GMT+00:00")
    .replace("GMT", "UTC");
  return `${spoken}, ${zone} (${offset})`;
}
