import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** From what `ioreg` says of the root of the registry. */
export const isLockedIn = (registry: string) => /"IOConsoleLocked" = Yes/.test(registry);

/** Asks macOS itself. Electron only knows of a lock that began while the app ran. */
export async function isMacLocked(): Promise<boolean> {
  try {
    const { stdout } = await promisify(execFile)(
      "/usr/sbin/ioreg",
      ["-n", "Root", "-d", "1", "-k", "IOConsoleLocked"],
      { timeout: 5_000 },
    );
    return isLockedIn(stdout);
  } catch {
    return false;
  }
}

/**
 * Whether the screen has been locked since before the app started, as when it starts again by itself
 * after an update. `known` settles once macOS has answered.
 */
export function lockBeforeStart(isLocked: () => Promise<boolean>) {
  let locked = false;
  let isOver = false;
  return {
    known: isLocked().then((is) => {
      locked = is && !isOver;
    }),
    isLocked: () => locked,
    /** The owner unlocked the screen. From then on Electron tells of the next lock. */
    unlocked() {
      isOver = true;
      locked = false;
    },
  };
}
