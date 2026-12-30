/** A script's time limit. It stands still while the owner decides on a card. */
export function scriptClock(limitMs: number) {
  const expired = new AbortController();
  const expire = () =>
    expired.abort(new DOMException("The script ran out of time.", "TimeoutError"));
  let left = limitMs;
  let since = performance.now();
  let timer = setTimeout(expire, left);
  let holds = 0;
  let stopped = false;
  return {
    signal: expired.signal,
    /** Stops the clock until the returned function is called. */
    hold(): () => void {
      if (holds++ === 0) {
        clearTimeout(timer);
        left -= performance.now() - since;
      }
      return () => {
        if (--holds > 0 || stopped) return;
        since = performance.now();
        timer = setTimeout(expire, Math.max(0, left));
      };
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
