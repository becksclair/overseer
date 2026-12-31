import {
  auth,
  extractWWWAuthenticateParams,
  UnauthorizedError,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  OAuthError,
  TemporarilyUnavailableError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  isSafePluginAuthorizationUrl,
  pluginAdditionalScopesSchema,
  type PluginOAuthStartResponse,
} from "@overseer/protocol";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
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

/** A connection keeps to the sign-in it was opened with, so this call was not made. */
export class PortableMcpSignInChangedError extends PortableMcpError {
  constructor(id: PortableMcpServerId) {
    super(`The sign-in to plugin MCP server "${id.plugin}/${id.server}" changed meanwhile.`);
  }
}

export const scopeErrors = {
  not_granted:
    "The last sign-in requested this permission, but the provider did not grant it. Signing in again helps only if the account is allowed this permission.",
  refused: "The server still refuses this permission. Signing in again will not help.",
  invalid: "The server requires a wider permission but did not name a usable scope.",
  changed: "The server refused a request made before the sign-in changed.",
  requested:
    "This needs a wider permission than the sign-in gives. The owner has to sign in again.",
};

/** The sign-in could not be renewed for now. Nothing shows that the owner has to sign in again. */
export class PortableMcpSignInUnreachableError extends PortableMcpError {
  constructor(id: PortableMcpServerId) {
    super(
      `Plugin MCP server "${id.plugin}/${id.server}": the sign-in service could not be reached just now. This can be tried again.`,
    );
    this.name = "PortableMcpSignInUnreachableError";
  }
}

export class PortableMcpScopeError extends UnauthorizedError {
  constructor(outcome: keyof typeof scopeErrors = "requested") {
    super(scopeErrors[outcome]);
  }
}

export class PortableMcpScopeReviewRequired extends PortableMcpError {
  constructor(readonly review: NonNullable<PluginOAuthStartResponse["scopeReview"]>) {
    super("Review the additional permissions before signing in.");
  }
}

/** The sign-in service does not let Overseer register the address its sign-ins return to. */
export class PortableMcpCallbackRefusedError extends PortableMcpError {
  constructor(redirectUrl: string, reason: string) {
    super(
      `The sign-in service refused to register Overseer at ${new URL(redirectUrl).host}${reason && `: ${reason}`}`,
    );
  }
}

/** What an answer says that came from a proxy or tunnel because the server behind it is down. */
export function downBehindGateway(status: number): string | undefined {
  if ([502, 503, 504].includes(status) || (status >= 520 && status <= 530))
    return `Its address answers, but the server behind it is down (error ${status}).`;
}

/** What a failed request says when there was no connection to the server at all. */
export function withoutConnection(error: unknown): string | undefined {
  // Bun and Node name the reason in a code.
  if (error instanceof Error && "code" in error && typeof error.code === "string")
    return "There is no connection to its server.";
}

export const SIGN_IN_SERVICE_DOWN = "Its sign-in service could not be reached.";

/** A sign-in got nowhere because a server was down, which says nothing about the sign-in itself. */
export class PortableMcpOutageError extends PortableMcpError {
  constructor(
    message: string,
    readonly because: string,
  ) {
    super(`${message} ${because}`);
  }
}

export type PortableMcpOAuthStatus = "none" | "connected" | "expired" | "disconnected";

const storedStateSchema = z.object({
  version: z.literal(1),
  plugin: z.string().min(1),
  server: z.string().min(1),
  serverUrl: z.url({ protocol: /^https?$/ }),
  scope: z.string().optional(),
  readOnly: z.boolean().optional(),
  additionalScopes: pluginAdditionalScopesSchema.optional(),
  approvedExtras: z.string().optional(),
  scopeRefused: z.string().optional(),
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
  /** New each time the owner signs in, and kept when the tokens are renewed. */
  signInId: z.string().optional(),
  discoveryState: z.record(z.string(), z.unknown()).optional(),
});
type StoredOAuthState = z.infer<typeof storedStateSchema>;

/** Null without a sign-in, and empty for one from before sign-ins had an ID. */
function signInOf(stored: StoredOAuthState | undefined): string | null {
  return stored?.tokens ? (stored.signInId ?? "") : null;
}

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

const changes = new Map<string, Promise<unknown>>();

/** Reads and writes one stored sign-in with no other change to it in between. */
async function changeStored<T>(path: string, change: () => Promise<T>): Promise<T> {
  const turn = (changes.get(path) ?? Promise.resolve()).catch(() => undefined).then(change);
  changes.set(path, turn);
  try {
    return await turn;
  } finally {
    if (changes.get(path) === turn) changes.delete(path);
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

function previousScopes(stored: StoredOAuthState | undefined): string | undefined {
  if (stored?.scope) return stored.scope;
  const metadata = stored?.discoveryState
    ?.resourceMetadata as OAuthDiscoveryState["resourceMetadata"];
  const scopes = stored?.tokens?.scope?.split(" ") ?? metadata?.scopes_supported;
  return pluginAdditionalScopesSchema.safeParse(scopes).data?.join(" ");
}

function combineScopes(...lists: (string | undefined)[]): string | undefined {
  const scopes = lists.flatMap((list) => list?.split(" ").filter(Boolean) ?? []);
  return scopes.length ? [...new Set(scopes)].join(" ") : undefined;
}

function missingScopeStatus(
  stored: StoredOAuthState,
  missing: string[],
): "requested" | "not_granted" {
  const requested = new Set(stored.scope?.split(" "));
  return missing.every((name) => requested.has(name)) ? "not_granted" : "requested";
}

/** The sign-in of a server, and when it ends if it cannot renew itself. */
export async function readPortableMcpSignIn(
  stateDirectory: string,
  id: PortableMcpServerId,
  serverUrl: string,
  oauthDeclared: boolean,
  nowMs = Date.now(),
): Promise<{
  status: PortableMcpOAuthStatus;
  endsAtMs?: number;
  scopeStatus?: "requested" | "not_granted" | "refused";
}> {
  const stored = await readStoredState(storageFile(stateDirectory, id, serverUrl));
  const scopeStatus = stored?.additionalScopes
    ? missingScopeStatus(stored, stored.additionalScopes)
    : stored?.scopeRefused
      ? "refused"
      : undefined;
  if (!stored?.tokens?.access_token)
    return { status: oauthDeclared ? "disconnected" : "none", scopeStatus };
  const { refresh_token: renews, expires_in: seconds } = stored.tokens;
  if (renews || typeof seconds !== "number" || typeof stored.savedAtMs !== "number")
    return { status: "connected", scopeStatus };
  const endsAtMs = stored.savedAtMs + seconds * 1000;
  return { status: endsAtMs <= nowMs ? "expired" : "connected", endsAtMs, scopeStatus };
}

export async function getPortableMcpOAuthStatus(
  ...server: Parameters<typeof readPortableMcpSignIn>
): Promise<PortableMcpOAuthStatus> {
  return (await readPortableMcpSignIn(...server)).status;
}

/** Whether the owner's current sign-in to this server includes a scope. */
export async function portableMcpGrants(
  stateDirectory: string,
  id: PortableMcpServerId,
  serverUrl: string,
  scope: string,
): Promise<boolean> {
  if ((await getPortableMcpOAuthStatus(stateDirectory, id, serverUrl, true)) !== "connected")
    return false;
  const stored = await readStoredState(storageFile(stateDirectory, id, serverUrl));
  // A server leaves the scope out of its answer when it granted exactly what was asked for.
  const granted = stored?.tokens?.scope ?? stored?.scope;
  return granted?.split(" ").includes(scope) === true;
}

export async function clearPortableMcpScopeRequest(
  stateDirectory: string,
  id: PortableMcpServerId,
  serverUrl: string,
): Promise<void> {
  const path = storageFile(stateDirectory, id, serverUrl);
  await changeStored(path, async () => {
    const stored = await readStoredState(path);
    if (!stored?.additionalScopes && !stored?.scopeRefused) return;
    delete stored.additionalScopes;
    delete stored.scopeRefused;
    await writeStoredState(path, stored);
  });
}

export async function disconnectPortableMcpOAuth(
  stateDirectory: string,
  id: PortableMcpServerId,
  serverUrl: string,
): Promise<void> {
  const path = storageFile(stateDirectory, id, serverUrl);
  await changeStored(path, () => rm(path, { force: true }));
}

type ProviderOptions = {
  stateDirectory: string;
  id: PortableMcpServerId;
  serverUrl: string;
  oauth?: OpenAiMcpAuth;
  scope?: string;
  approvedExtras?: string;
  readOnly?: boolean;
  replacingSignIn?: string | null;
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
  #usedSignIn: string | null | undefined;
  #replacement?: Partial<StoredOAuthState>;
  #requestedScope?: string;
  #refusedCall?: string;

  constructor(options: ProviderOptions) {
    this.#options = options;
    if (options.replacingSignIn !== undefined) {
      this.#usedSignIn = options.replacingSignIn;
      this.#replacement = {};
    }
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
    const stored = this.#replacement ?? (await readStoredState(this.#path));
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
    await this.#save({ clientInformation: clientInformation as Record<string, unknown> });
  }

  get signIn(): string {
    return this.#path;
  }

  get serverId(): PortableMcpServerId {
    return this.#options.id;
  }

  /** The sign-in this provider keeps to, which is the first one it read. Null when it had none. */
  get usedSignIn(): string | null | undefined {
    return this.#usedSignIn;
  }

  /** Throws rather than return another sign-in's tokens, or none, once it has used one. */
  async tokens(): Promise<OAuthTokens | undefined> {
    if (this.#replacement) return undefined;
    const stored = await readStoredState(this.#path);
    if (!this.#options.interactive) {
      if (this.#usedSignIn === undefined) this.#usedSignIn = signInOf(stored);
      this.#refusedCall = stored?.scopeRefused;
      if (this.#overtaken(stored))
        throw stored?.tokens
          ? new PortableMcpSignInChangedError(this.#options.id)
          : new PortableMcpAuthRequiredError(this.#options.id);
    }
    return stored?.tokens as OAuthTokens | undefined;
  }

  async recordScopeChallenge(
    scopes: string[],
    init: RequestInit | undefined,
    bearer?: string,
  ): Promise<keyof typeof scopeErrors> {
    return changeStored(this.#path, async () => {
      const stored = await readStoredState(this.#path);
      if (!stored?.tokens || this.#overtaken(stored)) return "changed";
      const { access_token, refresh_token } = stored.tokens;
      const secrets = [bearer, access_token, refresh_token];
      if (scopes.some((name) => secrets.some((secret) => secret && name.includes(secret))))
        return "invalid";
      const granted = new Set((stored.tokens.scope ?? stored.scope ?? "").split(" "));
      const missing = scopes.filter((s) => !granted.has(s));
      const refused = missing.length === 0;
      const additional = [...new Set([...(stored.additionalScopes ?? []), ...missing])];
      if (additional.length && !pluginAdditionalScopesSchema.safeParse(additional).success)
        return "invalid";
      this.#refusedCall = refused ? callIdentity(init) : undefined;
      await writeStoredState(this.#path, {
        ...stored,
        additionalScopes: additional.length ? additional : undefined,
        scopeRefused: this.#refusedCall,
      });
      return refused ? "refused" : missingScopeStatus(stored, missing);
    });
  }

  async clearRefusalAfterSuccess(init?: RequestInit): Promise<void> {
    const refused = this.#refusedCall;
    if (!refused || refused !== callIdentity(init)) return;
    await changeStored(this.#path, async () => {
      const stored = await readStoredState(this.#path);
      if (stored?.scopeRefused !== refused || this.#overtaken(stored)) return;
      delete stored.scopeRefused;
      await writeStoredState(this.#path, stored);
      this.#refusedCall = undefined;
    });
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.#save({
      tokens: tokens as StoredOAuthState["tokens"],
      savedAtMs: Date.now(),
      ...(this.#options.interactive &&
        (!this.#options.onRedirect || this.#verifier) && {
          signInId: randomBytes(8).toString("hex"),
          scope: this.#requestedScope ?? this.#options.scope,
          approvedExtras: this.#options.approvedExtras,
          readOnly: this.#options.readOnly,
          additionalScopes: undefined,
          scopeRefused: undefined,
        }),
    });
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    if (!this.#options.interactive || !this.#options.onRedirect) {
      throw new PortableMcpAuthRequiredError(this.#options.id);
    }
    // The SDK can select scopes from resource metadata when no scope was configured.
    this.#requestedScope = authorizationUrl.searchParams.get("scope") ?? undefined;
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
    const stored = this.#replacement ?? (await readStoredState(this.#path));
    return stored?.discoveryState as OAuthDiscoveryState | undefined;
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    await this.#save({ discoveryState: state as unknown as Record<string, unknown> });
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
    if (scope === "all") this.#verifier = undefined;
    if (this.#replacement) {
      if (scope === "all") this.#replacement = {};
      if (scope === "client") delete this.#replacement.clientInformation;
      if (scope === "discovery") delete this.#replacement.discoveryState;
      return;
    }
    await changeStored(this.#path, async () => {
      const existing = await readStoredState(this.#path);
      if (this.#overtaken(existing)) return;
      if (scope === "all") return rm(this.#path, { force: true });
      if (!existing) return;
      const updated: StoredOAuthState = { ...existing };
      if (scope === "client") delete updated.clientInformation;
      if (scope === "tokens") {
        delete updated.tokens;
        delete updated.savedAtMs;
      }
      if (scope === "discovery") delete updated.discoveryState;
      await writeStoredState(this.#path, updated);
    });
  }

  async #save(change: Partial<StoredOAuthState>): Promise<void> {
    // Registration and discovery for a new grant must not replace the working
    // sign-in or consume the challenge if the owner cancels in the browser.
    if (this.#replacement && !change.tokens) {
      Object.assign(this.#replacement, change);
      return;
    }
    await changeStored(this.#path, async () => {
      this.#assertNotCancelled();
      const existing = await readStoredState(this.#path);
      this.#assertNotCancelled();
      if (this.#overtaken(existing)) {
        if (!this.#replacement) return;
        // The old sign-in may only have stopped working while the owner made this one.
        if (existing?.tokens) throw new PortableMcpSignInChangedError(this.#options.id);
      }
      // A refresh response can omit an unchanged grant, even when the owner
      // selected fewer permissions than the authorization URL requested.
      if (change.tokens && !change.signInId)
        change.tokens = { scope: existing?.tokens?.scope, ...change.tokens };
      await writeStoredState(this.#path, {
        version: 1,
        plugin: this.#options.id.plugin,
        server: this.#options.id.server,
        serverUrl: this.#options.serverUrl,
        ...(this.#replacement ?? existing),
        ...change,
      });
    });
  }

  /** The owner signed in again, or out, since this provider read its sign-in. */
  #overtaken(stored: StoredOAuthState | undefined): boolean {
    return this.#usedSignIn !== undefined && signInOf(stored) !== this.#usedSignIn;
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

const SPENT_REFRESH_TOKEN_MS = 60_000;

/**
 * Sends each refresh token once at a time. The MCP client starts a refresh for every request that
 * meets an expired token, and an authorization server that sees a spent refresh token revokes the
 * sign-in. Requests holding the same token share the first one's answer. When that answer replaced
 * the token, it is kept for a while, because a request may have read the stored token just before
 * the new one was saved.
 */
export function shareTokenRefreshes(baseFetch: FetchLike): FetchLike {
  const refreshes = new Map<string, Promise<() => Response>>();
  return async (resource, init) => {
    const form = init?.body instanceof URLSearchParams ? init.body : undefined;
    const token =
      form?.get("grant_type") === "refresh_token" ? form.get("refresh_token") : undefined;
    if (!token) return baseFetch(resource, init);

    const key = `${String(resource)} ${token}`;
    const forget = () => refreshes.delete(key);
    const send = async () => {
      const response = await baseFetch(resource, init);
      const { ok, status, headers } = response;
      const body = await response.text();
      if (ok && replacesRefreshToken(body, token)) {
        setTimeout(forget, SPENT_REFRESH_TOKEN_MS).unref();
      } else {
        forget();
      }
      return () => new Response(body, { status, headers });
    };

    let refresh = refreshes.get(key);
    if (!refresh) {
      refresh = send();
      refreshes.set(key, refresh);
      refresh.catch(forget);
    }
    return (await refresh)();
  };
}

function replacesRefreshToken(body: string, token: string): boolean {
  try {
    const next = (JSON.parse(body) as { refresh_token?: unknown } | null)?.refresh_token;
    return typeof next === "string" && next !== token;
  } catch {
    return false;
  }
}

/** A provider that names the stored sign-in it reads, which several connections can share. */
export type StoredSignInProvider = OAuthClientProvider & {
  readonly signIn: string;
  readonly serverId: PortableMcpServerId;
  recordScopeChallenge?: OverseerMcpOAuthProvider["recordScopeChallenge"];
  clearRefusalAfterSuccess?: OverseerMcpOAuthProvider["clearRefusalAfterSuccess"];
};

const renewals = new Map<string, { rejected: string; result: Promise<string | undefined> }>();

/**
 * Finds the access token that replaces one the server rejected, and renews the sign-in if
 * `mayRenew` allows it. Returns nothing when the sign-in cannot be renewed.
 *
 * One renewal runs at a time per stored sign-in. `auth` reads the stored tokens late, so a second
 * renewal would spend the new refresh token at once and could cancel the access token another
 * request is about to use. The stored tokens are therefore compared only after claiming the turn.
 * Requests with the same rejected token share the result, also when it failed.
 */
async function replaceAccessToken(
  provider: StoredSignInProvider,
  rejected: string,
  mayRenew: boolean,
  options: Parameters<typeof auth>[1],
): Promise<string | undefined> {
  for (let other; (other = renewals.get(provider.signIn));) {
    if (other.rejected === rejected) return other.result;
    await other.result.catch(() => undefined);
  }
  if (!mayRenew) return (await provider.tokens())?.access_token;

  const replace = async () => {
    const stored = await provider.tokens();
    if (stored?.access_token !== rejected) return stored?.access_token;
    if (!stored.refresh_token) return;
    await auth(provider, options).catch((error: unknown) => {
      if (error instanceof TemporarilyUnavailableError)
        throw new PortableMcpSignInUnreachableError(provider.serverId);
      throw error;
    });
    return (await provider.tokens())?.access_token;
  };
  const result = replace().finally(() => renewals.delete(provider.signIn));
  renewals.set(provider.signIn, { rejected, result });
  return result;
}

/**
 * The MCP client asks the owner to sign in again when a renewal does not get through. It leaves the
 * sign-in alone for a server that says it is temporarily unavailable, so this says that for it.
 */
function sayWhenUnavailable(baseFetch: FetchLike): FetchLike {
  return async (resource, init) => {
    const form = init?.body instanceof URLSearchParams ? init.body : undefined;
    if (form?.get("grant_type") !== "refresh_token") return baseFetch(resource, init);
    // Nothing back at all, as when the connection is cut or the time runs out.
    const response = await baseFetch(resource, init).catch(() => undefined);
    if (response && response.status < 500 && ![408, 429].includes(response.status)) return response;
    await response?.body?.cancel();
    throw new TemporarilyUnavailableError("The sign-in service could not be reached.");
  };
}

function callIdentity(init?: RequestInit): string {
  if (typeof init?.body === "string") {
    try {
      const rpc = JSON.parse(init.body);
      if (typeof rpc?.method === "string") return fingerprint([rpc.method, rpc.params?.name]);
    } catch {
      // Non-RPC requests are identified by their HTTP method.
    }
  }
  return init?.method ?? "GET";
}

// The SDK extracts substrings, including "scope=" inside other parameters. Only
// use an unambiguous Bearer challenge when changing an authorization request.
function scopeChallenge(header: string): string[] | undefined {
  if (header.length > 4096) return;
  const bearer = /^Bearer +/i.exec(header);
  if (!bearer) return;
  const params = new Map<string, string>();
  const param =
    /([!#$%&'*+.^_`|~0-9a-z-]+)[ \t]*=[ \t]*(?:"([^"\\]*)"|([!#$%&'*+.^_`|~0-9a-z-]+))[ \t]*(?:,[ \t]*|$)/iy;
  param.lastIndex = bearer[0].length;
  while (param.lastIndex < header.length) {
    const match = param.exec(header);
    if (!match) return;
    const key = match[1]!.toLowerCase();
    if (params.has(key)) return;
    params.set(key, match[2] ?? match[3]!);
  }
  if (params.get("error") !== "insufficient_scope") return;
  const scopes = params.get("scope")?.split(" ");
  return pluginAdditionalScopesSchema.safeParse(scopes).data;
}

/**
 * Renews an expired sign-in and repeats the request that found out. The MCP client does this too,
 * but gives up on a request whose 401 arrives while another one is being repeated. A request that
 * was repeated once can still pick up a newer token, but never causes another renewal.
 */
export function renewExpiredSignIn(
  provider: StoredSignInProvider,
  serverUrl: string,
  baseFetch: FetchLike,
): FetchLike {
  return async (resource, init) => {
    // Closing a connection is not worth a renewal that a shutdown could cut off before it is saved.
    if (init?.method === "DELETE") return baseFetch(resource, init);

    const headers = new Headers(init?.headers);
    for (let repeated = false; ; repeated = true) {
      const response = await baseFetch(resource, { ...init, headers });
      if (response.ok) {
        // A failure to clear a notice must not turn a completed call into a failed one.
        await provider.clearRefusalAfterSuccess?.(init).catch(() => undefined);
        return response;
      }
      const rejected = /^Bearer (.+)$/i.exec(headers.get("authorization") ?? "")?.[1];
      if (response.status === 403) {
        const scopes = scopeChallenge(response.headers.get("www-authenticate") ?? "");
        if (scopes || extractWWWAuthenticateParams(response).error === "insufficient_scope") {
          // The MCP client would renew the sign-in, which cannot widen it.
          await response.body?.cancel();
          throw new PortableMcpScopeError(
            scopes ? await provider.recordScopeChallenge?.(scopes, init, rejected) : "invalid",
          );
        }
      }
      if (response.status !== 401 || !rejected) return response;

      const next = await replaceAccessToken(provider, rejected, !repeated, {
        serverUrl,
        ...extractWWWAuthenticateParams(response),
        fetchFn: sayWhenUnavailable(baseFetch),
      });
      if (!next) return response;
      if (repeated && next === rejected) {
        throw new StreamableHTTPError(401, "Server returned 401 after successful authentication");
      }

      await response.body?.cancel();
      headers.set("authorization", `Bearer ${next}`);
    }
  };
}

export type OAuthConnectSession = {
  authorizationUrl?: string;
  alreadyAuthorized: boolean;
  callbackHost?: string;
  waitForCompletion: () => Promise<void>;
  cancel: () => void;
};

export type ExternalOAuthCallback = {
  redirectUrl: string;
  register: (entry: {
    expectedState: () => string | undefined;
    deliver: (url: URL) => Promise<Response>;
  }) => () => void;
};

const CALLBACK_STYLE =
  ":root{color-scheme:light dark}body{font-family:system-ui,-apple-system,sans-serif;padding:2rem;line-height:1.5;max-width:34rem;margin:0 auto}";
const CALLBACK_SUCCESS_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connected to Overseer</title><style>${CALLBACK_STYLE}</style></head><body><h2>Connected to Overseer</h2><p>You can close this tab and return to Overseer.</p></body></html>`;
const CALLBACK_ERROR_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorization did not complete</title><style>${CALLBACK_STYLE}</style></head><body><h2>Authorization did not complete</h2><p>Return to Overseer and try connecting again.</p></body></html>`;

const MAX_OAUTH_STATE_LENGTH = 512;
const COMPLETED_STATE_TTL_MS = 120_000;
const MAX_COMPLETED_STATES = 32;
const TOKEN_EXCHANGE_TIMEOUT_MS = 20_000;

function callbackHtmlResponse(status: 200 | 400, body: string, closeConnection = false): Response {
  const headers: Record<string, string> = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  };
  if (closeConnection) headers.connection = "close";
  return new Response(body, { status, headers });
}

function constantTimeStateEquals(supplied: string, expected: string): boolean {
  const suppliedBytes = Buffer.from(supplied, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (suppliedBytes.length !== expectedBytes.length) return false;
  return timingSafeEqual(suppliedBytes, expectedBytes);
}

type PendingCallbackEntry = {
  expectedState: () => string | undefined;
  deliver: (url: URL) => Promise<Response>;
};

/**
 * Coordinates daemon-hosted HTTPS OAuth callbacks (`/v1/plugins/oauth/callback`) across
 * concurrent pending sessions using constant-time state lookup, single-use delivery,
 * in-flight coalescing, and a short completed-state cache for browser tab reloads.
 */
export class PluginOAuthCallbackRegistry {
  readonly #entries = new Set<PendingCallbackEntry>();
  readonly #inFlight = new Map<string, Promise<boolean>>();
  readonly #completed = new Map<string, number>();
  #generation = 0;

  forRedirectUrl(redirectUrl: string): ExternalOAuthCallback {
    const parsed = URL.parse(redirectUrl);
    if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password) {
      throw new PortableMcpError("OAuth callback URL must be an HTTPS URL without credentials.");
    }
    return {
      redirectUrl: parsed.href,
      register: (entry) => {
        this.#entries.add(entry);
        return () => {
          this.#entries.delete(entry);
        };
      },
    };
  }

  async handleCallback(url: URL): Promise<Response> {
    const state = url.searchParams.get("state");
    if (!state || state.length > MAX_OAUTH_STATE_LENGTH) {
      return callbackHtmlResponse(400, CALLBACK_ERROR_HTML);
    }
    // Scan every pending entry with constant-time comparison to avoid short-circuit timing leaks.
    let matched: PendingCallbackEntry | undefined;
    for (const entry of this.#entries) {
      const expected = entry.expectedState();
      if (expected && constantTimeStateEquals(state, expected)) {
        matched = entry;
      }
    }
    const digest = createHash("sha256").update(state).digest("hex");
    if (matched) {
      // Remove atomically so a single authorization callback cannot be delivered twice.
      this.#entries.delete(matched);
      const generation = this.#generation;
      const outcomePromise = matched
        .deliver(url)
        .then((res) => {
          const ok = res.status === 200;
          if (ok && generation === this.#generation) this.#markCompleted(digest);
          return ok;
        })
        .catch(() => false);
      this.#inFlight.set(digest, outcomePromise);
      try {
        const ok = await outcomePromise;
        return callbackHtmlResponse(
          ok ? 200 : 400,
          ok ? CALLBACK_SUCCESS_HTML : CALLBACK_ERROR_HTML,
        );
      } finally {
        if (this.#inFlight.get(digest) === outcomePromise) {
          this.#inFlight.delete(digest);
        }
      }
    }
    const inFlight = this.#inFlight.get(digest);
    if (inFlight) {
      const ok = await inFlight;
      return callbackHtmlResponse(ok ? 200 : 400, ok ? CALLBACK_SUCCESS_HTML : CALLBACK_ERROR_HTML);
    }
    const now = Date.now();
    this.#pruneCompleted(now);
    const expiresAt = this.#completed.get(digest);
    if (expiresAt !== undefined && expiresAt > now) {
      return callbackHtmlResponse(200, CALLBACK_SUCCESS_HTML);
    }
    return callbackHtmlResponse(400, CALLBACK_ERROR_HTML);
  }

  clear(): void {
    this.#generation += 1;
    this.#entries.clear();
    this.#inFlight.clear();
    this.#completed.clear();
  }

  #markCompleted(digest: string): void {
    const now = Date.now();
    this.#pruneCompleted(now);
    this.#completed.delete(digest);
    this.#completed.set(digest, now + COMPLETED_STATE_TTL_MS);
    while (this.#completed.size > MAX_COMPLETED_STATES) {
      const oldest = this.#completed.keys().next().value;
      if (oldest === undefined) break;
      this.#completed.delete(oldest);
    }
  }

  #pruneCompleted(now: number): void {
    for (const [key, expiresAt] of this.#completed) {
      if (expiresAt <= now) this.#completed.delete(key);
    }
  }
}

/**
 * Starts an interactive OAuth 2.1 DCR + PKCE flow using either a daemon-hosted HTTPS callback
 * (`externalCallback`) or an ephemeral `127.0.0.1` loopback callback server.
 * Works identically for CLI (`overseerd plugins mcp connect`) and Settings UI (`POST /v1/plugins/oauth/start`).
 */
export async function startPortableMcpOAuthConnect(options: {
  stateDirectory: string;
  id: PortableMcpServerId;
  serverUrl: string;
  oauth?: OpenAiMcpAuth;
  readOnly?: boolean;
  scopeApproval?: string;
  scopeDecline?: string;
  force?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  externalCallback?: ExternalOAuthCallback;
}): Promise<OAuthConnectSession> {
  const stored = await readStoredState(
    storageFile(options.stateDirectory, options.id, options.serverUrl),
  );
  const base = requestedScopesForAuth(options.oauth, true);
  const defaults = requestedScopesForAuth(options.oauth);
  const readOnly =
    options.readOnly ??
    stored?.readOnly ??
    (base !== defaults && (stored?.scope ?? stored?.tokens?.scope) === base);
  const previous = previousScopes(stored);
  const configured = readOnly ? base : defaults;
  let approvedExtras = options.readOnly ? undefined : stored?.approvedExtras;
  let scope = options.readOnly ? base : combineScopes(configured ?? previous, approvedExtras);
  if (!options.readOnly && stored?.additionalScopes) {
    const additional = stored.additionalScopes;
    const wider = combineScopes(scope, additional.join(" "));
    const current = new Set((stored.tokens?.scope ?? stored.scope ?? "").split(" "));
    const retained = scope
      ?.split(" ")
      .filter((name) => current.has(name) && !additional.includes(name));
    const withoutExtras = retained?.length
      ? retained.join(" ")
      : combineScopes(configured, approvedExtras)
          ?.split(" ")
          .filter((name) => !additional.includes(name))
          .join(" ");
    const approval = fingerprint([
      options.id,
      options.serverUrl,
      options.oauth,
      signInOf(stored),
      wider,
      withoutExtras,
      additional,
      readOnly,
    ]);
    if (options.scopeDecline === approval) {
      // An empty scope makes the SDK request the server's entire advertised list.
      if (!withoutExtras)
        throw new PortableMcpError("No permissions remain after declining this request.");
      scope = withoutExtras;
      const kept = new Set(scope.split(" "));
      approvedExtras =
        approvedExtras
          ?.split(" ")
          .filter((name) => kept.has(name))
          .join(" ") || undefined;
    } else if (options.scopeApproval === approval) {
      scope = wider;
      const configuredNames = new Set(configured?.split(" "));
      approvedExtras = combineScopes(
        approvedExtras,
        additional.filter((name) => !configuredNames.has(name)).join(" "),
      );
    } else throw new PortableMcpScopeReviewRequired({ additional, readOnly, approval });
  } else if (options.scopeApproval || options.scopeDecline) {
    throw new PortableMcpSignInChangedError(options.id);
  }
  // The sign-in that is there stays until the new one has worked.
  const isNewSignIn =
    options.force || (options.readOnly && previous !== base) || !!stored?.additionalScopes;
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  let capturedAuthUrl: URL | undefined;
  let provider!: OverseerMcpOAuthProvider;
  let onCancel: (() => void) | undefined;
  const cancelAbort = new AbortController();
  const onExternalAbort = () => {
    cancelAbort.abort();
    onCancel?.();
  };
  if (options.signal?.aborted) {
    throw new PortableMcpError("OAuth connection was cancelled.");
  }
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const baseFetch = options.fetchFn ?? fetch;
  const callbackPromise = Promise.withResolvers<{ code: string; state: string | null }>();
  callbackPromise.promise.catch(() => undefined);
  const exchangeOutcome = Promise.withResolvers<boolean>();
  exchangeOutcome.promise.catch(() => undefined);
  let callbackSettled = false;

  const waitForExchangeOutcome = async (): Promise<boolean> => {
    const waitLimitMs = Math.min(timeoutMs, TOKEN_EXCHANGE_TIMEOUT_MS) + 1_000;
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        exchangeOutcome.promise,
        new Promise<boolean>((resolve) => {
          waitTimer = setTimeout(() => resolve(false), waitLimitMs);
          waitTimer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(waitTimer);
    }
  };

  const deliverCallback = async (url: URL, closeConnection: boolean): Promise<Response> => {
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const expected = provider.expectedState();
    // Fail closed on uninitialized, missing, oversized, or mismatched CSRF state without aborting an active session.
    if (
      !expected ||
      !state ||
      state.length > MAX_OAUTH_STATE_LENGTH ||
      !constantTimeStateEquals(state, expected)
    ) {
      return callbackHtmlResponse(400, CALLBACK_ERROR_HTML, closeConnection);
    }
    if (callbackSettled) {
      const ok = await waitForExchangeOutcome();
      return callbackHtmlResponse(
        ok ? 200 : 400,
        ok ? CALLBACK_SUCCESS_HTML : CALLBACK_ERROR_HTML,
        closeConnection,
      );
    }
    callbackSettled = true;
    if (error || !code) {
      callbackPromise.reject(
        new PortableMcpError(
          error
            ? `The sign-in was not approved (${error}). Try again.`
            : "Invalid OAuth callback parameters.",
        ),
      );
      exchangeOutcome.resolve(false);
      return callbackHtmlResponse(400, CALLBACK_ERROR_HTML, closeConnection);
    }
    callbackPromise.resolve({ code, state });
    const ok = await waitForExchangeOutcome();
    return callbackHtmlResponse(
      ok ? 200 : 400,
      ok ? CALLBACK_SUCCESS_HTML : CALLBACK_ERROR_HTML,
      closeConnection,
    );
  };

  let server: ReturnType<typeof Bun.serve> | undefined;
  let unregisterExternal: (() => void) | undefined;
  let redirectUrl: string;
  if (options.externalCallback) {
    redirectUrl = options.externalCallback.redirectUrl;
  } else {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 30,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname !== "/oauth/callback") return new Response("Not found", { status: 404 });
        if (req.method !== "GET") {
          return new Response("Method Not Allowed", {
            status: 405,
            headers: { allow: "GET", "cache-control": "no-store", connection: "close" },
          });
        }
        return deliverCallback(url, true);
      },
    });
    redirectUrl = `http://127.0.0.1:${server.port}/oauth/callback`;
  }

  const callbackHost = new URL(redirectUrl).hostname;
  provider = new OverseerMcpOAuthProvider({
    stateDirectory: options.stateDirectory,
    id: options.id,
    serverUrl: options.serverUrl,
    oauth: options.oauth,
    scope,
    approvedExtras,
    readOnly,
    ...(isNewSignIn && { replacingSignIn: signInOf(stored) }),
    redirectUrl,
    interactive: true,
    isCancelled: () => cancelAbort.signal.aborted,
    onRedirect(url) {
      if (!isSafeAuthorizationUrl(url)) {
        throw new PortableMcpError(
          `Refused unsafe OAuth authorization URL scheme "${url.protocol}".`,
        );
      }
      if (options.scopeDecline && stored?.additionalScopes) {
        const requested = url.searchParams.get("scope")?.split(" ") ?? [];
        if (stored.additionalScopes.some((name) => requested.includes(name)))
          throw new PortableMcpError(
            "The authorization server included a permission you declined.",
          );
      }
      capturedAuthUrl = url;
    },
  });

  let isRegistrationRefused = false;
  /** The last request that was made, and what a proxy or tunnel answered in place of its server. */
  let asked: string | undefined;
  let down: string | undefined;
  const request = async (input: RequestInfo | URL, init?: RequestInit) => {
    asked = new URL(input instanceof Request ? input.url : input).origin;
    down = undefined;
    const response = await baseFetch(input, init);
    down = downBehindGateway(response.status);
    return response;
  };
  const outage = (error: unknown): string | undefined => {
    const isLate = error instanceof Error && error.name === "TimeoutError";
    const cause =
      down ?? (isLate ? "Its server did not answer in time." : withoutConnection(error));
    return cause && asked !== new URL(options.serverUrl).origin ? SIGN_IN_SERVICE_DOWN : cause;
  };
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = (force = false) => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    clearTimeout(stopTimer);
    stopTimer = undefined;
    options.signal?.removeEventListener("abort", onExternalAbort);
    unregisterExternal?.();
    unregisterExternal = undefined;
    if (server) {
      server.stop(force);
      if (!force) {
        stopTimer = setTimeout(() => {
          server?.stop(true);
        }, 250);
        stopTimer.unref?.();
      }
    }
  };

  try {
    if (cancelAbort.signal.aborted) {
      throw new PortableMcpError("OAuth connection was cancelled.");
    }
    const discoveryTimeout = AbortSignal.timeout(Math.min(timeoutMs, 30_000));
    const discoveryFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (cancelAbort.signal.aborted) {
        throw new PortableMcpError("OAuth connection was cancelled.");
      }
      const signals = init?.signal
        ? [init.signal, cancelAbort.signal, discoveryTimeout]
        : [cancelAbort.signal, discoveryTimeout];
      const response = await request(input, { ...init, signal: AbortSignal.any(signals) });
      // A registration is the only request here with a JSON body.
      if (typeof init?.body === "string" && [400, 403, 422].includes(response.status))
        isRegistrationRefused = true;
      return response;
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
    if (error instanceof PortableMcpError) throw error;
    const because = outage(error);
    if (because) throw new PortableMcpOutageError("Could not start the sign-in.", because);
    const reason = error instanceof Error ? error.message : String(error);
    throw isRegistrationRefused
      ? new PortableMcpCallbackRefusedError(redirectUrl, reason)
      : new PortableMcpError(`Could not start the sign-in. ${reason}`);
  }

  // The sign-in could not be renewed. Its client may be registered at another address, which only
  // a new registration changes.
  const client = capturedAuthUrl.searchParams.get("client_id");
  if (
    !isNewSignIn &&
    stored?.tokens?.refresh_token &&
    client === stored.clientInformation?.["client_id"]
  ) {
    cleanup(true);
    return startPortableMcpOAuthConnect({ ...options, force: true });
  }

  if (options.externalCallback) {
    unregisterExternal = options.externalCallback.register({
      expectedState: () => provider.expectedState(),
      deliver: (url) => deliverCallback(url, false),
    });
  }

  const scheduleGracefulCleanup = () => {
    if (closed || stopTimer) return;
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onExternalAbort);
    unregisterExternal?.();
    unregisterExternal = undefined;
    stopTimer = setTimeout(() => cleanup(false), 50);
    stopTimer.unref?.();
  };

  let timedOut = false;
  const cancel = () => {
    cancelAbort.abort();
    callbackPromise.reject(new PortableMcpError("OAuth connection was cancelled."));
    exchangeOutcome.resolve(false);
    if (server && callbackSettled) {
      scheduleGracefulCleanup();
    } else {
      cleanup(true);
    }
  };
  onCancel = cancel;

  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      cancelAbort.abort();
      reject(new PortableMcpError("OAuth connection timed out waiting for browser approval."));
    }, timeoutMs);
    timer.unref?.();
  });
  deadline.catch(() => undefined);

  // Start awaiting callback + token exchange immediately so browser callbacks can observe the real outcome
  // even before the caller awaits `waitForCompletion()`.
  const completionPromise = (async () => {
    try {
      const { code } = await Promise.race([callbackPromise.promise, deadline]);
      clearTimeout(timer);
      if (cancelAbort.signal.aborted) {
        throw new PortableMcpError("OAuth connection was cancelled.");
      }
      const exchangeTimeout = AbortSignal.timeout(Math.min(timeoutMs, TOKEN_EXCHANGE_TIMEOUT_MS));
      const exchangeFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        if (cancelAbort.signal.aborted) {
          return Promise.reject(new PortableMcpError("OAuth connection was cancelled."));
        }
        const signals = init?.signal
          ? [init.signal, cancelAbort.signal, exchangeTimeout]
          : [cancelAbort.signal, exchangeTimeout];
        return request(input, { ...init, signal: AbortSignal.any(signals) });
      }) as typeof fetch;
      const finalResult = await auth(provider, {
        serverUrl: options.serverUrl,
        authorizationCode: code,
        scope,
        fetchFn: exchangeFetch,
      });
      if (cancelAbort.signal.aborted) {
        throw new PortableMcpError("OAuth connection was cancelled.");
      }
      if (finalResult !== "AUTHORIZED") {
        throw new PortableMcpError("OAuth token exchange did not complete.");
      }
      exchangeOutcome.resolve(true);
    } catch (error) {
      exchangeOutcome.resolve(false);
      if (error instanceof PortableMcpError) throw error;
      const because = outage(error);
      if (because) throw new PortableMcpOutageError("The sign-in did not complete.", because);
      const reason = error instanceof OAuthError ? error.message || error.errorCode : String(error);
      throw new PortableMcpError(
        `You approved the sign-in, but the sign-in service did not complete it (${reason}). Try again.`,
      );
    } finally {
      clearTimeout(timer);
      if (server && callbackSettled && !timedOut) {
        // Give the loopback HTTP handler a moment to flush its 200/400 response before stopping the listener.
        scheduleGracefulCleanup();
      } else {
        cleanup(timedOut || cancelAbort.signal.aborted);
      }
    }
  })();
  completionPromise.catch(() => undefined);

  return {
    authorizationUrl: capturedAuthUrl.href,
    alreadyAuthorized: false,
    callbackHost,
    waitForCompletion: () => completionPromise,
    cancel,
  };
}
