/**
 * Times that cross between the page and the main process are wall-clock milliseconds. On macOS
 * `performance.now()` stops during sleep in a page but not in the main process, so after a sleep
 * `performance.timeOrigin + performance.now()` differs between them by the time spent asleep.
 */
export const toWallTime = (at: number) => Date.now() + at - performance.now();
export const fromWallTime = (at: number) => performance.now() + at - Date.now();
