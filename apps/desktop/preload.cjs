const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("overseer", {
  createCall: (sdp) => ipcRenderer.invoke("openai-create-call", sdp),
  sideband: (callId) => ipcRenderer.invoke("openai-sideband-probe", callId),
});
