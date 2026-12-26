import type { Database } from "bun:sqlite";
import { expect, jest } from "bun:test";
import type { VoiceProvider, SessionOwner, VoiceSettings } from "@overseer/protocol";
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
  provider: VoiceProvider,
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

/** The ledger cannot save that work was cancelled, until what this returns is called. */
export function refuseCancels({ database }: Ledger) {
  database.run(`
    CREATE TRIGGER refuse_cancel BEFORE INSERT ON session_events
    WHEN NEW.event_type = 'TaskCancelled'
    BEGIN SELECT RAISE(ABORT, 'The disk is full'); END
  `);
  return () => database.run("DROP TRIGGER refuse_cancel");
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

/** The dispatch a fixed read is bound to. */
export const FIXED_READ_SCOPE = {
  sessionId: "voice",
  taskId: "task",
  dispatchId: "dispatch",
  threadGeneration: 1,
  contextEpoch: 1,
  connectionEpoch: 1,
  ownerId: "desktop",
};

/** `json` padded to `bytes` and streamed under a content-length that understates it. */
export function paddedJsonResponse(json: string, bytes: number): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(json));
        controller.enqueue(new Uint8Array(bytes - Buffer.byteLength(json)).fill(32));
        controller.close();
      },
    }),
    { headers: { "content-type": "application/json", "content-length": "1" } },
  );
}

/** A JSON response whose body waits. `reading` resolves only once the reader is waiting on it. */
export function stalledJsonResponse() {
  const reading = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const state = { cancelled: false };
  const response = new Response(
    // With no buffer, pull runs only once the read is waiting on the body.
    new ReadableStream<Uint8Array>(
      {
        pull: (source) => reading.resolve(source as ReadableStreamDefaultController<Uint8Array>),
        cancel() {
          state.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    ),
    { headers: { "content-type": "application/json" } },
  );
  return { response, reading: reading.promise, state };
}

/** Copies the database after everything that is committed to it, until `stop`. */
export function everyCommit(database: Database) {
  const copies: Uint8Array[] = [];
  const { query, prepare, run, transaction } = database;
  const total = prepare.call(database, "SELECT total_changes() AS n");
  const { get } = total;
  const changes = () => (get.call(total) as { n: number }).n;
  let seen = changes();
  let isLooking = true;
  const look = () => {
    if (!isLooking || database.inTransaction) return;
    const now = changes();
    if (now !== seen) copies.push(database.serialize());
    seen = now;
  };
  // Bun binds these methods to each object, so each object is what has to be watched.
  const watched = new WeakSet<object>();
  const watch = <T extends object>(target: T, names: readonly string[]): T => {
    if (watched.has(target)) return target;
    watched.add(target);
    for (const name of names) {
      const method = Reflect.get(target, name) as (...args: unknown[]) => unknown;
      Reflect.set(target, name, (...args: unknown[]) => {
        const result = method.apply(target, args);
        look();
        return result;
      });
    }
    return target;
  };
  const STATEMENT = ["run", "get", "all", "values"];
  Object.assign(database, {
    query: (sql: string) => watch(query.call(database, sql), STATEMENT),
    prepare: (sql: string) => watch(prepare.call(database, sql), STATEMENT),
    transaction(work: () => unknown) {
      const inside = transaction.call(database, work);
      const outside = (...args: []) => {
        const result = inside(...args);
        look();
        return result;
      };
      return Object.assign(outside, watch({ immediate: inside.immediate }, ["immediate"]));
    },
    run(...args: Parameters<typeof run>) {
      const result = run.apply(database, args);
      look();
      return result;
    },
  });
  return { copies, stop: () => (isLooking = false) };
}

/** The same for the work and for the chat, where a test does not look at which of them it was. */
export const inBothLanes = <T>(one: T) => ({ work: one, chat: one });
