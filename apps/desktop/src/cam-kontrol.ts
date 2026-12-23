import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export interface SharedView {
  sequence?: number;
  capturedAtMs?: number;
  jpeg: Uint8Array<ArrayBuffer>;
  moveId: number;
  moving?: boolean;
  /** Taken while the camera looked for its owner. It must not leave this computer. */
  held?: boolean;
}

const MAX_RESPONSE_CHARS = 64 * 1024;

export async function readFrameResponse(chunks: AsyncIterable<string>): Promise<unknown> {
  let line = "";
  for await (const chunk of chunks) {
    if (line.length + chunk.length > MAX_RESPONSE_CHARS) throw Error("Oversized camera response");
    line += chunk;
    if (chunk.includes("\n")) return JSON.parse(line);
  }
  throw Error("Incomplete camera response");
}

export async function requestCamera(
  request: { op: string } & Record<string, string>,
  timeoutMs = 1500,
): Promise<unknown> {
  const socket = createConnection(join(homedir(), ".config/cam-kontrol/camera.sock"));
  const timer = setTimeout(() => socket.destroy(), timeoutMs);
  try {
    socket.write(JSON.stringify(request) + "\n");
    socket.setEncoding("utf8");
    return await readFrameResponse(socket);
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

// Only a definite "off" or an absent service permits Auto to open the device.
// A busy, malformed or timed out response must not silently change the source.
export async function activeShare(
  read: (request: { op: "status" }) => Promise<unknown> = requestCamera,
): Promise<string | undefined> {
  const raw = await read({ op: "status" }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ECONNREFUSED")
      return { ok: true, sharing: false };
    throw error;
  });
  const status = raw as { ok?: unknown; sharing?: unknown; session?: unknown } | null;
  if (status?.ok === true) {
    if (status.sharing === false) return undefined;
    if (status.sharing === true && typeof status.session === "string" && status.session)
      return status.session;
  }
  throw Error("Could not verify local camera sharing.");
}
