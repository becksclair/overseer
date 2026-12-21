import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  screen,
  Tray,
  type IpcMainInvokeEvent,
} from "electron";
import path from "node:path";
import { createInputRegionController } from "electron-wayland-clickthrough";
import { createMacInputRegionController } from "./macos-input-regions.ts";
import { createVoiceBubbleHost } from "./voice-bubble-host.ts";
import {
  parseVoiceBubblePresentation,
  type VoiceBubblePresentation,
} from "./voice-bubble-presentation.ts";
import { permitsDevelopmentNavigation } from "./development-renderer-url.ts";
import { installBubbleFocusSync, showDesktopWindow } from "./desktop-window-lifecycle.ts";

export interface BubbleSnapshotState {
  active: boolean;
  appName?: string;
  message?: string;
}

export interface VoiceBubbleController {
  setSnapshotState(state: BubbleSnapshotState): void;
  /** Shows or hides the "Camera on" row, so a hidden main window never hides a live camera. */
  setCameraActive(active: boolean): void;
  canShowCamera(): boolean;
  setCompact(compact: boolean): void;
}

function isSnapshotVisible(state: BubbleSnapshotState): boolean {
  return Boolean(state.active || state.message);
}

export function installVoiceBubble(options: {
  desktopWindow: BrowserWindow;
  bundleRoot: string;
  sourceRoot: string;
  developmentUrl?: string;
  onSnapshotCapture?: () => Promise<{ available: boolean; reason?: string }>;
  onRegionSnapshotCapture?: () => Promise<{ available: boolean; reason?: string }>;
  onSnapshotClear?: () => Promise<{ available: boolean; reason?: string }>;
  onCameraStop?: (reason: "user" | "indicator-lost") => Promise<void>;
  onBubbleExit?: () => void;
  onOwnerDestroyed(): void;
  onOwnerRendererGone(): void;
}): VoiceBubbleController {
  const { desktopWindow, bundleRoot, sourceRoot } = options;
  const bubbleWindow = new BrowserWindow({
    width: 451,
    height: 374,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    resizable: false,
    show: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    // The panel can join other Spaces without turning Overseer into a Dock-less accessory app.
    type: process.platform === "darwin" ? "panel" : undefined,
    // Transparent overlays should not draw compositor shadows around invisible bounds.
    hasShadow: false,
    icon: path.join(bundleRoot, "app-icon.png"),
    webPreferences: {
      preload: path.join(bundleRoot, "bubble-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  bubbleWindow.setAlwaysOnTop(true, "floating");
  if (process.platform === "darwin") {
    bubbleWindow.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
  } else if (process.platform === "linux") {
    bubbleWindow.setVisibleOnAllWorkspaces(true);
  }
  const isLinuxWayland = process.platform === "linux" && Boolean(process.env.WAYLAND_DISPLAY);
  // On macOS the input-region controller owns mouse handling. On Linux Wayland, keep the window
  // click-through on initial map until the Wayland proxy installs the exact multi-rect wl_region.
  const resetMouseOnShow = process.platform !== "darwin" && !isLinuxWayland;
  const host = createVoiceBubbleHost(
    {
      hide: () => {
        bubbleWindow.setIgnoreMouseEvents(true);
        bubbleWindow.setOpacity(0);
        bubbleWindow.hide();
      },
      isDestroyed: () => bubbleWindow.isDestroyed(),
      setBounds: (bounds) => {
        const current = bubbleWindow.getBounds();
        const resizing = current.width !== bounds.width || current.height !== bounds.height;
        if (resizing) bubbleWindow.setResizable(true);
        try {
          bubbleWindow.setBounds(bounds);
        } finally {
          if (resizing) bubbleWindow.setResizable(false);
        }
      },
      setFocusable: (focusable) => bubbleWindow.setFocusable(focusable),
      show: () => {
        if (isLinuxWayland) {
          if (!bubbleWindow.isVisible()) bubbleWindow.setIgnoreMouseEvents(true);
        } else if (resetMouseOnShow) {
          bubbleWindow.setIgnoreMouseEvents(false);
        }
        bubbleWindow.setOpacity(1);
        bubbleWindow.show();
        bubbleWindow.focus();
      },
      showInactive: () => {
        if (isLinuxWayland) {
          if (!bubbleWindow.isVisible()) bubbleWindow.setIgnoreMouseEvents(true);
        } else if (resetMouseOnShow) {
          bubbleWindow.setIgnoreMouseEvents(false);
        }
        bubbleWindow.setOpacity(1);
        bubbleWindow.showInactive();
      },
    },
    process.platform === "darwin"
      ? createMacInputRegionController(bubbleWindow, {
          cursor: () => screen.getCursorScreenPoint(),
        })
      : createInputRegionController(bubbleWindow),
    (reason) => void options.onCameraStop?.(reason),
    { requiresMappedSurface: isLinuxWayland },
  );
  let presentationEpoch = 0;
  let presentation: Omit<VoiceBubblePresentation, "epoch"> = {
    activity: "idle",
    text: "Listening…",
    audio: { low: 0, mid: 0, high: 0, overall: 0 },
  };
  let snapshotState: BubbleSnapshotState = { active: false };
  let cameraActive = false;
  let compactMode = false;

  const currentWorkArea = () =>
    desktopWindow.isDestroyed()
      ? undefined
      : screen.getDisplayMatching(desktopWindow.getBounds()).workArea;

  const sendPresentation = () => {
    if (!bubbleWindow.isDestroyed() && !bubbleWindow.webContents.isDestroyed())
      bubbleWindow.webContents.send("voice-bubble-presentation", {
        ...presentation,
        active: host.active(),
        visible: host.visible(),
        compact: compactMode,
        snapshot: snapshotState,
        camera: { active: cameraActive },
      });
  };
  const hideBubble = () => {
    const hidden = host.hide();
    sendPresentation();
    return hidden;
  };
  const ownsDesktop = (event: IpcMainInvokeEvent) =>
    event.sender.id === desktopWindow.webContents.id;
  const ownsBubble = (event: IpcMainInvokeEvent) =>
    !bubbleWindow.isDestroyed() && event.sender.id === bubbleWindow.webContents.id;

  const trayIcon = nativeImage.createFromPath(path.join(bundleRoot, "app-icon.png"));
  if (trayIcon.isEmpty()) throw new Error("Overseer tray icon is unavailable");
  // macOS menu-bar icons are monochrome template images (18 pt with @2x).
  const menuBarIcon =
    process.platform === "darwin"
      ? nativeImage.createFromPath(path.join(bundleRoot, "trayTemplate.png"))
      : trayIcon.resize({ width: 22, height: 22 });
  if (menuBarIcon.isEmpty()) throw new Error("Overseer menu-bar icon is unavailable");
  const tray = new Tray(menuBarIcon);
  tray.setToolTip("Overseer voice");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: "Show Overseer",
        click: () => showDesktopWindow(desktopWindow),
      },
      { type: "separator" },
      {
        label: "Show voice bubble",
        click: () => {
          host.show();
          sendPresentation();
        },
      },
      {
        label: "Hide voice bubble",
        click: () => void hideBubble(),
      },
      { type: "separator" },
      {
        label: "Capture window snapshot",
        click: () => {
          void options.onSnapshotCapture?.();
        },
      },
      {
        label: "Capture region snapshot",
        click: () => {
          void options.onRegionSnapshotCapture?.();
        },
      },
      {
        label: "Clear snapshot",
        click: () => {
          void options.onSnapshotClear?.();
        },
      },
      { type: "separator" },
      {
        label: "End voice call",
        click: () => {
          if (!desktopWindow.webContents.isDestroyed())
            desktopWindow.webContents.send("voice-bubble-end-request");
        },
      },
      { type: "separator" },
      {
        label: "Quit Overseer",
        click: () => app.quit(),
      },
    ]),
  );
  tray.on("click", () => showDesktopWindow(desktopWindow));
  // Clicking the Dock icon reopens a window that was closed to the menu bar.
  app.on("activate", () => showDesktopWindow(desktopWindow));

  installBubbleFocusSync(desktopWindow, bubbleWindow, (focused) => {
    host.setMainWindowFocused(focused);
    sendPresentation();
  });

  ipcMain.handle("voice-bubble-enter", async (event, epoch) => {
    if (!ownsDesktop(event)) return { available: false, reason: "desktop window is unavailable" };
    if (!Number.isSafeInteger(epoch) || epoch < 1)
      return { available: false, reason: "invalid bubble presentation epoch" };
    const workArea = screen.getDisplayMatching(desktopWindow.getBounds()).workArea;
    const entered = await host.enter(workArea, desktopWindow.isFocused());
    if (entered.available) {
      presentationEpoch = epoch;
      sendPresentation();
    }
    return entered;
  });
  ipcMain.handle("voice-bubble-exit", async (event) => {
    if (!ownsDesktop(event)) return { available: false, reason: "desktop window is unavailable" };
    snapshotState = { active: false };
    presentation = { ...presentation, analysisMode: false };
    host.setLayout({ snapshotVisible: false, analysisVisible: false });
    options.onBubbleExit?.();
    const exited = await host.exit();
    sendPresentation();
    return exited;
  });
  ipcMain.handle("voice-bubble-hide", (event) => {
    if (!ownsDesktop(event) && !ownsBubble(event))
      return { available: false, reason: "desktop window is unavailable" };
    return hideBubble();
  });
  ipcMain.handle("voice-bubble-regions", async (event, rectangles) => {
    if (!ownsBubble(event)) return { available: false, reason: "desktop window is unavailable" };
    if (!Array.isArray(rectangles))
      return { available: false, reason: "rectangles must be an array" };
    const submitted = await host.setRegions(rectangles);
    const ok = submitted.status === "submitted" || submitted.status === "superseded";
    return {
      available: ok,
      ...submitted,
      reason: submitted.reason ?? (ok ? undefined : `input region ${submitted.status}`),
    };
  });
  ipcMain.handle("voice-bubble-present", (event, input) => {
    if (!ownsDesktop(event)) return { available: false, reason: "desktop window is unavailable" };
    const parsed = parseVoiceBubblePresentation(input, presentationEpoch, host.active());
    if (!parsed) return { available: false, reason: "invalid bubble presentation" };
    presentation = {
      activity: parsed.activity,
      text: parsed.text,
      working: parsed.working,
      audio: parsed.audio,
      analysisMode: Boolean(parsed.analysisMode),
    };
    host.setLayout({ analysisVisible: Boolean(parsed.analysisMode) }, currentWorkArea());
    if (bubbleWindow.isDestroyed() || bubbleWindow.webContents.isDestroyed())
      return { available: false, reason: "voice bubble renderer is unavailable" };
    sendPresentation();
    return { available: true };
  });
  ipcMain.handle("voice-bubble-end", (event) => {
    if (!ownsBubble(event) || desktopWindow.webContents.isDestroyed())
      return { available: false, reason: "voice call owner is unavailable" };
    desktopWindow.webContents.send("voice-bubble-end-request");
    return { available: true };
  });
  ipcMain.handle("voice-bubble-snap", async (event) => {
    if (!ownsBubble(event) || !options.onSnapshotCapture)
      return { available: false, reason: "snapshot capture is unavailable" };
    return await options.onSnapshotCapture();
  });
  ipcMain.handle("voice-bubble-camera-stop", async (event) => {
    if (!ownsBubble(event) || !options.onCameraStop)
      return { available: false, reason: "camera stop is unavailable" };
    await options.onCameraStop("user");
    return { available: true };
  });
  ipcMain.handle("voice-bubble-clear-snapshot", async (event) => {
    if (!ownsBubble(event) || !options.onSnapshotClear)
      return { available: false, reason: "snapshot clear is unavailable" };
    return await options.onSnapshotClear();
  });

  desktopWindow.webContents.once("destroyed", () => {
    options.onOwnerDestroyed();
    void host.dispose().finally(() => {
      if (!bubbleWindow.isDestroyed()) bubbleWindow.destroy();
      tray.destroy();
    });
  });
  desktopWindow.webContents.on("render-process-gone", () => {
    options.onOwnerRendererGone();
    void host.dispose().finally(() => {
      if (!desktopWindow.isDestroyed()) desktopWindow.destroy();
      app.quit();
    });
  });
  bubbleWindow.webContents.on("render-process-gone", () => {
    if (!desktopWindow.isDestroyed()) {
      desktopWindow.show();
      desktopWindow.focus();
    }
    void host.dispose().finally(() => {
      if (!bubbleWindow.isDestroyed()) bubbleWindow.destroy();
    });
  });
  bubbleWindow.webContents.once("did-finish-load", () => {
    bubbleWindow.webContents.on("will-navigate", (event, target) => {
      if (!permitsDevelopmentNavigation(target, options.developmentUrl)) event.preventDefault();
    });
    bubbleWindow.setOpacity(0);
    bubbleWindow.setIgnoreMouseEvents(true);
    bubbleWindow.showInactive();
    desktopWindow.show();
    desktopWindow.focus();
    sendPresentation();
  });
  if (options.developmentUrl) void bubbleWindow.loadURL(options.developmentUrl);
  else void bubbleWindow.loadFile(path.join(sourceRoot, "bubble.html"));

  return {
    setSnapshotState(state: BubbleSnapshotState) {
      snapshotState = state;
      host.setLayout({ snapshotVisible: isSnapshotVisible(state) }, currentWorkArea());
      sendPresentation();
    },
    setCameraActive(active: boolean) {
      cameraActive = active;
      host.setLayout({ cameraVisible: active }, currentWorkArea());
      sendPresentation();
    },
    canShowCamera: () => host.canShowCamera(),
    setCompact(compact: boolean) {
      const next = (process.platform === "darwin" || process.platform === "linux") && compact;
      if (compactMode === next) return;
      compactMode = next;
      host.setLayout({ compact: compactMode }, currentWorkArea());
      sendPresentation();
    },
  };
}
