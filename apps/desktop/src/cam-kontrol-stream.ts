import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SharedView } from "./cam-kontrol.ts";
import { toWallTime } from "./wall-clock.ts";

const MAX_HEADER_BYTES = 4096;
const MAX_JPEG_BYTES = 900_000;
const MAX_AGE_MS = 750;
const IDLE_MS = 1500;

interface Frame {
  session: string;
  seq: number;
  expires: number;
  view: SharedView;
}

function parseHeader(line: string, receivedAt: number, session?: string): Frame {
  const r = JSON.parse(line) as Record<string, unknown>;
  if (
    r.ok !== true ||
    typeof r.session !== "string" ||
    !r.session ||
    (session !== undefined && session !== r.session) ||
    typeof r.seq !== "number" ||
    !Number.isSafeInteger(r.seq) ||
    r.seq <= 0 ||
    typeof r.move_id !== "number" ||
    !Number.isSafeInteger(r.move_id) ||
    r.move_id < 0 ||
    typeof r.moving !== "boolean" ||
    typeof r.age_ms !== "number" ||
    !Number.isFinite(r.age_ms) ||
    r.age_ms < 0 ||
    r.age_ms > 2000 ||
    typeof r.bytes !== "number" ||
    !Number.isInteger(r.bytes) ||
    r.bytes < 3 ||
    r.bytes > MAX_JPEG_BYTES
  )
    throw Error("Invalid camera stream header");
  return {
    session: r.session,
    seq: r.seq,
    expires: receivedAt + MAX_AGE_MS - r.age_ms,
    view: {
      sequence: r.seq,
      capturedAtMs: toWallTime(receivedAt - r.age_ms),
      jpeg: new Uint8Array(r.bytes),
      moveId: r.move_id,
      moving: r.moving,
    },
  };
}

/** A single native opt-in. Only the current partial record and newest complete frame are retained. */
export function cameraStream(
  initialSession?: string,
  path = join(homedir(), ".config/cam-kontrol/camera.sock"),
) {
  let session = initialSession;
  let socket: Socket | undefined;
  let closed = false;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let waiting: ((value: SharedView | "ended") => void) | undefined;
  let latest: Frame | undefined;
  let previous = 0;
  const header = Buffer.alloc(MAX_HEADER_BYTES);
  let frame: Frame | undefined;
  let used = 0;
  let receivedAt = 0;

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(idle);
    socket?.destroy();
    latest = undefined;
    frame = undefined;
    waiting?.("ended");
    waiting = undefined;
  }

  function deliver() {
    if (!waiting || !latest) return;
    if (performance.now() > latest.expires) {
      latest = undefined;
      return;
    }
    waiting(latest.view);
    waiting = undefined;
    latest = undefined;
  }

  function receive(chunk: Buffer) {
    if (closed) return;
    try {
      let offset = 0;
      while (offset < chunk.length) {
        if (!frame) {
          if (!used) receivedAt = performance.now();
          const newline = chunk.indexOf(10, offset);
          const end = newline < 0 ? chunk.length : newline;
          if (used + end - offset > MAX_HEADER_BYTES) return close();
          used += chunk.copy(header, used, offset, end);
          if (newline < 0) break;
          frame = parseHeader(header.toString("utf8", 0, used), receivedAt, session);
          session = frame.session;
          used = 0;
          offset = newline + 1;
        }
        const jpeg = frame.view.jpeg;
        const count = Math.min(chunk.length - offset, jpeg.length - used);
        jpeg.set(chunk.subarray(offset, offset + count), used);
        offset += count;
        used += count;
        if (used !== jpeg.length) break;
        if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) return close();
        if (frame.seq > previous) {
          previous = frame.seq;
          latest = frame;
        }
        frame = undefined;
        used = 0;
      }
      deliver();
    } catch {
      close();
    }
  }

  async function read(): Promise<SharedView | "ended" | "skip"> {
    if (closed) return "ended";
    if (waiting) return "skip";
    // Incoming data must not keep the socket alive after the renderer stops reading.
    clearTimeout(idle);
    idle = setTimeout(close, IDLE_MS);
    return new Promise((resolve) => {
      waiting = resolve;
      try {
        if (!socket) {
          socket = createConnection(path);
          socket.on("error", close).on("end", close).on("close", close).on("data", receive);
          socket.write('{"op":"stream"}\n');
        }
        deliver();
      } catch {
        close();
      }
    });
  }

  return { read, close, activeShare: () => (!closed && previous > 0 ? session : undefined) };
}
