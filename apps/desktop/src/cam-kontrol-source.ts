import { toLuma } from "./camera-capture.ts";
import type { CameraSource } from "./camera-control.ts";

export function camKontrolSource(
  preview: HTMLVideoElement,
  read: Window["overseer"]["camera"]["sharedView"],
): CameraSource {
  const canvas = document.createElement("canvas");
  const small = document.createElement("canvas");
  const surface = canvas.getContext("2d");
  const scaled = small.getContext("2d", { willReadFrequently: true });
  if (!surface || !scaled) throw Error("Camera preview unavailable");
  const stream = canvas.captureStream(0);
  const track = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  return {
    start({ cameraId, onFrame, onEnded }) {
      if (!cameraId) return onEnded();
      let published = false;
      const start = performance.now();
      async function tick(id: string) {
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
              canvas.width = width;
              canvas.height = height;
              surface!.drawImage(bitmap, 0, 0);
              // Attaching the preview switches WebRTC away from an active screen share.
              if (!published) {
                published = true;
                preview.srcObject = stream;
                void preview.play().catch(() => {});
              }
              track.requestFrame();
              small.width = 160;
              small.height = Math.max(1, Math.round((height * 160) / width));
              scaled!.drawImage(bitmap, 0, 0, small.width, small.height);
              const luma = toLuma(
                scaled!.getImageData(0, 0, small.width, small.height).data,
                small.width,
                small.height,
              );
              onFrame({
                width,
                height,
                atMs: performance.now() - start,
                jpeg: image.jpeg,
                luma: luma.data,
                lumaWidth: luma.width,
                lumaHeight: luma.height,
                moveId: image.moveId,
              });
            } finally {
              bitmap.close();
            }
          }
          if (!stopped) timer = setTimeout(() => void tick(id), 250);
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
      canvas.width = small.width = 0;
      if (preview.srcObject === stream) preview.srcObject = null;
    },
  };
}
