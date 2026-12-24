/**
 * Desktop QA proof for Linux Wayland floating voice bubble click-through (Electron 45.4.1)
 * and graceful fallback to the main window when click-through is unavailable.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function installPageStandIns() {
  class Channel extends EventTarget {
    readyState = "open";
    send() {}
    close() {
      this.readyState = "closed";
    }
  }
  class Peer extends EventTarget {
    localDescription = { type: "offer", sdp: "v=0\r\n" };
    createDataChannel() {
      return new Channel();
    }
    addTrack() {}
    async createOffer() {
      return { type: "offer", sdp: "v=0\r\n" };
    }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  }
  window.RTCPeerConnection = Peer;
}

function installMainStandIns({ ipcMain }) {
  ipcMain.removeHandler("openai-create-call");
  ipcMain.handle("openai-create-call", () => ({ available: true, answerSdp: "v=0\r\n" }));
  ipcMain.removeHandler("openai-end-call");
  ipcMain.handle("openai-end-call", () => ({ available: true, body: { closed: true } }));
}

export async function proveWaylandBubble({ app, page, selectQaSession }) {
  await mkdir("test-results", { recursive: true });
  await app.evaluate(installMainStandIns);
  await page.addInitScript(installPageStandIns);
  await page.reload();
  await page.waitForSelector("#start-session");

  const browse = page.getByRole("button", { name: "Sessions", exact: true });
  if (await browse.isVisible()) {
    await browse.click();
    await selectQaSession(page, true);
  }

  const bootstrap = await app.evaluate(() => {
    const state = globalThis[Symbol.for("electron-wayland-clickthrough.runtime.v1")] ?? null;
    return {
      platform: process.platform,
      electron: process.versions.electron,
      waylandDisplay: process.env.WAYLAND_DISPLAY ?? null,
      earlyBootstrap: state
        ? {
            attempted: state.attempted,
            backend: state.backend,
            status: state.status,
            reason: state.reason,
            loadedFrom: state.loadedFrom,
            nativeStatus: state.native?.bootstrapStatus?.() ?? null,
          }
        : null,
    };
  });

  const startCall = async () => {
    await page.locator("#start-session").click();
    await page.waitForFunction(
      () => document.querySelector("#start-session")?.textContent?.includes("End voice"),
      undefined,
      { timeout: 20_000 },
    );
  };
  const endCall = async () => {
    await page.locator("#start-session").click();
    await page.waitForFunction(
      () => document.querySelector("#start-session")?.textContent?.includes("Start voice"),
      undefined,
      { timeout: 20_000 },
    );
  };

  // 1. Live voice call startup on Electron 45.4.1 Wayland with staged native click-through.
  await startCall();
  const bubblePage = app.windows().find((window) => window.url().endsWith("/bubble.html"));
  assert(bubblePage, "Voice bubble window must exist");

  // Hide main window so the floating bubble appears and submits Wayland input regions.
  await app.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find((w) =>
      w.webContents.getURL().endsWith("/renderer.html"),
    );
    main?.hide();
  });

  const showDeadline = Date.now() + 8_000;
  let bubbleShown = false;
  while (Date.now() < showDeadline) {
    bubbleShown = await app.evaluate(({ BrowserWindow }) => {
      const bubble = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().endsWith("/bubble.html"),
      );
      return Boolean(bubble && bubble.isVisible());
    });
    if (bubbleShown) break;
    await delay(100);
  }
  const regionGeneration = await bubblePage.evaluate(
    () => document.documentElement.dataset.regionGeneration ?? null,
  );
  const nativeStatusAfter = await app.evaluate(() => {
    const state = globalThis[Symbol.for("electron-wayland-clickthrough.runtime.v1")] ?? null;
    return state?.native?.bootstrapStatus?.() ?? null;
  });

  if (bootstrap.platform === "linux" && bootstrap.waylandDisplay && bootstrap.earlyBootstrap) {
    assert.equal(
      bootstrap.earlyBootstrap.status,
      "ready",
      `Expected early Wayland clickthrough bootstrap ready, got ${JSON.stringify(bootstrap.earlyBootstrap)}`,
    );
    assert.equal(bubbleShown, true, "Floating voice bubble must appear on Wayland when main hides");
    assert(
      Number(regionGeneration) >= 1,
      `Expected submitted bubble hit-region generation >= 1, got ${regionGeneration}`,
    );
  }

  let bubbleStillVisibleAfterMap = false;
  if (bubbleShown) {
    // Allow mapped Wayland xdg_toplevel surface identification + setInputRegion to complete.
    await delay(1_200);
    bubbleStillVisibleAfterMap = await app.evaluate(({ BrowserWindow }) => {
      const bubble = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().endsWith("/bubble.html"),
      );
      return Boolean(bubble && bubble.isVisible());
    });
    assert.equal(
      bubbleStillVisibleAfterMap,
      true,
      "Wayland bubble stayed visible after mapped setInputRegion (did not fail closed)",
    );
    if (bootstrap.platform === "linux") {
      await execFileAsync("grim", ["test-results/wayland-bubble.png"], { timeout: 5_000 }).catch(
        () => {},
      );
    }
  }

  // Restore main window so it regains focus and hides the floating bubble.
  await app.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find((w) =>
      w.webContents.getURL().endsWith("/renderer.html"),
    );
    if (main?.isMinimized()) main.restore();
    main?.show();
    main?.focus();
  });
  await delay(500);
  const bubbleHiddenAfterRestore = await app.evaluate(({ BrowserWindow }) => {
    const bubble = BrowserWindow.getAllWindows().find((w) =>
      w.webContents.getURL().endsWith("/bubble.html"),
    );
    return Boolean(!bubble || !bubble.isVisible());
  });
  if (bubbleShown) {
    assert.equal(
      bubbleHiddenAfterRestore,
      true,
      "Wayland bubble must hide again once the main window is restored and focused",
    );
  }
  await endCall();

  // 2. Graceful fallback: even if voice-bubble-enter fails, the live voice call must stay active.
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("voice-bubble-enter");
    ipcMain.handle("voice-bubble-enter", () => ({
      available: false,
      reason: "Simulated Wayland click-through unavailable",
    }));
  });

  await startCall();
  await delay(400);
  const degradedCallActive = await page.evaluate(
    () =>
      Boolean(document.querySelector("#start-session")?.textContent?.includes("End voice")) &&
      !document.querySelector("#analysis-mode-toggle")?.hidden,
  );
  assert.equal(
    degradedCallActive,
    true,
    "Voice call must stay active in the main window when voice-bubble-enter degrades",
  );
  await page.screenshot({ path: "test-results/wayland-bubble-degraded.png" });
  await endCall();

  await writeFile(
    "test-results/wayland-bubble.json",
    JSON.stringify(
      {
        ok: true,
        platform: bootstrap.platform,
        electron: bootstrap.electron,
        waylandDisplay: bootstrap.waylandDisplay,
        earlyBootstrap: bootstrap.earlyBootstrap,
        nativeStatusAfter,
        regionGeneration,
        bubbleShown,
        bubbleStillVisibleAfterMap,
        bubbleHiddenAfterRestore,
        degradedCallActive,
      },
      null,
      2,
    ),
  );
}
