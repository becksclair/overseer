import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { holdBackIfStopped } from "./portable-mcp-call.ts";
import type { PortableMcpServerId, PortableMcpTarget } from "./portable-mcp-target.ts";

const endpoint = new URL("https://camera.heliasar.com/mcp");

type PrivateSocket = { path: string; dev: bigint; ino: bigint };

async function privateSocket(home: string, uid: number): Promise<PrivateSocket | undefined> {
  const config = join(home, ".config");
  const directory = join(config, "cam-kontrol");
  const socket = join(directory, "mcp.sock");
  try {
    for (const path of [home, config, directory]) {
      const entry = await lstat(path);
      const forbidden = path === directory ? 0o077 : 0o022;
      if (!entry.isDirectory() || entry.uid !== uid || (entry.mode & forbidden) !== 0) return;
    }
    const entry = await lstat(socket, { bigint: true });
    if (entry.isSocket() && entry.uid === BigInt(uid) && (entry.mode & 0o777n) === 0o600n) {
      return { path: socket, dev: entry.dev, ino: entry.ino };
    }
  } catch {
    return undefined;
  }
}

function refusedInitialization(error: unknown, init?: RequestInit): boolean {
  if (
    !(error instanceof Error) ||
    !("code" in error) ||
    (error.code !== "ECONNREFUSED" && error.code !== "ENOENT") ||
    init?.method !== "POST" ||
    typeof init.body !== "string"
  )
    return false;
  try {
    return isInitializeRequest(JSON.parse(init.body));
  } catch {
    return false;
  }
}

/** Keep the granted URL and OAuth resource unchanged. Only the MCP wire transport is local. */
export function preferLocalCamKontrol(
  id: PortableMcpServerId,
  target: Extract<PortableMcpTarget, { type: "streamable-http" }>,
  remote: FetchLike,
  home?: string,
): FetchLike {
  if (
    id.plugin !== "cam-kontrol" ||
    id.server !== "camera" ||
    target.url !== endpoint.href ||
    target.oauth?.type !== "oauth" ||
    typeof Bun === "undefined" ||
    (process.platform !== "darwin" && process.platform !== "linux")
  ) {
    return remote;
  }
  const uid = process.getuid?.();
  if (uid === undefined) return remote;

  const root = home ?? homedir();
  let route: PrivateSocket | "remote" | "closed" | undefined;
  return async (resource, init) => {
    // The SDK also uses this fetch for OAuth discovery and token refresh.
    if (String(resource) !== endpoint.href) return remote(resource, init);
    const socket = typeof route === "string" ? undefined : await privateSocket(root, uid);
    holdBackIfStopped(init);
    if (route === "remote") return remote(resource, init);
    if (
      route === "closed" ||
      (route && (!socket || route.dev !== socket.dev || route.ino !== socket.ino))
    ) {
      route = "closed";
      throw Error("The local camera connection changed. Reconnect to Cam Kontrol.");
    }
    if (!socket) {
      route = "remote";
      return remote(resource, init);
    }
    const first = !route;
    route = socket;

    const headers = new Headers(init?.headers);
    headers.set("Host", endpoint.host);
    try {
      return await Bun.fetch("http://cam-kontrol.invalid/mcp", {
        ...init,
        unix: socket.path,
        headers,
        proxy: false,
        keepalive: false,
        redirect: "error",
      });
    } catch (error) {
      // A cancelled or late call says nothing about the socket that other calls use.
      if (init?.signal?.aborted) throw error;
      // Never replay over HTTPS after dispatch. A failed response may follow a completed move.
      if (!first || route !== socket || !refusedInitialization(error, init)) {
        route = "closed";
        throw error;
      }
      route = "remote";
      return remote(resource, init);
    }
  };
}
