import { toLuma } from "./camera-capture.ts";
import type { CameraSource } from "./camera-control.ts";

const PREVIEW_PERIOD_MS = 1000 / 30;
const SAMPLE_PERIOD_MS = 1000 / 4;

export function camKontrolSource(
  preview: HTMLVideoElement,
  read: Window["overseer"]["camera"]["sharedView"],
  onDecoded?: (
    canvas: HTMLCanvasElement,
    sequence: number,
    capturedAtMs: number,
    held: boolean,
  ) => void,
): CameraSource {
  const canvas = document.createElement("canvas");
  /** Pictures that are only checked on this computer. The other canvas is what goes out. */
  const local = document.createElement("canvas");
  const small = document.createElement("canvas");
  const surface = canvas.getContext("2d");
  const localSurface = local.getContext("2d");
  const scaled = small.getContext("2d", { willReadFrequently: true });
  if (!surface || !localSurface || !scaled) throw Error("Camera preview unavailable");
  const stream = canvas.captureStream(0);
  const track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  return {
    start({ cameraId, onFrame, onMovingFrame, onEnded }) {
      if (!cameraId) return onEnded();
      let published = false;
      let lastSample = -Infinity;
      let sampledMove: number | undefined;
      const start = performance.now();
      let nextFrame = start;
      async function tick(id: string) {
        nextFrame = Math.max(nextFrame + PREVIEW_PERIOD_MS, performance.now());
        try {
          const image = await read(id);
          if (stopped) return;
          if (image === "ended") return onEnded();
          if (image !== "skip") {
            const bitmap = await createImageBitmap(new Blob([image.jpeg], { type: "image/jpeg" }));
            try {
              if (stopped) return;
              const { width, height } = bitmap;
              if (width > 4096 || height > 4096) return onEnded();
              const { held } = image;
              const target = held ? local : canvas;
              if (target.width !== width) target.width = width;
              if (target.height !== height) target.height = height;
              (held ? localSurface : surface)!.drawImage(bitmap, 0, 0);
              // Attaching the preview switches WebRTC away from an active screen share.
              if (!published && !held) {
                published = true;
                preview.srcObject = stream;
                void preview.play().catch(() => {});
              }
              if (!held) track.requestFrame();
              if (image.sequence !== undefined && image.capturedAtMs !== undefined)
                onDecoded?.(target, image.sequence, image.capturedAtMs, !!held);
              const now = performance.now();
              if (held || image.moving) {
                onMovingFrame(now - start);
              } else if (image.moveId !== sampledMove || now - lastSample >= SAMPLE_PERIOD_MS) {
                sampledMove = image.moveId;
                lastSample = now;
                const scaledHeight = Math.max(1, Math.round((height * 160) / width));
                if (small.width !== 160) small.width = 160;
                if (small.height !== scaledHeight) small.height = scaledHeight;
                scaled!.drawImage(bitmap, 0, 0, small.width, small.height);
                const luma = toLuma(
                  scaled!.getImageData(0, 0, small.width, small.height).data,
                  small.width,
                  small.height,
                );
                onFrame({
                  width,
                  height,
                  atMs: now - start,
                  jpeg: image.jpeg,
                  luma: luma.data,
                  lumaWidth: luma.width,
                  lumaHeight: luma.height,
                  moveId: image.moveId,
                });
              }
            } finally {
              bitmap.close();
            }
          }
          if (!stopped) {
            const remaining = nextFrame - performance.now();
            timer = setTimeout(() => void tick(id), Math.max(0, remaining));
          }
        } catch {
          if (!stopped) onEnded();
        }
      }
      void tick(cameraId);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      track.stop();
      canvas.width = local.width = small.width = 0;
      if (preview.srcObject === stream) preview.srcObject = null;
    },
  };
}
