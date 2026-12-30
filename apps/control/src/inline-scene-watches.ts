import { randomBytes } from "node:crypto";

/** A short reference to one immutable layout on one authenticated control socket.
 * Only another observation from the phone can renew it. Reads never extend visibility. */
export class InlineSceneWatches {
  readonly #entries = new Map<string, { id: string; renew(): boolean; stop(): void }>();

  constructor(private readonly changed: (watch: string) => void) {}

  clear(id: string) {
    for (const entry of this.#entries.values()) if (entry.id === id) entry.stop();
  }

  open(
    id: string,
    current: () => boolean,
    observe: () => void,
    unchanged: (signal: AbortSignal) => Promise<boolean>,
  ) {
    const watch = randomBytes(16).toString("base64url");
    const abort = new AbortController();
    let seen = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    let expiry: ReturnType<typeof setTimeout>;
    const stop = () => {
      clearTimeout(timer);
      clearTimeout(expiry);
      this.#entries.delete(watch);
      abort.abort();
    };
    const invalidate = () => {
      stop();
      this.changed(watch);
    };
    const valid = () => Date.now() - seen < 5000 && current();
    const check = async () => {
      try {
        if (valid() && (await unchanged(abort.signal)) && !abort.signal.aborted && valid()) {
          timer = setTimeout(check, 2000).unref();
          return;
        }
      } catch {
        // The regular authorized read handles revocation, retries and unavailable scenes.
      }
      if (!abort.signal.aborted) invalidate();
    };
    const renew = () => {
      try {
        if (valid()) {
          observe();
          seen = Date.now();
          clearTimeout(expiry);
          expiry = setTimeout(stop, 5000).unref();
          return true;
        }
      } catch {
        // Access or the active call may change between successive observations.
      }
      invalidate();
      return false;
    };
    this.#entries.set(watch, { id, renew, stop });
    timer = setTimeout(check, 2000).unref();
    expiry = setTimeout(stop, 5000).unref();
    return watch;
  }

  here(watch: string) {
    const entry = this.#entries.get(watch);
    // A dropped hint must not silence the phone on an otherwise healthy connection.
    if (entry) return entry.renew();
    this.changed(watch);
    return false;
  }

  close() {
    for (const entry of this.#entries.values()) entry.stop();
  }
}
