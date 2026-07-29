import { contextBridge, ipcRenderer } from "electron";

type Listener = (message: string) => void;
type Identity = { sessionId: string; connectionEpoch: number };
type ControlBootstrap = {
  mode: "start" | "resume";
  sessionId: string;
  clientId: string;
  afterSequence: number;
};

contextBridge.exposeInMainWorld("overseer", {
  createCall: (sdp: string) => ipcRenderer.invoke("openai-create-call", sdp),
  endCall: (identity: Identity) => ipcRenderer.invoke("openai-end-call", identity),
  voice: {
    provider: () => ipcRenderer.invoke("voice-provider"),
  },
  gemini: {
    start: (identity: Identity) => ipcRenderer.invoke("gemini-start", identity),
    sendAudio: (audio: { mimeType: string; data: string }) =>
      ipcRenderer.invoke("gemini-send-audio", audio),
    close: () => ipcRenderer.invoke("gemini-close"),
    onEvent: (listener: Listener) => {
      const handler = (_event: Electron.IpcRendererEvent, message: string) => listener(message);
      ipcRenderer.on("gemini-event", handler);
      return () => ipcRenderer.removeListener("gemini-event", handler);
    },
  },
  settings: {
    capabilities: () => ipcRenderer.invoke("settings-capabilities"),
    defaults: () => ipcRenderer.invoke("settings-defaults-get"),
    updateDefaults: (body: unknown) => ipcRenderer.invoke("settings-defaults-patch", body),
    session: (sessionId: string) => ipcRenderer.invoke("settings-session-get", sessionId),
    updateSession: (sessionId: string, body: unknown) =>
      ipcRenderer.invoke("settings-session-patch", sessionId, body),
  },
  control: {
    connect: (bootstrap: ControlBootstrap) => ipcRenderer.invoke("control-connect", bootstrap),
    send: (message: unknown) => ipcRenderer.invoke("control-send", message),
    disconnect: () => ipcRenderer.invoke("control-disconnect"),
    onMessage: (listener: Listener) => {
      const handler = (_event: Electron.IpcRendererEvent, message: string) => listener(message);
      ipcRenderer.on("control-message", handler);
      return () => ipcRenderer.removeListener("control-message", handler);
    },
    onStatus: (listener: Listener) => {
      const handler = (_event: Electron.IpcRendererEvent, message: string) => listener(message);
      ipcRenderer.on("control-status", handler);
      return () => ipcRenderer.removeListener("control-status", handler);
    },
  },
});
