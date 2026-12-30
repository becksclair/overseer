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

test("one static in-call layout replaces both HTTP polls, with immediate change and lost-send recovery", async () => {
  jest.useFakeTimers({ now: 0 });
  let left = 10;
  const item = {
    dataset: { sceneItem: "one" },
    getBoundingClientRect: () => ({ left, top: 10, right: 80, bottom: 80 }),
    contains: () => true,
  };
  const globals = {
    window: globalThis.window,
    innerWidth: globalThis.innerWidth,
    innerHeight: globalThis.innerHeight,
    ResizeObserver: globalThis.ResizeObserver,
  };
  Object.assign(globalThis, {
    window: new EventTarget(),
    innerWidth: 100,
    innerHeight: 100,
    document: Object.assign(new EventTarget(), { elementFromPoint: () => item }),
    ResizeObserver: class {
      observe() {}
    },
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
  const state = { connection: {}, onCall: true, covered: false };
  const id = crypto.randomUUID();
  let reads = 0,
    layouts = 0,
    renewals = 0,
    online = true;
  let changed!: () => void;
  let receipt!: () => void;
  let acknowledge = true;
  const activity: ChatTimelineOptions["sceneActivity"] = {
    read: () => state,
    subscribe: () => () => {},
    onConversationChange: () => () => {},
    refused: () => false,
    watchLayout(_, notify, seen) {
      changed = notify;
      receipt = seen;
      return {
        renew: async () => {
          renewals++;
          if (acknowledge) seen();
          return online;
        },
        stop() {},
      };
    },
  };
  const request: NonNullable<ChatTimelineOptions["apparition"]> = async (input) => {
    if ("type" in input) {
      layouts++;
      return { ok: true, watch: crypto.randomUUID() };
    }
    reads++;
    return input.revision
      ? { unchanged: true }
      : {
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
        };
  };
  try {
    const shown = mountComponent(
      () => {
        const view = ApparitionScene({ id, request, activity })!;
        view.props.ref.current = {
          closest: () => null,
          checkVisibility: () => true,
          querySelectorAll: () => [item],
        };
        return view;
      },
      {},
      { effects: true },
    );
    shown.render();
    await pass(0);
    shown.render();
    await pass(100);
    await pass(2000);
    expect([reads, layouts]).toEqual([2, 1]);
    for (let i = 0; i < 30; i++) await pass(2000);
    expect([reads, layouts, renewals]).toEqual([2, 1, 31]);
    changed();
    await pass(0);
    expect(reads).toBe(3);
    await pass(2000);
    expect(layouts).toBe(2);
    left = 30;
    await pass(2000);
    expect(layouts).toBe(3);
    // A scroll with identical bounds can beat a perfectly healthy receipt.
    acknowledge = false;
    await pass(2000);
    const waiting = [reads, layouts, renewals];
    window.dispatchEvent(new Event("scroll"));
    await pass(100);
    expect([reads, layouts, renewals]).toEqual(waiting);
    receipt();
    window.dispatchEvent(new Event("scroll"));
    await pass(100);
    expect([reads, layouts, renewals]).toEqual(waiting);
    await pass(1800);
    expect(renewals).toBe(waiting[2]! + 1);
    // A genuinely lost receipt still falls back at the next heartbeat,
    // even if a scroll already scheduled the measurement.
    await pass(1850);
    window.dispatchEvent(new Event("scroll"));
    await pass(150);
    expect(layouts).toBe(4);
    await pass(2000);
    // Changed bounds must not wait for a receipt.
    left = 40;
    window.dispatchEvent(new Event("scroll"));
    await pass(100);
    expect(layouts).toBe(5);
    online = false;
    const before = reads;
    await pass(2000);
    expect(reads).toBeGreaterThan(before);
  } finally {
    Object.assign(globalThis, globals);
  }
});
