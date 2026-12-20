/**
 * One camera frame as it crosses from the page to the main process, and the request the daemon
 * receives. Frames stay in memory: nothing here logs, stores or echoes their bytes.
 */

/** The JPEG must be smaller than this. */
export const MAX_CAMERA_JPEG_BYTES = 1_000_000;

const MAX_FRAME_EDGE = 4_096;
const MAX_LUMA_EDGE = 512;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CameraFrame {
  /** Milliseconds from the first frame of this camera session. */
  atMs: number;
  moveId?: number;
  width: number;
  height: number;
  lumaWidth: number;
  lumaHeight: number;
  /** One grayscale byte per pixel, `lumaWidth * lumaHeight` of them. */
  luma: Uint8Array;
  jpeg: Uint8Array;
}

export interface CameraFramePayload extends CameraFrame {
  cameraId: string;
}

export type CameraFrameCheck =
  | { ok: true; frame: CameraFramePayload }
  | { ok: false; reason: string };

export function isCameraId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function edge(value: unknown, limit: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= limit;
}

/** Checks a frame from the page, which main must not trust. */
export function parseCameraFrame(input: unknown): CameraFrameCheck {
  if (!input || typeof input !== "object" || Array.isArray(input))
    return { ok: false, reason: "The frame is not an object" };
  const frame = input as Record<string, unknown>;
  if (!isCameraId(frame.cameraId)) return { ok: false, reason: "The camera id is not valid" };
  const { atMs, width, height, lumaWidth, lumaHeight, luma, jpeg } = frame;
  if (typeof atMs !== "number" || !Number.isFinite(atMs) || atMs < 0)
    return { ok: false, reason: "The frame time is not valid" };
  if (!edge(width, MAX_FRAME_EDGE) || !edge(height, MAX_FRAME_EDGE))
    return { ok: false, reason: "The frame size is not valid" };
  if (!edge(lumaWidth, MAX_LUMA_EDGE) || !edge(lumaHeight, MAX_LUMA_EDGE))
    return { ok: false, reason: "The luma size is not valid" };
  if (!(luma instanceof Uint8Array) || luma.byteLength !== lumaWidth * lumaHeight)
    return { ok: false, reason: "The luma bytes do not match the luma size" };
  if (!(jpeg instanceof Uint8Array) || jpeg.byteLength < 3)
    return { ok: false, reason: "The JPEG is missing" };
  if (jpeg.byteLength >= MAX_CAMERA_JPEG_BYTES)
    return { ok: false, reason: "The JPEG is too large" };
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff)
    return { ok: false, reason: "The image is not a JPEG" };
  return {
    ok: true,
    frame: {
      ...(typeof frame.moveId === "number" &&
      Number.isSafeInteger(frame.moveId) &&
      frame.moveId >= 0
        ? { moveId: frame.moveId }
        : {}),
      cameraId: frame.cameraId,
      atMs,
      width,
      height,
      lumaWidth,
      lumaHeight,
      luma,
      jpeg,
    },
  };
}

/** The luma bytes followed directly by the JPEG bytes. */
export function cameraFrameBody(frame: CameraFrame): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(frame.luma.byteLength + frame.jpeg.byteLength);
  body.set(frame.luma, 0);
  body.set(frame.jpeg, frame.luma.byteLength);
  return body;
}

export interface CameraRequestIdentity {
  clientId: string;
  connectionEpoch: number;
  cameraId: string;
}

export function cameraRequestHeaders(identity: CameraRequestIdentity): Record<string, string> {
  return {
    "X-Client-Id": identity.clientId,
    "X-Connection-Epoch": String(identity.connectionEpoch),
    "X-Camera-Id": identity.cameraId,
  };
}

/** `atMs` goes out as whole milliseconds: frames are a quarter second apart. */
export function cameraFrameHeaders(
  identity: CameraRequestIdentity,
  frame: CameraFrame,
): Record<string, string> {
  return {
    ...cameraRequestHeaders(identity),
    "Content-Type": "application/octet-stream",
    ...(frame.moveId !== undefined ? { "X-Camera-Move": String(frame.moveId) } : {}),
    "X-Frame-At-Ms": String(Math.round(frame.atMs)),
    "X-Frame-Size": `${frame.width}x${frame.height}`,
    "X-Luma-Size": `${frame.lumaWidth}x${frame.lumaHeight}`,
  };
}
