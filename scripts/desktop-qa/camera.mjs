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
export function installPageStandIns(fps) {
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
      if (window.adminScene) {
        context.fillStyle = "#233447";
        context.fillRect(0, 0, 1280, 720);
        for (const [x, skin, hair] of [
          [461, "#e0ad85", "#392338"],
          ...(window.adminScene === "group"
            ? [
                [973, "#92644f", "#212134"],
                [154, "#c8aba6", "#673d48"],
              ]
            : []),
        ]) {
          const oval = (dx, dy, w, h, color) => {
            context.fillStyle = color;
            context.beginPath();
            context.ellipse(x + dx, 324 + dy, w, h, 0, 0, 2 * Math.PI);
            context.fill();
          };
          oval(0, 382, 235, 172, hair);
          oval(0, 0, 122, 184, skin);
          oval(0, -131, 129, 67, hair);
          for (const d of [-1, 1]) oval(d * 51, -27, 11, 15, hair);
          context.strokeStyle = hair;
          context.lineWidth = 7;
          context.beginPath();
          context.arc(x, 375, 49, 0.16 * Math.PI, 0.84 * Math.PI);
          context.stroke();
        }
      }
      count += 1;
    };
    draw();
    const timer = setInterval(draw, 1000 / fps);
    const stream = canvas.captureStream(fps);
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
export function installMainStandIns({ ipcMain }) {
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
  const fps = process.argv.includes("--admin-30fps") ? 30 : 10;
  await page.addInitScript(installPageStandIns, fps);
  await page.reload();
  await page.getByRole("button", { name: "Sessions", exact: true }).click();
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
  assert.equal(
    await page.locator(".call-cost-toast").count(),
    0,
    "Previous call receipt over new controls",
  );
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

  if (process.argv.includes("--admin")) {
    await page.evaluate(() => import("../../dist/desktop-qa/admin.js"));
    await page.evaluate(async (rate) => {
      window.adminScene = "solo";
      window.admin = await window.adminExercise(rate);
    }, fps);
    const metrics = async () => ({
      ...(await page.evaluate(() => window.admin.stats())),
      cpu: await app.evaluate(({ app: electron }) =>
        electron.getAppMetrics().reduce((sum, p) => sum + p.cpu.cumulativeCPUUsage, 0),
      ),
      at: Date.now(),
    });
    const start = await metrics();
    await delay(4000);
    const baseline = await metrics();
    await page.evaluate(() => window.admin.start());
    const mark = page.locator(".owner-mark:not(.owner-mark--neutral):visible");
    const others = page.locator(".owner-mark--neutral:visible");
    await mark.waitFor({ state: "visible", timeout: 10000 });
    await delay(4000);
    const solo = await metrics();
    assert.equal(await others.count(), 0, "the owner's face must have only the owner's mark");
    await shot("admin-solo");
    await page.evaluate(() => {
      window.adminScene = "group";
      window.admin.group();
    });
    await delay(4000);
    const group = await metrics();
    await writeFile(
      "test-results/admin.json",
      JSON.stringify({ start, baseline, solo, group }, null, 2),
    );
    await mark.waitFor({ state: "visible", timeout: 3000 });
    assert.equal(await others.count(), 2, "both other faces must have a neutral mark");
    await shot("admin-group");
    const alignment = await mark.evaluate((node) => {
      const video = document.querySelector("#camera-preview");
      const view = video.getBoundingClientRect();
      const bounds = node.getBoundingClientRect();
      const scale = Math.max(view.width / video.videoWidth, view.height / video.videoHeight);
      const dx =
        bounds.left +
        bounds.width / 2 -
        (view.left + view.width / 2 + (0.36 - 0.5) * scale * video.videoWidth);
      const dy =
        bounds.top +
        bounds.height / 2 -
        // The face is 0.56 of the picture high, and the middle of the square is 0.1 of that higher.
        (view.top + view.height / 2 + (0.45 - 0.056 - 0.5) * scale * video.videoHeight);
      return {
        separate: node.parentElement === video.parentElement && !video.contains(node),
        input: window.cameraSender.track === video.srcObject.getVideoTracks()[0],
        error: Math.hypot(dx, dy),
        label: [...node.querySelectorAll("g path")].map((path) => {
          const letters = path.getBoundingClientRect();
          return (
            letters.width > 0 &&
            letters.height > 0 &&
            letters.left >= view.left &&
            letters.top >= view.top &&
            letters.right <= view.right &&
            letters.bottom <= view.bottom
          );
        }),
      };
    });
    assert.deepEqual(alignment.label, [true, true], "the ADMIN label must be inside the preview");
    assert(alignment.separate);
    assert(alignment.input, "the sender must still use the original track");
    assert(alignment.error < 1.5, "ADMIN must align with the verified test face");
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((w) => w.webContents.getURL().endsWith("renderer.html"))
        .minimize(),
    );
    await delay(2200);
    const minimized = await metrics();
    const hiddenWindow = await app.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().endsWith("renderer.html"),
      );
      main.restore();
      main.hide();
      return !main.isVisible();
    });
    assert(hiddenWindow);
    await delay(2400);
    const hidden = await metrics();
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((w) => w.webContents.getURL().endsWith("renderer.html"))
        .show(),
    );
    await writeFile(
      "test-results/admin.json",
      JSON.stringify({ start, baseline, solo, group, minimized, hidden }, null, 2),
    );
    await page.waitForFunction(() => document.visibilityState === "visible");
    for (let i = 0; i < 5; i++) {
      await page.evaluate(() => window.admin.lose());
      await mark.waitFor({ state: "hidden", timeout: 3000 });
      const loss = await page.evaluate(() => window.admin.stats().lostMs);
      assert(loss > 0 && loss <= 250, "Loss took " + loss + " ms");
      if (i === 2) await page.evaluate(() => window.admin.shared());
      await page.evaluate(() => window.admin.regain());
      await mark.waitFor({ state: "visible", timeout: 3000 });
    }
    const warm = await metrics();
    assert.equal(warm.warmCount, 5);
    await page.evaluate(() => window.admin.unmatched());
    await mark.waitFor({ state: "hidden", timeout: 3000 });
    const negativeStart = await metrics();
    await delay(3500);
    const unmatched = await metrics();
    assert.equal(unmatched.observations, negativeStart.observations);
    assert(
      unmatched.embeddings - negativeStart.embeddings <=
        3 * (1 + Math.ceil((unmatched.at - negativeStart.at) / 500)),
    );
    assert((await mark.count()) === 0);
    assert.equal(await others.count(), 3, "nobody matches, so every face has a neutral mark");
    await page.evaluate(async () => {
      window.adminScene = undefined;
      await window.admin.stop();
    });
    await writeFile(
      "test-results/admin.json",
      JSON.stringify({ start, baseline, solo, group, minimized, hidden, warm, unmatched }, null, 2),
    );
    assert(group.encoded > baseline.encoded && !group.errors);
    assert.equal(solo.losses, 0, "the stationary solo scene must stay matched");
    assert(
      hidden.count > minimized.count && hidden.observations > minimized.observations,
      "hidden preview stalled",
    );
    assert(hidden.encoded > minimized.encoded, "hidden encoder stalled");
    assert.equal(
      hidden.losses,
      solo.losses + 1,
      "the solo-to-group transition is the only expected loss",
    );
    assert(minimized.count > group.count, "minimized preview stalled");
    assert(minimized.encoded > group.encoded, "minimized encoder stalled");
    assert.equal(unmatched.errors, 0);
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

  // The Wayland bubble must remap and submit its input regions on a new call.
  const callBubble = app.windows().find((w) => w.url().endsWith("/bubble.html"));
  assert(callBubble);
  await callBubble.locator("#bubble-end").waitFor({ state: "visible", timeout: 5000 });
  await delay(300);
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
    let sequence = 0;
    window.overseerSyntheticSharedView = async () => {
      if (!window.readyToShare) {
        window.previewBeforeFrame = !!document.querySelector("#camera-preview").srcObject;
        return "skip";
      }
      return { jpeg, moveId: 7, sequence: ++sequence, capturedAtMs: Date.now() };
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
