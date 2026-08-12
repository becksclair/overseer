export const SAGA_PRODUCTION_CONTROL_URL = "wss://overseer.heliasar.com/v1/control";
export const SAGA_INTEGRATION_OPT_IN = "I_UNDERSTAND_THIS_TARGETS_SAGA_READ_ONLY";

export type DesktopControlRoute = Readonly<{
  environment: "development" | "production" | "saga-integration";
  url: string;
  token?: string;
}>;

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

function localDevelopmentControlUrl(value: string): string {
  const canonical = canonicalControlUrl(value, "OVERSEER_CONTROL_URL");
  const url = new URL(canonical);
  if (url.protocol !== "ws:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) {
    throw new Error("development OVERSEER_CONTROL_URL must be loopback ws");
  }
  return canonical;
}

export function resolveDesktopControlRoute(
  packaged: boolean,
  environment: NodeJS.ProcessEnv,
): DesktopControlRoute {
  const runtimeEnvironment = environment.OVERSEER_RUNTIME_ENVIRONMENT;
  if (runtimeEnvironment !== undefined && runtimeEnvironment !== "production") {
    throw new Error("OVERSEER_RUNTIME_ENVIRONMENT must be production when set");
  }
  const integrationOptIn = environment.OVERSEER_SAGA_INTEGRATION_READ_ONLY;
  if (integrationOptIn !== undefined) {
    if (packaged || runtimeEnvironment === "production") {
      throw new Error("Saga integration routing is only available to a local app");
    }
    if (integrationOptIn !== SAGA_INTEGRATION_OPT_IN) {
      throw new Error(`OVERSEER_SAGA_INTEGRATION_READ_ONLY must equal ${SAGA_INTEGRATION_OPT_IN}`);
    }
    const endpoint = environment.OVERSEER_SAGA_INTEGRATION_CONTROL_URL;
    const token = environment.OVERSEER_SAGA_INTEGRATION_CONTROL_TOKEN;
    if (!endpoint) throw new Error("OVERSEER_SAGA_INTEGRATION_CONTROL_URL is required");
    if (!token) throw new Error("OVERSEER_SAGA_INTEGRATION_CONTROL_TOKEN is required");
    const url = canonicalControlUrl(endpoint, "OVERSEER_SAGA_INTEGRATION_CONTROL_URL");
    if (new URL(url).protocol !== "wss:") {
      throw new Error("OVERSEER_SAGA_INTEGRATION_CONTROL_URL must use wss");
    }
    if (url !== SAGA_PRODUCTION_CONTROL_URL) {
      throw new Error(
        "OVERSEER_SAGA_INTEGRATION_CONTROL_URL must target the canonical Saga daemon",
      );
    }
    return { environment: "saga-integration", url, token };
  }

  if (packaged) {
    if (runtimeEnvironment !== "production") {
      throw new Error("packaged Overseer requires OVERSEER_RUNTIME_ENVIRONMENT=production");
    }
    if (environment.OVERSEER_CONTROL_URL !== undefined) {
      throw new Error("packaged Overseer does not accept OVERSEER_CONTROL_URL overrides");
    }
    const token = environment.OVERSEER_CONTROL_TOKEN;
    if (!token) throw new Error("packaged Overseer requires OVERSEER_CONTROL_TOKEN");
    return {
      environment: "production",
      url: SAGA_PRODUCTION_CONTROL_URL,
      token,
    };
  }
  if (runtimeEnvironment === "production") {
    throw new Error("OVERSEER_RUNTIME_ENVIRONMENT=production requires packaged Overseer");
  }

  return {
    environment: "development",
    url: localDevelopmentControlUrl(
      environment.OVERSEER_CONTROL_URL ?? "ws://127.0.0.1:8787/v1/control",
    ),
    token: environment.OVERSEER_CONTROL_TOKEN,
  };
}

export function controlHttpBaseUrl(route: DesktopControlRoute): URL {
  const url = new URL(route.url);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = "/";
  return url;
}
