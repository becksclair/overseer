/**
 * Turns a camera stream into `FrameCandidate`s for a `SceneWatcher`: a JPEG to show a model and a
 * small grayscale copy to compare frames with.
 *
 * The caller passes the stream in, from `getUserMedia` or a stand-in, so asking for permission and
 * showing that the camera is on stay with the interface. Nothing here opens a camera. Frames stay
 * in memory.
 */
import type { FrameCandidate, LumaPlane } from "@overseer/camera-vision";

/** One picture taken from the stream. */
export interface Grab {
  width: number;
  height: number;
  luma: LumaPlane;
  /** The JPEG of the same picture. */
  encode(): Promise<Uint8Array>;
}

/** Where pictures come from. `browserSurface` is the real one; tests pass their own. */
export interface CaptureSurface {
  /** Takes a picture now, or returns nothing while the stream has not shown one. */
  grab(): Grab | undefined;
  release(): void;
}

export interface CaptureSizes {
  frameWidth: number;
  lumaWidth: number;
  jpegQuality: number;
}

export interface CaptureOptions extends Partial<CaptureSizes> {
  /** Called in time order, one frame at a time. */
  onFrame(candidate: FrameCandidate): void;
  onError?(error: unknown): void;
  framesPerSecond?: number;
  surface?: (stream: MediaStream, sizes: CaptureSizes) => CaptureSurface;
  /** A monotonic clock in milliseconds. */
  now?: () => number;
  /** Runs `tick` on a fixed period and returns how to end it. */
  every?: (periodMs: number, tick: () => void) => () => void;
}

export interface CameraCapture {
  /** `now()` when the first frame was taken, which is 0 on the scene clock. */
  readonly startedAtMs: number | undefined;
  /** `skipped` frames were due while the one before was still being encoded. */
  stats(): { delivered: number; skipped: number; failed: number };
  /** Stops every track, releases the canvases and delivers nothing afterwards. */
  stop(): void;
}

export function captureCamera(stream: MediaStream, options: CaptureOptions): CameraCapture {
  const {
    onFrame,
    onError,
    framesPerSecond = 4,
    frameWidth = 640,
    lumaWidth = 160,
    jpegQuality = 0.7,
    surface = browserSurface,
    now = () => performance.now(),
    every = (periodMs, tick) => {
      const timer = setInterval(tick, periodMs);
      return () => clearInterval(timer);
    },
  } = options;
  const source = surface(stream, { frameWidth, lumaWidth, jpegQuality });
  const stats = { delivered: 0, skipped: 0, failed: 0 };
  let startedAtMs: number | undefined;
  let encoding = false;
  let stopped = false;
  let taken = 0;
  let cancel: (() => void) | undefined;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    cancel?.();
    for (const track of stream.getTracks()) track.stop();
    source.release();
  };

  const take = async (grab: Grab, atMs: number) => {
    const id = `cam-${++taken}`;
    try {
      const bytes = await grab.encode();
      if (stopped) return;
      stats.delivered += 1;
      onFrame({
        frame: { id, atMs, mime: "image/jpeg", bytes, width: grab.width, height: grab.height },
        luma: grab.luma,
      });
    } catch (error) {
      if (stopped) return;
      stats.failed += 1;
      onError?.(error);
    } finally {
      encoding = false;
    }
  };

  const tick = () => {
    if (stopped) return;
    // A camera that was unplugged or revoked would otherwise repeat its last picture.
    if (stream.getVideoTracks().every((track) => track.readyState === "ended")) return stop();
    if (encoding) {
      stats.skipped += 1;
      return;
    }
    const at = now();
    let grab: Grab | undefined;
    try {
      grab = source.grab();
    } catch (error) {
      stats.failed += 1;
      onError?.(error);
      return;
    }
    if (!grab) return;
    encoding = true;
    startedAtMs ??= at;
    void take(grab, at - startedAtMs);
  };

  cancel = every(1_000 / framesPerSecond, tick);
  return {
    get startedAtMs() {
      return startedAtMs;
    },
    stats: () => ({ ...stats }),
    stop,
  };
}

/** Grayscale by the Rec. 601 weights, one byte per pixel. */
export function toLuma(rgba: Uint8ClampedArray, width: number, height: number): LumaPlane {
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i += 1)
    data[i] = (rgba[i * 4]! * 299 + rgba[i * 4 + 1]! * 587 + rgba[i * 4 + 2]! * 114 + 500) / 1000;
  return { width, height, data };
}

/** Plays the stream into an unattached video element and draws pictures from it. */
export function browserSurface(stream: MediaStream, sizes: CaptureSizes): CaptureSurface {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  void video.play().catch(() => {});
  const frame = document.createElement("canvas");
  const small = document.createElement("canvas");
  const frameContext = frame.getContext("2d");
  const smallContext = small.getContext("2d", { willReadFrequently: true });
  if (!frameContext || !smallContext) throw new Error("Canvas drawing is unavailable");

  const fit = (canvas: HTMLCanvasElement, width: number) => {
    const height = Math.round((video.videoHeight * width) / video.videoWidth);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    return { width, height };
  };

  return {
    grab() {
      if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth) return;
      const size = fit(frame, sizes.frameWidth);
      frameContext.drawImage(video, 0, 0, size.width, size.height);
      const reduced = fit(small, sizes.lumaWidth);
      // From the frame just drawn, so both show the same instant.
      smallContext.drawImage(frame, 0, 0, reduced.width, reduced.height);
      const pixels = smallContext.getImageData(0, 0, reduced.width, reduced.height).data;
      return {
        ...size,
        luma: toLuma(pixels, reduced.width, reduced.height),
        encode: () =>
          new Promise((resolve, reject) =>
            frame.toBlob(
              (blob) => {
                if (!blob) return reject(new Error("The frame could not be encoded"));
                blob.arrayBuffer().then((buffer) => resolve(new Uint8Array(buffer)), reject);
              },
              "image/jpeg",
              sizes.jpegQuality,
            ),
          ),
      };
    },
    release() {
      video.pause();
      video.srcObject = null;
      // A zero-sized canvas gives its memory back without waiting to be collected.
      frame.width = frame.height = small.width = small.height = 0;
    },
  };
}
