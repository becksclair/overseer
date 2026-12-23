/** Runs once what was just rendered is on the screen. Nothing is painted in a hidden window. */
const afterPaint = (run: () => void) =>
  requestAnimationFrame(() => requestAnimationFrame(() => run()));

/**
 * Tells what the owner had in front of them, as opposed to what the app only received: the newest
 * event, once it was painted while `showing()` says that the end of the conversation is in view.
 */
export function createSeenReporter(options: {
  showing: () => boolean;
  report: (sessionId: string, sequence: number) => void;
  afterPaint?: (run: () => void) => void;
}) {
  let latest: { sessionId: string; sequence: number } | undefined;
  let reported: typeof latest;
  let waiting = false;
  /** Call it whenever the conversation may have come into view. */
  function check() {
    if (waiting || !latest || latest === reported || !options.showing()) return;
    waiting = true;
    const shown = latest;
    (options.afterPaint ?? afterPaint)(() => {
      waiting = false;
      if (shown.sessionId === latest?.sessionId && options.showing()) {
        reported = shown;
        options.report(shown.sessionId, shown.sequence);
      }
      if (latest !== shown) check();
    });
  }
  return {
    check,
    /** Call it once the event was handed to the conversation. */
    received(sessionId: string, sequence: number) {
      latest = { sessionId, sequence };
      check();
    },
  };
}
