/** As long as an approval card can wait for the owner to come back to a device. */
const SILENT_MS = 60 * 60_000;
/** A sign of life further ahead than this is from before the clock was set back. */
const AHEAD_MS = 5 * 60_000;

/** Whether work or a call that last gave a sign of life at this time still holds an update up. */
export function isSignOfLife(at: string | number | null | undefined, now: number): boolean {
  const age = now - new Date(at ?? NaN).getTime();
  return age < SILENT_MS && age > -AHEAD_MS;
}
