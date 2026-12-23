/**
 * Connects the camera controller to the page: the composer button, the live preview with its stop
 * button, the notice, the device and the capture. The rules live in `camera-control.ts`.
 *
 * The preview and the capture read the same stream. Nothing is kept: frames go to the main
 * process as typed arrays and no image is turned into a data URL, logged or stored.
 */
import { bindOwnerOverlay } from "./owner-overlay.ts";
import { createBrowserCameraIdentityRuntime } from "./camera-identity-runtime.ts";
import { camKontrolSource } from "./cam-kontrol-source.ts";
import { captureCamera } from "./camera-capture.ts";
import {
  cameraFrameFromCandidate,
  createCameraController,
  type CameraController,
  type CameraPorts,
  type CameraSource,
  type CameraView,
} from "./camera-control.ts";

/** How long a notice stays on screen. */
const NOTICE_MS = 8_000;

export interface CameraElements {
  button: HTMLButtonElement;
  panel: HTMLElement;
  preview: HTMLVideoElement;
  title: HTMLElement;
  stop: HTMLButtonElement;
  notice: HTMLElement;
  live: HTMLElement;
  /** Optional legacy stream hook; unused by minimal owner-identity hints. */
  getAudioStream?: () => MediaStream | undefined;
}

/** What a script supplies in a scripted run, in place of the device. */
type SyntheticCameraWindow = Window & {
  overseerSyntheticSharedView?: Window["overseer"]["camera"]["sharedView"];
  overseerSyntheticCamera?: () => MediaStream | Promise<MediaStream>;
};

const VIDEO_CONSTRAINTS: MediaStreamConstraints = {
  video: { width: { ideal: 1280 }, height: { ideal: 720 } },
  audio: false,
};

function friendly(error: unknown): Error {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError")
    return new Error(
      "Overseer can't use the camera. Turn it on in System Settings › Privacy & Security › Camera, then try again.",
    );
  if (name === "NotFoundError" || name === "OverconstrainedError")
    return new Error("No camera was found.");
  if (name === "NotReadableError") return new Error("The camera is in use by another app.");
  return new Error("The camera could not be started.");
}

async function openStream(synthetic: boolean | undefined): Promise<MediaStream> {
  if (synthetic) {
    // Only a scripted run, which the main process reports, may supply its own stream, and it never
    // falls back to the real camera.
    const supply = (window as SyntheticCameraWindow).overseerSyntheticCamera;
    if (typeof supply !== "function") throw new Error("The scripted run supplied no camera.");
    const stream = await supply();
    if (!(stream instanceof MediaStream) || stream.getVideoTracks().length === 0)
      throw new Error("The scripted camera has no video.");
    return stream;
  }
  try {
    return await navigator.mediaDevices.getUserMedia(VIDEO_CONSTRAINTS);
  } catch (error) {
    throw friendly(error);
  }
}

export interface BoundCameraController extends CameraController {
  /** Reloads the local owner face profile into an active camera session without ending the call. */
  refreshOwnerProfile(): void;
}

export function bindCamera(elements: CameraElements): BoundCameraController {
  const { button, panel, preview, title, stop, notice, live } = elements;
  const identity = createBrowserCameraIdentityRuntime(bindOwnerOverlay(preview));
  let stream: MediaStream | undefined;
  let activeRun: { cameraId: string; shared: boolean } | undefined;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let shownNotice: string | undefined;
  let lastAnnouncement = "";

  const source = document.querySelector<HTMLSelectElement>("#camera-source")!;
  const ports: CameraPorts = {
    checkAvailable: () => window.overseer.camera.available(),
    requestAccess: (cameraId) => {
      const choice = source.value;
      return window.overseer.camera.access(
        choice === "auto" || choice === "shared" ? choice : "device",
        cameraId,
      );
    },
    async openSource(access) {
      if (access.shared) {
        const read = access.synthetic
          ? (window as SyntheticCameraWindow).overseerSyntheticSharedView
          : window.overseer.camera.sharedView;
        if (!read) throw new Error("The scripted run supplied no shared view.");
        const sharedSource = camKontrolSource(preview, read, identity.decoded);
        return {
          start(callbacks) {
            if (callbacks.cameraId && !access.synthetic) {
              activeRun = { cameraId: callbacks.cameraId, shared: true };
              identity.start({ ...activeRun, video: preview });
            }
            sharedSource.start(callbacks);
          },
          stop() {
            activeRun = undefined;
            identity.stop();
            sharedSource.stop();
          },
        };
      }
      const opened = await openStream(access.synthetic);
      let capture: ReturnType<typeof captureCamera> | undefined;
      let released = false;
      stream = opened;
      return {
        start({ cameraId, onFrame, onEnded }) {
          for (const track of opened.getVideoTracks())
            track.addEventListener("ended", () => !released && onEnded(), { once: true });
          capture = captureCamera(opened, {
            onFrame: (candidate) => onFrame(cameraFrameFromCandidate(candidate)),
          });
          if (cameraId && !access.synthetic) {
            activeRun = { cameraId, shared: false };
            identity.start({
              cameraId,
              track: opened.getVideoTracks()[0],
              video: preview,
            });
          }
        },
        stop() {
          released = true;
          activeRun = undefined;
          identity.stop();
          if (capture) capture.stop();
          else for (const track of opened.getTracks()) track.stop();
          if (stream === opened) stream = undefined;
          // Clears the preview even if the view has not rendered yet.
          if (preview.srcObject === opened) preview.srcObject = null;
        },
      } satisfies CameraSource;
    },
    begin: (cameraId, sessionIdentity, shared) =>
      window.overseer.camera.begin({
        cameraId,
        ...sessionIdentity,
        shared,
      }),
    sendFrame: (cameraId, frame) => window.overseer.camera.frame({ cameraId, ...frame }),
    end: (cameraId) => window.overseer.camera.end(cameraId),
    newId: () => crypto.randomUUID(),
    setTimer: (callback, ms) => setTimeout(callback, ms),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  };

  const showNotice = (text: string | undefined) => {
    if (text === shownNotice) return;
    shownNotice = text;
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = undefined;
    notice.textContent = text ?? "";
    notice.hidden = !text;
    if (text)
      noticeTimer = setTimeout(() => {
        notice.hidden = true;
        notice.textContent = "";
      }, NOTICE_MS);
  };

  const render = (view: CameraView) => {
    source.disabled = view.state !== "off";
    button.hidden = !view.visible;
    button.disabled = !view.enabled;
    button.setAttribute("aria-pressed", String(view.pressed));
    button.setAttribute("aria-label", view.label);
    button.title = view.pressed ? "Turn the camera off" : "Turn the camera on";
    button.dataset.state = view.state;
    panel.hidden = view.state === "off";
    title.textContent =
      view.state === "on"
        ? view.shared
          ? "Camera on · Cam Kontrol"
          : "Camera on · Default camera"
        : "Starting camera…";
    panel.dataset.state = view.state;
    // The preview shows exactly what is being sent, and is cleared whenever the camera is off.
    if (view.state === "off") {
      if (preview.srcObject) preview.srcObject = null;
    } else if (stream && preview.srcObject !== stream) {
      preview.srcObject = stream;
      void preview.play().catch(() => {});
    }
    showNotice(view.notice);
    if (view.announcement !== lastAnnouncement) {
      lastAnnouncement = view.announcement;
      live.textContent = view.announcement;
    }
  };

  const controller = createCameraController(ports, render);
  button.addEventListener("click", () => void controller.toggle());
  stop.addEventListener("click", () => void controller.toggle());
  window.overseer.camera.onStopped(({ cameraId, reason }) => {
    void controller.stopped(cameraId, stopReason(reason));
  });
  // The page going away takes its tracks with it. The main process also ends the daemon's side.
  window.addEventListener("pagehide", () => void controller.stop("window-closed"));
  render(controller.view());
  return {
    ...controller,
    refreshOwnerProfile() {
      if (!activeRun) return;
      identity.start({
        cameraId: activeRun.cameraId,
        video: preview,
        shared: activeRun.shared,
        track: stream?.getVideoTracks()[0],
      });
    },
  };
}

function stopReason(reason: string) {
  switch (reason) {
    case "user":
    case "system":
    case "connection-changed":
    case "window-closed":
    case "indicator-lost":
      return reason;
    default:
      return "connection-changed";
  }
}
