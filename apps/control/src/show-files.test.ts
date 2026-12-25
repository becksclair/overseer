import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { publishAndWatch, type SeenListeners } from "./show-files.ts";

ownClock();

test("only the owner's own app, having shown this far, counts as on screen", async () => {
  const listeners: SeenListeners = new Set();
  const report = (id: string, through: number) => listeners.forEach((tell) => tell(id, through));
  const watch = (signal?: AbortSignal) => publishAndWatch("mine", () => 7, listeners, signal, 20);

  const seen = watch();
  report("other", 9);
  report("mine", 6);
  expect(listeners.size).toBe(1);
  report("mine", 7);
  expect(await seen).toBe(true);

  expect(await watch()).toBe(false);
  const stop = new AbortController();
  const stopped = watch(stop.signal);
  stop.abort();
  expect(await stopped).toBe(false);
  const failing = publishAndWatch(
    "mine",
    () => {
      throw new Error("full");
    },
    listeners,
  );
  await expect(failing).rejects.toThrow("full");
  expect(listeners.size).toBe(0);
});
