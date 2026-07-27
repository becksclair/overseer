const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("overseer", {
  createCall: (sdp) => ipcRenderer.invoke("openai-create-call", sdp),
  sideband: (callId) => ipcRenderer.invoke("openai-sideband-probe", callId),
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
