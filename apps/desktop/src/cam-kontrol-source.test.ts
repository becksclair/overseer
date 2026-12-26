import { afterEach, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { camKontrolSource } from "./cam-kontrol-source.ts";

ownClock();

const real = {
  document: globalThis.document,
  createImageBitmap: globalThis.createImageBitmap,
};
afterEach(() => void Object.assign(globalThis, real));

test("held pictures are checked here and never go out", async () => {
  let sent = 0;
  const context = {
    drawImage() {},
    getImageData: (_x: number, _y: number, width: number, height: number) => ({
      data: new Uint8ClampedArray(width * height * 4),
    }),
  };
  const track = { requestFrame: () => void sent++, stop() {} };
  Object.assign(globalThis, {
    document: {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => context,
        captureStream: () => ({ getVideoTracks: () => [track] }),
      }),
    },
    createImageBitmap: async () => ({ width: 640, height: 480, close() {} }),
  });
  let sequence = 0;
  let held = false;
  const heldPictures = new Set<number>();
  const sentFrom = new Set<unknown>();
  const checkedOn = new Set<unknown>();
  const counts = { checked: 0, uploaded: 0, alive: 0 };
  const source = camKontrolSource(
    { play: async () => {} } as unknown as HTMLVideoElement,
    async () => {
      if (held) heldPictures.add(++sequence);
      else sequence++;
      return {
        jpeg: new Uint8Array(3),
        sequence,
        capturedAtMs: sequence,
        moving: false,
        moveId: 1,
        held,
      };
    },
    (canvas, decoded, _capturedAtMs, isHeld) => {
      counts.checked++;
      expect(isHeld).toBe(heldPictures.has(decoded));
      if (isHeld) checkedOn.add(canvas);
      else sentFrom.add(canvas);
    },
  );
  source.start({
    cameraId: "camera",
    onFrame: () => void counts.uploaded++,
    onMovingFrame: () => void counts.alive++,
    onEnded() {},
  });
  await Bun.sleep(100);
  expect(sent).toBeGreaterThan(0);
  expect(counts.uploaded).toBeGreaterThan(0);

  held = true;
  await Bun.sleep(40);
  const before = { sent, ...counts };
  await Bun.sleep(400);
  expect(sent).toBe(before.sent);
  expect(counts.uploaded).toBe(before.uploaded);
  expect(counts.checked).toBeGreaterThan(before.checked);
  expect(counts.alive).toBeGreaterThan(before.alive);
  // The canvas behind the video never holds such a picture, so a late capture cannot send it either.
  expect(checkedOn.size).toBe(1);
  expect([...sentFrom].some((canvas) => checkedOn.has(canvas))).toBe(false);

  held = false;
  await Bun.sleep(400);
  source.stop();
  expect(sent).toBeGreaterThan(before.sent);
  expect(counts.uploaded).toBeGreaterThan(before.uploaded);
});
