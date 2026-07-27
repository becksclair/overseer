const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("overseer", { mintClientSecret: () => ipcRenderer.invoke("openai-client-secret"), sideband: callId => ipcRenderer.invoke("openai-sideband-probe", callId) });
