import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { MAX_CAMERA_JPEG_BYTES } from "./camera-frame.ts";

export interface SharedView {
  jpeg: Uint8Array<ArrayBuffer>;
  moveId: number;
}

async function requestFrame(session?: string): Promise<unknown> {
  const socket = createConnection(join(homedir(), ".config/cam-kontrol/camera.sock"));
  const timer = setTimeout(() => socket.destroy(), 1500);
  try {
    socket.write(JSON.stringify({ op: "frame", session }) + "\n");
    socket.setEncoding("utf8");
    let line = "";
    for await (const chunk of socket) {
      line += chunk;
      if (line.length > 1250000) break;
      if (line.includes("\n")) return JSON.parse(line);
    }
    throw Error("Incomplete camera response");
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

export function sharedCamera(read = requestFrame) {
  let session: string | undefined;
  let previous = 0;
  let pending = false;
  return async (): Promise<SharedView | "skip" | "ended"> => {
    if (pending) return "skip";
    pending = true;
    try {
      const raw = await read(session);
      if (!raw || typeof raw !== "object") return "ended";
      const r = raw as Record<string, unknown>;
      if (r.ok === false && (r.error === "frame unavailable" || r.error === "busy")) return "skip";
      if (
        r.ok !== true ||
        typeof r.session !== "string" ||
        !r.session ||
        (session && session !== r.session) ||
        typeof r.seq !== "number" ||
        !Number.isSafeInteger(r.seq) ||
        r.seq <= 0 ||
        typeof r.move_id !== "number" ||
        !Number.isSafeInteger(r.move_id) ||
        r.move_id < 0 ||
        typeof r.age_ms !== "number" ||
        !Number.isFinite(r.age_ms) ||
        r.age_ms < 0 ||
        r.age_ms > 750 ||
        typeof r.jpeg !== "string" ||
        !r.jpeg.startsWith("/9j/") ||
        typeof r.moving !== "boolean"
      )
        return "ended";
      session = r.session;
      if (r.seq <= previous) return "skip";
      previous = r.seq;
      if (r.moving) return "skip";
      const jpeg = Buffer.from(r.jpeg, "base64");
      if (jpeg.length >= MAX_CAMERA_JPEG_BYTES) return "ended";
      return { jpeg: Uint8Array.from(jpeg), moveId: r.move_id };
    } catch {
      return "ended";
    } finally {
      pending = false;
    }
  };
}
