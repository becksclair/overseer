import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("overseerBubble", {
  hide: () => ipcRenderer.invoke("voice-bubble-hide"),
  end: () => ipcRenderer.invoke("voice-bubble-end"),
  regions: (rectangles: unknown) => ipcRenderer.invoke("voice-bubble-regions", rectangles),
  onPresentation: (listener: (presentation: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, presentation: unknown) =>
      listener(presentation);
    ipcRenderer.on("voice-bubble-presentation", handler);
    return () => ipcRenderer.removeListener("voice-bubble-presentation", handler);
  },
});
