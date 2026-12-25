import type { ConversationLeg } from "@overseer/protocol";

const retryAfter = (failures: number) => Math.min(1_000 * 2 ** (failures - 1), 30_000);

/**
 * Keeps this device connected to the leg that the daemon names, so that nobody has to choose or
 * begin a conversation. The native side restores a connection that was up before. This makes the
 * first one, and changes to another leg.
 */
export function createLegConnection(options: {
  /** Asks the daemon for the leg to go on with. */
  next(): Promise<ConversationLeg>;
  connect(leg: ConversationLeg): Promise<unknown>;
  /** The leg this device is connected to, or on its way back to. */
  current(): string | undefined;
  /** Not in the background, and not while a call holds the connection. */
  isAllowed(): boolean;
}) {
  let asked = 0;
  let running: Promise<void> | undefined;
  let wake: (() => void) | undefined;

  const pause = (failures: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(done, retryAfter(failures));
      function done() {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      }
      wake = done;
    });

  async function run() {
    let failures = 0;
    while (options.isAllowed()) {
      const question = asked;
      try {
        const leg = await options.next();
        if (!options.isAllowed()) return;
        // Something changed meanwhile that the daemon chooses the leg by.
        if (question !== asked) continue;
        if (options.current() !== leg.sessionId) await options.connect(leg);
        if (question === asked) return;
        failures = 0;
      } catch {
        if (options.isAllowed()) await pause(++failures);
      }
    }
  }

  /**
   * Asks which leg to go on with and connects to it, trying until it works. Call it whenever a
   * connection is allowed again, and when the daemon may choose another leg now.
   */
  function check(): Promise<void> {
    asked += 1;
    wake?.();
    running ??= run().finally(() => {
      running = undefined;
    });
    return running;
  }

  return {
    check,
    /** Connects if there is no connection. */
    keep: () => (options.current() === undefined ? check() : Promise.resolve()),
    /** Stops waiting for the next try, because it is not allowed any more or can work now. */
    wake: () => wake?.(),
  };
}
