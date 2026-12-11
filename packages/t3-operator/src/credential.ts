import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { OperatorBackendError } from "@overseer/operator-contract";

/** An approved T3 Code MCP OAuth client session. Owner-only on disk; never logged. */
export type T3Credential = {
  origin: string;
  clientId: string;
  accessToken: string;
  /** Epoch milliseconds. T3 issues 30-day sessions with no refresh grant. */
  expiresAt: number;
};

export const DEFAULT_T3_ORIGIN = "http://127.0.0.1:3773";
export const defaultT3CredentialPath = () => join(homedir(), ".overseer", "t3-mcp-client.json");

export class T3CredentialError extends OperatorBackendError {
  readonly reason: "missing" | "invalid" | "expired";
  constructor(message: string, reason: T3CredentialError["reason"]) {
    super(message, `credential-${reason}`);
    this.name = "T3CredentialError";
    this.reason = reason;
  }
}

const SIGN_IN_HINT = "Run `bun run t3:sign-in` and approve Overseer in T3 Code.";

export async function readT3Credential(path = defaultT3CredentialPath()): Promise<T3Credential> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    throw new T3CredentialError(`No T3 Code credential at ${path}. ${SIGN_IN_HINT}`, "missing");
  }
  let parsed: Partial<T3Credential>;
  try {
    // `null` is valid JSON; it falls through to the shape check below.
    parsed = (JSON.parse(raw) ?? {}) as Partial<T3Credential>;
  } catch {
    throw new T3CredentialError(
      `The T3 Code credential at ${path} is malformed. ${SIGN_IN_HINT}`,
      "invalid",
    );
  }
  if (
    typeof parsed.origin !== "string" ||
    typeof parsed.clientId !== "string" ||
    typeof parsed.accessToken !== "string" ||
    typeof parsed.expiresAt !== "number"
  )
    throw new T3CredentialError(
      `The T3 Code credential at ${path} is malformed. ${SIGN_IN_HINT}`,
      "invalid",
    );
  return parsed as T3Credential;
}

/** Bearer source that re-reads the file once the cached session expires (after a re-sign-in). */
export function t3AccessToken(path = defaultT3CredentialPath()) {
  let cached: T3Credential | undefined;
  let cachedModified: number | undefined;
  return async (): Promise<string> => {
    // A re-sign-in replaces the file, so a running daemon picks it up without a restart.
    const modified = (await stat(path).catch(() => undefined))?.mtimeMs;
    if (!cached || modified !== cachedModified || cached.expiresAt <= Date.now()) {
      cached = await readT3Credential(path);
      cachedModified = modified;
    }
    if (cached.expiresAt <= Date.now())
      throw new T3CredentialError(`The T3 Code credential has expired. ${SIGN_IN_HINT}`, "expired");
    return cached.accessToken;
  };
}

const base64Url = (bytes: Buffer) => bytes.toString("base64url");

async function getJson(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

/**
 * Registers Overseer as an MCP OAuth client of a T3 Code server (PKCE, loopback redirect) and
 * waits for the owner to approve it in T3. Stores the issued session owner-only.
 */
export async function signInToT3(options: {
  origin?: string;
  path?: string;
  clientName?: string;
  timeoutMs?: number;
  onApprovalUrl: (url: string) => void;
}): Promise<T3Credential> {
  const origin = (options.origin ?? DEFAULT_T3_ORIGIN).replace(/\/+$/u, "");
  const path = options.path ?? defaultT3CredentialPath();
  const metadata = await getJson(`${origin}/.well-known/oauth-authorization-server`);
  const { resource } = (await getJson(`${origin}/.well-known/oauth-protected-resource/mcp`)) as {
    resource: string;
  };
  const state = base64Url(randomBytes(24));
  const verifier = base64Url(randomBytes(48));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  const { promise: codePromise, resolve: deliver, reject } = Promise.withResolvers<string>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/callback") return new Response("not found", { status: 404 });
      const code = url.searchParams.get("code");
      if (url.searchParams.get("state") !== state || !code) {
        reject(new Error(`T3 sign-in failed: ${url.searchParams.get("error") ?? "bad state"}`));
        return new Response("Overseer sign-in failed. You can close this tab.");
      }
      deliver(code);
      return new Response("Overseer is signed in to T3 Code. You can close this tab.");
    },
  });
  const redirectUri = `http://127.0.0.1:${server.port}/callback`;
  try {
    const registration = await fetch(String(metadata.registration_endpoint), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: options.clientName ?? "Overseer",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    if (!registration.ok) throw new Error(`T3 client registration: HTTP ${registration.status}`);
    const clientId = String(((await registration.json()) as { client_id: unknown }).client_id);
    const authorizeUrl = new URL(String(metadata.authorization_endpoint));
    for (const [key, value] of Object.entries({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      resource,
      scope: "orchestration:read orchestration:operate",
    }))
      authorizeUrl.searchParams.set(key, value);
    options.onApprovalUrl(authorizeUrl.href);
    const timeout = setTimeout(
      () => reject(new Error("T3 sign-in approval timed out")),
      options.timeoutMs ?? 10 * 60_000,
    );
    const code = await codePromise.finally(() => clearTimeout(timeout));
    const tokenResponse = await fetch(String(metadata.token_endpoint), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource,
      }),
    });
    if (!tokenResponse.ok) throw new Error(`T3 token exchange: HTTP ${tokenResponse.status}`);
    const token = (await tokenResponse.json()) as { access_token: string; expires_in: number };
    const credential: T3Credential = {
      origin,
      clientId,
      accessToken: token.access_token,
      expiresAt: Date.now() + token.expires_in * 1000,
    };
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // Write then rename, so a running daemon never reads a half-written credential.
    const staging = `${path}.${process.pid}.tmp`;
    await writeFile(staging, JSON.stringify(credential), { mode: 0o600 });
    await chmod(staging, 0o600);
    await rename(staging, path);
    return credential;
  } finally {
    await server.stop(true);
  }
}
