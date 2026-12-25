import { describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { EventEmitter } from "node:events";
import { createInputRegionController, getCompatibility } from "electron-wayland-clickthrough";

ownClock();

function fakeWindow(nativeCalls: Array<unknown>) {
  const windowEvents = new EventEmitter();
  const webContents = new EventEmitter() as EventEmitter & {
    invalidate(): void;
    isDestroyed(): boolean;
  };
  webContents.invalidate = () => nativeCalls.push("invalidate");
  webContents.isDestroyed = () => false;
  return Object.assign(windowEvents, {
    getContentBounds: () => ({ width: 372, height: 356 }),
    getTitle: () => "Overseer",
    isDestroyed: () => false,
    setTitle: (title: string) => nativeCalls.push(["title", title]),
    webContents,
  });
}

describe("private input-regions dependency gates", () => {
  test("keeps the verified Electron list and ABI compatibility contract", () => {
    expect(getCompatibility()).toEqual({
      schemaVersion: 1,
      platform: "linux",
      arch: "x64",
      session: "wayland",
      electronVersions: ["42.1.0", "45.4.1"],
      verifiedElectronVersions: ["42.1.0", "45.4.1"],
      minimumElectronMajor: 35,
      minimumNapiVersion: 9,
      minimumGlibc: null,
      compatibilityTier: null,
    });
  });

  test("supersedes delayed generations and leaves only the newest rectangle set", async () => {
    const calls: Array<unknown> = [];
    let attempts = 0;
    const controller = createInputRegionController(fakeWindow(calls), {
      retriesMs: [0, 5],
      backendState: {
        backend: "wayland-proxy",
        status: "ready",
        reason: null,
        native: {
          setInputRegion: (_token, rectangles) => {
            calls.push(rectangles);
            attempts += 1;
            return attempts > 1;
          },
          bootstrapStatus: () => ({ intercepted: true, activeConnections: 1 }),
        },
      },
    });
    const stale = controller.set([{ x: 1, y: 1, width: 30, height: 30 }]);
    const latest = controller.set([{ x: 50, y: 50, width: 40, height: 40 }]);
    expect(await stale).toMatchObject({ status: "superseded", generation: 1 });
    expect(await latest).toMatchObject({ status: "submitted", generation: 2 });
    expect(controller.diagnostics().generation).toBe(2);
  });

  test("disposes on renderer destruction and rejects later churn", async () => {
    const calls: Array<unknown> = [];
    const window = fakeWindow(calls);
    const controller = createInputRegionController(window, {
      retriesMs: [0],
      backendState: {
        backend: "wayland-proxy",
        status: "ready",
        reason: null,
        native: {
          setInputRegion: () => true,
          bootstrapStatus: () => ({ intercepted: true, activeConnections: 1 }),
        },
      },
    });
    window.webContents.emit("destroyed");
    for (let index = 0; index < 100; index += 1) {
      expect(await controller.set([{ x: index, y: 0, width: 1, height: 1 }])).toMatchObject({
        status: "disposed",
      });
    }
    expect(controller.diagnostics().disposed).toBe(true);
  });
});
