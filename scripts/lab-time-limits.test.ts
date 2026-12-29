import { expect, test } from "bun:test";
import { ownClock } from "../packages/test-support/src/clock.ts";
import { labTimeLimits } from "./lab-time-limits.ts";

ownClock();

test("a time limit stands still while a request is booked, and goes on after it", async () => {
  const clock = labTimeLimits();
  const signal = clock.any([clock.timeout(4_000)]);
  await Bun.sleep(1_000);
  await clock.stopped(signal, () => Bun.sleep(10_000));
  await Bun.sleep(2_900);
  expect(signal.aborted).toBe(false);
  // Booked again, with another one of the same limit beside it.
  await Promise.all([
    clock.stopped(signal, () => Bun.sleep(5_000)),
    clock.stopped(signal, () => Bun.sleep(9_000)),
  ]);
  expect(signal.aborted).toBe(false);
  await Bun.sleep(200);
  expect(signal.reason).toMatchObject({ name: "TimeoutError" });
});

test("whoever gives a request up is heard while it is booked, and a booking that fails says so", async () => {
  const clock = labTimeLimits();
  const call = new AbortController();
  const signal = clock.any([clock.timeout(4_000), call.signal]);
  const booking = clock.stopped(signal, async () => {
    await Bun.sleep(1_000);
    throw new Error("No room");
  });
  call.abort("hung up");
  expect(signal.reason).toBe("hung up");
  expect(booking).rejects.toThrow("No room");
  await booking.catch(() => {});
  // A signal without a limit of ours is none of its business.
  expect(await clock.stopped(AbortSignal.abort(), async () => "booked")).toBe("booked");
});
