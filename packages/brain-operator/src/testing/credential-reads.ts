import { spyOn } from "bun:test";
import { createModels } from "@earendil-works/pi-ai";

/**
 * Holds the `at`th credential read for `provider` in every Pi model registry until `release()`,
 * so a test can change state while a request waits on its credential. The read itself completes
 * first; only its answer is held. `restore()` ends the hold and removes the spy.
 */
export function holdCredentialRead(provider: string, at: number) {
  const prototype = Object.getPrototypeOf(createModels()) as {
    getAuth: (...args: unknown[]) => Promise<unknown>;
  };
  const getAuth = prototype.getAuth;
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let reads = 0;
  const spy = spyOn(prototype, "getAuth").mockImplementation(async function (
    this: unknown,
    ...args: unknown[]
  ) {
    const value = await getAuth.apply(this, args);
    const id = typeof args[0] === "string" ? args[0] : (args[0] as { provider?: string })?.provider;
    if (id === provider && ++reads === at) {
      reached.resolve();
      await gate.promise;
    }
    return value;
  });
  return {
    /** Settles once the held read has its answer and is waiting. */
    reached: reached.promise,
    release: () => gate.resolve(),
    restore: () => {
      gate.resolve();
      spy.mockRestore();
    },
  };
}
