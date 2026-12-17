/** Why a wait ended. */
export type WaitOutcome = "notified" | "timeout" | "aborted";

/** Longest delay `setTimeout` accepts; a longer one would fire at once. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Wakes callers waiting on a key the moment its durable state changes, so a pending decision costs
 * no polling. A notify that lands before a wait starts is not remembered: callers read their state
 * first and start waiting in the same synchronous step, so no change can fall between the two.
 */
export class WaiterRegistry {
  readonly #waiters = new Map<string, Set<() => void>>();

  wait(
    key: string,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<WaitOutcome> {
    const { timeoutMs, signal } = options;
    if (signal?.aborted) return Promise.resolve("aborted");
    return new Promise<WaitOutcome>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (outcome: WaitOutcome) => {
        const waiting = this.#waiters.get(key);
        if (waiting) {
          waiting.delete(wake);
          if (waiting.size === 0) this.#waiters.delete(key);
        }
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      const wake = () => finish("notified");
      const onAbort = () => finish("aborted");

      let waiting = this.#waiters.get(key);
      if (!waiting) {
        waiting = new Set();
        this.#waiters.set(key, waiting);
      }
      waiting.add(wake);
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => finish("timeout"), Math.min(MAX_TIMER_MS, Math.max(0, timeoutMs)));
        timer.unref?.();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Wakes every caller waiting on `key`. */
  notify(key: string): void {
    const waiting = this.#waiters.get(key);
    if (!waiting) return;
    // Copied first: each wake removes itself from the set.
    for (const wake of Array.from(waiting)) wake();
  }

  /** Wakes every caller, whatever it waits on. */
  notifyAll(): void {
    const all = Array.from(this.#waiters.values(), (waiting) => Array.from(waiting));
    for (const wake of all.flat()) wake();
  }

  /** How many callers are waiting now. */
  size(): number {
    let total = 0;
    for (const waiting of this.#waiters.values()) total += waiting.size;
    return total;
  }
}

/**
 * How often a waiter asks its caller whether anyone still wants the answer. Durable changes wake it
 * at once; this only bounds how long a run that ended or lost its owner without a notify (a
 * reconnect, a reset, a closing service) keeps its card open. It never re-reads the waited row.
 */
export const LIVENESS_CHECK_MS = 1_000;

/**
 * Waits until `key` is notified, `signal` aborts, `remaining()` runs out, or `isCurrent()` turns
 * false. `remaining` is re-read after each liveness check, so a moved clock is honoured then.
 */
export async function waitForChange(
  waiters: WaiterRegistry,
  key: string,
  remaining: () => number,
  options: { signal?: AbortSignal; isCurrent: () => boolean; livenessMs?: number },
): Promise<WaitOutcome | "stale"> {
  const livenessMs = options.livenessMs ?? LIVENESS_CHECK_MS;
  for (;;) {
    const left = remaining();
    if (left <= 0) return "timeout";
    const outcome = await waiters.wait(key, {
      timeoutMs: Math.min(left, livenessMs),
      signal: options.signal,
    });
    if (outcome !== "timeout") return outcome;
    if (!options.isCurrent()) return "stale";
  }
}

const shared = new WeakMap<object, Map<string, WaiterRegistry>>();

/**
 * One registry per owner (a database connection) and namespace, so a change committed through one
 * instance wakes waiters held by any other instance on the same connection.
 */
export function sharedWaiterRegistry(owner: object, namespace: string): WaiterRegistry {
  let byNamespace = shared.get(owner);
  if (!byNamespace) {
    byNamespace = new Map();
    shared.set(owner, byNamespace);
  }
  let registry = byNamespace.get(namespace);
  if (!registry) {
    registry = new WaiterRegistry();
    byNamespace.set(namespace, registry);
  }
  return registry;
}
