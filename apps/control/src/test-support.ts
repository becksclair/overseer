import { expect, jest } from "bun:test";
import type { Provider, SessionOwner, VoiceSettings } from "@overseer/protocol";
import { Ledger, type OperatorBinding } from "./ledger.ts";

/** Opens a ledger pinned to T3 for tests that exercise T3-specific bindings or flows. */
export function t3Ledger(
  path = ":memory:",
  ...args: ConstructorParameters<typeof Ledger> extends [string, ...infer Rest] ? Rest : never
): Ledger {
  const ledger = new Ledger(path, ...args);
  ledger.operatorDriver = "t3";
  return ledger;
}

/** Start a session whose operator thread already exists, as it does after its first use. */
export function startBoundSession(
  ledger: Ledger,
  sessionId: string,
  provider: Provider,
  owner: SessionOwner,
  binding: OperatorBinding,
  settings?: VoiceSettings,
  androidDeviceId?: string,
): number {
  const epoch = ledger.startSessionConnection(
    sessionId,
    provider,
    owner,
    settings,
    androidDeviceId,
  );
  if (!ledger.bindOperatorThread(binding))
    throw new Error(`Thread ${binding.opencodeSessionId} could not be bound to ${sessionId}`);
  return epoch;
}

/** Reset the session, then create the next generation's thread as its first use would. */
export function resetBoundSession(ledger: Ledger, command: unknown, binding: OperatorBinding) {
  const result = ledger.commitSessionReset(command);
  if (!result.duplicate && !ledger.bindOperatorThread(binding))
    throw new Error(`Thread ${binding.opencodeSessionId} could not be bound after Reset`);
  return result;
}

// Fake timers leave setImmediate real, so this still lets pending reads run.
const macrotask = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Prove a read's fixed deadline on a fake clock: `start` begins the read, and `stalled` resolves
 * with the signals it waits on once it has stopped. Neither the result nor any signal may finish a
 * millisecond early, and every signal must abort exactly at the deadline.
 */
export async function atDeadline<T>(
  deadlineMs: number,
  start: () => Promise<T>,
  stalled: () => Promise<readonly AbortSignal[]>,
): Promise<T> {
  jest.useFakeTimers();
  try {
    let settled = false;
    const result = start().finally(() => (settled = true));
    const signals = await stalled();
    await macrotask();

    jest.advanceTimersByTime(deadlineMs - 1);
    await macrotask();
    expect(settled).toBe(false);
    expect(signals.map(({ aborted }) => aborted)).toEqual(signals.map(() => false));

    jest.advanceTimersByTime(1);
    expect(signals.map(({ aborted }) => aborted)).toEqual(signals.map(() => true));
    return await result;
  } finally {
    jest.useRealTimers();
  }
}

export const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

/** A dependency the test must never reach. */
export const unavailable = async () => {
  throw new Error("Unexpected read");
};
