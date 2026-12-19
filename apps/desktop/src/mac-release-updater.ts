import { app, autoUpdater, ipcMain, type BrowserWindow } from "electron";
import {
  RELEASE_UPDATE_POLL_INTERVAL_MS,
  type ReleaseUpdaterController,
} from "./auto-update-coordinator.ts";

/** Set by scripts/build-desktop.ts. Only publishable Mac builds carry an origin. */
declare const OVERSEER_UPDATES_ORIGIN: string;

export type MacUpdateState = "checking" | "current" | "downloading" | "ready" | "failed";

export function installMacReleaseUpdater(
  window: BrowserWindow,
  allowClose: () => void,
  stopDaemon: () => Promise<void>,
  options?: {
    onState?: (state: MacUpdateState) => void;
    pollIntervalMs?: number;
  },
): ReleaseUpdaterController | undefined {
  if (process.platform !== "darwin" || !app.isPackaged || !OVERSEER_UPDATES_ORIGIN)
    return undefined;

  let state: MacUpdateState | undefined;
  let installing = false;
  function publish(next: MacUpdateState) {
    state = next;
    console.info(`Overseer update (${app.getVersion()}): ${next}`);
    if (!window.webContents.isDestroyed()) window.webContents.send("release-update-state", state);
    options?.onState?.(next);
  }
  function check() {
    if (state === "checking" || state === "downloading" || state === "ready" || installing) return;
    publish("checking");
    try {
      autoUpdater.checkForUpdates();
    } catch (error) {
      failed(error);
    }
  }
  function failed(error: unknown) {
    console.warn("Overseer update failed:", error instanceof Error ? error.message : String(error));
    publish("failed");
    if (installing) {
      // The old daemon has been shut down. A failed install must reopen a working app.
      app.relaunch();
      app.quit();
    }
  }
  async function install() {
    if (state !== "ready" || installing) return;
    installing = true;
    try {
      await stopDaemon();
      autoUpdater.quitAndInstall();
    } catch (error) {
      failed(error);
    }
  }

  autoUpdater.setFeedURL({
    url: `${OVERSEER_UPDATES_ORIGIN}/stable/mac-${process.arch}.json`,
    serverType: "json",
  });
  autoUpdater.on("error", failed);
  autoUpdater.on("update-not-available", () => publish("current"));
  autoUpdater.on("update-available", () => publish("downloading"));
  autoUpdater.on("update-downloaded", () => publish("ready"));
  autoUpdater.on("before-quit-for-update", allowClose);
  window.webContents.on("did-finish-load", () => {
    if (state) window.webContents.send("release-update-state", state);
  });
  ipcMain.on("release-update-check", (event) => {
    if (event.sender === window.webContents) check();
  });
  ipcMain.on("release-update-install", (event) => {
    if (event.sender !== window.webContents) return;
    void install();
  });
  check();
  const interval = setInterval(check, options?.pollIntervalMs ?? RELEASE_UPDATE_POLL_INTERVAL_MS);
  app.once("will-quit", () => clearInterval(interval));
  return {
    check,
    install,
    getState: () => state,
  };
}
