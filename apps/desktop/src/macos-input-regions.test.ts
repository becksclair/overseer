import { describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { createMacInputRegionController, type MacBubbleWindow } from "./macos-input-regions.ts";

ownClock();

function fakeWindow() {
  const calls: boolean[] = [];
  const listeners = new Set<() => void>();
  const window: MacBubbleWindow & { visible: boolean; emitShow(): void } = {
    visible: true,
    getContentBounds: () => ({ x: 100, y: 200, width: 451, height: 374 }),
    isDestroyed: () => false,
    isVisible() {
      return this.visible;
    },
    setIgnoreMouseEvents: (ignore) => {
      calls.push(ignore);
    },
    on: (_event, listener) => listeners.add(listener),
    removeListener: (_event, listener) => listeners.delete(listener),
    emitShow: () => listeners.forEach((listener) => listener()),
  };
  return { window, calls, listeners };
}

const END_BUTTON = { x: 300, y: 300, width: 80, height: 40 };

describe("macOS voice bubble input regions", () => {
  test("takes clicks only while the pointer is over a region", async () => {
    const { window, calls } = fakeWindow();
    let pointer = { x: 0, y: 0 };
    const controller = createMacInputRegionController(window, {
      cursor: () => pointer,
      pollMs: 5,
    });
    expect(controller.diagnostics().bootstrapStatus).toBe("ready");
    expect((await controller.set([END_BUTTON])).status).toBe("submitted");
    // Outside the window: click-through.
    expect(calls.at(-1)).toBe(true);
    // Over the End button (window-relative 320,320 -> screen 420,520): interactive.
    pointer = { x: 420, y: 520 };
    await Bun.sleep(20);
    expect(calls.at(-1)).toBe(false);
    // Over a transparent part of the bubble: click-through again.
    pointer = { x: 150, y: 250 };
    await Bun.sleep(20);
    expect(calls.at(-1)).toBe(true);
    await controller.dispose();
  });

  test("only toggles on changes, and re-applies after the window is shown", async () => {
    const { window, calls } = fakeWindow();
    const controller = createMacInputRegionController(window, {
      cursor: () => ({ x: 0, y: 0 }),
      pollMs: 5,
    });
    await controller.set([END_BUTTON]);
    await Bun.sleep(25);
    expect(calls).toEqual([true]);
    window.emitShow();
    expect(calls).toEqual([true, true]);
    await controller.dispose();
  });

  test("restore makes the whole window interactive and stops tracking", async () => {
    const { window, calls, listeners } = fakeWindow();
    const controller = createMacInputRegionController(window, {
      cursor: () => ({ x: 0, y: 0 }),
      pollMs: 5,
    });
    await controller.set([END_BUTTON]);
    expect((await controller.restore()).status).toBe("restored");
    expect(calls.at(-1)).toBe(false);
    expect(listeners.size).toBe(0);
    const count = calls.length;
    await Bun.sleep(20);
    expect(calls.length).toBe(count);
  });

  test("rejects malformed regions", async () => {
    const { window } = fakeWindow();
    const controller = createMacInputRegionController(window, { cursor: () => ({ x: 0, y: 0 }) });
    expect((await controller.set([{ ...END_BUTTON, width: Number.NaN }])).status).toBe("invalid");
    expect((await controller.set(Array.from({ length: 17 }, () => END_BUTTON))).status).toBe(
      "invalid",
    );
  });
});
