import { expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { InlineSceneWatches } from "./inline-scene-watches.ts";

test("a static scene checks on the host, only fresh phone measurements renew its layout", async () => {
  using clock = stoppedClock();
  const changes: string[] = [];
  const watches = new InlineSceneWatches((id) => changes.push(id));
  let reads = 0,
    observations = 0;
  let same = true;
  const watch = watches.open(
    "scene",
    () => true,
    () => observations++,
    async () => {
      reads++;
      return same;
    },
  );
  for (let i = 0; i < 30; i++) {
    await clock.pass(2000);
    watches.here(watch);
  }
  expect([reads, observations, changes.length]).toEqual([30, 30, 0]);
  same = false;
  await clock.pass(2000);
  expect(changes).toEqual([watch]);
  // The phone lost the change hint. A stale renewal asks it to read again.
  watches.here(watch);
  expect(changes).toEqual([watch, watch]);
  expect(observations).toBe(30);
  const old = watches.open(
    "scene",
    () => true,
    () => observations++,
    async () => true,
  );
  await clock.pass(5000);
  watches.here(old);
  expect(changes.at(-1)).toBe(old);
  expect(observations).toBe(30);
});

test("clearing, closing and losing access cannot renew or complete a stale read", async () => {
  using clock = stoppedClock();
  const changes: string[] = [];
  const watches = new InlineSceneWatches((id) => changes.push(id));
  const pending = Promise.withResolvers<boolean>();
  let observations = 0;
  let current = true;
  const signals: AbortSignal[] = [];
  const open = () =>
    watches.open(
      "scene",
      () => current,
      () => observations++,
      async (signal) => {
        signals.push(signal);
        return pending.promise;
      },
    );
  open();
  await clock.pass(2000);
  watches.clear("scene");
  open();
  await clock.pass(2000);
  watches.close();
  pending.resolve(false);
  await clock.pass(0);
  expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  expect(changes).toEqual([]);
  const last = open();
  current = false;
  watches.here(last);
  expect(observations).toBe(0);
  expect(changes).toEqual([last]);
});
