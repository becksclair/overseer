import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  computeOverlaySelectionRect,
  getElectronDisplayLayout,
  MIN_OVERLAY_SELECTION_PX,
  parseOverlaySelectionPayload,
  REGION_OVERLAY_ARG,
  REGION_OVERLAY_CANCEL_CHANNEL,
  REGION_OVERLAY_COMPLETE_CHANNEL,
  renderRegionOverlayHtml,
  selectLinuxRegionWithOverlay,
  type LinuxDisplayInfo,
  type LinuxRegionOverlayElectron,
  type OverlayBrowserWindowLike,
  type OverlayDisplayBounds,
} from "./linux-region-overlay.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

type Listener = (...args: unknown[]) => void;

class FakeEmitter {
  private listeners = new Map<string, Set<Listener>>();

  on(event: string, listener: Listener): void {
    let bucket = this.listeners.get(event);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(event, bucket);
    }
    bucket.add(listener);
  }

  once(event: string, listener: Listener): void {
    const wrapped: Listener = (...args) => {
      this.removeListener(event, wrapped);
      listener(...args);
    };
    this.on(event, wrapped);
  }

  removeListener(event: string, listener: Listener): void {
    this.listeners.get(event)?.delete(listener);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of Array.from(this.listeners.get(event) ?? [])) {
      listener(...args);
    }
  }

  listenerCount(event: string): number {
    return this.listeners.get(event)?.size ?? 0;
  }
}

function createFakeElectron(options: {
  displayBounds: OverlayDisplayBounds;
  scaleFactor?: number;
  mappedBounds?: OverlayDisplayBounds | (() => OverlayDisplayBounds) | null;
  matchedDisplay?: LinuxDisplayInfo | ((bounds: OverlayDisplayBounds) => LinuxDisplayInfo);
  allDisplays?: LinuxDisplayInfo[];
  emitReadyToShow?: boolean;
  loadFileError?: Error;
  loadFileSyncError?: Error;
  onceError?: Error;
  onLoadFile?: (ctx: {
    filePath: string;
    window: OverlayBrowserWindowLike & FakeEmitter;
    ipcMain: FakeEmitter;
  }) => void | Promise<void>;
}) {
  const ipcMain = new FakeEmitter();
  const createdOptions: Record<string, unknown>[] = [];
  const instances: Array<{
    window: OverlayBrowserWindowLike & FakeEmitter;
    shown: boolean;
    hidden: boolean;
    destroyed: boolean;
    loadedFile?: string;
  }> = [];

  class FakeBrowserWindow extends FakeEmitter implements OverlayBrowserWindowLike {
    webContents = Object.assign(new FakeEmitter(), {
      mainFrame: { frameId: 1 },
      setWindowOpenHandler: () => undefined,
    });
    private record: (typeof instances)[number];

    constructor(windowOptions: Record<string, unknown>) {
      super();
      createdOptions.push(windowOptions);
      this.record = {
        window: this,
        shown: false,
        hidden: false,
        destroyed: false,
      };
      instances.push(this.record);
      if (options.mappedBounds === null) {
        this.getBounds = undefined;
      }
    }

    override once(event: string, listener: Listener): void {
      if (options.onceError && event === "closed") {
        throw options.onceError;
      }
      super.once(event, listener);
    }

    isDestroyed(): boolean {
      return this.record.destroyed;
    }

    getBounds?: () => OverlayDisplayBounds = () => {
      if (typeof options.mappedBounds === "function") return options.mappedBounds();
      if (options.mappedBounds) return options.mappedBounds;
      return options.displayBounds;
    };

    loadFile(filePath: string): Promise<void> {
      this.record.loadedFile = filePath;
      if (options.loadFileSyncError) {
        throw options.loadFileSyncError;
      }
      if (options.loadFileError) {
        return Promise.reject(options.loadFileError);
      }
      return (async () => {
        if (options.emitReadyToShow !== false) {
          this.emit("ready-to-show");
        }
        await options.onLoadFile?.({ filePath, window: this, ipcMain });
      })();
    }

    show(): void {
      this.record.shown = true;
    }

    focus(): void {
      this.emit("focus");
    }

    hide(): void {
      this.record.hidden = true;
    }

    destroy(): void {
      this.record.destroyed = true;
    }

    setAlwaysOnTop(): void {}
    setVisibleOnAllWorkspaces(): void {}
  }

  const defaultDisplay: LinuxDisplayInfo = {
    bounds: options.displayBounds,
    scaleFactor: options.scaleFactor ?? 1,
  };

  const electron: LinuxRegionOverlayElectron = {
    app: { isReady: () => true },
    BrowserWindow: FakeBrowserWindow,
    ipcMain: {
      on: (channel, listener) => ipcMain.on(channel, listener as Listener),
      removeListener: (channel, listener) => ipcMain.removeListener(channel, listener as Listener),
    },
    screen: {
      getCursorScreenPoint: () => ({
        x: options.displayBounds.x + 10,
        y: options.displayBounds.y + 10,
      }),
      getDisplayNearestPoint: () => defaultDisplay,
      getDisplayMatching: (bounds) => {
        if (typeof options.matchedDisplay === "function") return options.matchedDisplay(bounds);
        return options.matchedDisplay ?? defaultDisplay;
      },
      getAllDisplays: () => options.allDisplays ?? [defaultDisplay],
    },
  };

  return { electron, ipcMain, createdOptions, instances };
}

describe("computeOverlaySelectionRect", () => {
  const primaryDisplay: OverlayDisplayBounds = { x: 0, y: 0, width: 1920, height: 1080 };
  const secondaryDisplay: OverlayDisplayBounds = { x: 1920, y: 120, width: 2560, height: 1440 };

  test("normalizes drag direction from any corner and maps DIP coordinates to global logical screen bounds", () => {
    const corners = [
      { startX: 100, startY: 200, endX: 400, endY: 500 },
      { startX: 400, startY: 500, endX: 100, endY: 200 },
      { startX: 400, startY: 200, endX: 100, endY: 500 },
      { startX: 100, startY: 500, endX: 400, endY: 200 },
    ];
    for (const drag of corners) {
      expect(
        computeOverlaySelectionRect({
          ...drag,
          displayBounds: secondaryDisplay,
          scaleFactor: 2,
        }),
      ).toEqual({
        x: 2020,
        y: 320,
        width: 300,
        height: 300,
      });
    }
  });

  test("handles negative monitor offsets and fractional rounding without -0", () => {
    const leftDisplay: OverlayDisplayBounds = { x: -1920, y: 0, width: 1920, height: 1080 };
    const rect = computeOverlaySelectionRect({
      startX: 10.4,
      startY: -0.2,
      endX: 110.6,
      endY: 80.3,
      displayBounds: leftDisplay,
      scaleFactor: 1.5,
    });
    expect(rect).toEqual({ x: -1910, y: 0, width: 101, height: 80 });
    expect(Object.is(rect?.y, 0)).toBe(true);
  });

  test("clamps out-of-bounds drags within displayBounds", () => {
    expect(
      computeOverlaySelectionRect({
        startX: -50,
        startY: -30,
        endX: 2500,
        endY: 1200,
        displayBounds: primaryDisplay,
      }),
    ).toEqual({
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
    });
  });

  test("rejects tiny (<8px), degenerate, out-of-bounds, and non-finite inputs", () => {
    expect(MIN_OVERLAY_SELECTION_PX).toBe(8);
    expect(
      computeOverlaySelectionRect({
        startX: 10,
        startY: 10,
        endX: 17,
        endY: 50,
        displayBounds: primaryDisplay,
      }),
    ).toBeNull();
    expect(
      computeOverlaySelectionRect({
        startX: 10,
        startY: 10,
        endX: 50,
        endY: 17,
        displayBounds: primaryDisplay,
      }),
    ).toBeNull();
    expect(
      computeOverlaySelectionRect({
        startX: -100,
        startY: -100,
        endX: -10,
        endY: -10,
        displayBounds: primaryDisplay,
      }),
    ).toBeNull();
    expect(
      computeOverlaySelectionRect({
        startX: Number.NaN,
        startY: 10,
        endX: 100,
        endY: 100,
        displayBounds: primaryDisplay,
      }),
    ).toBeNull();
    expect(
      computeOverlaySelectionRect({
        startX: 10,
        startY: 10,
        endX: 100,
        endY: 100,
        displayBounds: primaryDisplay,
        scaleFactor: 0,
      }),
    ).toBeNull();
    // Exactly 8x8 is the minimum accepted threshold (matching evaluateRegionEligibility).
    expect(
      computeOverlaySelectionRect({
        startX: 10,
        startY: 20,
        endX: 18,
        endY: 28,
        displayBounds: primaryDisplay,
      }),
    ).toEqual({ x: 10, y: 20, width: 8, height: 8 });
  });
});

describe("parseOverlaySelectionPayload", () => {
  test("accepts valid finite coordinates and rejects malformed payloads", () => {
    expect(parseOverlaySelectionPayload({ startX: 1, startY: 2, endX: 30, endY: 40 })).toEqual({
      startX: 1,
      startY: 2,
      endX: 30,
      endY: 40,
    });
    expect(parseOverlaySelectionPayload(null)).toBeNull();
    expect(parseOverlaySelectionPayload("1,2,3,4")).toBeNull();
    expect(parseOverlaySelectionPayload({ startX: 1, startY: 2, endX: "30", endY: 40 })).toBeNull();
    expect(
      parseOverlaySelectionPayload({ startX: 1, startY: Infinity, endX: 30, endY: 40 }),
    ).toBeNull();
  });
});

describe("renderRegionOverlayHtml", () => {
  test("generates strict nonce-gated CSP HTML with backdrop, crosshair, rubberband, badge, and sandboxed IPC", () => {
    const nonce = "dGVzdC1ub25jZS0xMjM=";
    const html = renderRegionOverlayHtml(nonce);

    expect(html).toContain(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">`,
    );
    expect(html).toContain(`<style nonce="${nonce}">`);
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain("rgba(0, 0, 0, 0.22)");
    expect(html).toContain("cursor: crosshair");
    expect(html).toContain("touch-action: none");
    expect(html).toContain("pointerdown");
    expect(html).toContain("pointermove");
    expect(html).toContain("pointerup");
    expect(html).toContain("pointercancel");
    expect(html).toContain("setPointerCapture(event.pointerId)");
    expect(html).toContain("releasePointerCapture");
    expect(html).not.toContain('"mousedown"');
    expect(html).not.toContain('"mouseup"');
    expect(html).toContain("Math.abs(endX - startX) < 8");
    expect(html).toContain("window.overseerRegionSelect");
    expect(html).toContain("bridge?.complete?.");
    expect(html).toContain("bridge?.cancel?.");
    expect(html).toContain('event.key === "Escape"');
    expect(html).toContain("contextmenu");
    // No inline HTML style attributes or inline event handlers under strict CSP.
    expect(html).not.toMatch(/\sstyle=/i);
    expect(html).not.toMatch(/\son[a-z]+=/i);
  });

  test("rejects unsafe or empty CSP nonces", () => {
    for (const badNonce of ["", "abc def", 'abc"def', "abc<script>", "abc;default-src *"]) {
      expect(() => renderRegionOverlayHtml(badNonce)).toThrow(RangeError);
    }
  });
});

describe("selectLinuxRegionWithOverlay", () => {
  test("returns undefined cleanly outside Electron or when preload bundle is missing", async () => {
    expect(await selectLinuxRegionWithOverlay()).toBeUndefined();

    const fake = createFakeElectron({
      displayBounds: { x: 0, y: 0, width: 1920, height: 1080 },
    });
    expect(
      await selectLinuxRegionWithOverlay({
        preloadPath: "/nonexistent/overseer-preload.cjs",
        electron: fake.electron,
      }),
    ).toBeUndefined();
  });

  test("opens sandboxed overlay with 0600 HTML file, enforces IPC sender check, returns rect, and cleans up", async () => {
    const dir = await makeTempDir("overseer-overlay-preload-");
    const preloadPath = path.join(dir, "preload.cjs");
    await writeFile(preloadPath, "// stub preload\n", { mode: 0o600 });
    await chmod(preloadPath, 0o600);

    let observedHtmlPath = "";
    let observedMode = 0;

    const fake = createFakeElectron({
      displayBounds: { x: 1920, y: 0, width: 2560, height: 1440 },
      scaleFactor: 1.5,
      onLoadFile: async ({ filePath, window, ipcMain }) => {
        observedHtmlPath = filePath;
        observedMode = (await stat(filePath)).mode & 0o777;

        // Spoofed IPC from another webContents must be ignored.
        ipcMain.emit(
          REGION_OVERLAY_COMPLETE_CHANNEL,
          { sender: { fake: true } },
          { startX: 0, startY: 0, endX: 999, endY: 999 },
        );

        // Missing senderFrame or spoofed subframe when mainFrame exists must also be ignored.
        ipcMain.emit(
          REGION_OVERLAY_COMPLETE_CHANNEL,
          { sender: window.webContents, senderFrame: undefined },
          { startX: 0, startY: 0, endX: 999, endY: 999 },
        );
        ipcMain.emit(
          REGION_OVERLAY_COMPLETE_CHANNEL,
          { sender: window.webContents, senderFrame: { frameId: 2 } },
          { startX: 0, startY: 0, endX: 999, endY: 999 },
        );

        // Authentic IPC from overlay.webContents + mainFrame completes selection.
        ipcMain.emit(
          REGION_OVERLAY_COMPLETE_CHANNEL,
          { sender: window.webContents, senderFrame: window.webContents.mainFrame },
          { startX: 300, startY: 400, endX: 100, endY: 200 },
        );
      },
    });

    const rect = await selectLinuxRegionWithOverlay({
      preloadPath,
      settleDelayMs: 5,
      electron: fake.electron,
    });

    expect(rect).toEqual({ x: 2020, y: 200, width: 200, height: 200 });
    expect(observedMode).toBe(0o600);
    expect(observedHtmlPath).not.toBe("");
    expect(existsSync(observedHtmlPath)).toBe(false);
    expect(existsSync(path.dirname(observedHtmlPath))).toBe(false);
    expect(fake.instances[0]?.destroyed).toBe(true);
    expect(fake.ipcMain.listenerCount(REGION_OVERLAY_COMPLETE_CHANNEL)).toBe(0);
    expect(fake.ipcMain.listenerCount(REGION_OVERLAY_CANCEL_CHANNEL)).toBe(0);
    expect(fake.createdOptions[0]).toMatchObject({
      x: 1920,
      y: 0,
      width: 2560,
      height: 1440,
      frame: false,
      transparent: true,
      fullscreen: true,
      fullscreenable: true,
      skipTaskbar: true,
      alwaysOnTop: true,
      webPreferences: {
        preload: preloadPath,
        additionalArguments: [REGION_OVERLAY_ARG],
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
  });

  test("returns null on cancel, blur after focus, or timeout and cleans up listeners", async () => {
    const dir = await makeTempDir("overseer-overlay-cancel-");
    const preloadPath = path.join(dir, "preload.cjs");
    await writeFile(preloadPath, "// stub preload\n", { mode: 0o600 });

    const cancelFake = createFakeElectron({
      displayBounds: { x: 0, y: 0, width: 1280, height: 720 },
      onLoadFile: ({ window, ipcMain }) => {
        ipcMain.emit(REGION_OVERLAY_CANCEL_CHANNEL, {
          sender: window.webContents,
          senderFrame: window.webContents.mainFrame,
        });
      },
    });
    expect(
      await selectLinuxRegionWithOverlay({
        preloadPath,
        settleDelayMs: 0,
        electron: cancelFake.electron,
      }),
    ).toBeNull();
    expect(cancelFake.ipcMain.listenerCount(REGION_OVERLAY_CANCEL_CHANNEL)).toBe(0);

    const blurFake = createFakeElectron({
      displayBounds: { x: 0, y: 0, width: 1280, height: 720 },
      onLoadFile: ({ window }) => {
        window.emit("blur");
      },
    });
    expect(
      await selectLinuxRegionWithOverlay({
        preloadPath,
        settleDelayMs: 0,
        electron: blurFake.electron,
      }),
    ).toBeNull();

    const timeoutFake = createFakeElectron({
      displayBounds: { x: 0, y: 0, width: 1280, height: 720 },
    });
    expect(
      await selectLinuxRegionWithOverlay({
        preloadPath,
        timeoutMs: 25,
        settleDelayMs: 0,
        electron: timeoutFake.electron,
      }),
    ).toBeNull();
    expect(timeoutFake.instances[0]?.destroyed).toBe(true);
  });

  test("falls back cleanly (returns undefined) when Wayland constrains overlay bounds to a panel-offset workArea or cannot verify bounds", async () => {
    const dir = await makeTempDir("overseer-overlay-panel-offset-");
    const preloadPath = path.join(dir, "preload.cjs");
    await writeFile(preloadPath, "// stub preload\n", { mode: 0o600 });

    let observedHtmlPath = "";
    const panelOffsetFake = createFakeElectron({
      displayBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      // Simulates GNOME top bar / KDE panel shifting the window to workArea (y + 32, height - 32).
      mappedBounds: { x: 0, y: 32, width: 1920, height: 1048 },
      onLoadFile: ({ filePath }) => {
        observedHtmlPath = filePath;
      },
    });

    const panelResult = await selectLinuxRegionWithOverlay({
      preloadPath,
      settleDelayMs: 0,
      electron: panelOffsetFake.electron,
    });
    expect(panelResult).toBeUndefined();
    expect(panelOffsetFake.instances[0]?.destroyed).toBe(true);
    expect(panelOffsetFake.ipcMain.listenerCount(REGION_OVERLAY_COMPLETE_CHANNEL)).toBe(0);
    expect(panelOffsetFake.ipcMain.listenerCount(REGION_OVERLAY_CANCEL_CHANNEL)).toBe(0);
    expect(observedHtmlPath).not.toBe("");
    expect(existsSync(observedHtmlPath)).toBe(false);

    // Missing getBounds() cannot be verified -> must fail closed to undefined fallback.
    const unverifiableFake = createFakeElectron({
      displayBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      mappedBounds: null,
    });
    expect(
      await selectLinuxRegionWithOverlay({
        preloadPath,
        settleDelayMs: 0,
        electron: unverifiableFake.electron,
      }),
    ).toBeUndefined();
    expect(unverifiableFake.instances[0]?.destroyed).toBe(true);

    // If Wayland maps the fullscreen overlay onto a different output cleanly, reconcile to that output.
    const secondaryDisplay: LinuxDisplayInfo = {
      bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
      scaleFactor: 2,
    };
    const reconciledFake = createFakeElectron({
      displayBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      mappedBounds: { x: -1919, y: 0, width: 1920, height: 1080 },
      matchedDisplay: secondaryDisplay,
      onLoadFile: ({ window, ipcMain }) => {
        ipcMain.emit(
          REGION_OVERLAY_COMPLETE_CHANNEL,
          { sender: window.webContents, senderFrame: window.webContents.mainFrame },
          { startX: 100, startY: 50, endX: 300, endY: 250 },
        );
      },
    });
    expect(
      await selectLinuxRegionWithOverlay({
        preloadPath,
        settleDelayMs: 0,
        electron: reconciledFake.electron,
      }),
    ).toEqual({ x: -1820, y: 50, width: 200, height: 200 });

    // If compositor shifts bounds to workArea between show and complete, fail closed to undefined.
    let shifted = false;
    const asyncShiftFake = createFakeElectron({
      displayBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      mappedBounds: () =>
        shifted
          ? { x: 0, y: 28, width: 1920, height: 1052 }
          : { x: 0, y: 0, width: 1920, height: 1080 },
      onLoadFile: ({ window, ipcMain }) => {
        shifted = true;
        ipcMain.emit(
          REGION_OVERLAY_COMPLETE_CHANNEL,
          { sender: window.webContents, senderFrame: window.webContents.mainFrame },
          { startX: 100, startY: 50, endX: 300, endY: 250 },
        );
      },
    });
    expect(
      await selectLinuxRegionWithOverlay({
        preloadPath,
        settleDelayMs: 0,
        electron: asyncShiftFake.electron,
      }),
    ).toBeUndefined();
  });

  test("cleans up IPC listeners, timers, overlay, and tempDir on loadFile errors, synchronous throws, render-process-gone, and did-fail-load", async () => {
    const dir = await makeTempDir("overseer-overlay-errors-");
    const preloadPath = path.join(dir, "preload.cjs");
    await writeFile(preloadPath, "// stub preload\n", { mode: 0o600 });

    // 1. Async loadFile rejection.
    const asyncRejectFake = createFakeElectron({
      displayBounds: { x: 0, y: 0, width: 1280, height: 720 },
      loadFileError: new Error("ERR_FILE_NOT_FOUND"),
    });
    expect(
      await selectLinuxRegionWithOverlay({
        preloadPath,
        timeoutMs: 5_000,
        settleDelayMs: 0,
        electron: asyncRejectFake.electron,
      }),
    ).toBeUndefined();
    expect(asyncRejectFake.ipcMain.listenerCount(REGION_OVERLAY_COMPLETE_CHANNEL)).toBe(0);
    expect(asyncRejectFake.ipcMain.listenerCount(REGION_OVERLAY_CANCEL_CHANNEL)).toBe(0);
    expect(asyncRejectFake.instances[0]?.destroyed).toBe(true);
    expect(existsSync(path.dirname(asyncRejectFake.instances[0]!.loadedFile!))).toBe(false);

    // 2. Synchronous throw from loadFile.
    const syncThrowFake = createFakeElectron({
      displayBounds: { x: 0, y: 0, width: 1280, height: 720 },
      loadFileSyncError: new Error("sync loadFile boom"),
    });
    expect(
      await selectLinuxRegionWithOverlay({
        preloadPath,
        timeoutMs: 5_000,
        settleDelayMs: 0,
        electron: syncThrowFake.electron,
      }),
    ).toBeUndefined();
    expect(syncThrowFake.ipcMain.listenerCount(REGION_OVERLAY_COMPLETE_CHANNEL)).toBe(0);
    expect(syncThrowFake.ipcMain.listenerCount(REGION_OVERLAY_CANCEL_CHANNEL)).toBe(0);
    expect(syncThrowFake.instances[0]?.destroyed).toBe(true);
    expect(existsSync(path.dirname(syncThrowFake.instances[0]!.loadedFile!))).toBe(false);

    // 3. Synchronous throw from BrowserWindow.once still cleans up listeners & overlay in finally.
    const onceThrowFake = createFakeElectron({
      displayBounds: { x: 0, y: 0, width: 1280, height: 720 },
      onceError: new Error("sync once boom"),
    });
    await expect(
      selectLinuxRegionWithOverlay({
        preloadPath,
        timeoutMs: 5_000,
        settleDelayMs: 0,
        electron: onceThrowFake.electron,
      }),
    ).rejects.toThrow("sync once boom");
    expect(onceThrowFake.ipcMain.listenerCount(REGION_OVERLAY_COMPLETE_CHANNEL)).toBe(0);
    expect(onceThrowFake.ipcMain.listenerCount(REGION_OVERLAY_CANCEL_CHANNEL)).toBe(0);
    expect(onceThrowFake.instances[0]?.destroyed).toBe(true);

    // 4. render-process-gone and did-fail-load before show -> undefined; after show -> null.
    for (const eventName of ["render-process-gone", "did-fail-load"] as const) {
      const preShowFake = createFakeElectron({
        displayBounds: { x: 0, y: 0, width: 1280, height: 720 },
        emitReadyToShow: false,
        onLoadFile: ({ window }) => {
          (window.webContents as unknown as FakeEmitter).emit(eventName);
        },
      });
      expect(
        await selectLinuxRegionWithOverlay({
          preloadPath,
          settleDelayMs: 0,
          electron: preShowFake.electron,
        }),
      ).toBeUndefined();
      expect(preShowFake.ipcMain.listenerCount(REGION_OVERLAY_COMPLETE_CHANNEL)).toBe(0);
      expect(preShowFake.ipcMain.listenerCount(REGION_OVERLAY_CANCEL_CHANNEL)).toBe(0);
      expect(preShowFake.instances[0]?.destroyed).toBe(true);
      expect(existsSync(path.dirname(preShowFake.instances[0]!.loadedFile!))).toBe(false);

      const postShowFake = createFakeElectron({
        displayBounds: { x: 0, y: 0, width: 1280, height: 720 },
        emitReadyToShow: true,
        onLoadFile: ({ window }) => {
          (window.webContents as unknown as FakeEmitter).emit(eventName);
        },
      });
      expect(
        await selectLinuxRegionWithOverlay({
          preloadPath,
          settleDelayMs: 0,
          electron: postShowFake.electron,
        }),
      ).toBeNull();
      expect(postShowFake.ipcMain.listenerCount(REGION_OVERLAY_COMPLETE_CHANNEL)).toBe(0);
      expect(postShowFake.ipcMain.listenerCount(REGION_OVERLAY_CANCEL_CHANNEL)).toBe(0);
      expect(postShowFake.instances[0]?.destroyed).toBe(true);
      expect(existsSync(path.dirname(postShowFake.instances[0]!.loadedFile!))).toBe(false);
    }
  });
});

describe("getElectronDisplayLayout", () => {
  test("returns validated display list and fails closed on empty or invalid displays", async () => {
    const valid = createFakeElectron({
      displayBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      allDisplays: [
        { bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 },
        { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 },
      ],
    });
    expect(await getElectronDisplayLayout(valid.electron)).toEqual([
      { bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 },
      { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 },
    ]);

    const empty = createFakeElectron({
      displayBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      allDisplays: [],
    });
    expect(await getElectronDisplayLayout(empty.electron)).toBeUndefined();

    const invalid = createFakeElectron({
      displayBounds: { x: 0, y: 0, width: 1920, height: 1080 },
      allDisplays: [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 0 }],
    });
    expect(await getElectronDisplayLayout(invalid.electron)).toBeUndefined();
  });
});
