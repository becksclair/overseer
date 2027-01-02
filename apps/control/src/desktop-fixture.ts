import type { DesktopPreviewWindow } from "./desktop-preview.ts";
import type { MacOperation, SkyNative, SkyWindow } from "./sky-desktop-native.ts";

/** A real image, because the Brain re-encodes what it is sent. */
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

/** One front window with a synthetic picture and accessibility tree. */
export function fakeMac() {
  const mac = {
    window: {
      pid: 10,
      windowId: 20,
      appId: "com.apple.Safari",
      app: "private-app",
      title: "private-title",
      focused: true,
      hidden: false,
    } as SkyWindow,
    inputs: [] as MacOperation[],
    captures: 0,
    /** Every picture handed out, to check that it was erased. */
    pictures: [] as Uint8Array[],
    onCapture: undefined as (() => void | Promise<void>) | undefined,
    preview: (): DesktopPreviewWindow => ({
      pid: mac.window.pid,
      windowId: mac.window.windowId,
      appId: mac.window.appId,
      observedAtMs: Date.now(),
    }),
  };
  const native: SkyNative = {
    async listWindows() {
      return [{ ...mac.window }];
    },
    pageAddress: () => Promise.reject(new Error("No web page in this fixture")),
    screen: () => Promise.reject(new Error("No whole display in this fixture")),
    menu: () => Promise.reject(new Error("Unexpected menu read")),
    async capture() {
      mac.captures++;
      await mac.onCapture?.();
      const picture = new Uint8Array(png);
      mac.pictures.push(picture);
      return {
        png: picture,
        digest: "window",
        width: 800,
        height: 600,
        title: mac.window.title,
        bounds: "0,0,800,600",
        elements: [
          {
            element_index: 0,
            role: "window",
            name: "private-window",
            state_flags: [],
            semantic_actions: [],
          },
        ],
        accessibility: "complete",
        appshotId: "appshot",
        snapshotId: "snapshot",
        capabilities: new Set<string>(),
      };
    },
    async input(_window, _shot, operation) {
      mac.inputs.push(operation);
      return { kind: "not_sent" };
    },
    accessibility: () => Promise.reject(new Error("Unexpected control input")),
    sequence: () => Promise.reject(new Error("Unexpected sequence")),
    activate: () => Promise.reject(new Error("Unexpected activation")),
    launch: () => Promise.reject(new Error("Unexpected launch")),
  };
  return { mac, native };
}
