import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Which overseerd the desktop drives. The token is stored only beside the URL it belongs to. */
export type ConnectionPreference =
  | { mode: "local" }
  | { mode: "remote"; url: string; token: string }
  // A saved choice that cannot be used. It selects neither service until fixed in settings.
  | { mode: "unusable" };

/** What the renderer may see: never the token itself. */
export type ConnectionPreferenceView =
  | { mode: "local" | "unusable" }
  | { mode: "remote"; url: string };

export const connectionPreferencePath = (directory: string) =>
  join(directory, "desktop-connection.json");

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * The control WebSocket URL for a remote overseerd. Accepts the server's origin (https://host:port)
 * or its control URL. A token may cross the network only over TLS; plain ws is limited to loopback.
 */
export function remoteControlUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Enter the server address (for example, https://host.example.ts.net:8443).");
  }
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol !== "wss:" && url.protocol !== "ws:")
    throw new Error("Use an https:// or wss:// server address.");
  if (url.username || url.password || url.search || url.hash)
    throw new Error("The server address cannot include credentials, a query or a fragment.");
  if (url.pathname === "/" || url.pathname === "") url.pathname = "/v1/control";
  if (url.pathname !== "/v1/control")
    throw new Error("The server address must be the overseerd origin or its /v1/control URL.");
  if (url.protocol === "ws:" && !LOOPBACK_HOSTS.has(url.hostname))
    throw new Error("Use https:// for a remote server so the token is encrypted in transit.");
  return url.toString();
}

function parsePreference(value: unknown): ConnectionPreference {
  if (typeof value !== "object" || value === null) return { mode: "unusable" };
  const record = value as Record<string, unknown>;
  if (record.mode === "local") return { mode: "local" };
  if (
    record.mode !== "remote" ||
    typeof record.url !== "string" ||
    typeof record.token !== "string"
  )
    return { mode: "unusable" };
  try {
    const url = remoteControlUrl(record.url);
    const token = record.token.trim();
    return token ? { mode: "remote", url, token } : { mode: "unusable" };
  } catch {
    return { mode: "unusable" };
  }
}

/** No saved file means first run: the bundled local service. Anything else must parse. */
export function readConnectionPreference(directory: string): ConnectionPreference {
  let text: string;
  try {
    text = readFileSync(connectionPreferencePath(directory), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { mode: "local" }
      : { mode: "unusable" };
  }
  try {
    return parsePreference(JSON.parse(text));
  } catch {
    return { mode: "unusable" };
  }
}

export function writeConnectionPreference(directory: string, preference: ConnectionPreference) {
  const path = connectionPreferencePath(directory);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const staging = `${path}.${process.pid}.tmp`;
  writeFileSync(staging, `${JSON.stringify(preference)}\n`, { mode: 0o600 });
  chmodSync(staging, 0o600);
  renameSync(staging, path);
}

export function connectionPreferenceView(
  preference: ConnectionPreference,
): ConnectionPreferenceView {
  return preference.mode === "remote" ? { mode: "remote", url: preference.url } : preference;
}

/**
 * Apply a change from settings. A blank token keeps the saved one only for the same server, so a
 * token is never sent to an address it was not entered for.
 */
export function nextConnectionPreference(
  current: ConnectionPreference,
  input: unknown,
): ConnectionPreference {
  const request = (typeof input === "object" && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  if (request.mode === "local") return { mode: "local" };
  if (request.mode !== "remote" || typeof request.url !== "string")
    throw new Error("Choose the local service or enter a remote server address.");
  const url = remoteControlUrl(request.url);
  const entered = typeof request.token === "string" ? request.token.trim() : "";
  const token = entered || (current.mode === "remote" && current.url === url ? current.token : "");
  if (!token) throw new Error("Enter the control token for this server.");
  return { mode: "remote", url, token };
}
