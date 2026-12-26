import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** How long macOS gets to answer. Without an answer the screen does not count as locked. */
const ANSWER_MS = 5_000;

/** From what `ioreg` says of the root of the registry. */
export const isLockedIn = (registry: string) => /"IOConsoleLocked" = Yes/.test(registry);

/** Asks macOS itself. Electron only knows of a lock that began while the app ran. */
export async function isMacLocked(): Promise<boolean> {
  try {
    const { stdout } = await promisify(execFile)(
      "/usr/sbin/ioreg",
      ["-n", "Root", "-d", "1", "-k", "IOConsoleLocked"],
      { timeout: ANSWER_MS },
    );
    return isLockedIn(stdout);
  } catch {
    return false;
  }
}

/**
 * Whether the screen has been locked since before the app started, as when it starts again by itself
 * after an update. Each time somebody wants to know, macOS is asked again until it says no. The app
 * can miss the unlock, and a Mac that slept without a lock screen counts as locked and reports none.
 */
export function lockBeforeStart(isLocked: () => Promise<boolean>) {
  let isOver = false;
  let question: Promise<void> | undefined;

  async function ask() {
    const answer = Promise.withResolvers<boolean>();
    const timer = setTimeout(answer.resolve, ANSWER_MS, false);
    void isLocked().then(answer.resolve);
    if (!(await answer.promise)) isOver = true;
    clearTimeout(timer);
    question = undefined;
  }

  return {
    async isLocked(): Promise<boolean> {
      if (!isOver) await (question ??= ask());
      return !isOver;
    },
    /** The owner unlocked the screen. From then on Electron tells of the next lock. */
    unlocked() {
      isOver = true;
    },
  };
}
