/**
 * Stops a stand-in provider's answers just before they end, so a test can act while the model is
 * still answering without racing it.
 */
export function answerPause() {
  let paused: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let reached = Promise.withResolvers<void>();
  let through = 0;
  let left = 0;
  return {
    /** Called as a request arrives: what its answer waits for before its end, if anything. */
    next(): (() => Promise<void>) | undefined {
      if (!paused || through-- > 0 || left-- <= 0) return;
      const { promise } = paused;
      const { resolve } = reached;
      return () => {
        resolve();
        return promise;
      };
    },
    controls: {
      /**
       * Later answers send everything but their end. The first `after` of them run through, and so
       * do those that follow `count` paused ones.
       */
      pause({ after = 0, count = Infinity } = {}) {
        paused ??= Promise.withResolvers<void>();
        reached = Promise.withResolvers<void>();
        through = after;
        left = count;
      },
      /** Resolves once a paused answer has sent all it can. */
      paused: () => reached.promise,
      /** Paused answers end, and later ones run through. */
      resume() {
        paused?.resolve();
        paused = undefined;
      },
    },
  };
}
