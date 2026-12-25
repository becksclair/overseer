/** Runs once what was just rendered is on the screen. Nothing is painted in a hidden window. */
const afterPaint = (run: () => void) =>
  requestAnimationFrame(() => requestAnimationFrame(() => run()));

/**
 * Tells what the owner had in front of them, as opposed to what the app only received: the newest
 * event of each leg, once it was painted while `showing()` says that the end of the conversation is
 * in view.
 */
export function createSeenReporter(options: {
  showing: () => boolean;
  report: (sessionId: string, sequence: number) => void;
  afterPaint?: (run: () => void) => void;
}) {
  /** The newest event of each leg that is still to be reported. */
  const latest = new Map<string, number>();
  let waiting = false;
  /** Call it whenever the conversation may have come into view. */
  function check() {
    if (waiting || !latest.size || !options.showing()) return;
    waiting = true;
    const shown = Array.from(latest);
    (options.afterPaint ?? afterPaint)(() => {
      waiting = false;
      if (options.showing())
        for (const [sessionId, sequence] of shown) {
          if (!latest.has(sessionId)) continue;
          if (latest.get(sessionId) === sequence) latest.delete(sessionId);
          options.report(sessionId, sequence);
        }
      check();
    });
  }
  return {
    check,
    /** Call it once the event was handed to the conversation. */
    received(sessionId: string, sequence: number) {
      latest.set(sessionId, sequence);
      check();
    },
    /** The chat does not show any of it any more. */
    clear: () => latest.clear(),
  };
}
