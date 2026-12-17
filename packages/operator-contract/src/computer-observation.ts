type Observation = { png: Uint8Array; isCurrent: () => boolean };
type DesktopObservation = { png?: Uint8Array; data: unknown; isCurrent: () => boolean };
type Live<T> = T & { signal: AbortSignal };
type Lease = Live<Observation | DesktopObservation> & { dispose: () => void };
const observations = new WeakMap<object, Lease>();
const LOOK_LIFETIME_MS = 20_000;
// A spoken interruption can hold the native desktop between steps. Keep the
// native observation deadline as the ceiling and revoke with the owner sooner.
const DESKTOP_LIFETIME_MS = 120_000;

/**
 * Host only. Transfer ownership of the bytes, including responsibility for erasing them.
 * Neither JSON nor a structured clone can carry this authority across a process boundary.
 */
export function computerObservation({ png, isCurrent }: Observation): unknown {
  return mint({ png, isCurrent }, LOOK_LIFETIME_MS);
}

/** A desktop result carries a single response, including refusals and text-only observations. */
export function desktopObservation({ png, data, isCurrent }: DesktopObservation): unknown {
  return mint({ png, data, isCurrent }, DESKTOP_LIFETIME_MS);
}

function mint(input: Observation | DesktopObservation, lifetimeMs: number) {
  const { png, isCurrent } = input;
  const token = Object.freeze({
    toJSON() {
      throw new Error("A computer observation cannot be serialized");
    },
  });
  const expiry = new AbortController();
  const deadline = performance.now() + lifetimeMs;
  const dispose = () => {
    observations.delete(token);
    clearTimeout(timer);
    png?.fill(0);
    expiry.abort();
  };
  // Also erase an abandoned result, e.g. when capture completes after its caller has left.
  const timer = setTimeout(dispose, lifetimeMs);
  timer.unref();
  observations.set(token, {
    ...input,
    isCurrent: () => !expiry.signal.aborted && performance.now() < deadline && isCurrent() === true,
    signal: expiry.signal,
    dispose,
  });
  return token;
}

/**
 * Host only, for the local diagnostics log. Reads the text of a result without its image and without
 * claiming it, so the operator still receives it. Undefined for ordinary values.
 */
export function describeComputerObservation(value: unknown): { data?: unknown } | undefined {
  const lease = value && typeof value === "object" ? observations.get(value) : undefined;
  return lease && ("data" in lease ? { data: lease.data } : {});
}

/** Claim synchronously, once. Ordinary data never enters the callback. */
export function consumeComputerObservation<T>(
  value: unknown,
  use: (input: Live<Observation>) => Promise<T>,
): Promise<T> | undefined;
export function consumeComputerObservation<T>(
  value: unknown,
  use: (input: Live<DesktopObservation>) => Promise<T>,
  kind: "desktop",
): Promise<T> | undefined;
export function consumeComputerObservation<T>(
  value: unknown,
  ...args:
    | [use: (input: Live<Observation>) => Promise<T>]
    | [use: (input: Live<DesktopObservation>) => Promise<T>, kind: "desktop"]
): Promise<T> | undefined {
  if (!value || typeof value !== "object") return;
  const lease = observations.get(value);
  if (!lease) return;
  observations.delete(value);
  return (async () => {
    try {
      if ("data" in lease) {
        if (args.length === 2 && args[1] === "desktop") return await args[0](lease);
      } else if (args.length === 1) return await args[0](lease);
      throw new Error("Wrong observation kind");
    } finally {
      lease.dispose();
    }
  })();
}
