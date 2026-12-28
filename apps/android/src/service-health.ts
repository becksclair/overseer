import { CapacitorHttp } from "@capacitor/core";

/** Watches the same public health endpoint as the desktop client. */
export function watchServiceHealth(origin: string, report: (online: boolean) => void) {
  const url = new URL("/health", origin).href;
  const intervalMs = 2_000;
  let active = true;
  let pending: Promise<void> | undefined;

  async function check() {
    // Native HTTP times out connection and reads separately. Bound the whole probe as well.
    let expired = false;
    const deadline = window.setTimeout(() => {
      expired = true;
      if (active) report(false);
    }, intervalMs);
    try {
      const { status, data } = await CapacitorHttp.get({
        url,
        connectTimeout: intervalMs,
        readTimeout: intervalMs,
        responseType: "json",
      });
      if (active && !expired) report(status >= 200 && status < 300 && data?.ok === true);
    } catch {
      if (active && !expired) report(false);
    } finally {
      window.clearTimeout(deadline);
    }
  }

  function poll() {
    if (!active || pending) return;
    pending = check().finally(() => {
      pending = undefined;
    });
  }
  poll();
  const timer = window.setInterval(poll, intervalMs);
  return () => {
    active = false;
    window.clearInterval(timer);
    // CapacitorHttp cannot abort a probe. Let sign-out wait for its bounded read.
    return pending;
  };
}
