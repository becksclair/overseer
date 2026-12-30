import { CapacitorHttp } from "@capacitor/core";

/** Watches the same public health endpoint as the desktop client. */
export function watchServiceHealth(
  origin: string,
  report: (online: boolean) => void,
  healthyControl: () => boolean,
  get = CapacitorHttp.get,
) {
  const url = new URL("/health", origin).href;
  const intervalMs = 2_000;
  let active = true;
  let pending: Promise<void> | undefined;

  async function check() {
    // Native HTTP times out connection and reads separately. Bound the whole probe as well.
    let expired = false;
    const deadline = setTimeout(() => {
      expired = true;
      if (active) report(false);
    }, intervalMs);
    try {
      const { status, data } = await get({
        url,
        connectTimeout: intervalMs,
        readTimeout: intervalMs,
        responseType: "json",
      });
      if (active && !expired) report(status >= 200 && status < 300 && data?.ok === true);
    } catch {
      if (active && !expired) report(false);
    } finally {
      clearTimeout(deadline);
    }
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  let needsProbe = false;
  // The native socket watches its own liveness, even when the conversation is silent.
  function controlChanged() {
    if (!active || (!needsProbe && healthyControl())) {
      clearInterval(timer);
      timer = undefined;
    } else {
      timer ??= setInterval(poll, intervalMs);
    }
  }
  function poll() {
    if (!active || pending) return;
    needsProbe = false;
    pending = check().finally(() => {
      pending = undefined;
      controlChanged();
    });
  }
  controlChanged();
  if (timer !== undefined) poll();
  return {
    controlChanged,
    conversationReadFailed() {
      // New HTTP connections can fail while an established socket keeps delivering replies.
      needsProbe = true;
      controlChanged();
    },
    stop() {
      active = false;
      clearInterval(timer);
      // CapacitorHttp cannot abort a probe. Let sign-out wait for its bounded read.
      return pending;
    },
  };
}
