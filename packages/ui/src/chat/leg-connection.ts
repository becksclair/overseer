import type { ConversationLeg } from "@overseer/protocol";
import { Interrupted } from "./outbox.ts";

const retryAfter = (failures: number) => Math.min(1_000 * 2 ** (failures - 1), 30_000);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The way for one message. It is only for the leg and the connection that it began on. */
export type Route = {
  sessionId: string;
  /** Call it right before each upload and before the delivery. Throws if the way is not open. */
  check(): void;
};

/**
 * Keeps this device connected to the leg that the daemon names, so that nobody has to choose or
 * begin a conversation. The native side restores a connection that was up before. This makes the
 * first one, and changes to another leg.
 *
 * Everything that the owner says goes out through here: messages and their files with `send`, calls
 * with `call`. Another device can change what the daemon chooses the leg by, and nobody tells this
 * one. So each of them asks first and goes only to the leg that the newest answer names. What needs
 * the connection for another leg goes through `visit`, and never while a message is on its way.
 */
export function createLegConnection(options: {
  /** Asks the daemon for the leg to go on with. */
  next(): Promise<ConversationLeg>;
  connect(leg: ConversationLeg): Promise<unknown>;
  /** The leg this device is connected to, or on its way back to. */
  current(): string | undefined;
  /** The connection that is ready. Another one is another object. */
  connection(): object | undefined;
  /** The leg that the daemon named last in any answer, unless it has to be asked again. */
  named(): string | undefined;
  /** The leg of the call that is up, which keeps its connection until it ends. */
  held(): string | undefined;
  /** Not in the background, and not while a call holds the connection. */
  isAllowed(): boolean;
}) {
  let asked = 0;
  let running: Promise<boolean> | undefined;
  /** Those that wait, too. */
  let visits = 0;
  let visit: object | undefined;
  let calls = 0;
  /** Messages and visits, one after the other. */
  let last: Promise<unknown> = Promise.resolve();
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

  const isAllowed = () => visits === 0 && options.isAllowed();
  /** Resolves with whether this device is connected to the leg that the daemon named just now. */
  async function run(): Promise<boolean> {
    let failures = 0;
    while (isAllowed()) {
      const question = asked;
      try {
        const leg = await options.next();
        if (!isAllowed()) break;
        // Something changed meanwhile that the daemon chooses the leg by.
        if (question !== asked) continue;
        if (options.current() !== leg.sessionId) await options.connect(leg);
        if (question === asked) return true;
        failures = 0;
      } catch {
        if (isAllowed()) await pause(++failures);
      }
    }
    return false;
  }
  function ask(): Promise<boolean> {
    asked += 1;
    wake?.();
    running ??= run().finally(() => {
      running = undefined;
    });
    return running;
  }

  /** The leg that something can go out on now, by the newest answer of the daemon. */
  function open(): string | undefined {
    if (visit) return undefined;
    const held = options.held();
    if (held !== undefined) return held;
    const current = options.current();
    return current === options.named() ? current : undefined;
  }
  /** Asks again. This takes until the daemon answers, and rejects if no connection is allowed. */
  async function confirm(): Promise<string> {
    const isCertain = options.held() !== undefined || (await ask());
    const sessionId = open();
    if (!isCertain || sessionId === undefined) throw new Interrupted("There is no connection now");
    return sessionId;
  }
  function exclusively<T>(work: () => Promise<T>): Promise<T> {
    const result = last.then(work);
    last = result.catch(() => {});
    return result;
  }
  function routeTo(sessionId: string, isOpen: () => boolean): Route {
    const connection = options.connection();
    const check = () => {
      if (!connection || connection !== options.connection() || !isOpen())
        throw new Interrupted("The conversation goes on over another connection");
    };
    check();
    return { sessionId, check };
  }
  const isOn = (sessionId: string) => !visit && options.current() === sessionId;

  return {
    /**
     * Asks which leg to go on with and connects to it, trying until it works. Call it whenever a
     * connection is allowed again, and when the daemon may choose another leg now.
     */
    async check(): Promise<void> {
      await ask();
    },
    /** Connects if there is no connection. */
    async keep(): Promise<void> {
      if (options.current() === undefined) await ask();
    },
    /** Stops waiting for the next try, because it is not allowed any more or can work now. */
    wake: () => wake?.(),
    /** Whether this is the leg that the connection of now is for. */
    isOn,
    /**
     * Sends something new. The work begins once the daemon has named the leg and this device is
     * connected to it, which takes as long as it takes. `confirm` asks again, after something slow.
     * Rejects with `Interrupted` if there is no way now.
     */
    async send<T>(work: (route: Route, confirm: () => Promise<void>) => Promise<T>): Promise<T> {
      const sessionId = await confirm();
      return exclusively(() => {
        const route = routeTo(sessionId, () => open() === sessionId);
        return work(route, async () => {
          await confirm();
          route.check();
        });
      });
    },
    /** Sends again what this leg can have already, so no other one may get it. */
    resend: <T>(sessionId: string, work: () => Promise<T>): Promise<T> =>
      exclusively(async () => {
        routeTo(sessionId, () => isOn(sessionId));
        return work();
      }),
    /** Waits no more for messages that are on their way, because this device was signed out. */
    forget() {
      last = Promise.resolve();
    },
    /**
     * Uses the connection for another leg, once no message is on its way. The work leaves no
     * connection behind, and the app calls `check` afterwards.
     */
    async visit<T>(work: () => Promise<T>): Promise<T> {
      if (calls || options.held() !== undefined) throw new Error("End the call first.");
      visits += 1;
      wake?.();
      try {
        return await exclusively(async () => {
          const own = (visit = {});
          try {
            return await work();
          } finally {
            if (visit === own) visit = undefined;
          }
        });
      } finally {
        visits -= 1;
      }
    },
    /**
     * Starts a call, which makes its own connection to the leg that the daemon names. Asks until it
     * answers and gives up after this time, because a call in another part of the conversation is
     * worse than none.
     */
    async call<T>(within: number, connect: (leg: ConversationLeg) => Promise<T>): Promise<T> {
      calls += 1;
      let isLate = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          isLate = true;
          reject(new Error("Overseer is out of reach right now. Try again in a moment."));
        }, within);
      });
      const named = async () => {
        if (visits) await last;
        for (let failures = 1; ; failures++) {
          try {
            return await options.next();
          } catch (error) {
            if (isLate) throw error;
            await sleep(retryAfter(failures));
          }
        }
      };
      try {
        const leg = await Promise.race([named(), late]);
        clearTimeout(timer);
        return await connect(leg);
      } finally {
        clearTimeout(timer);
        calls -= 1;
      }
    },
  };
}
export type LegConnection = ReturnType<typeof createLegConnection>;
