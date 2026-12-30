/** The overseerd on this machine; overridable only to another loopback port. */
export const DEFAULT_CONTROL_URL = "ws://127.0.0.1:8787/v1/control";

export type DesktopControlRoute = Readonly<{ url: string; token?: string }>;

export class BoundedResponseTooLargeError extends Error {
  constructor() {
    super("response body is too large");
    this.name = "BoundedResponseTooLargeError";
  }
}

/** Read a response body incrementally while enforcing its raw UTF-8 byte limit. */
export async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new RangeError("maxBytes must be a non-negative safe integer");

  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new BoundedResponseTooLargeError();
  }
  if (!response.body) return "";

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const textChunks: string[] = [];
  let totalBytes = 0;
  let cancelled = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (value.byteLength > maxBytes - totalBytes) {
        cancelled = true;
        await reader.cancel().catch(() => {});
        throw new BoundedResponseTooLargeError();
      }
      totalBytes += value.byteLength;
      textChunks.push(decoder.decode(value, { stream: true }));
    }
    textChunks.push(decoder.decode());
    return textChunks.join("");
  } catch (error) {
    if (!cancelled) await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function canonicalControlUrl(value: string, label: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be an absolute WebSocket URL`);
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error(`${label} must use ws or wss`);
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/v1/control") {
    throw new Error(`${label} must be a canonical /v1/control WebSocket URL`);
  }
  return url.toString();
}

function localControlUrl(value: string): string {
  const canonical = canonicalControlUrl(value, "OVERSEER_CONTROL_URL");
  const url = new URL(canonical);
  if (url.protocol !== "ws:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) {
    throw new Error("OVERSEER_CONTROL_URL must be a loopback ws URL");
  }
  return canonical;
}

/**
 * The desktop always talks to the overseerd on this machine, packaged or not. The token comes from
 * the environment or, for a Finder-launched app, from the daemon's owner-only token file.
 */
export function resolveDesktopControlRoute(
  environment: NodeJS.ProcessEnv,
  readTokenFile: (port: number) => string | undefined,
): DesktopControlRoute {
  const url = localControlUrl(environment.OVERSEER_CONTROL_URL ?? DEFAULT_CONTROL_URL);
  const token =
    environment.OVERSEER_CONTROL_TOKEN || readTokenFile(Number(new URL(url).port || 80));
  return {
    url,
    ...(token ? { token } : {}),
  };
}

export function controlHttpBaseUrl(route: DesktopControlRoute): URL {
  const url = new URL(route.url);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = "/";
  return url;
}

export async function desktopServiceOnline(
  get: (path: string) => Promise<{ available: boolean; body?: unknown }>,
): Promise<boolean> {
  const health = await get("/health?authenticated=1");
  const body = health.body as { ok?: unknown; authenticated?: unknown } | undefined;
  if (!health.available || body?.ok !== true) return false;
  // Older daemons ignore the query and return public health even for a rejected token.
  if (body.authenticated === undefined) return (await get("/v1/settings/defaults")).available;
  return body.authenticated === true;
}
