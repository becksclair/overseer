/**
 * Test helper: milliseconds taken by the fastest of many runs. Slow code is slow
 * every time, while a busy machine only delays some runs, so limits can stay tight.
 */
export async function fastestOf(run: () => unknown, runs = 20) {
  let fastest = Infinity;
  for (let i = 0; i < runs; i += 1) {
    const started = performance.now();
    await run();
    fastest = Math.min(fastest, performance.now() - started);
  }
  return fastest;
}
