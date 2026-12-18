import { expect, test } from "bun:test";
import { createAnalysisModeSwapQueue } from "./analysis-mode-swap.ts";

test("coalesces rapid Analysis Mode swaps, aborts superseded runs, and ignores stale generations", async () => {
  const started: Array<{ mode: "enter" | "exit"; generation: number }> = [];
  const completed: Array<{ mode: "enter" | "exit"; generation: number }> = [];
  const aborted: number[] = [];
  const errors: unknown[] = [];

  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const queue = createAnalysisModeSwapQueue({
    async perform(ctx) {
      started.push({ mode: ctx.mode, generation: ctx.generation });
      ctx.signal.addEventListener("abort", () => aborted.push(ctx.generation));
      if (ctx.generation === 1) {
        await firstGate;
      }
      if (!ctx.isCurrent()) return;
      completed.push({ mode: ctx.mode, generation: ctx.generation });
    },
    onError(error) {
      errors.push(error);
    },
  });

  // Invalid / duplicate / out-of-order generations are ignored.
  queue.schedule("enter", 0);
  queue.schedule("enter", -1);
  queue.schedule("enter", 1);
  expect(queue.isSwapping()).toBe(true);
  queue.schedule("enter", 1);

  // While gen 1 is in flight, exit(2) and enter(3) arrive; gen 2 should coalesce into gen 3.
  queue.schedule("exit", 2);
  queue.schedule("enter", 3);
  queue.schedule("exit", 2);

  expect(aborted).toEqual([1]);
  releaseFirst();
  await queue.idle();

  expect(started).toEqual([
    { mode: "enter", generation: 1 },
    { mode: "enter", generation: 3 },
  ]);
  expect(completed).toEqual([{ mode: "enter", generation: 3 }]);
  expect(errors).toEqual([]);
  expect(queue.isSwapping()).toBe(false);
});

test("reset cancels active swap, suppresses its error, and still drains a fresh call scheduled before old unwind finishes", async () => {
  const completed: Array<{ mode: "enter" | "exit"; generation: number }> = [];
  const errors: unknown[] = [];

  let releaseOld!: () => void;
  const oldGate = new Promise<void>((resolve) => {
    releaseOld = resolve;
  });

  let callCount = 0;
  const queue = createAnalysisModeSwapQueue({
    async perform(ctx) {
      const idx = ++callCount;
      if (idx === 1) {
        await oldGate;
        throw new Error("cancelled old swap error");
      }
      if (ctx.isCurrent()) {
        completed.push({ mode: ctx.mode, generation: ctx.generation });
      }
    },
    onError(error) {
      errors.push(error);
    },
  });

  queue.schedule("enter", 1);
  queue.reset();
  // Schedule gen 1 for the new call BEFORE the old aborted swap finishes unwinding.
  queue.schedule("enter", 1);
  expect(queue.isSwapping()).toBe(true);
  releaseOld();
  await queue.idle();
  expect(queue.isSwapping()).toBe(false);

  expect(errors).toEqual([]);
  expect(completed).toEqual([{ mode: "enter", generation: 1 }]);
});

test("reports onError only when the current active swap fails", async () => {
  const errors: Array<{ message: string; generation: number }> = [];
  const queue = createAnalysisModeSwapQueue({
    async perform() {
      throw new Error("network dropped");
    },
    onError(error, request) {
      errors.push({
        message: error instanceof Error ? error.message : String(error),
        generation: request.generation,
      });
    },
  });

  queue.schedule("exit", 4);
  await queue.idle();

  expect(errors).toEqual([{ message: "network dropped", generation: 4 }]);
});
