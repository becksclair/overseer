const LEFT_KEY = "overseer:android:left";
/** Bound best-effort cleanup. Android credential removal must finish before pairing. */
const STEP_MS = 10_000;

/** Goes on after a step that throws, fails or never ends. */
async function attempt(step: () => unknown) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, STEP_MS)));
  try {
    await Promise.race([step(), limit]);
  } catch (error) {
    console.error(error);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The end of an enrolment, whether the owner revokes this device here or elsewhere. It always runs
 * to the end, and stays the end when the app is closed half way: only a new enrolment goes on.
 */
export function createSignOut(options: {
  storage: Pick<Storage, "getItem" | "setItem">;
  /** Each removes something private that the app shows, holds or stored, and all begin at once. */
  forget: readonly (() => unknown)[];
  endCall(): Promise<unknown>;
  /** Removes the credential and the notifications of this device. */
  unenroll(): Promise<unknown>;
  /** Android serializes removal and pairing. Never offer a code while cleanup is pending. */
  waitForRemoval?: boolean;
  /** Shows how to pair this device anew. */
  show(): Promise<unknown>;
}) {
  let leaving: Promise<void> | undefined;
  /** Counts also if it cannot be stored. */
  let left: string | undefined;

  function remember(deviceId: string): boolean {
    left = deviceId;
    try {
      options.storage.setItem(LEFT_KEY, deviceId);
      return true;
    } catch {
      return false;
    }
  }
  async function leave(deviceId: string | undefined) {
    const isRemembered = deviceId === undefined || remember(deviceId);
    const forgetting = options.forget.map(attempt);
    // Forgetting can have made room for it.
    if (!isRemembered) remember(deviceId);
    await Promise.all(forgetting);
    await attempt(options.endCall);
    // If this fails, the next start tries again.
    if (options.waitForRemoval) await options.unenroll();
    else await attempt(options.unenroll);
    await options.show();
  }

  return {
    /** Whether this device was signed out of the enrolment with this ID. */
    hasLeft(deviceId: string | undefined): boolean {
      if (deviceId === undefined) return false;
      if (deviceId === left) return true;
      try {
        return options.storage.getItem(LEFT_KEY) === deviceId;
      } catch {
        return false;
      }
    },
    leave(deviceId: string | undefined): Promise<void> {
      leaving ??= leave(deviceId).finally(() => {
        leaving = undefined;
      });
      return leaving;
    },
  };
}

/** Only the DELETE request can establish that the computer couldn't be reached. */
export async function requestRevocation(
  revoke: () => Promise<unknown>,
  confirmForget?: () => boolean,
): Promise<boolean> {
  try {
    await revoke();
    return true;
  } catch (error) {
    if (confirmForget && (error as { code?: string } | null)?.code === "COMPUTER_UNREACHABLE")
      return confirmForget();
    throw error;
  }
}
