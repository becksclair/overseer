const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("overseer", {
  createCall: (sdp) => ipcRenderer.invoke("openai-create-call", sdp),
  endCall: (identity) => ipcRenderer.invoke("openai-end-call", identity),
  settings: {
    capabilities: () => ipcRenderer.invoke("settings-capabilities"),
    defaults: () => ipcRenderer.invoke("settings-defaults-get"),
    updateDefaults: (body) => ipcRenderer.invoke("settings-defaults-patch", body),
    session: (sessionId) => ipcRenderer.invoke("settings-session-get", sessionId),
    updateSession: (sessionId, body) =>
      ipcRenderer.invoke("settings-session-patch", sessionId, body),
  },
  control: {
    connect: (bootstrap) => ipcRenderer.invoke("control-connect", bootstrap),
    send: (message) => ipcRenderer.invoke("control-send", message),
    disconnect: () => ipcRenderer.invoke("control-disconnect"),
    onMessage: (listener) => {
      const handler = (_event, message) => listener(message);
      ipcRenderer.on("control-message", handler);
      return () => ipcRenderer.removeListener("control-message", handler);
    },
    onStatus: (listener) => {
      const handler = (_event, message) => listener(message);
      ipcRenderer.on("control-status", handler);
      return () => ipcRenderer.removeListener("control-status", handler);
    },
  },
});
