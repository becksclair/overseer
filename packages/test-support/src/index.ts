import { randomInt } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export * from "./browser.ts";
export * from "./phone-line.ts";
export * from "./session-catalog.ts";

type WaitOptions = { timeoutMs?: number; intervalMs?: number };
type Pending = undefined | null | false;

/** Read until the value is truthy and return it, or fail naming what never happened. */
export async function until<T>(
  read: () => T | Pending | Promise<T | Pending>,
  what = "condition",
  { timeoutMs = 4_000, intervalMs = 5 }: WaitOptions = {},
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(intervalMs);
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
