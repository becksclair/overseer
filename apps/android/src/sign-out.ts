const LEFT_KEY = "overseer:android:left";

/**
 * The end of an enrolment, whether the owner revokes this device here or elsewhere. It stays the
 * end when the app is closed half way or native storage fails: only a new enrolment goes on.
 */
export function createSignOut(options: {
  storage: Pick<Storage, "getItem" | "setItem">;
  /** Everything private that the app shows, holds or stored. */
  forget(): Promise<unknown>;
  endCall(): Promise<unknown>;
  /** Removes the credential and the notifications of this device. */
  unenroll(): Promise<unknown>;
  /** Shows how to pair this device anew. */
  show(): Promise<unknown>;
}) {
  let leaving: Promise<void> | undefined;

  async function leave() {
    await Promise.allSettled([options.forget(), options.endCall()]);
    // If this fails, the next start tries again.
    await options.unenroll().catch(() => {});
    await options.show();
  }

  return {
    /** Whether this device was signed out of the enrolment with this ID. */
    hasLeft: (deviceId: string | undefined) =>
      deviceId !== undefined && options.storage.getItem(LEFT_KEY) === deviceId,
    leave(deviceId: string | undefined): Promise<void> {
      if (deviceId !== undefined) options.storage.setItem(LEFT_KEY, deviceId);
      leaving ??= leave().finally(() => {
        leaving = undefined;
      });
      return leaving;
    },
  };
}
