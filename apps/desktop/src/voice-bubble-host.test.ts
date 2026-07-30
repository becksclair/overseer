import { describe, expect, test } from "bun:test";
import type { InputRegionController, InputRegionResult } from "electron-wayland-clickthrough";
import { createVoiceBubbleHost } from "./voice-bubble-host.ts";

function fixture(bootstrapStatus = "ready") {
  const calls: string[] = [];
  let bounds = { x: 0, y: 0, width: 451, height: 374 };
  const controller: InputRegionController = {
    async set(rectangles) {
      return { status: "submitted", generation: 1, rectCount: rectangles.length };
    },
    async restore() {
      calls.push("restore");
      return { status: "restored" };
    },
    async dispose() {
      calls.push("dispose");
      return { status: "restored", disposed: true };
    },
    diagnostics: () => ({
      backend: "wayland-proxy",
      bootstrapStatus,
      capabilities: {
        maxRectangles: 128,
        emptyRegion: true,
        restore: true,
        observedRouting: false,
      },
      disposed: false,
      generation: 0,
      identified: false,
      lastError: bootstrapStatus === "ready" ? null : "unavailable fixture",
      lastResult: null,
    }),
  };
  const window = {
    hide: () => calls.push("hide"),
    isDestroyed: () => false,
    setBounds: (next: typeof bounds) => {
      bounds = next;
      calls.push(`bounds:${next.width}x${next.height}`);
    },
    setFocusable: (focusable: boolean) => calls.push(`focusable:${focusable}`),
    show: () => calls.push("show"),
    showInactive: () => calls.push("show-inactive"),
  };
  return { host: createVoiceBubbleHost(window, controller), calls, getBounds: () => bounds };
}

describe("voice bubble host", () => {
  test("keeps the separate bubble hidden while the main window is focused", async () => {
    const { host, calls, getBounds } = fixture();
    expect(await host.enter({ x: 0, y: 0, width: 1707, height: 1067 }, true)).toEqual({
      available: true,
    });
    expect(getBounds()).toEqual({ x: 1232, y: 669, width: 451, height: 374 });
    expect(calls).toContain("hide");
    expect(calls).not.toContain("show-inactive");

    host.setMainWindowFocused(false);
    expect(calls.at(-1)).toBe("hide");
    await host.setRegions([{ x: 1, y: 2, width: 30, height: 40 }]);
    expect(calls.at(-1)).toBe("show-inactive");
    expect(calls).toContain("focusable:false");
    host.setMainWindowFocused(true);
    expect(calls.at(-1)).toBe("hide");
  });

  test("supports explicit hide/show and restores input ownership on exit", async () => {
    const { host, calls } = fixture();
    await host.enter({ x: 0, y: 0, width: 1000, height: 800 }, false);
    expect(calls.at(-1)).toBe("hide");
    await host.setRegions([{ x: 1, y: 2, width: 30, height: 40 }]);
    expect(calls.at(-1)).toBe("show-inactive");
    expect(host.hide()).toEqual({ available: true });
    host.setMainWindowFocused(false);
    expect(calls.at(-1)).toBe("hide");
    expect(host.show()).toEqual({ available: true });
    expect(calls.at(-1)).toBe("show");
    expect(calls).toContain("focusable:true");
    expect(await host.exit()).toEqual({ available: true });
    expect(calls).toContain("restore");
  });

  test("refuses explicit show until the current entry has submitted regions", async () => {
    const { host, calls } = fixture();
    await host.enter({ x: 0, y: 0, width: 1000, height: 800 }, false);
    expect(host.show()).toEqual({
      available: false,
      reason: "voice bubble input regions are not ready",
    });
    expect(calls).not.toContain("show");
    await host.setRegions([{ x: 1, y: 2, width: 30, height: 40 }]);
    expect(host.show()).toEqual({ available: true });
    expect(calls.at(-1)).toBe("show");
  });

  test("fails closed before showing when early bootstrap is unavailable", async () => {
    const { host, calls } = fixture("unsupported");
    expect(await host.enter({ x: 0, y: 0, width: 1000, height: 800 }, false)).toEqual({
      available: false,
      reason: "unavailable fixture",
    });
    expect(calls).toEqual([]);
  });

  test("closes region admission before restore", async () => {
    const { host } = fixture();
    await host.enter({ x: 0, y: 0, width: 1000, height: 800 }, false);
    const update = host.setRegions([{ x: 1, y: 2, width: 3, height: 4 }]);
    const restore = host.exit();
    const lateUpdate = host.setRegions([{ x: 5, y: 6, width: 7, height: 8 }]);
    expect(await update).toMatchObject({ status: "invalid" } satisfies Partial<InputRegionResult>);
    expect(await restore).toEqual({ available: true });
    expect(await lateUpdate).toMatchObject({ status: "invalid" });
  });

  test("disposes input ownership and clears visible state on renderer loss", async () => {
    const { host, calls } = fixture();
    await host.enter({ x: 0, y: 0, width: 1000, height: 800 }, false);
    expect(host.active()).toBe(true);
    await host.setRegions([{ x: 1, y: 2, width: 30, height: 40 }]);
    expect(host.visible()).toBe(true);
    expect(await host.dispose()).toMatchObject({ status: "restored", disposed: true });
    expect(host.active()).toBe(false);
    expect(host.visible()).toBe(false);
    expect(calls).toContain("dispose");
    expect(calls.at(-1)).toBe("dispose");
  });
});
