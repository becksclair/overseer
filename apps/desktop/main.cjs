const { app, BrowserWindow, ipcMain, session } = require("electron");
const { spawn } = require("node:child_process");
const path = require("node:path");

app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
if (process.argv.includes("--fake-media")) {
  app.commandLine.appendSwitch("use-fake-ui-for-media-stream");
  app.commandLine.appendSwitch("use-fake-device-for-media-stream");
}

function createWindow() {
  const window = new BrowserWindow({
    width: 480,
    height: 320,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
    },
  });
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) =>
    callback(permission === "media"),
  );
  window.webContents.once("did-finish-load", () => {
    if (process.argv.includes("--spike")) {
      void window.webContents
        .executeJavaScript("window.runSpike()")
        .then(async (first) => {
          if (process.argv.includes("--single")) {
            console.log(JSON.stringify({ first, rendererReloadPass: null }));
            app.quit();
            return;
          }
          await window.webContents.reload();
          await new Promise((resolve) => window.webContents.once("did-finish-load", resolve));
          const second = await window.webContents.executeJavaScript("window.runSpike()");
          console.log(
            JSON.stringify({
              first,
              second,
              rendererReloadPass: second?.microphone?.pass === true,
            }),
          );
          app.quit();
        })
        .catch((error) => {
          console.error(String(error));
          app.exit(1);
        });
    }
  });
  void window.loadFile(path.join(__dirname, "renderer.html"));
}

ipcMain.handle("openai-create-call", async (_event, sdp) => {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return { available: false, reason: "OPENAI_API_KEY is absent" };
  if (!process.argv.includes("--spike"))
    return { available: false, reason: "spike mode is disabled" };
  if (typeof sdp !== "string" || !sdp.startsWith("v=0") || sdp.length > 1_000_000) {
    return { available: false, reason: "invalid SDP offer" };
  }
  const body = new FormData();
  body.set("sdp", sdp);
  body.set(
    "session",
    JSON.stringify({ type: "realtime", model: "gpt-realtime", output_modalities: ["audio"] }),
  );
  const response = await fetch("https://api.openai.com/v1/realtime/calls", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body,
  });
  const answerSdp = await response.text();
  const location = response.headers.get("location") ?? "";
  const callId = location.split("/").pop() ?? "";
  if (!response.ok || !/^[A-Za-z0-9_-]{1,256}$/.test(callId) || !answerSdp.startsWith("v=0")) {
    return {
      available: false,
      reason: `call creation HTTP ${response.status}`,
      callIdPresent: Boolean(callId),
    };
  }
  return { available: true, answerSdp, callId };
});

ipcMain.handle("openai-sideband-probe", async (_event, callId) => {
  const key = process.env.OPENAI_API_KEY;
  if (!process.argv.includes("--spike"))
    return { attempted: false, reason: "spike mode is disabled" };
  if (!key || typeof callId !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(callId)) {
    return { attempted: false, reason: "missing key or invalid call id" };
  }
  return await new Promise((resolve) => {
    const worker = spawn("bun", ["run", "apps/desktop/sideband-worker.ts", callId], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH, OPENAI_API_KEY: key },
      stdio: ["ignore", "pipe", "ignore"],
    });
    let output = "";
    worker.stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    const workerTimer = setTimeout(() => worker.kill("SIGTERM"), 10_000);
    worker.on("close", () => {
      clearTimeout(workerTimer);
      try {
        resolve(JSON.parse(output.trim()));
      } catch {
        resolve({ attempted: true, pass: false, reason: "sideband worker produced no result" });
      }
    });
  });
});

app.whenReady().then(createWindow);
app.on("window-all-closed", () => app.quit());
