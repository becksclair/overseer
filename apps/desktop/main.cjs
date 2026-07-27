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
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true },
  });
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => callback(permission === "media"));
  window.webContents.once("did-finish-load", () => {
    if (process.argv.includes("--spike")) {
      void window.webContents.executeJavaScript("window.runSpike()")
        .then(async first => {
          if (process.argv.includes("--single")) { console.log(JSON.stringify({ first, rendererReloadPass: null })); app.quit(); return; }
          await window.webContents.reload();
          await new Promise(resolve => window.webContents.once("did-finish-load", resolve));
          const second = await window.webContents.executeJavaScript("window.runSpike()");
          console.log(JSON.stringify({ first, second, rendererReloadPass: second?.microphone?.pass === true }));
          app.quit();
        })
        .catch(error => { console.error(String(error)); app.exit(1); });
    }
  });
  void window.loadFile(path.join(__dirname, "renderer.html"));
}

ipcMain.handle("openai-client-secret", async () => {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return { available: false, reason: "OPENAI_API_KEY is absent" };
  const response = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ session: { type: "realtime", model: "gpt-realtime", output_modalities: ["audio"] } }),
  });
  const body = await response.json();
  if (!response.ok || !body.value) return { available: false, reason: `client secret HTTP ${response.status}` };
  return { available: true, value: body.value };
});

ipcMain.handle("openai-sideband-probe", async (_event, callId) => {
  const key = process.env.OPENAI_API_KEY;
  if (!process.argv.includes("--spike")) return { attempted: false, reason: "spike mode is disabled" };
  if (!key || typeof callId !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(callId)) {
    return { attempted: false, reason: "missing key or invalid call id" };
  }
  return await new Promise(resolve => {
    const worker = spawn("bun", ["run", "apps/desktop/sideband-worker.ts", callId], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH, OPENAI_API_KEY: key },
      stdio: ["ignore", "pipe", "ignore"],
    });
    let output = "";
    worker.stdout.on("data", chunk => { output += String(chunk); });
    worker.on("close", () => { try { resolve(JSON.parse(output.trim())); } catch { resolve({ attempted: true, pass: false, reason: "sideband worker produced no result" }); } });
    setTimeout(() => worker.kill("SIGTERM"), 10_000);
  });
});

app.whenReady().then(createWindow);
app.on("window-all-closed", () => app.quit());
