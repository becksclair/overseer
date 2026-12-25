import { describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import type { InputRegionController, InputRegionResult } from "electron-wayland-clickthrough";
import {
  BUBBLE_HEIGHT,
  BUBBLE_WIDTH,
  COMPACT_BUBBLE_HEIGHT,
  COMPACT_BUBBLE_SNAPSHOT_HEIGHT,
  COMPACT_BUBBLE_WIDTH,
  createVoiceBubbleHost,
  resolveBubbleBounds,
  type BubbleBounds,
} from "./voice-bubble-host.ts";

ownClock();

function intersects(a: BubbleBounds, b: BubbleBounds): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function fixture(bootstrapStatus = "ready") {
  const calls: string[] = [];
  let bounds = { x: 0, y: 0, width: 451, height: 374 };
  const unseen: string[] = [];
  const controller: InputRegionController = {
    async set(rectangles) {
      if (rectangles.length === 0) return { status: "invalid", reason: "fixture" };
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
  const host = createVoiceBubbleHost(window, controller, (reason) => {
    unseen.push(reason);
    host.setLayout({ cameraVisible: false });
  });
  return { host, calls, unseen, getBounds: () => bounds };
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

  test("positions compact bubble window bounds in bottom-right clear of centered macOS sheets", () => {
    // 1440x900 display with menu bar (25px) and Dock (75px) -> workArea bottom at y=825.
    const workArea = { x: 0, y: 25, width: 1440, height: 800 };
    const saveSheet = { x: 280, y: 200, width: 880, height: 452 }; // bottom y=652
    const exportModal = { x: 206, y: 240, width: 1028, height: 448 }; // bottom y=688

    const compactBounds = resolveBubbleBounds(workArea, {
      compact: true,
      snapshotVisible: false,
    });
    expect(compactBounds).toEqual({
      x: 1116,
      y: 765,
      width: COMPACT_BUBBLE_WIDTH,
      height: COMPACT_BUBBLE_HEIGHT,
    });
    expect(intersects(compactBounds, saveSheet)).toBe(false);
    expect(intersects(compactBounds, exportModal)).toBe(false);

    const compactWithSnapshot = resolveBubbleBounds(workArea, {
      compact: true,
      snapshotVisible: true,
    });
    expect(compactWithSnapshot).toEqual({
      x: 1116,
      y: 729,
      width: COMPACT_BUBBLE_WIDTH,
      height: COMPACT_BUBBLE_SNAPSHOT_HEIGHT,
    });
    expect(intersects(compactWithSnapshot, saveSheet)).toBe(false);
    expect(intersects(compactWithSnapshot, exportModal)).toBe(false);

    // Clamps cleanly inside tiny work areas.
    const tiny = resolveBubbleBounds(
      { x: 10, y: 30, width: 240, height: 60 },
      { compact: true, snapshotVisible: true },
    );
    expect(tiny.x).toBeGreaterThanOrEqual(10);
    expect(tiny.y).toBeGreaterThanOrEqual(30);
    expect(tiny.width).toBe(240);
    expect(tiny.height).toBe(60);

    // Off / Linux default geometry is unchanged even when snapshot is visible.
    expect(resolveBubbleBounds(workArea, { compact: false, snapshotVisible: true })).toEqual({
      x: 965,
      y: 427,
      width: BUBBLE_WIDTH,
      height: BUBBLE_HEIGHT,
    });

    // Analysis Mode adds a row in compact bounds, stacking cleanly with snapshot and camera rows.
    const compactAnalysisOnly = resolveBubbleBounds(workArea, {
      compact: true,
      snapshotVisible: false,
      analysisVisible: true,
    });
    expect(compactAnalysisOnly.height).toBe(COMPACT_BUBBLE_SNAPSHOT_HEIGHT);
    const compactAllRows = resolveBubbleBounds(workArea, {
      compact: true,
      snapshotVisible: true,
      cameraVisible: true,
      analysisVisible: true,
    });
    expect(compactAllRows.height).toBe(
      COMPACT_BUBBLE_HEIGHT + 3 * (COMPACT_BUBBLE_SNAPSHOT_HEIGHT - COMPACT_BUBBLE_HEIGHT),
    );
  });

  test("makes room for the camera row under the compact bar, with or without a snapshot row", () => {
    const workArea = { x: 0, y: 25, width: 1440, height: 800 };
    const height = (layout: { snapshotVisible: boolean; cameraVisible?: boolean }) =>
      resolveBubbleBounds(workArea, { compact: true, ...layout }).height;
    expect(height({ snapshotVisible: false })).toBe(COMPACT_BUBBLE_HEIGHT);
    expect(height({ snapshotVisible: false, cameraVisible: true })).toBe(
      COMPACT_BUBBLE_SNAPSHOT_HEIGHT,
    );
    expect(height({ snapshotVisible: true, cameraVisible: true })).toBe(
      COMPACT_BUBBLE_HEIGHT + 2 * (COMPACT_BUBBLE_SNAPSHOT_HEIGHT - COMPACT_BUBBLE_HEIGHT),
    );
    // The default bubble already has room for it.
    expect(
      resolveBubbleBounds(workArea, { compact: false, snapshotVisible: true, cameraVisible: true }),
    ).toEqual({ x: 965, y: 427, width: BUBBLE_WIDTH, height: BUBBLE_HEIGHT });
  });

  test("a camera coming on brings back a bubble that was hidden", async () => {
    const { host } = fixture();
    await host.enter({ x: 0, y: 25, width: 1440, height: 800 }, false);
    await host.setRegions([{ x: 0, y: 0, width: 10, height: 10 }]);
    host.hide();
    host.setLayout({ snapshotVisible: true });
    expect(host.visible()).toBe(false);
    host.setLayout({ cameraVisible: true });
    expect(host.visible()).toBe(true);
  });

  test("turns the camera off whenever the bubble could no longer show it", async () => {
    const region = [{ x: 0, y: 0, width: 10, height: 10 }];
    const ways: Array<[string, (host: ReturnType<typeof fixture>["host"]) => unknown]> = [
      ["user", (host) => host.hide()],
      ["indicator-lost", (host) => host.exit()],
      ["indicator-lost", (host) => host.dispose()],
      ["indicator-lost", (host) => host.setRegions([])],
    ];
    for (const [reason, lose] of ways) {
      const { host, unseen } = fixture();
      expect(host.canShowCamera()).toBe(false);
      await host.enter({ x: 0, y: 25, width: 1440, height: 800 }, false);
      await host.setRegions(region);
      expect(host.canShowCamera()).toBe(true);
      host.setLayout({ cameraVisible: true });
      expect(unseen).toEqual([]);
      await lose(host);
      expect(unseen).toEqual([reason]);
    }
  });

  test("switches compact layout on and off mid-call without stealing focus or breaking hide/auto-hide", async () => {
    const { host, calls, getBounds } = fixture();
    const workArea = { x: 0, y: 25, width: 1440, height: 800 };

    await host.enter(workArea, false);
    await host.setRegions([{ x: 4, y: 4, width: 300, height: 40 }]);
    expect(host.visible()).toBe(true);
    expect(getBounds()).toEqual({ x: 965, y: 427, width: 451, height: 374 });

    const beforeSwitch = calls.length;
    host.setLayout({ compact: true });
    expect(getBounds()).toEqual({ x: 1116, y: 765, width: 312, height: 48 });
    expect(host.visible()).toBe(true);
    expect(calls.slice(beforeSwitch)).toEqual(["bounds:312x48"]);

    // Snapshot row expands and contracts compact bounds cleanly with no focus steal.
    const beforeSnap = calls.length;
    host.setLayout({ snapshotVisible: true });
    expect(getBounds()).toEqual({ x: 1116, y: 729, width: 312, height: 84 });
    host.setLayout({ snapshotVisible: false });
    expect(getBounds()).toEqual({ x: 1116, y: 765, width: 312, height: 48 });
    expect(calls.slice(beforeSnap)).toEqual(["bounds:312x84", "bounds:312x48"]);

    // User-hidden stays hidden across mid-call compact off/on transitions.
    expect(host.hide()).toEqual({ available: true });
    expect(host.visible()).toBe(false);
    const beforeHiddenSwitch = calls.length;
    host.setLayout({ compact: false });
    host.setLayout({ compact: true });
    expect(host.visible()).toBe(false);
    expect(calls.slice(beforeHiddenSwitch)).toEqual(["bounds:451x374", "bounds:312x48"]);
    expect(calls.slice(beforeHiddenSwitch)).not.toContain("show");
    expect(calls.slice(beforeHiddenSwitch)).not.toContain("show-inactive");

    // Auto-hide while main window focused is preserved when compact switches off.
    expect(host.show()).toEqual({ available: true });
    host.setMainWindowFocused(true);
    expect(host.visible()).toBe(false);
    const beforeFocusedSwitch = calls.length;
    host.setLayout({ compact: false });
    expect(host.visible()).toBe(false);
    expect(getBounds()).toEqual({ x: 965, y: 427, width: 451, height: 374 });
    expect(calls.slice(beforeFocusedSwitch)).toEqual(["bounds:451x374"]);
  });

  test("enters directly in compact bounds when Mac Computer Use is already on before call start", async () => {
    const { host, calls, getBounds } = fixture();
    const workArea = { x: 0, y: 25, width: 1440, height: 800 };

    host.setLayout({ compact: true });
    expect(calls).toEqual([]);

    await host.enter(workArea, false);
    expect(getBounds()).toEqual({ x: 1116, y: 765, width: 312, height: 48 });
    expect(calls).not.toContain("bounds:451x374");
  });

  test("defers Wayland region submission while hidden and applies on mapped surface", async () => {
    const calls: string[] = [];
    let mapped = false;
    let shouldFailMappedSet = false;
    const controller: InputRegionController = {
      async set(rectangles) {
        calls.push(`set:${mapped}:${rectangles.length}`);
        if (!mapped || shouldFailMappedSet) {
          return { status: "unavailable", reason: "unmapped surface" };
        }
        return { status: "submitted", generation: 1, rectCount: rectangles.length };
      },
      async restore() {
        calls.push(`restore:${mapped}`);
        return mapped ? { status: "restored" } : { status: "unavailable", reason: "unmapped" };
      },
      async dispose() {
        return { status: "restored", disposed: true };
      },
      diagnostics: () => ({
        backend: "wayland-proxy",
        bootstrapStatus: "ready",
        capabilities: {
          maxRectangles: 128,
          emptyRegion: true,
          restore: true,
          observedRouting: false,
        },
        disposed: false,
        generation: 0,
        identified: mapped,
        lastError: null,
        lastResult: null,
      }),
    };
    const window = {
      hide: () => {
        mapped = false;
        calls.push("hide");
      },
      isDestroyed: () => false,
      setBounds: () => undefined,
      setFocusable: () => undefined,
      show: () => {
        mapped = true;
        calls.push("show");
      },
      showInactive: () => {
        mapped = true;
        calls.push("show-inactive");
      },
    };
    const host = createVoiceBubbleHost(window, controller, undefined, {
      requiresMappedSurface: true,
    });

    // Main window focused: enter + setRegions defers without calling native set while unmapped.
    expect(await host.enter({ x: 0, y: 0, width: 1280, height: 800 }, true)).toEqual({
      available: true,
    });
    expect(await host.setRegions([{ x: 10, y: 10, width: 40, height: 40 }])).toMatchObject({
      status: "submitted",
      rectCount: 1,
    });
    expect(mapped).toBe(false);
    expect(calls.filter((call) => call.startsWith("set:"))).toEqual([]);

    // Main window blurs: maps surface first, then submits stored rectangles.
    host.setMainWindowFocused(false);
    await Bun.sleep(10);
    expect(mapped).toBe(true);
    expect(host.visible()).toBe(true);
    expect(calls).toContain("show-inactive");
    expect(calls).toContain("set:true:1");

    // Exit restores before hiding while the Wayland surface is still mapped.
    expect(await host.exit()).toEqual({ available: true });
    expect(calls.indexOf("restore:true")).toBeLessThan(calls.lastIndexOf("hide"));

    // Fail closed if mapped surface identification fails after showing.
    shouldFailMappedSet = true;
    expect(await host.enter({ x: 0, y: 0, width: 1280, height: 800 }, false)).toEqual({
      available: true,
    });
    const failed = await host.setRegions([{ x: 10, y: 10, width: 40, height: 40 }]);
    expect(failed.status).toBe("unavailable");
    expect(host.visible()).toBe(false);
    expect(mapped).toBe(false);
    expect(await host.exit()).toEqual({ available: true });
  });

  test("ignores superseded Wayland region updates and tolerates window destruction during exit restore", async () => {
    let destroyed = false;
    let mapped = false;
    let hideCalls = 0;
    const controller: InputRegionController = {
      async set() {
        return { status: "superseded", generation: 1, reason: "newer generation" };
      },
      async restore() {
        destroyed = true;
        return { status: "restored" };
      },
      async dispose() {
        return { status: "restored", disposed: true };
      },
      diagnostics: () => ({
        backend: "wayland-proxy",
        bootstrapStatus: "ready",
        capabilities: {
          maxRectangles: 128,
          emptyRegion: true,
          restore: true,
          observedRouting: false,
        },
        disposed: false,
        generation: 1,
        identified: mapped,
        lastError: null,
        lastResult: null,
      }),
    };
    const window = {
      hide: () => {
        if (destroyed) throw new Error("Object has been destroyed");
        mapped = false;
        hideCalls += 1;
      },
      isDestroyed: () => destroyed,
      setBounds: () => undefined,
      setFocusable: () => {
        if (destroyed) throw new Error("Object has been destroyed");
      },
      show: () => {
        mapped = true;
      },
      showInactive: () => {
        mapped = true;
      },
    };
    const host = createVoiceBubbleHost(window, controller, undefined, {
      requiresMappedSurface: true,
    });

    await host.enter({ x: 0, y: 0, width: 1280, height: 800 }, false);
    const hideBefore = hideCalls;
    const superseded = await host.setRegions([{ x: 10, y: 10, width: 40, height: 40 }]);
    expect(superseded.status).toBe("superseded");
    expect(host.visible()).toBe(true);
    expect(hideCalls).toBe(hideBefore);

    // Window gets destroyed while restore() is awaiting -> exit must not throw on hide/setFocusable.
    expect(await host.exit()).toEqual({ available: true });
  });
});
