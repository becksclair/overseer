import { randomInt } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as realSleep } from "node:timers/promises";
import { GIVE_UP_MS, giveUpAfter, time } from "./time.ts";

export * from "./browser.ts";
export * from "./growth.ts";
export * from "./phone-line.ts";
export * from "./session-catalog.ts";
export { GIVE_UP_MS };

type WaitOptions = { timeoutMs?: number; intervalMs?: number };
type Pending = undefined | null | false;

/** Read until the value is truthy and return it, or fail naming what never happened. */
export async function until<T>(
  read: () => T | Pending | Promise<T | Pending>,
  what = "condition",
  { timeoutMs = GIVE_UP_MS, intervalMs = 5 }: WaitOptions = {},
): Promise<T> {
  let late = false;
  const found = giveUpAfter(timeoutMs, () => (late = true));
  try {
    for (;;) {
      const value = await read();
      if (value) return value;
      if (late) throw new Error(`Timed out waiting for ${what}`);
      await (time.stopped ? realSleep(intervalMs) : Bun.sleep(intervalMs));
    }
  } finally {
    found();
  }
}

/**
 * Everything either side of this socket sent before now has reached the other side, and the
 * handlers it set off have run. It is a ping and its answer, which stay in order with messages.
 */
export async function roundTrip(socket: WebSocket): Promise<void> {
  if (socket.readyState !== WebSocket.OPEN) throw new Error("The socket is not open");
  const answered = Promise.withResolvers<void>();
  socket.addEventListener("pong" as never, () => answered.resolve(), { once: true });
  (socket as unknown as { ping(): void }).ping();
  await arrival(answered.promise, "the answer to a ping");
  // A handler may have more to do after its first `await`.
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
}

/** The promise's result, or a failure naming what never arrived. */
export async function arrival<T>(promise: Promise<T>, what: string): Promise<T> {
  const lost = Promise.withResolvers<never>();
  const arrived = giveUpAfter(GIVE_UP_MS, () =>
    lost.reject(new Error(`Timed out waiting for ${what}`)),
  );
  try {
    return await Promise.race([promise, lost.promise]);
  } finally {
    arrived();
  }
}

/**
 * A port for a server this test starts in another process.
 *
 * The system hands out ports from its ephemeral range to every test that listens on port 0, so one
 * of those could take the port before the other process binds it. This one comes from below that
 * range on Linux and macOS.
 */
export function freePort(): number {
  for (let attempt = 0; attempt < 100; attempt++) {
    const port = randomInt(20_000, 32_768);
    try {
      Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() }).stop(true);
      return port;
    } catch (error) {
      if ((error as { code?: string }).code !== "EADDRINUSE") throw error;
    }
  }
  throw new Error("No free port between 20000 and 32767");
}

/** Temporary directories one test file makes. Call `clean` from its `afterEach`. */
export function temporaryDirectories(prefix: string) {
  const made: string[] = [];
  return {
    make(): string {
      const directory = mkdtempSync(join(tmpdir(), prefix));
      made.push(directory);
      return directory;
    },
    clean(): void {
      for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
    },
  };
}
