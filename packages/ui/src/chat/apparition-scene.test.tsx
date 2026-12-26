import { afterEach, expect, jest, test } from "bun:test";
import { mountComponent } from "../component-fixture.ts";
import { ApparitionScene } from "./apparition-scene.tsx";
import type { ChatTimelineOptions } from "./model.ts";

const { document, IntersectionObserver, MutationObserver } = globalThis;
afterEach(() => {
  jest.useRealTimers();
  Object.assign(globalThis, { document, IntersectionObserver, MutationObserver });
});

async function pass(ms: number) {
  jest.advanceTimersByTime(ms);
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test("an inline scene coalesces wakes with its timer and remembers one during a read", async () => {
  jest.useFakeTimers({ now: 0 });
  Object.assign(globalThis, {
    document: new EventTarget(),
    IntersectionObserver: class {
      constructor(private notify: (entries: { isIntersecting: boolean }[]) => void) {}
      observe() {
        this.notify([{ isIntersecting: true }]);
      }
    },
    MutationObserver: class {
      disconnect() {}
    },
  });
  const state = { connection: {}, onCall: false, covered: false };
  let wake!: () => void;
  const activity: ChatTimelineOptions["sceneActivity"] = {
    read: () => state,
    subscribe: () => () => {},
    onConversationChange(notify) {
      wake = notify;
      return () => {};
    },
    refused: () => false,
  };
  const id = crypto.randomUUID();
  const reads: number[] = [];
  const held = Promise.withResolvers<void>();
  const request = async () => {
    reads.push(Date.now());
    if (reads.length === 4) await held.promise;
    return reads.length === 1
      ? {
          id,
          revision: 1,
          title: "Lunch",
          body: "",
          presented: false,
          scene: {
            layout: "row",
            position: "center",
            motion: "none",
            items: [{ id: "one", title: "Garden" }],
          },
        }
      : { unchanged: true };
  };
  const shown = mountComponent(
    () => {
      const scene = ApparitionScene({ id, request, activity })!;
      scene.props.ref.current = { closest: () => null, checkVisibility: () => true };
      return scene;
    },
    {},
    { effects: true },
  );
  shown.render();
  await pass(0);
  await pass(2000);
  await pass(250);
  wake();
  wake();
  await pass(1749);
  expect(reads).toEqual([0, 2000]);
  await pass(1);
  expect(reads).toEqual([0, 2000, 4000]);
  // The old timer at six seconds is cancelled. A later wake can read immediately.
  await pass(2500);
  expect(reads).toHaveLength(3);
  wake();
  expect(reads.at(-1)).toBe(6500);
  await pass(1000);
  wake();
  wake();
  held.resolve();
  await pass(0);
  await pass(999);
  expect(reads).toHaveLength(4);
  await pass(1);
  await pass(3000);
  expect(reads).toEqual([0, 2000, 4000, 6500, 8500]);

  const before = reads.length;
  for (let second = 0; second < 60; second++) {
    await pass(1000);
    wake();
    await pass(0);
  }
  expect(reads.slice(before)).toEqual(Array.from({ length: 30 }, (_, i) => 12500 + i * 2000));
});
