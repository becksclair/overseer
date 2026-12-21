/**
 * The desktop camera control, driven through the real renderer, preload and main process.
 *
 * Nothing here is paid or real: the camera is a canvas test pattern supplied through
 * `window.overseerSyntheticCamera` (which the app honours only under --synthetic-mic), the voice
 * call's peer connection is a stand-in, and the daemon's camera routes are answered inside the
 * Electron main process. Only request metadata is recorded, never frame bytes.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Runs in every page load of the main window, before the app's own scripts. */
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
    addTransceiver() {
      const sender = {
        track: null,
        async replaceTrack(track) {
          this.track = track;
        },
      };
      window.cameraSender = sender;
      return { currentDirection: "sendonly", sender };
    }
    async createOffer() {
      return { type: "offer", sdp: "v=0\r\n" };
    }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  }
  window.RTCPeerConnection = Peer;

  window.cameraTracks = [];
  window.overseerSyntheticCamera = () => {
    const canvas = document.createElement("canvas");
    canvas.width = 1280;
    canvas.height = 720;
    const context = canvas.getContext("2d");
    const bars = [
      "#ffffff",
      "#ffff00",
      "#00ffff",
      "#00ff00",
      "#ff00ff",
      "#ff0000",
      "#0000ff",
      "#000000",
    ];
    let count = 0;
    const draw = () => {
      bars.forEach((color, index) => {
        context.fillStyle = color;
        context.fillRect(index * 160, 0, 160, 540);
      });
      context.fillStyle = "#303030";
      context.fillRect(0, 540, 1280, 180);
      context.fillStyle = "#ffffff";
      context.font = "bold 72px monospace";
      context.fillText(`TEST PATTERN ${count}`, 40, 650);
      context.fillRect((count * 24) % 1120, 560, 120, 40);
      count += 1;
    };
    draw();
    const timer = setInterval(draw, 100);
    const stream = canvas.captureStream(10);
    const [track] = stream.getVideoTracks();
    const stop = track.stop.bind(track);
    track.stop = () => {
      clearInterval(timer);
      stop();
    };
    window.cameraTracks.push(track);
    return stream;
  };
}

/** Answers the daemon's camera routes and the voice call's media offer inside Electron's main. */
function installMainStandIns({ ipcMain }) {
  const real = globalThis.fetch;
  const requests = (globalThis.cameraRequests = []);
  globalThis.cameraDaemon = { available: true, postStatus: 204 };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const camera =
      url.pathname === "/v1/camera" || /^\/v1\/sessions\/[^/]+\/camera$/.test(url.pathname);
    if (!camera) return real(input, init);
    const method = (init.method ?? "GET").toUpperCase();
    requests.push({
      method,
      path: url.pathname,
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      bytes: init.body ? init.body.byteLength : 0,
      at: Date.now(),
    });
    if (method === "GET") return Response.json({ available: globalThis.cameraDaemon.available });
    if (method === "DELETE") return new Response(null, { status: 204 });
    return new Response(null, { status: globalThis.cameraDaemon.postStatus });
  };
  ipcMain.removeHandler("openai-create-call");
  ipcMain.handle("openai-create-call", () => ({ available: true, answerSdp: "v=0\r\n" }));
}

export async function proveCamera({ app, page, selectQaSession, useTheme }) {
  await mkdir("test-results", { recursive: true });
  const shots = [];
  const shot = async (name, target = page) => {
    await target.screenshot({ path: `test-results/camera-${name}.png` });
    shots.push(`camera-${name}.png`);
  };
  const requests = () => app.evaluate(() => globalThis.cameraRequests.slice());
  const count = async (method) =>
    (await requests()).filter((item) => item.method === method).length;
  const daemon = (patch) =>
    app.evaluate((_, next) => Object.assign(globalThis.cameraDaemon, next), patch);
  const tracksEnded = () =>
    page.evaluate(
      () =>
        window.cameraTracks.length > 0 &&
        window.cameraTracks.every((t) => t.readyState === "ended"),
    );
  const button = page.locator("#camera-toggle");
  const panel = page.locator("#camera-panel");
  const voice = page.locator("#start-session");

  await app.evaluate(installMainStandIns, undefined);
  await page.addInitScript(installPageStandIns);
  await page.reload();
  await page.getByRole("button", { name: "Open session history" }).click();
  await selectQaSession(page, true);

  const startCall = async () => {
    await voice.click();
    await page.waitForFunction(
      () => document.querySelector("#start-session")?.textContent?.includes("End voice"),
      undefined,
      { timeout: 20000 },
    );
  };
  const endCall = async () => {
    await voice.click();
    await page.waitForFunction(
      () => document.querySelector("#start-session")?.textContent?.includes("Start voice"),
      undefined,
      { timeout: 20000 },
    );
  };

  // No camera button at all while the daemon says the feature is off.
  await daemon({ available: false });
  assert.equal(await button.count(), 1);
  await startCall();
  await delay(1200);
  assert(await button.isHidden(), "The camera button must be absent when the daemon says no");
  await shot("unavailable");
  await endCall();

  // Available: the button appears, off, with a name that says so.
  await daemon({ available: true });
  await startCall();
  await button.waitFor({ state: "visible", timeout: 10000 });
  assert.equal(await button.getAttribute("aria-pressed"), "false");
  assert.equal(await button.getAttribute("aria-label"), "Camera: Off");
  assert(await panel.isHidden(), "Nothing shows the camera before it is turned on");
  assert.equal(await count("POST"), 0, "Nothing is sent before a click");
  for (const theme of ["light", "dark"]) {
    await useTheme(page, theme);
    await shot(`off-${theme}`);
  }

  // Turned on from the keyboard, with a visible focus ring.
  await useTheme(page, "light");
  await button.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  const ring = await button.evaluate((node) => {
    const style = getComputedStyle(node);
    return {
      focused: node.matches(":focus-visible"),
      width: style.outlineWidth,
      style: style.outlineStyle,
    };
  });
  assert.deepEqual(ring, { focused: true, width: "3px", style: "solid" });
  await shot("focus-ring");
  await page.keyboard.press("Enter");
  await panel.waitFor({ state: "visible" });
  await page.waitForFunction(
    () => document.querySelector("#camera-panel")?.dataset.state === "on",
    undefined,
    { timeout: 10000 },
  );
  assert.equal(await button.getAttribute("aria-pressed"), "true");
  assert.equal(await button.getAttribute("aria-label"), "Camera: On");
  assert.match(await page.locator("#camera-title").innerText(), /Camera on/);
  await page.waitForFunction(() => {
    const video = document.querySelector("#camera-preview");
    return video?.srcObject && video.videoWidth > 0;
  });
  await delay(2500);

  const sent = (await requests()).filter((item) => item.method === "POST");
  assert(sent.length >= 4, `About 4 frames a second, saw ${sent.length} in 2.5 s`);
  const cameraId = sent[0].headers["x-camera-id"];
  assert.match(cameraId, UUID);
  for (const item of sent) {
    assert.match(item.path, /^\/v1\/sessions\/[^/]+\/camera$/);
    assert.equal(item.headers["x-camera-id"], cameraId);
    assert.match(item.headers["x-client-id"], /\S/);
    assert.match(item.headers["x-connection-epoch"], /^\d+$/);
    assert.equal(item.headers["x-frame-size"], "640x360");
    assert.equal(item.headers["x-luma-size"], "160x90");
    assert.equal(item.headers["content-type"], "application/octet-stream");
    assert(item.bytes > 160 * 90 && item.bytes < 160 * 90 + 1_000_000);
  }
  const times = sent.map((item) => Number(item.headers["x-frame-at-ms"]));
  assert(
    times.every((time, index) => index === 0 || time > times[index - 1]),
    "Frame times rise",
  );
  for (const theme of ["light", "dark"]) {
    await useTheme(page, theme);
    await shot(`on-${theme}`);
  }

  // The narrowest window the app allows.
  await app.evaluate(({ BrowserWindow }) => {
    const window =
      BrowserWindow.getAllWindows().find((item) => item.getTitle() === "Overseer") ??
      BrowserWindow.getAllWindows()[0];
    window.setSize(420, 600);
  });
  await delay(600);
  const narrow = await page.evaluate(() => ({
    width: innerWidth,
    overflow: document.documentElement.scrollWidth > innerWidth,
    dock: document.querySelector(".camera-dock").getBoundingClientRect().toJSON(),
  }));
  assert.equal(narrow.overflow, false, "No horizontal scroll at the narrowest width");
  assert(narrow.dock.left >= 0 && narrow.dock.right <= narrow.width);
  await shot("on-narrow-dark");
  await useTheme(page, "light");
  await shot("on-narrow-light");

  // Turned off with the stop button: tracks ended, preview cleared, one DELETE.
  await page.locator("#camera-stop").click();
  await panel.waitFor({ state: "hidden" });
  await delay(400);
  assert(await tracksEnded(), "Every track is stopped");
  assert.equal(
    await page.evaluate(() => document.querySelector("#camera-preview").srcObject),
    null,
  );
  assert.equal(await button.getAttribute("aria-pressed"), "false");
  assert.equal(await count("DELETE"), 1);
  const posts = await count("POST");
  await delay(1000);
  assert.equal(await count("POST"), posts, "No frame follows the DELETE");
  const deleted = (await requests()).find((item) => item.method === "DELETE");
  assert.equal(deleted.headers["x-camera-id"], cameraId);
  assert(deleted.headers["x-client-id"] && deleted.headers["x-connection-epoch"]);

  // Turned on again it is a new camera id; ending the call turns it off.
  await button.click();
  await page.waitForFunction(() => document.querySelector("#camera-panel")?.dataset.state === "on");
  await delay(1000);
  const latest = (await requests()).findLast((item) => item.method === "POST");
  assert.notEqual(latest.headers["x-camera-id"], cameraId);
  await endCall();
  await delay(500);
  assert(await panel.isHidden());
  assert(await tracksEnded());
  assert.equal(await count("DELETE"), 2, "Ending the call sends one DELETE");
  assert(await button.isHidden(), "The button goes with the call");

  // A new call starts with the camera off, whatever it was before.
  await startCall();
  await button.waitFor({ state: "visible" });
  assert.equal(await button.getAttribute("aria-pressed"), "false");
  assert(await panel.isHidden());

  // A 4xx from the daemon turns the camera off and says so.
  await button.click();
  await page.waitForFunction(() => document.querySelector("#camera-panel")?.dataset.state === "on");
  await daemon({ postStatus: 409 });
  await page.waitForFunction(() => document.querySelector("#camera-panel")?.hidden, undefined, {
    timeout: 5000,
  });
  assert.match(
    await page.locator("#camera-notice").innerText(),
    /Overseer closed the camera session/,
  );
  await delay(400);
  assert.equal(await button.getAttribute("aria-pressed"), "false");
  assert(await button.isEnabled(), "The button can turn the camera on again");
  await shot("refused-dark");
  assert.equal(await count("DELETE"), 3);

  // No accepted frame for 5 s turns it off and says the connection was lost.
  await daemon({ postStatus: 503 });
  await button.click();
  await page.waitForFunction(() => document.querySelector("#camera-panel")?.dataset.state === "on");
  await delay(3500);
  assert(await panel.isVisible(), "Still on before 5 s");
  await page.waitForFunction(() => document.querySelector("#camera-panel")?.hidden, undefined, {
    timeout: 5000,
  });
  assert.match(await page.locator("#camera-notice").innerText(), /connection was lost/);
  assert.equal(await count("DELETE"), 4);
  await daemon({ postStatus: 204 });

  await page.evaluate(async () => {
    document.querySelector("#camera-source").value = "shared";
    const canvas = document.createElement("canvas");
    canvas.width = 640;
    canvas.height = 360;
    const jpeg = new Uint8Array(
      await (await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg"))).arrayBuffer(),
    );
    window.overseerSyntheticSharedView = async () => {
      if (!window.readyToShare) {
        window.previewBeforeFrame = !!document.querySelector("#camera-preview").srcObject;
        return "skip";
      }
      return { jpeg, moveId: 7 };
    };
  });
  await button.click();
  await page.waitForFunction(() => window.previewBeforeFrame !== undefined);
  assert.equal(await page.evaluate(() => window.previewBeforeFrame), false);
  assert(
    await page.evaluate(() => window.cameraSender.track === null),
    "No video before a valid frame",
  );
  await page.evaluate(() => {
    window.previewFrames = 0;
    const countFrame = () => {
      window.previewFrames++;
      if (window.previewFrames < 50)
        document.querySelector("#camera-preview").requestVideoFrameCallback(countFrame);
    };
    document.querySelector("#camera-preview").requestVideoFrameCallback(countFrame);
    window.readyToShare = true;
  });
  await page.waitForFunction(() => document.querySelector("#camera-preview").videoWidth === 640);
  await delay(1200);
  const frames = await page.evaluate(() => window.previewFrames);
  const samples = (await requests()).filter((item) => item.headers["x-camera-move"] === "7").length;
  console.log("Shared preview presented", frames, "frames with", samples, "analysis samples");
  assert(frames >= 9 && frames > samples, "Live video must outpace the 4 Hz analysis samples");
  assert(
    await page.evaluate(
      () =>
        window.cameraSender.track ===
        document.querySelector("#camera-preview").srcObject.getVideoTracks()[0],
    ),
    "The live sender gets the shared preview track",
  );
  assert(
    (await requests()).some((item) => item.headers["x-camera-move"] === "7"),
    "Shared viewpoint reaches the daemon",
  );
  await page.evaluate(() => {
    window.overseerSyntheticSharedView = undefined;
  });
  await page.locator("#camera-stop").click();
  await panel.waitFor({ state: "hidden" });
  await page.evaluate(() => {
    document.querySelector("#camera-source").value = "device";
  });
  // The floating bubble says the camera is on while the main window is out of the way.
  await button.click();
  await page.waitForFunction(() => document.querySelector("#camera-panel")?.dataset.state === "on");
  const bubble = app.windows().find((window) => window.url().endsWith("/bubble.html"));
  assert(bubble, "The voice bubble window exists");
  await bubble.waitForFunction(
    () => !document.querySelector("#bubble-camera-pill").hidden,
    undefined,
    { timeout: 5000 },
  );
  assert.match(await bubble.locator("#bubble-camera-label").innerText(), /Camera on/);
  await bubble.screenshot({ path: "test-results/camera-bubble.png" }).then(
    () => shots.push("camera-bubble.png"),
    () => {},
  );

  // Reloading the window ends the daemon's side too, from the main process.
  await page.reload();
  await voice.waitFor({ state: "visible" });
  await delay(800);
  assert.equal(await count("DELETE"), 6, "A reload sends one DELETE");
  await bubble.waitForFunction(
    () => document.querySelector("#bubble-camera-pill").hidden,
    undefined,
    { timeout: 5000 },
  );

  await writeFile(
    "test-results/camera.json",
    JSON.stringify({ shots, deletes: await count("DELETE") }),
  );
}
