import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  computeOverlaySelectionRect,
  parseOverlaySelectionPayload,
  REGION_OVERLAY_ARG,
  REGION_OVERLAY_CANCEL_CHANNEL,
  REGION_OVERLAY_COMPLETE_CHANNEL,
  renderRegionOverlayHtml,
  selectLinuxRegionWithOverlay,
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
    }

    isDestroyed(): boolean {
      return this.record.destroyed;
    }

    async loadFile(filePath: string): Promise<void> {
      this.record.loadedFile = filePath;
      this.emit("ready-to-show");
      await options.onLoadFile?.({ filePath, window: this, ipcMain });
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
    setBounds(): void {}
  }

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
      getDisplayNearestPoint: () => ({
        bounds: options.displayBounds,
        scaleFactor: options.scaleFactor ?? 1,
      }),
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

  test("rejects tiny, degenerate, out-of-bounds, and non-finite inputs", () => {
    expect(
      computeOverlaySelectionRect({
        startX: 10,
        startY: 10,
        endX: 13,
        endY: 50,
        displayBounds: primaryDisplay,
      }),
    ).toBeNull();
    expect(
      computeOverlaySelectionRect({
        startX: 10,
        startY: 10,
        endX: 50,
        endY: 13,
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
    // Exactly 4x4 is the minimum accepted threshold.
    expect(
      computeOverlaySelectionRect({
        startX: 10,
        startY: 20,
        endX: 14,
        endY: 24,
        displayBounds: primaryDisplay,
      }),
    ).toEqual({ x: 10, y: 20, width: 4, height: 4 });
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

        // Authentic IPC from overlay.webContents completes selection.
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
});
