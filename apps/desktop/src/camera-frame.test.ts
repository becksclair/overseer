import { describe, expect, test } from "bun:test";
import {
  cameraFrameBody,
  cameraFrameHeaders,
  cameraRequestHeaders,
  MAX_CAMERA_JPEG_BYTES,
  parseCameraFrame,
} from "./camera-frame.ts";

const CAMERA_ID = "6f1d3c2e-0f35-4a55-9a43-0f2f1f3b1a10";

function jpeg(length = 8) {
  const bytes = new Uint8Array(length);
  bytes.set([0xff, 0xd8, 0xff]);
  return bytes;
}

function valid(overrides: Record<string, unknown> = {}) {
  return {
    cameraId: CAMERA_ID,
    atMs: 250,
    width: 640,
    height: 360,
    lumaWidth: 4,
    lumaHeight: 2,
    luma: new Uint8Array(8),
    jpeg: jpeg(),
    ...overrides,
  };
}

describe("camera frame check", () => {
  test("accepts a frame whose luma matches its size", () => {
    const checked = parseCameraFrame(valid());
    expect(checked.ok).toBe(true);
  });

  test("refuses what is not a frame", () => {
    for (const input of [undefined, null, 3, "frame", [], {}])
      expect(parseCameraFrame(input).ok).toBe(false);
  });

  test("refuses a camera id that is not a UUID", () => {
    for (const cameraId of [undefined, "", "camera-1", 7, `${CAMERA_ID}x`])
      expect(parseCameraFrame(valid({ cameraId })).ok).toBe(false);
  });

  test("refuses a time that is negative, infinite or not a number", () => {
    for (const atMs of [-1, Infinity, -Infinity, NaN, "250", undefined])
      expect(parseCameraFrame(valid({ atMs })).ok).toBe(false);
    expect(parseCameraFrame(valid({ atMs: 0 })).ok).toBe(true);
  });

  test("refuses luma bytes that are not width times height", () => {
    expect(parseCameraFrame(valid({ luma: new Uint8Array(7) })).ok).toBe(false);
    expect(parseCameraFrame(valid({ luma: new Uint8Array(9) })).ok).toBe(false);
    expect(parseCameraFrame(valid({ luma: Array.from({ length: 8 }, () => 0) })).ok).toBe(false);
    expect(parseCameraFrame(valid({ luma: new Uint16Array(8) })).ok).toBe(false);
  });

  test("refuses sizes that are not whole and sane", () => {
    for (const patch of [
      { width: 0 },
      { height: 640.5 },
      { width: 99_999 },
      { lumaWidth: 0 },
      { lumaHeight: 100_000 },
      { width: "640" },
    ])
      expect(parseCameraFrame(valid(patch)).ok).toBe(false);
  });

  test("keeps the JPEG under 1 MB and a real JPEG", () => {
    expect(parseCameraFrame(valid({ jpeg: jpeg(MAX_CAMERA_JPEG_BYTES - 1) })).ok).toBe(true);
    expect(parseCameraFrame(valid({ jpeg: jpeg(MAX_CAMERA_JPEG_BYTES) })).ok).toBe(false);
    expect(parseCameraFrame(valid({ jpeg: new Uint8Array(0) })).ok).toBe(false);
    expect(parseCameraFrame(valid({ jpeg: new Uint8Array(16) })).ok).toBe(false);
    expect(parseCameraFrame(valid({ jpeg: "bytes" })).ok).toBe(false);
  });

  test("names what is wrong without repeating the frame", () => {
    const checked = parseCameraFrame(valid({ luma: new Uint8Array(3) }));
    expect(checked).toEqual({ ok: false, reason: "The luma bytes do not match the luma size" });
  });
});

describe("camera requests", () => {
  const identity = { clientId: "client-1", connectionEpoch: 4, cameraId: CAMERA_ID };

  test("a frame is the luma bytes followed directly by the JPEG bytes", () => {
    const body = cameraFrameBody({
      atMs: 0,
      width: 2,
      height: 1,
      lumaWidth: 2,
      lumaHeight: 1,
      luma: Uint8Array.of(1, 2),
      jpeg: Uint8Array.of(0xff, 0xd8, 0xff, 9),
    });
    expect([...body]).toEqual([1, 2, 0xff, 0xd8, 0xff, 9]);
  });

  test("frame headers carry the identity, time and both sizes", () => {
    const [frame] = [
      {
        atMs: 749.6,
        width: 640,
        height: 360,
        lumaWidth: 160,
        lumaHeight: 90,
        luma: new Uint8Array(0),
        jpeg: new Uint8Array(0),
      },
    ];
    expect(cameraFrameHeaders(identity, frame!)).toEqual({
      "X-Client-Id": "client-1",
      "X-Connection-Epoch": "4",
      "X-Camera-Id": CAMERA_ID,
      "Content-Type": "application/octet-stream",
      "X-Frame-At-Ms": "750",
      "X-Frame-Size": "640x360",
      "X-Luma-Size": "160x90",
    });
  });

  test("a delete carries only the identity", () => {
    expect(cameraRequestHeaders(identity)).toEqual({
      "X-Client-Id": "client-1",
      "X-Connection-Epoch": "4",
      "X-Camera-Id": CAMERA_ID,
    });
  });
});
