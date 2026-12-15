type Observation = { png: Uint8Array; isCurrent: () => boolean };
type Lease = Observation & { signal: AbortSignal; dispose: () => void };
const observations = new WeakMap<object, Lease>();
const LIFETIME_MS = 20_000;

/**
 * Host only. Transfer ownership of the bytes, including responsibility for erasing them.
 * Neither JSON nor a structured clone can carry this authority across a process boundary.
 */
export function computerObservation({ png, isCurrent }: Observation): unknown {
  const token = Object.freeze({
    toJSON() {
      throw new Error("A computer observation cannot be serialized");
    },
  });
  const expiry = new AbortController();
  const deadline = performance.now() + LIFETIME_MS;
  const dispose = () => {
    observations.delete(token);
    clearTimeout(timer);
    png.fill(0);
    expiry.abort();
  };
  // Also erase an abandoned result, e.g. when capture completes after its caller has left.
  const timer = setTimeout(dispose, LIFETIME_MS);
  timer.unref();
  observations.set(token, {
    png,
    isCurrent: () => !expiry.signal.aborted && performance.now() < deadline && isCurrent() === true,
    signal: expiry.signal,
    dispose,
  });
  return token;
}

/** Claim synchronously, once. Ordinary data never enters the callback. */
export function consumeComputerObservation<T>(
  value: unknown,
  use: (input: Observation & { signal: AbortSignal }) => Promise<T>,
): Promise<T> | undefined {
  if (!value || typeof value !== "object") return;
  const lease = observations.get(value);
  if (!lease) return;
  observations.delete(value);
  return (async () => {
    try {
      return await use(lease);
    } finally {
      lease.dispose();
    }
  })();
}
