import { randomBytes } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { chmod, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MacRegionRect } from "./mac-snapshot.ts";

export type { MacRegionRect };
export type MacSnapshotRegion = MacRegionRect;

export const REGION_OVERLAY_COMPLETE_CHANNEL = "overseer-region-select-complete";
export const REGION_OVERLAY_CANCEL_CHANNEL = "overseer-region-select-cancel";
export const REGION_OVERLAY_ARG = "--overseer-region-overlay";
export const MIN_OVERLAY_SELECTION_PX = 4;
export const DEFAULT_OVERLAY_TIMEOUT_MS = 60_000;
export const DEFAULT_OVERLAY_SETTLE_DELAY_MS = 80;

const VALID_CSP_NONCE = /^[A-Za-z0-9+/=_-]+$/;

export interface OverlayDisplayBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OverlaySelectionInput {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  displayBounds: OverlayDisplayBounds;
  scaleFactor?: number;
}

export interface OverlaySelectionCoordinates {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

export interface OverlayWebContentsLike {
  mainFrame?: unknown;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  setWindowOpenHandler?(handler: () => { action: "deny" }): void;
}

export interface OverlayBrowserWindowLike {
  webContents: OverlayWebContentsLike;
  isDestroyed(): boolean;
  loadFile(filePath: string): Promise<void>;
  show(): void;
  focus(): void;
  hide(): void;
  destroy(): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
  once(event: string, listener: (...args: unknown[]) => void): void;
  setAlwaysOnTop?(flag: boolean, level?: string): void;
  setVisibleOnAllWorkspaces?(visible: boolean): void;
  setBounds?(bounds: OverlayDisplayBounds): void;
}

export interface LinuxRegionOverlayElectron {
  app?: {
    getAppPath?: () => string;
    isReady?: () => boolean;
  };
  BrowserWindow: new (options: Record<string, unknown>) => OverlayBrowserWindowLike;
  ipcMain: {
    on(
      channel: string,
      listener: (event: { sender: unknown; senderFrame?: unknown }, ...args: unknown[]) => void,
    ): void;
    removeListener(
      channel: string,
      listener: (event: { sender: unknown; senderFrame?: unknown }, ...args: unknown[]) => void,
    ): void;
  };
  screen: {
    getCursorScreenPoint(): { x: number; y: number };
    getDisplayNearestPoint(point: { x: number; y: number }): {
      bounds: OverlayDisplayBounds;
      scaleFactor: number;
    };
  };
}

export interface SelectLinuxRegionOverlayOptions {
  bundleRoot?: string;
  preloadPath?: string;
  timeoutMs?: number;
  settleDelayMs?: number;
  electron?: LinuxRegionOverlayElectron;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

export function parseOverlaySelectionPayload(raw: unknown): OverlaySelectionCoordinates | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  const { startX, startY, endX, endY } = candidate;
  if (
    typeof startX !== "number" ||
    typeof startY !== "number" ||
    typeof endX !== "number" ||
    typeof endY !== "number" ||
    !Number.isFinite(startX) ||
    !Number.isFinite(startY) ||
    !Number.isFinite(endX) ||
    !Number.isFinite(endY)
  ) {
    return null;
  }
  return { startX, startY, endX, endY };
}

/**
 * Normalizes a drag inside a display-local DIP overlay into global logical screen coordinates,
 * clamping to `displayBounds` and rejecting tiny or degenerate selections.
 */
export function computeOverlaySelectionRect(
  input: OverlaySelectionInput,
): MacSnapshotRegion | null {
  const { startX, startY, endX, endY, displayBounds, scaleFactor } = input;
  if (
    !displayBounds ||
    ![
      startX,
      startY,
      endX,
      endY,
      displayBounds.x,
      displayBounds.y,
      displayBounds.width,
      displayBounds.height,
    ].every(Number.isFinite)
  ) {
    return null;
  }
  if (displayBounds.width <= 0 || displayBounds.height <= 0) return null;
  if (scaleFactor !== undefined && (!Number.isFinite(scaleFactor) || scaleFactor <= 0)) {
    return null;
  }

  const maxWidth = Math.floor(displayBounds.width);
  const maxHeight = Math.floor(displayBounds.height);
  if (maxWidth < MIN_OVERLAY_SELECTION_PX || maxHeight < MIN_OVERLAY_SELECTION_PX) return null;

  const minX = Math.round(clamp(Math.min(startX, endX), 0, maxWidth));
  const minY = Math.round(clamp(Math.min(startY, endY), 0, maxHeight));
  const maxX = Math.round(clamp(Math.max(startX, endX), 0, maxWidth));
  const maxY = Math.round(clamp(Math.max(startY, endY), 0, maxHeight));

  const width = maxX - minX;
  const height = maxY - minY;
  if (width < MIN_OVERLAY_SELECTION_PX || height < MIN_OVERLAY_SELECTION_PX) return null;

  return {
    x: normalizeZero(Math.round(displayBounds.x) + minX),
    y: normalizeZero(Math.round(displayBounds.y) + minY),
    width,
    height,
  };
}

export function renderRegionOverlayHtml(nonce: string): string {
  if (!nonce || !VALID_CSP_NONCE.test(nonce)) {
    throw new RangeError("Invalid CSP nonce for region overlay.");
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
  <title>Select Screen Region</title>
  <style nonce="${nonce}">
    *, *::before, *::after {
      box-sizing: border-box;
    }
    html, body {
      margin: 0;
      padding: 0;
      width: 100vw;
      height: 100vh;
      overflow: hidden;
      background: transparent;
      cursor: crosshair;
      user-select: none;
      -webkit-user-select: none;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    #backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.22);
      cursor: crosshair;
    }
    #backdrop.dragging {
      background: transparent;
    }
    #hint {
      position: fixed;
      top: 20px;
      left: 50%;
      transform: translateX(-50%);
      padding: 8px 14px;
      border-radius: 999px;
      background: rgba(18, 20, 26, 0.84);
      color: rgba(255, 255, 255, 0.96);
      font-size: 13px;
      font-weight: 500;
      letter-spacing: 0.01em;
      box-shadow: 0 4px 18px rgba(0, 0, 0, 0.32);
      border: 1px solid rgba(255, 255, 255, 0.16);
      pointer-events: none;
      white-space: nowrap;
    }
    #hint.hidden {
      display: none;
    }
    #selection {
      position: fixed;
      display: none;
      border: 1.5px solid rgba(255, 255, 255, 0.96);
      box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.45), 0 0 0 99999px rgba(0, 0, 0, 0.22);
      background: transparent;
      pointer-events: none;
    }
    #selection.active {
      display: block;
    }
    #badge {
      position: fixed;
      display: none;
      padding: 3px 8px;
      border-radius: 6px;
      background: rgba(18, 20, 26, 0.88);
      color: rgba(255, 255, 255, 0.96);
      font-size: 12px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      border: 1px solid rgba(255, 255, 255, 0.18);
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35);
      pointer-events: none;
      white-space: nowrap;
    }
    #badge.active {
      display: block;
    }
  </style>
</head>
<body>
  <div id="backdrop"></div>
  <div id="hint">Drag to select region · Esc or right-click to cancel</div>
  <div id="selection"></div>
  <div id="badge"></div>
  <script nonce="${nonce}">
    (() => {
      "use strict";
      const bridge = window.overseerRegionSelect;
      const backdrop = document.getElementById("backdrop");
      const hint = document.getElementById("hint");
      const selection = document.getElementById("selection");
      const badge = document.getElementById("badge");
      let dragging = false;
      let finished = false;
      let startX = 0;
      let startY = 0;

      const cancel = () => {
        if (finished) return;
        finished = true;
        dragging = false;
        bridge?.cancel?.();
      };

      const complete = (endX, endY) => {
        if (finished) return;
        finished = true;
        dragging = false;
        if (Math.abs(endX - startX) < ${MIN_OVERLAY_SELECTION_PX} || Math.abs(endY - startY) < ${MIN_OVERLAY_SELECTION_PX}) {
          bridge?.cancel?.();
          return;
        }
        bridge?.complete?.({ startX, startY, endX, endY });
      };

      const updateSelection = (curX, curY) => {
        const left = Math.min(startX, curX);
        const top = Math.min(startY, curY);
        const width = Math.abs(curX - startX);
        const height = Math.abs(curY - startY);

        selection.style.left = left + "px";
        selection.style.top = top + "px";
        selection.style.width = width + "px";
        selection.style.height = height + "px";

        badge.textContent = Math.round(width) + " \\u00d7 " + Math.round(height);
        const badgeWidth = badge.offsetWidth || 80;
        const badgeHeight = badge.offsetHeight || 24;
        const rawLeft = left + width - badgeWidth;
        const rawTop = top - badgeHeight - 8 >= 8 ? top - badgeHeight - 8 : top + height + 8;
        const badgeLeft = Math.min(Math.max(8, rawLeft), Math.max(8, window.innerWidth - badgeWidth - 8));
        const badgeTop = Math.min(Math.max(8, rawTop), Math.max(8, window.innerHeight - badgeHeight - 8));
        badge.style.left = badgeLeft + "px";
        badge.style.top = badgeTop + "px";
      };

      window.addEventListener("mousedown", (event) => {
        if (finished) return;
        if (event.button === 2) {
          event.preventDefault();
          cancel();
          return;
        }
        if (event.button !== 0) return;
        event.preventDefault();
        dragging = true;
        startX = event.clientX;
        startY = event.clientY;
        backdrop.classList.add("dragging");
        hint.classList.add("hidden");
        selection.classList.add("active");
        badge.classList.add("active");
        updateSelection(startX, startY);
      });

      window.addEventListener("mousemove", (event) => {
        if (!dragging || finished) return;
        updateSelection(event.clientX, event.clientY);
      });

      window.addEventListener("mouseup", (event) => {
        if (!dragging || finished) return;
        if (event.button !== 0) return;
        event.preventDefault();
        updateSelection(event.clientX, event.clientY);
        complete(event.clientX, event.clientY);
      });

      window.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        cancel();
      });

      window.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          cancel();
        }
      });
    })();
  </script>
</body>
</html>
`;
}

async function loadElectronRuntime(
  injected?: LinuxRegionOverlayElectron,
): Promise<LinuxRegionOverlayElectron | undefined> {
  if (injected) return injected;
  if (!process.versions.electron) return undefined;
  try {
    const mod = (await import("electron")) as unknown as Partial<LinuxRegionOverlayElectron>;
    if (
      typeof mod?.BrowserWindow !== "function" ||
      typeof mod?.ipcMain?.on !== "function" ||
      typeof mod?.ipcMain?.removeListener !== "function" ||
      typeof mod?.screen?.getCursorScreenPoint !== "function" ||
      typeof mod?.screen?.getDisplayNearestPoint !== "function"
    ) {
      return undefined;
    }
    if (typeof mod.app?.isReady === "function" && !mod.app.isReady()) {
      return undefined;
    }
    return mod as LinuxRegionOverlayElectron;
  } catch {
    return undefined;
  }
}

function resolvePreloadPath(
  options: SelectLinuxRegionOverlayOptions,
  appPath?: string,
): string | undefined {
  const candidates: string[] = [];
  if (options.preloadPath) candidates.push(options.preloadPath);
  if (options.bundleRoot) candidates.push(path.join(options.bundleRoot, "preload.cjs"));
  if (appPath) {
    const sourceRoot = path.basename(appPath) === "dist" ? path.dirname(appPath) : appPath;
    candidates.push(path.join(sourceRoot, "dist", "preload.cjs"));
    candidates.push(path.join(appPath, "preload.cjs"));
  }
  return candidates.find((candidate) => existsSync(candidate));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Displays a transparent fullscreen Electron overlay on the active display so the user can drag a
 * screen region whose exact geometry is known before capture.
 *
 * Returns:
 * - `MacSnapshotRegion` when a valid region was selected
 * - `null` when the user cancelled, blurred, closed, timed out, or dragged a degenerate rect
 * - `undefined` when Electron or the preload bundle is unavailable (caller should fall back)
 */
export async function selectLinuxRegionWithOverlay(
  options: SelectLinuxRegionOverlayOptions = {},
): Promise<MacSnapshotRegion | null | undefined> {
  const electron = await loadElectronRuntime(options.electron);
  if (!electron) return undefined;

  const preloadPath = resolvePreloadPath(options, electron.app?.getAppPath?.());
  if (!preloadPath) return undefined;

  let displayBounds: OverlayDisplayBounds;
  let scaleFactor: number;
  try {
    const cursor = electron.screen.getCursorScreenPoint();
    const display = electron.screen.getDisplayNearestPoint(cursor);
    displayBounds = display.bounds;
    scaleFactor = display.scaleFactor;
  } catch {
    return undefined;
  }

  if (
    !displayBounds ||
    ![displayBounds.x, displayBounds.y, displayBounds.width, displayBounds.height].every(
      Number.isFinite,
    ) ||
    displayBounds.width <= 0 ||
    displayBounds.height <= 0
  ) {
    return undefined;
  }

  const timeoutMs =
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_OVERLAY_TIMEOUT_MS;
  const settleDelayMs =
    typeof options.settleDelayMs === "number" &&
    Number.isFinite(options.settleDelayMs) &&
    options.settleDelayMs >= 0
      ? options.settleDelayMs
      : DEFAULT_OVERLAY_SETTLE_DELAY_MS;
  const tempDir = await mkdtemp(path.join(tmpdir(), "overseer-region-"));
  await chmod(tempDir, 0o700);
  const htmlPath = path.join(tempDir, "overlay.html");

  let overlay: OverlayBrowserWindowLike | undefined;
  let shown = false;

  try {
    const nonce = randomBytes(16).toString("base64");
    const html = renderRegionOverlayHtml(nonce);
    const handle = await open(
      htmlPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    try {
      await handle.writeFile(html, "utf8");
    } finally {
      await handle.close();
    }
    await chmod(htmlPath, 0o600);

    overlay = new electron.BrowserWindow({
      x: displayBounds.x,
      y: displayBounds.y,
      width: displayBounds.width,
      height: displayBounds.height,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: true,
      show: false,
      webPreferences: {
        preload: preloadPath,
        additionalArguments: [REGION_OVERLAY_ARG],
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    overlay.setAlwaysOnTop?.(true, "screen-saver");
    overlay.setVisibleOnAllWorkspaces?.(true);
    overlay.webContents.setWindowOpenHandler?.(() => ({ action: "deny" }));
    overlay.webContents.on?.("will-navigate", (event: unknown) => {
      if (event && typeof event === "object" && "preventDefault" in event) {
        (event as { preventDefault?: () => void }).preventDefault?.();
      }
    });

    const activeOverlay = overlay;
    const isFromOverlay = (event: { sender: unknown; senderFrame?: unknown }): boolean => {
      if (activeOverlay.isDestroyed() || event.sender !== activeOverlay.webContents) return false;
      if (
        activeOverlay.webContents.mainFrame !== undefined &&
        event.senderFrame !== undefined &&
        event.senderFrame !== activeOverlay.webContents.mainFrame
      ) {
        return false;
      }
      return true;
    };

    const result = await new Promise<MacSnapshotRegion | null | undefined>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (value: MacSnapshotRegion | null | undefined) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        electron.ipcMain.removeListener(REGION_OVERLAY_COMPLETE_CHANNEL, onComplete);
        electron.ipcMain.removeListener(REGION_OVERLAY_CANCEL_CHANNEL, onCancel);
        resolve(value);
      };

      const onComplete = (event: { sender: unknown; senderFrame?: unknown }, payload: unknown) => {
        if (!isFromOverlay(event)) return;
        const coords = parseOverlaySelectionPayload(payload);
        if (!coords) {
          finish(null);
          return;
        }
        finish(
          computeOverlaySelectionRect({
            ...coords,
            displayBounds,
            scaleFactor,
          }),
        );
      };

      const onCancel = (event: { sender: unknown; senderFrame?: unknown }) => {
        if (!isFromOverlay(event)) return;
        finish(null);
      };

      const showOverlay = () => {
        if (settled || shown || activeOverlay.isDestroyed()) return;
        shown = true;
        activeOverlay.setBounds?.({
          x: displayBounds.x,
          y: displayBounds.y,
          width: displayBounds.width,
          height: displayBounds.height,
        });
        activeOverlay.show();
        activeOverlay.focus();
      };

      electron.ipcMain.on(REGION_OVERLAY_COMPLETE_CHANNEL, onComplete);
      electron.ipcMain.on(REGION_OVERLAY_CANCEL_CHANNEL, onCancel);

      activeOverlay.once("ready-to-show", showOverlay);
      activeOverlay.once("focus", () => {
        if (settled || activeOverlay.isDestroyed()) return;
        activeOverlay.once("blur", () => finish(null));
      });
      activeOverlay.once("closed", () => finish(null));
      activeOverlay.webContents.on?.("render-process-gone", () => finish(shown ? null : undefined));
      activeOverlay.webContents.on?.("did-fail-load", () => finish(shown ? null : undefined));

      timer = setTimeout(() => finish(null), timeoutMs);

      void activeOverlay
        .loadFile(htmlPath)
        .then(showOverlay)
        .catch(() => finish(shown ? null : undefined));
    });

    if (!activeOverlay.isDestroyed()) {
      activeOverlay.hide();
      activeOverlay.destroy();
    }
    if (shown && settleDelayMs > 0) {
      await delay(settleDelayMs);
    }

    return result;
  } finally {
    if (overlay && !overlay.isDestroyed()) {
      overlay.hide();
      overlay.destroy();
    }
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
