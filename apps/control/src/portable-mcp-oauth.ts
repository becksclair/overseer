import {
  auth,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { isSafePluginAuthorizationUrl } from "@overseer/protocol";
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { fingerprint, PortableMcpError, type PortableMcpServerId } from "./portable-mcp-target.ts";
import type { OpenAiMcpAuth } from "./portable-plugins-schema.ts";

export class PortableMcpAuthRequiredError extends PortableMcpError {
  constructor(
    public readonly serverId: PortableMcpServerId,
    message = `Plugin MCP server "${serverId.plugin}/${serverId.server}" requires OAuth sign-in.`,
  ) {
    super(message);
    this.name = "PortableMcpAuthRequiredError";
  }
}

export type PortableMcpOAuthStatus = "none" | "connected" | "expired" | "disconnected";

const storedStateSchema = z.object({
  version: z.literal(1),
  plugin: z.string().min(1),
  server: z.string().min(1),
  serverUrl: z.url({ protocol: /^https?$/ }),
  scope: z.string().optional(),
  clientInformation: z.record(z.string(), z.unknown()).optional(),
  tokens: z
    .object({
      access_token: z.string().min(1),
      token_type: z.string().min(1),
      expires_in: z.number().optional(),
      refresh_token: z.string().optional(),
      scope: z.string().optional(),
      issuer: z.string().optional(),
    })
    .passthrough()
    .optional(),
  savedAtMs: z.number().optional(),
  discoveryState: z.record(z.string(), z.unknown()).optional(),
});
type StoredOAuthState = z.infer<typeof storedStateSchema>;

function storageFile(stateDirectory: string, id: PortableMcpServerId, serverUrl: string): string {
  const key = fingerprint([id.plugin, id.server, serverUrl]);
  return join(stateDirectory, "oauth", `${key}.json`);
}

async function readStoredState(path: string): Promise<StoredOAuthState | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) return;
    const raw = JSON.parse(await readFile(path, "utf8"));
    return storedStateSchema.safeParse(raw).data;
  } catch {
    return;
  }
}

export function isSafeAuthorizationUrl(url: URL): boolean {
  return isSafePluginAuthorizationUrl(url.href);
}

async function writeStoredState(path: string, state: StoredOAuthState): Promise<void> {
  const dir = join(path, "..");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await chmod(temp, 0o600);
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function requestedScopesForAuth(
  oauth: OpenAiMcpAuth | undefined,
  readOnly = false,
): string | undefined {
  if (!oauth) return;
  const list = readOnly
    ? (oauth.baseScopes ?? oauth.defaultScopes)
    : (oauth.defaultScopes ?? oauth.baseScopes);
  const cleaned = list?.map((s) => s.trim()).filter(Boolean) ?? [];
  return cleaned.length > 0 ? cleaned.join(" ") : undefined;
}

export async function getPortableMcpOAuthStatus(
  stateDirectory: string,
  id: PortableMcpServerId,
  serverUrl: string,
  oauthDeclared: boolean,
  nowMs = Date.now(),
): Promise<PortableMcpOAuthStatus> {
  const stored = await readStoredState(storageFile(stateDirectory, id, serverUrl));
  if (!stored?.tokens?.access_token) return oauthDeclared ? "disconnected" : "none";
  if (stored.tokens.refresh_token) return "connected";
  if (
    typeof stored.tokens.expires_in === "number" &&
    typeof stored.savedAtMs === "number" &&
    stored.savedAtMs + stored.tokens.expires_in * 1000 <= nowMs
  ) {
    return "expired";
  }
  return "connected";
}

export async function disconnectPortableMcpOAuth(
  stateDirectory: string,
  id: PortableMcpServerId,
  serverUrl: string,
): Promise<void> {
  await rm(storageFile(stateDirectory, id, serverUrl), { force: true });
}

type ProviderOptions = {
  stateDirectory: string;
  id: PortableMcpServerId;
  serverUrl: string;
  oauth?: OpenAiMcpAuth;
  scope?: string;
  redirectUrl?: string;
  onRedirect?: (authorizationUrl: URL) => void | Promise<void>;
  interactive: boolean;
  isCancelled?: () => boolean;
};

/**
 * File-backed OAuth 2.1 DCR/PKCE provider for `@modelcontextprotocol/sdk`'s
 * `StreamableHTTPClientTransport`. Secrets stay in 0600 files under `<stateDirectory>/oauth/`.
 */
export class OverseerMcpOAuthProvider implements OAuthClientProvider {
  readonly #path: string;
  readonly #options: ProviderOptions;
  #verifier: string | undefined;
  #state: string | undefined;

  constructor(options: ProviderOptions) {
    this.#options = options;
    this.#path = storageFile(options.stateDirectory, options.id, options.serverUrl);
  }

  get redirectUrl(): string {
    return this.#options.redirectUrl ?? "http://127.0.0.1/oauth/callback";
  }

  get clientMetadataUrl(): string | undefined {
    return this.#options.oauth?.client?.mode === "cimd"
      ? this.#options.oauth.client.clientMetadataUrl
      : undefined;
  }

  get clientMetadata(): OAuthClientMetadata {
    const scope = this.#options.scope ?? requestedScopesForAuth(this.#options.oauth);
    return {
      client_name: "Overseer",
      redirect_uris: this.#options.redirectUrl
        ? [this.#options.redirectUrl]
        : ["http://127.0.0.1/oauth/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(scope && { scope }),
    };
  }

  state(): string {
    this.#state ??= randomBytes(24).toString("base64url");
    return this.#state;
  }

  expectedState(): string | undefined {
    return this.#state;
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    if (this.#options.oauth?.client?.mode === "static" && this.#options.oauth.client.clientId) {
      return { client_id: this.#options.oauth.client.clientId };
    }
    const stored = await readStoredState(this.#path);
    const info = stored?.clientInformation as OAuthClientInformationMixed | undefined;
    if (
      info &&
      this.#options.interactive &&
      this.#options.redirectUrl &&
      this.#options.oauth?.client?.mode !== "cimd" &&
      !stored?.tokens?.refresh_token
    ) {
      const uris = Array.isArray((info as { redirect_uris?: unknown }).redirect_uris)
        ? ((info as { redirect_uris: unknown[] }).redirect_uris as unknown[])
        : undefined;
      if (uris && !uris.includes(this.#options.redirectUrl)) return undefined;
    }
    return info;
  }

  async saveClientInformation(clientInformation: OAuthClientInformationMixed): Promise<void> {
    this.#assertNotCancelled();
    const existing = await this.#baseRecord();
    this.#assertNotCancelled();
    await writeStoredState(this.#path, {
      ...existing,
      clientInformation: clientInformation as Record<string, unknown>,
    });
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    const stored = await readStoredState(this.#path);
    return stored?.tokens as OAuthTokens | undefined;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    this.#assertNotCancelled();
    const existing = await this.#baseRecord();
    this.#assertNotCancelled();
    await writeStoredState(this.#path, {
      ...existing,
      tokens: tokens as StoredOAuthState["tokens"],
      savedAtMs: Date.now(),
    });
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    if (!this.#options.interactive || !this.#options.onRedirect) {
      throw new PortableMcpAuthRequiredError(this.#options.id);
    }
    await this.#options.onRedirect(authorizationUrl);
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.#verifier = codeVerifier;
  }

  codeVerifier(): string {
    if (!this.#verifier) {
      throw new PortableMcpAuthRequiredError(
        this.#options.id,
        "OAuth PKCE verifier is missing; restart the connection flow.",
      );
    }
    return this.#verifier;
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    const stored = await readStoredState(this.#path);
    return stored?.discoveryState as OAuthDiscoveryState | undefined;
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    this.#assertNotCancelled();
    const existing = await this.#baseRecord();
    this.#assertNotCancelled();
    await writeStoredState(this.#path, {
      ...existing,
      discoveryState: state as unknown as Record<string, unknown>,
    });
  }

  #assertNotCancelled(): void {
    if (this.#options.isCancelled?.()) {
      throw new PortableMcpError("OAuth connection was cancelled.");
    }
  }

  async invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): Promise<void> {
    if (scope === "verifier") {
      this.#verifier = undefined;
      return;
    }
    if (scope === "all") {
      this.#verifier = undefined;
      await rm(this.#path, { force: true });
      return;
    }
    const existing = await readStoredState(this.#path);
    if (!existing) return;
    const updated: StoredOAuthState = { ...existing };
    if (scope === "client") delete updated.clientInformation;
    if (scope === "tokens") {
      delete updated.tokens;
      delete updated.savedAtMs;
    }
    if (scope === "discovery") delete updated.discoveryState;
    await writeStoredState(this.#path, updated);
  }

  async #baseRecord(): Promise<StoredOAuthState> {
    const existing = await readStoredState(this.#path);
    return (
      existing ?? {
        version: 1,
        plugin: this.#options.id.plugin,
        server: this.#options.id.server,
        serverUrl: this.#options.serverUrl,
        ...(this.#options.scope && { scope: this.#options.scope }),
      }
    );
  }
}

export function createRuntimeOAuthProvider(options: {
  stateDirectory: string;
  id: PortableMcpServerId;
  serverUrl: string;
  oauth?: OpenAiMcpAuth;
}): OverseerMcpOAuthProvider {
  return new OverseerMcpOAuthProvider({
    ...options,
    interactive: false,
  });
}

export type OAuthConnectSession = {
  authorizationUrl?: string;
  alreadyAuthorized: boolean;
  waitForCompletion: () => Promise<void>;
  cancel: () => void;
};

const CALLBACK_SUCCESS_HTML =
  '<!doctype html><html><body style="font-family:system-ui,sans-serif;padding:2rem"><h2>Connected to Overseer</h2><p>You can close this tab and return to Overseer.</p></body></html>';
const CALLBACK_ERROR_HTML =
  '<!doctype html><html><body style="font-family:system-ui,sans-serif;padding:2rem"><h2>Authorization did not complete</h2><p>Return to Overseer and try connecting again.</p></body></html>';

/**
 * Starts an interactive OAuth 2.1 DCR + PKCE flow on an ephemeral loopback callback port.
 * Works identically for CLI (`overseerd plugins mcp connect`) and Settings UI (`POST /plugins/oauth/start`).
 */
export async function startPortableMcpOAuthConnect(options: {
  stateDirectory: string;
  id: PortableMcpServerId;
  serverUrl: string;
  oauth?: OpenAiMcpAuth;
  readOnly?: boolean;
  force?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}): Promise<OAuthConnectSession> {
  const scope = requestedScopesForAuth(options.oauth, options.readOnly);
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  let capturedAuthUrl: URL | undefined;
  let provider!: OverseerMcpOAuthProvider;
  const cancelAbort = new AbortController();
  const onExternalAbort = () => cancelAbort.abort();
  if (options.signal?.aborted) {
    throw new PortableMcpError("OAuth connection was cancelled.");
  }
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const baseFetch = options.fetchFn ?? fetch;
  const cancellableFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (cancelAbort.signal.aborted) {
      return Promise.reject(new PortableMcpError("OAuth connection was cancelled."));
    }
    const signal = init?.signal
      ? AbortSignal.any([init.signal, cancelAbort.signal])
      : cancelAbort.signal;
    return baseFetch(input, { ...init, signal });
  }) as typeof fetch;
  const callbackPromise = Promise.withResolvers<{ code: string; state: string | null }>();
  callbackPromise.promise.catch(() => undefined);

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/oauth/callback") return new Response("Not found", { status: 404 });
      const error = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const expected = provider.expectedState();
      // Fail closed on uninitialized or mismatched CSRF state without aborting an active session.
      if (!expected || state !== expected) {
        return new Response(CALLBACK_ERROR_HTML, {
          status: 400,
          headers: { "content-type": "text/html; charset=utf-8", connection: "close" },
        });
      }
      if (error || !code) {
        callbackPromise.reject(
          new PortableMcpError(
            error ? `OAuth authorization denied (${error}).` : "Invalid OAuth callback parameters.",
          ),
        );
        return new Response(CALLBACK_ERROR_HTML, {
          status: 400,
          headers: { "content-type": "text/html; charset=utf-8", connection: "close" },
        });
      }
      callbackPromise.resolve({ code, state });
      return new Response(CALLBACK_SUCCESS_HTML, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", connection: "close" },
      });
    },
  });

  const redirectUrl = `http://127.0.0.1:${server.port}/oauth/callback`;
  provider = new OverseerMcpOAuthProvider({
    stateDirectory: options.stateDirectory,
    id: options.id,
    serverUrl: options.serverUrl,
    oauth: options.oauth,
    scope,
    redirectUrl,
    interactive: true,
    isCancelled: () => cancelAbort.signal.aborted,
    onRedirect(url) {
      if (!isSafeAuthorizationUrl(url)) {
        throw new PortableMcpError(
          `Refused unsafe OAuth authorization URL scheme "${url.protocol}".`,
        );
      }
      capturedAuthUrl = url;
    },
  });

  let closed = false;
  const cleanup = (force = false) => {
    if (closed) return;
    closed = true;
    options.signal?.removeEventListener("abort", onExternalAbort);
    server.stop(force);
  };

  try {
    if (cancelAbort.signal.aborted) {
      throw new PortableMcpError("OAuth connection was cancelled.");
    }
    if (options.force) {
      await provider.invalidateCredentials("all");
    }
    if (cancelAbort.signal.aborted) {
      throw new PortableMcpError("OAuth connection was cancelled.");
    }
    const discoveryTimeout = AbortSignal.timeout(Math.min(timeoutMs, 30_000));
    const discoveryFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (cancelAbort.signal.aborted) {
        return Promise.reject(new PortableMcpError("OAuth connection was cancelled."));
      }
      const signals = init?.signal
        ? [init.signal, cancelAbort.signal, discoveryTimeout]
        : [cancelAbort.signal, discoveryTimeout];
      return baseFetch(input, { ...init, signal: AbortSignal.any(signals) });
    }) as typeof fetch;
    const initial = await auth(provider, {
      serverUrl: options.serverUrl,
      scope,
      fetchFn: discoveryFetch,
    });
    if (cancelAbort.signal.aborted) {
      throw new PortableMcpError("OAuth connection was cancelled.");
    }
    if (initial === "AUTHORIZED") {
      cleanup(true);
      return {
        alreadyAuthorized: true,
        waitForCompletion: async () => {},
        cancel: () => {},
      };
    }
    if (!capturedAuthUrl) {
      cleanup(true);
      throw new PortableMcpError("OAuth server did not provide an authorization URL.");
    }
  } catch (error) {
    cleanup(true);
    throw error instanceof PortableMcpError
      ? error
      : new PortableMcpError(
          `Could not start OAuth connection: ${error instanceof Error ? error.message : String(error)}`,
        );
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(timer);
    cancelAbort.abort();
    callbackPromise.reject(new PortableMcpError("OAuth connection was cancelled."));
    cleanup(true);
  };

  const waitForCompletion = async () => {
    let timedOut = false;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        cancelAbort.abort();
        reject(new PortableMcpError("OAuth connection timed out waiting for browser approval."));
      }, timeoutMs);
      timer.unref?.();
    });
    try {
      const { code } = await Promise.race([callbackPromise.promise, deadline]);
      if (cancelAbort.signal.aborted) {
        throw new PortableMcpError("OAuth connection was cancelled.");
      }
      const finalResult = await auth(provider, {
        serverUrl: options.serverUrl,
        authorizationCode: code,
        scope,
        fetchFn: cancellableFetch,
      });
      if (cancelAbort.signal.aborted) {
        throw new PortableMcpError("OAuth connection was cancelled.");
      }
      if (finalResult !== "AUTHORIZED") {
        throw new PortableMcpError("OAuth token exchange did not complete.");
      }
    } finally {
      clearTimeout(timer);
      cleanup(timedOut);
    }
  };

  return {
    authorizationUrl: capturedAuthUrl.href,
    alreadyAuthorized: false,
    waitForCompletion,
    cancel,
  };
}
