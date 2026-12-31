import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRuntimeOAuthProvider,
  disconnectPortableMcpOAuth,
  getPortableMcpOAuthStatus,
  PluginOAuthCallbackRegistry,
  PortableMcpAuthRequiredError,
  PortableMcpSignInChangedError,
  PortableMcpSignInUnreachableError,
  type PortableMcpScopeReviewRequired,
  readPortableMcpSignIn,
  renewExpiredSignIn,
  requestedScopesForAuth,
  shareTokenRefreshes,
  startPortableMcpOAuthConnect,
  type OAuthConnectSession,
  type StoredSignInProvider,
} from "./portable-mcp-oauth.ts";

type MockOAuthOptions = {
  issueRefreshToken?: boolean;
  grantedScope?: string | null;
  expiresIn?: number;
  failTokenExchange?: boolean;
  onTokenRequest?: () => Promise<void> | void;
  /** What the token endpoint answers a renewal with, when not as usual. */
  onRefresh?: () => Response | undefined;
};

/** Minimal local RFC 9728 + RFC 8414 + RFC 7591 + PKCE S256 mock authorization server. */
function startMockOAuthServer(options: MockOAuthOptions = {}) {
  const issueRefreshToken = options.issueRefreshToken ?? true;
  const expiresIn = options.expiresIn ?? 3600;
  const clients = new Map<string, { redirectUris: string[] }>();
  const codes = new Map<
    string,
    { challenge: string; clientId: string; redirectUri: string; scope?: string }
  >();
  const refreshTokens = new Set<string>();
  let registerCount = 0;
  let tokenCount = 0;
  let refreshCount = 0;

  let origin = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (
        url.pathname === "/.well-known/oauth-protected-resource/mcp" ||
        url.pathname === "/.well-known/oauth-protected-resource"
      ) {
        return Response.json({
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
          scopes_supported: ["bifrost.read", "bifrost.control"],
        });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (url.pathname === "/oauth/register" && req.method === "POST") {
        registerCount += 1;
        const body = (await req.json()) as { redirect_uris?: string[] };
        const clientId = `client-${registerCount}`;
        clients.set(clientId, { redirectUris: body.redirect_uris ?? [] });
        return Response.json(
          {
            client_id: clientId,
            redirect_uris: body.redirect_uris ?? [],
            token_endpoint_auth_method: "none",
          },
          { status: 201 },
        );
      }
      if (url.pathname === "/oauth/authorize") {
        const clientId = url.searchParams.get("client_id") ?? "";
        const redirectUri = url.searchParams.get("redirect_uri") ?? "";
        const state = url.searchParams.get("state") ?? "";
        const challenge = url.searchParams.get("code_challenge") ?? "";
        const method = url.searchParams.get("code_challenge_method") ?? "";
        const scope = url.searchParams.get("scope") ?? undefined;
        if (!clients.has(clientId) || method !== "S256" || !challenge) {
          return new Response("invalid_request", { status: 400 });
        }
        if (!clients.get(clientId)?.redirectUris.includes(redirectUri))
          return new Response("redirect_uri mismatch", { status: 400 });
        const code = `code-${codes.size + 1}`;
        codes.set(code, { challenge, clientId, redirectUri, scope });
        const callback = new URL(redirectUri);
        callback.searchParams.set("code", code);
        if (state) callback.searchParams.set("state", state);
        return Response.redirect(callback.href, 302);
      }
      if (url.pathname === "/oauth/token" && req.method === "POST") {
        const form = new URLSearchParams(await req.text());
        const grantType = form.get("grant_type");
        if (grantType === "authorization_code") {
          tokenCount += 1;
          await options.onTokenRequest?.();
          if (options.failTokenExchange) {
            return Response.json(
              { error: "invalid_grant", error_description: "forced_failure" },
              { status: 400 },
            );
          }
          const code = form.get("code") ?? "";
          const verifier = form.get("code_verifier") ?? "";
          const entry = codes.get(code);
          if (!entry) return Response.json({ error: "invalid_grant" }, { status: 400 });
          const computed = createHash("sha256").update(verifier).digest("base64url");
          if (computed !== entry.challenge) {
            return Response.json(
              { error: "invalid_grant", error_description: "pkce_mismatch" },
              { status: 400 },
            );
          }
          codes.delete(code);
          const refreshToken = issueRefreshToken ? `refresh-${tokenCount}` : undefined;
          if (refreshToken) refreshTokens.add(refreshToken);
          return Response.json({
            access_token: `access-${tokenCount}`,
            token_type: "Bearer",
            expires_in: expiresIn,
            ...(refreshToken && { refresh_token: refreshToken }),
            scope:
              options.grantedScope === undefined
                ? entry.scope
                : (options.grantedScope ?? undefined),
          });
        }
        if (grantType === "refresh_token") {
          const answer = options.onRefresh?.();
          if (answer) return answer;
          const refresh = form.get("refresh_token") ?? "";
          if (!refreshTokens.has(refresh)) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          refreshCount += 1;
          return Response.json({
            access_token: `refreshed-${refreshCount}`,
            token_type: "Bearer",
            expires_in: expiresIn,
            refresh_token: refresh,
          });
        }
        return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
      }
      return new Response("Not found", { status: 404 });
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
  return {
    origin,
    mcpUrl: `${origin}/mcp`,
    counts: () => ({ registerCount, tokenCount, refreshCount }),
    [Symbol.dispose]() {
      server.stop(true);
    },
  };
}

test("requestedScopesForAuth selects defaultScopes or baseScopes cleanly", () => {
  const oauth = {
    type: "oauth" as const,
    baseScopes: ["bifrost.read"],
    defaultScopes: ["bifrost.read", "bifrost.control"],
  };
  expect(requestedScopesForAuth(oauth, false)).toBe("bifrost.read bifrost.control");
  expect(requestedScopesForAuth(oauth, true)).toBe("bifrost.read");
  expect(requestedScopesForAuth(undefined)).toBeUndefined();
});

test("OAuth 2.1 DCR + PKCE loopback connect saves 0600 credentials and supports disconnect", async () => {
  using mockAs = startMockOAuthServer();
  const stateDir = mkdtempSync(join(tmpdir(), "overseer-oauth-"));
  const id = { plugin: "sky-bifrost-mcp", server: "sky-bifrost" };
  const oauth = {
    type: "oauth" as const,
    client: { mode: "dcr" as const },
    baseScopes: ["bifrost.read"],
    defaultScopes: ["bifrost.read", "bifrost.control"],
  };

  try {
    expect(await getPortableMcpOAuthStatus(stateDir, id, mockAs.mcpUrl, true)).toBe("disconnected");
    expect(await getPortableMcpOAuthStatus(stateDir, id, mockAs.mcpUrl, false)).toBe("none");

    const session = await startPortableMcpOAuthConnect({
      stateDirectory: stateDir,
      id,
      serverUrl: mockAs.mcpUrl,
      oauth,
    });
    expect(session.alreadyAuthorized).toBe(false);
    expect(session.authorizationUrl).toContain(`${mockAs.origin}/oauth/authorize`);
    expect(session.authorizationUrl).toContain("code_challenge_method=S256");

    // Simulate mismatched CSRF state probe hitting loopback callback — must fail closed (400)
    // WITHOUT aborting the real session!
    const authUrl = new URL(session.authorizationUrl!);
    const redirectUri = authUrl.searchParams.get("redirect_uri")!;
    const badStateResp = await fetch(`${redirectUri}?code=forged&state=wrong-state`);
    expect(badStateResp.status).toBe(400);
    expect(badStateResp.headers.get("cache-control")).toBe("no-store");
    expect(badStateResp.headers.get("referrer-policy")).toBe("no-referrer");
    expect(badStateResp.headers.get("x-content-type-options")).toBe("nosniff");
    expect(badStateResp.headers.get("content-security-policy")).toContain("default-src 'none'");

    const methodResp = await fetch(redirectUri, { method: "POST" });
    expect(methodResp.status).toBe(405);
    expect(methodResp.headers.get("allow")).toBe("GET");

    // Simulate user approving in browser (follows redirect to loopback callback).
    const response = await fetch(session.authorizationUrl!);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await response.text()).toContain("Connected to Overseer");
    expect(session.callbackHost).toBe("127.0.0.1");
    await session.waitForCompletion();

    expect(mockAs.counts()).toEqual({ registerCount: 1, tokenCount: 1, refreshCount: 0 });
    expect(await getPortableMcpOAuthStatus(stateDir, id, mockAs.mcpUrl, true)).toBe("connected");

    const oauthDir = join(stateDir, "oauth");
    const files = readdirSync(oauthDir);
    expect(files).toHaveLength(1);
    const mode = statSync(join(oauthDir, files[0]!)).mode & 0o777;
    expect(mode).toBe(0o600);

    // Calling connect again without force short-circuits as already authorized.
    const second = await startPortableMcpOAuthConnect({
      stateDirectory: stateDir,
      id,
      serverUrl: mockAs.mcpUrl,
      oauth,
    });
    expect(second.alreadyAuthorized).toBe(true);

    // Calling connect with force clears tokens and starts a fresh authorization flow.
    const forced = await startPortableMcpOAuthConnect({
      stateDirectory: stateDir,
      id,
      serverUrl: mockAs.mcpUrl,
      oauth,
      readOnly: true,
      force: true,
    });
    expect(forced.alreadyAuthorized).toBe(false);
    expect(forced.authorizationUrl).toContain("scope=bifrost.read");
    forced.cancel();
    await expect(forced.waitForCompletion()).rejects.toThrow("cancelled");

    await disconnectPortableMcpOAuth(stateDir, id, mockAs.mcpUrl);
    expect(await getPortableMcpOAuthStatus(stateDir, id, mockAs.mcpUrl, true)).toBe("disconnected");
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("runtime non-interactive OAuth provider throws PortableMcpAuthRequiredError on redirect", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "overseer-oauth-runtime-"));
  const id = { plugin: "media-mcp", server: "media" };
  try {
    const provider = createRuntimeOAuthProvider({
      stateDirectory: stateDir,
      id,
      serverUrl: "https://media-mcp.heliasar.com/mcp",
    });
    await expect(
      provider.redirectToAuthorization(new URL("https://auth.example.test/authorize")),
    ).rejects.toBeInstanceOf(PortableMcpAuthRequiredError);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("external HTTPS callback registry handles constant-time state, coalesced retries, reloads, and failures", async () => {
  let tokenStarted!: () => void;
  let releaseToken!: () => void;
  const waitTokenStarted = new Promise<void>((r) => {
    tokenStarted = r;
  });
  const waitTokenRelease = new Promise<void>((r) => {
    releaseToken = r;
  });

  using mockAs = startMockOAuthServer({
    onTokenRequest: async () => {
      tokenStarted();
      await waitTokenRelease;
    },
  });
  const stateDir = mkdtempSync(join(tmpdir(), "overseer-oauth-ext-"));
  const registry = new PluginOAuthCallbackRegistry();
  const externalCallback = registry.forRedirectUrl(
    "https://svartal.example.ts.net/v1/plugins/oauth/callback",
  );
  const id = { plugin: "sky-bifrost-mcp", server: "sky-bifrost" };
  const oauth = {
    type: "oauth" as const,
    client: { mode: "dcr" as const },
    baseScopes: ["bifrost.read"],
    defaultScopes: ["bifrost.read", "bifrost.control"],
  };

  try {
    expect(() => registry.forRedirectUrl("http://insecure.example/callback")).toThrow("HTTPS");
    expect(() => registry.forRedirectUrl("https://user:pw@svartal.example.ts.net/cb")).toThrow(
      "HTTPS",
    );

    const session = await startPortableMcpOAuthConnect({
      stateDirectory: stateDir,
      id,
      serverUrl: mockAs.mcpUrl,
      oauth,
      externalCallback,
    });
    expect(session.alreadyAuthorized).toBe(false);
    expect(session.callbackHost).toBe("svartal.example.ts.net");
    const authUrl = new URL(session.authorizationUrl!);
    expect(authUrl.searchParams.get("redirect_uri")).toBe(
      "https://svartal.example.ts.net/v1/plugins/oauth/callback",
    );

    // Invalid, missing, or oversized states fail closed without disturbing the active session.
    const badRes = await registry.handleCallback(
      new URL("https://svartal.example.ts.net/v1/plugins/oauth/callback?code=fake&state=wrong"),
    );
    expect(badRes.status).toBe(400);
    expect(badRes.headers.get("cache-control")).toBe("no-store");
    expect(badRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(badRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(badRes.headers.get("x-frame-options")).toBe("DENY");
    const csp = badRes.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");

    const oversizedRes = await registry.handleCallback(
      new URL(
        `https://svartal.example.ts.net/v1/plugins/oauth/callback?code=fake&state=${"a".repeat(600)}`,
      ),
    );
    expect(oversizedRes.status).toBe(400);

    // Ask mock AS for the authorization redirect (without auto-following to the fake remote host).
    const authorizeRes = await fetch(session.authorizationUrl!, { redirect: "manual" });
    expect(authorizeRes.status).toBe(302);
    const callbackLocation = new URL(authorizeRes.headers.get("location")!);
    expect(callbackLocation.origin).toBe("https://svartal.example.ts.net");
    expect(callbackLocation.pathname).toBe("/v1/plugins/oauth/callback");

    // Fire the real callback AND a concurrent duplicate hit while /oauth/token is still in flight.
    const firstCallback = registry.handleCallback(callbackLocation);
    await waitTokenStarted;
    const duplicateInFlight = registry.handleCallback(callbackLocation);
    releaseToken();

    const [res1, res2] = await Promise.all([firstCallback, duplicateInFlight]);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(await res1.text()).toContain("Connected to Overseer");
    expect(await res2.text()).toContain("Connected to Overseer");
    await session.waitForCompletion();

    // Browser reload of the callback URL returns 200 without re-running token exchange.
    const reloadRes = await registry.handleCallback(callbackLocation);
    expect(reloadRes.status).toBe(200);
    expect(await reloadRes.text()).toContain("Connected to Overseer");
    expect(mockAs.counts()).toEqual({ registerCount: 1, tokenCount: 1, refreshCount: 0 });
    expect(await getPortableMcpOAuthStatus(stateDir, id, mockAs.mcpUrl, true)).toBe("connected");
  } finally {
    releaseToken();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("external HTTPS callback surfaces token exchange failure and authorization denial as 400", async () => {
  using failingAs = startMockOAuthServer({ failTokenExchange: true });
  const stateDir = mkdtempSync(join(tmpdir(), "overseer-oauth-fail-"));
  const registry = new PluginOAuthCallbackRegistry();
  const externalCallback = registry.forRedirectUrl(
    "https://svartal.example.ts.net/v1/plugins/oauth/callback",
  );
  const id = { plugin: "media-mcp", server: "media" };
  const oauth = { type: "oauth" as const, client: { mode: "dcr" as const } };

  try {
    // 1. Token exchange failure must return 400 (never a false 200) and must not cache state.
    const failingSession = await startPortableMcpOAuthConnect({
      stateDirectory: stateDir,
      id,
      serverUrl: failingAs.mcpUrl,
      oauth,
      externalCallback,
    });
    const authRes = await fetch(failingSession.authorizationUrl!, { redirect: "manual" });
    const cbUrl = new URL(authRes.headers.get("location")!);
    const cbResp = await registry.handleCallback(cbUrl);
    expect(cbResp.status).toBe(400);
    expect(await cbResp.text()).toContain("Authorization did not complete");
    await expect(failingSession.waitForCompletion()).rejects.toThrow(
      "You approved the sign-in, but the sign-in service did not complete it (forced_failure)",
    );

    const retryAfterFail = await registry.handleCallback(cbUrl);
    expect(retryAfterFail.status).toBe(400);

    // 2. Authorization denial (?error=access_denied) consumes state and rejects subsequent replay.
    const deniedSession = await startPortableMcpOAuthConnect({
      stateDirectory: stateDir,
      id,
      serverUrl: failingAs.mcpUrl,
      oauth,
      externalCallback,
    });
    const deniedState = new URL(deniedSession.authorizationUrl!).searchParams.get("state")!;
    const denyResp = await registry.handleCallback(
      new URL(
        `https://svartal.example.ts.net/v1/plugins/oauth/callback?error=access_denied&state=${encodeURIComponent(deniedState)}`,
      ),
    );
    expect(denyResp.status).toBe(400);
    await expect(deniedSession.waitForCompletion()).rejects.toThrow(
      "The sign-in was not approved (access_denied). Try again.",
    );

    const replayAfterDeny = await registry.handleCallback(
      new URL(
        `https://svartal.example.ts.net/v1/plugins/oauth/callback?code=late&state=${encodeURIComponent(deniedState)}`,
      ),
    );
    expect(replayAfterDeny.status).toBe(400);

    // 3. Aborting the external AbortSignal cancels an active session and unregisters its state.
    const ac = new AbortController();
    const abortedSession = await startPortableMcpOAuthConnect({
      stateDirectory: stateDir,
      id,
      serverUrl: failingAs.mcpUrl,
      oauth,
      externalCallback,
      signal: ac.signal,
    });
    const abortedState = new URL(abortedSession.authorizationUrl!).searchParams.get("state")!;
    ac.abort();
    await expect(abortedSession.waitForCompletion()).rejects.toThrow("cancelled");
    const afterAbort = await registry.handleCallback(
      new URL(
        `https://svartal.example.ts.net/v1/plugins/oauth/callback?code=late&state=${encodeURIComponent(abortedState)}`,
      ),
    );
    expect(afterAbort.status).toBe(400);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("a spent refresh token keeps its answer, and one that still works is sent again", async () => {
  const sent: string[] = [];
  const share = shareTokenRefreshes(async (_resource, init) => {
    const token = new URLSearchParams(String(init?.body)).get("refresh_token")!;
    sent.push(token);
    const answer = { access_token: `access-${sent.length}` };
    return Response.json(
      token === "one-time"
        ? { ...answer, refresh_token: "next" }
        : { ...answer, refresh_token: token },
    );
  });
  const refresh = async (token: string, signal?: AbortSignal) => {
    const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: token });
    const response = await share("https://auth.example.test/token", {
      method: "POST",
      body,
      signal,
    });
    return ((await response.json()) as { access_token: string }).access_token;
  };

  // The first caller's deadline passing takes nothing from a later one.
  const deadline = new AbortController();
  expect(await refresh("one-time", deadline.signal)).toBe("access-1");
  deadline.abort();
  expect(await refresh("one-time")).toBe("access-1");

  expect(await Promise.all([refresh("lasting"), refresh("lasting")])).toEqual([
    "access-2",
    "access-2",
  ]);
  expect(await refresh("lasting")).toBe("access-3");
  expect(sent).toEqual(["one-time", "lasting", "lasting"]);
});

/** A sign-in whose refresh tokens work once, and hooks to put its requests in a fixed order. */
function rotatingSignIn(signIn: string) {
  const origin = "https://plugin.example.test";
  const stored = { access_token: "access-0", token_type: "Bearer", refresh_token: "refresh-0" };
  const state = {
    accepted: "access-1",
    spent: [] as string[],
    lookup: async () => {},
    read: async () => {},
    refused: async (_token: string) => {},
  };
  const provider: StoredSignInProvider = {
    signIn,
    serverId: { plugin: "notes", server: "notes" },
    redirectUrl: "http://127.0.0.1/callback",
    clientMetadata: { redirect_uris: ["http://127.0.0.1/callback"] },
    clientInformation: () => ({ client_id: "client" }),
    tokens: async () => {
      const snapshot = { ...stored };
      await state.read();
      return snapshot;
    },
    saveTokens: (tokens) => void Object.assign(stored, tokens),
    redirectToAuthorization: () => {},
    saveCodeVerifier: () => {},
    codeVerifier: () => "",
  };
  const respond = async (resource: string | URL, init?: RequestInit) => {
    const { pathname } = new URL(resource);
    if (pathname.startsWith("/.well-known/oauth-protected-resource")) {
      await state.lookup();
      return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
    }
    if (pathname.startsWith("/.well-known/"))
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        response_types_supported: ["code"],
      });
    if (pathname === "/token") {
      state.spent.push(new URLSearchParams(String(init?.body)).get("refresh_token")!);
      const count = state.spent.length;
      if (state.accepted !== "none") state.accepted = `access-${count}`;
      return Response.json({
        access_token: `access-${count}`,
        token_type: "Bearer",
        refresh_token: `refresh-${count}`,
      });
    }
    const token = new Headers(init?.headers).get("authorization")!.slice("Bearer ".length);
    if (token === state.accepted) return new Response(null, { status: 200 });
    await state.refused(token);
    return new Response(null, { status: 401 });
  };
  /** Each connection has its own wrapper around the same stored sign-in. */
  const connect = () => {
    const send = renewExpiredSignIn(provider, `${origin}/mcp`, respond);
    return async (token = "access-0") =>
      (await send(`${origin}/mcp`, { headers: { authorization: `Bearer ${token}` } })).status;
  };
  return { state, connect };
}

test("requests on one or two connections renew an expired sign-in once", async () => {
  for (const connections of [1, 2]) {
    const { state, connect } = rotatingSignIn(`late lookup ${connections}`);
    const first = connect();
    const second = connections === 1 ? first : connect();
    const done = Promise.withResolvers<void>();
    let lookups = 0;
    // A second renewal would look the server up slowly and then find the first one's new token.
    state.lookup = async () => {
      if (++lookups === 2) await done.promise;
    };

    const both = [first().finally(done.resolve), second()];
    expect(await Promise.all(both)).toEqual([200, 200]);
    expect(state.spent).toEqual(["refresh-0"]);

    // A later expiry is renewed again.
    state.accepted = "expired";
    expect(await second("access-1")).toBe(200);
    expect(state.spent).toEqual(["refresh-0", "refresh-1"]);
  }
});

test("a slow read of the old tokens does not renew a sign-in that was just renewed", async () => {
  const { state, connect } = rotatingSignIn("slow read");
  const done = Promise.withResolvers<void>();
  let reads = 0;
  state.read = async () => {
    if (++reads === 2) await Promise.race([done.promise, Bun.sleep(100)]);
  };
  const send = connect();

  expect(await Promise.all([send().finally(done.resolve), send()])).toEqual([200, 200]);
  expect(state.spent).toEqual(["refresh-0"]);
});

test("requests that shared a renewal do not renew again when the new token is refused", async () => {
  const { state, connect } = rotatingSignIn("refused");
  state.accepted = "none";
  const send = connect();
  let second: Promise<PromiseSettledResult<number>[]> | undefined;
  // The second request is refused while the first one is renewing.
  state.lookup = async () => {
    second ??= Promise.allSettled([send()]);
    await Bun.sleep(10);
  };

  const results = [...(await Promise.allSettled([send()])), ...(await second!)];
  expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
  expect(state.spent).toEqual(["refresh-0"]);
});

test("a request refused late does not renew again when the new token is refused too", async () => {
  const { state, connect } = rotatingSignIn("refused late");
  state.accepted = "none";
  const done = Promise.withResolvers<void>();
  let refusals = 0;
  state.refused = async () => {
    if (++refusals === 2) await done.promise;
  };
  const send = connect();

  const first = Promise.allSettled([send()]).finally(done.resolve);
  const results = (await Promise.all([first, Promise.allSettled([send()])])).flat();
  expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
  expect(state.spent).toEqual(["refresh-0"]);
});

test("a repeated request uses a sign-in that another request renewed meanwhile", async () => {
  const { state, connect } = rotatingSignIn("renewed meanwhile");
  const send = connect();
  let second: Promise<number> | undefined;
  // The first request's new token has expired already, and another request finds out sooner.
  state.refused = async (token) => {
    if (token !== "access-1" || second) return;
    second = Bun.sleep(0).then(() => send("access-1"));
    await second;
  };
  state.read = async () => {
    if (state.spent.length === 1 && !second) state.accepted = "expired";
  };

  expect(await send()).toBe(200);
  expect(await second).toBe(200);
  expect(state.spent).toEqual(["refresh-0", "refresh-1"]);
});

/** The owner approves a sign-in in the browser. */
async function approve({ authorizationUrl, waitForCompletion }: OAuthConnectSession) {
  expect((await fetch(authorizationUrl!)).status).toBe(200);
  await waitForCompletion();
}

/** A sign-in to the stand-in whose access token has expired, so a request has to renew it. */
async function expiredSignIn(options: MockOAuthOptions) {
  const server = startMockOAuthServer(options);
  const stateDirectory = mkdtempSync(join(tmpdir(), "overseer-oauth-renewal-"));
  const id = { plugin: "notes", server: "notes" };
  const runtime = () =>
    createRuntimeOAuthProvider({ stateDirectory, id, serverUrl: server.mcpUrl });
  await approve(
    await startPortableMcpOAuthConnect({
      stateDirectory,
      id,
      serverUrl: server.mcpUrl,
      oauth: { type: "oauth", client: { mode: "dcr" } },
    }),
  );
  const send = renewExpiredSignIn(runtime(), server.mcpUrl, async (resource, init) => {
    if (String(resource) !== server.mcpUrl) return fetch(resource, init);
    const expired = new Headers(init?.headers).get("authorization") === "Bearer access-1";
    return new Response(null, { status: expired ? 401 : 200 });
  });
  return {
    request: () => send(server.mcpUrl, { headers: { authorization: "Bearer access-1" } }),
    tokens: () => runtime().tokens(),
    [Symbol.dispose]() {
      server[Symbol.dispose]();
      rmSync(stateDirectory, { recursive: true, force: true });
    },
  };
}

test.each([
  ["a 503", () => new Response("down", { status: 503 })],
  ["a 429", () => new Response("slow down", { status: 429 })],
  [
    "a cut connection",
    // Without a reason, which Bun would print.
    () => new Response(new ReadableStream({ start: (body) => body.error() })),
  ],
])("a renewal that meets %s keeps the sign-in", async (_how, broken) => {
  let down = true;
  using signIn = await expiredSignIn({ onRefresh: () => (down ? broken() : undefined) });
  await expect(signIn.request()).rejects.toBeInstanceOf(PortableMcpSignInUnreachableError);
  expect((await signIn.tokens())?.access_token).toBe("access-1");

  down = false;
  expect((await signIn.request()).status).toBe(200);
  expect((await signIn.tokens())?.access_token).toBe("refreshed-1");
});

test("a renewal that is refused for good asks for a sign-in", async () => {
  using signIn = await expiredSignIn({
    onRefresh: () => Response.json({ error: "invalid_grant" }, { status: 400 }),
  });
  await expect(signIn.request()).rejects.toBeInstanceOf(PortableMcpAuthRequiredError);
  expect(await signIn.tokens()).toBeUndefined();
});

/** Renews a stored sign-in, but holds back the answer until the owner has done something else. */
async function heldRenewal(refused: boolean) {
  const server = startMockOAuthServer();
  const stateDirectory = mkdtempSync(join(tmpdir(), "overseer-oauth-late-"));
  const id = { plugin: "notes", server: "notes" };
  const connect = () =>
    startPortableMcpOAuthConnect({
      stateDirectory,
      id,
      serverUrl: server.mcpUrl,
      oauth: { type: "oauth", client: { mode: "dcr" } },
      force: true,
    });
  await approve(await connect());

  const asked = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const refreshed: (string | null)[] = [];
  const provider = createRuntimeOAuthProvider({ stateDirectory, id, serverUrl: server.mcpUrl });
  const send = renewExpiredSignIn(provider, server.mcpUrl, async (resource, init) => {
    if (String(resource) === server.mcpUrl) {
      const expired = new Headers(init?.headers).get("authorization") === "Bearer access-1";
      return new Response(null, { status: expired ? 401 : 200 });
    }
    if (!(init?.body instanceof URLSearchParams)) return fetch(resource, init);
    refreshed.push(init.body.get("refresh_token"));
    asked.resolve();
    await answered.promise;
    return refused
      ? Response.json({ error: "invalid_grant" }, { status: 400 })
      : Response.json({ access_token: "late", token_type: "Bearer", refresh_token: "late" });
  });
  const request = send(server.mcpUrl, { headers: { authorization: "Bearer access-1" } }).then(
    ({ status }) => status,
    (error: unknown) => error,
  );
  await asked.promise;

  const folder = join(stateDirectory, "oauth");
  return {
    connect,
    disconnect: () => disconnectPortableMcpOAuth(stateDirectory, id, server.mcpUrl),
    stored: () => readdirSync(folder).map((file) => readFileSync(join(folder, file), "utf8")),
    tokens: () =>
      createRuntimeOAuthProvider({ stateDirectory, id, serverUrl: server.mcpUrl }).tokens(),
    refreshed,
    /** What became of the request that needed the renewal. */
    answer: () => {
      answered.resolve();
      return request;
    },
    [Symbol.dispose]() {
      server[Symbol.dispose]();
      rmSync(stateDirectory, { recursive: true, force: true });
    },
  };
}

describe.each([
  ["successful", false],
  ["refused", true],
])("a late, %s renewal", (_answer, refused) => {
  test("changes nothing once the owner has signed in again", async () => {
    using late = await heldRenewal(refused);
    await approve(await late.connect());
    const stored = late.stored();
    // The request belonged to the old sign-in, and the new one's refresh token stays unspent.
    expect(await late.answer()).toBeInstanceOf(PortableMcpSignInChangedError);
    expect(late.stored()).toEqual(stored);
    expect(await late.tokens()).toMatchObject({ access_token: "access-2" });
    expect(late.refreshed).toEqual(["refresh-1"]);
  });

  test("belongs to the sign-in that stands until the owner has signed in again", async () => {
    using late = await heldRenewal(refused);
    const session = await late.connect();
    const answer = await late.answer();
    if (refused) expect(answer).toBeInstanceOf(PortableMcpAuthRequiredError);
    else expect(answer).toBe(200);
    expect((await late.tokens())?.access_token).toBe(refused ? undefined : "late");
    await approve(session);
    expect(await late.tokens()).toMatchObject({ access_token: "access-2" });
  });

  test("does not bring back a sign-in that the owner ended", async () => {
    using late = await heldRenewal(refused);
    await late.disconnect();
    expect(await late.answer()).toBeInstanceOf(PortableMcpAuthRequiredError);
    expect(late.stored()).toEqual([]);
  });
});

test("a read-only sign-in adds only reviewed scopes, including after cancellation and restart", async () => {
  using server = startMockOAuthServer();
  const options = {
    stateDirectory: mkdtempSync(join(tmpdir(), "overseer-asked-")),
    id: { plugin: "notes", server: "api" },
    serverUrl: server.mcpUrl,
    oauth: {
      type: "oauth" as const,
      baseScopes: ["notes.read"],
      defaultScopes: ["notes.read", "notes.delete"],
    },
  };
  const connect = (scopeApproval?: string) =>
    startPortableMcpOAuthConnect({ ...options, scopeApproval, force: true });
  const review = async (approval?: string) => {
    try {
      const session = await connect(approval);
      session.cancel();
      throw new Error("Started authorization without review");
    } catch (error) {
      if (!(error instanceof Error && "review" in error)) throw error;
      return (error as PortableMcpScopeReviewRequired).review;
    }
  };
  try {
    await approve(await startPortableMcpOAuthConnect({ ...options, readOnly: true }));
    const provider = createRuntimeOAuthProvider(options);
    const token = (await provider.tokens())!.access_token;
    const refuse = (scope: string) =>
      renewExpiredSignIn(
        provider,
        server.mcpUrl,
        async () =>
          new Response(null, {
            status: 403,
            headers: {
              "WWW-Authenticate": `Bearer realm="notes, files", error="insufficient_scope", scope="${scope}"`,
            },
          }),
      )(server.mcpUrl, { headers: { authorization: `Bearer ${token}` } });
    await expect(refuse("notes.read notes.write notes.write")).rejects.toThrow("wider permission");
    const first = await review();
    expect(first).toMatchObject({ additional: ["notes.write"], readOnly: true });
    await expect(refuse("notes.share")).rejects.toThrow("wider permission");
    const second = await review(first.approval);
    expect(second.additional).toEqual(["notes.write", "notes.share"]);
    expect(second.approval).not.toBe(first.approval);
    expect(server.counts().registerCount).toBe(1);

    const cancelled = await connect(second.approval);
    cancelled.cancel();
    await expect(cancelled.waitForCompletion()).rejects.toThrow("cancelled");
    expect((await provider.tokens())?.access_token).toBe(token);
    expect(await review()).toEqual(second);

    const retry = await startPortableMcpOAuthConnect({
      ...options,
      scopeApproval: second.approval,
    });
    expect(new URL(retry.authorizationUrl!).searchParams.get("scope")).toBe(
      "notes.read notes.write notes.share",
    );
    await approve(retry);
    expect(server.counts().refreshCount).toBe(0);
    await expect(connect(second.approval)).rejects.toBeInstanceOf(PortableMcpSignInChangedError);
    await expect(refuse("late")).rejects.toThrow();
    const status = await readPortableMcpSignIn(
      options.stateDirectory,
      options.id,
      server.mcpUrl,
      true,
    );
    expect(status.scopeStatus).toBeUndefined();
    const reconnect = await connect();
    expect(new URL(reconnect.authorizationUrl!).searchParams.get("scope")).toBe(
      "notes.read notes.write notes.share",
    );
    reconnect.cancel();
    const narrow = await startPortableMcpOAuthConnect({ ...options, readOnly: true, force: true });
    expect(new URL(narrow.authorizationUrl!).searchParams.get("scope")).toBe("notes.read");
    narrow.cancel();
  } finally {
    rmSync(options.stateDirectory, { recursive: true, force: true });
  }
});

test("only bounded, unambiguous Bearer scope names reach the owner", async () => {
  using server = startMockOAuthServer();
  const options = {
    stateDirectory: mkdtempSync(join(tmpdir(), "overseer-challenge-")),
    id: { plugin: "notes", server: "api" },
    serverUrl: server.mcpUrl,
    oauth: { type: "oauth" as const, defaultScopes: ["notes.read"] },
  };
  try {
    await approve(await startPortableMcpOAuthConnect(options));
    const provider = createRuntimeOAuthProvider(options);
    const tokens = (await provider.tokens())!;
    const challenge = async (params: string) => {
      const send = renewExpiredSignIn(
        provider,
        server.mcpUrl,
        async () =>
          new Response(null, {
            status: 403,
            headers: {
              "www-authenticate": `Bearer error="insufficient_scope", ${params}`,
            },
          }),
      );
      await expect(
        send(server.mcpUrl, { headers: { authorization: `Bearer ${tokens.access_token}` } }),
      ).rejects.toThrow("wider permission");
    };
    for (const bad of [
      'other_scope="extra"',
      'scope="extra", scope="other"',
      'scope="a\\b"',
      'scope="a  b"',
      'scope="x"trailing',
      'scope="open',
      'scope="a\tb"',
      `scope="${"a".repeat(129)}"`,
      `scope="${"a ".repeat(32)}z"`,
      `scope="${Array(9).fill("a".repeat(120)).join(" ")}"`,
      `realm="${"a".repeat(4096)}", scope="extra"`,
      `scope="${tokens.access_token}"`,
      `scope="${tokens.refresh_token}"`,
    ])
      await challenge(bad);
    await challenge('scope="notes:share"');
    await expect(startPortableMcpOAuthConnect(options)).rejects.toMatchObject({
      review: { additional: ["notes:share"], readOnly: false },
    });
    const readOnly = await startPortableMcpOAuthConnect({
      ...options,
      readOnly: true,
      force: true,
    });
    expect(new URL(readOnly.authorizationUrl!).searchParams.get("scope")).toBe("notes.read");
    readOnly.cancel();
  } finally {
    rmSync(options.stateDirectory, { recursive: true, force: true });
  }
});

test.each(["authorization URL", "legacy grant", "legacy metadata"])(
  "a sign-in with no configured scopes keeps the previous ones from the %s",
  async (source) => {
    using server = startMockOAuthServer({
      grantedScope: source === "legacy grant" ? "bifrost.read" : null,
    });
    const options = {
      stateDirectory: mkdtempSync(join(tmpdir(), "overseer-previous-")),
      id: { plugin: "notes", server: "api" },
      serverUrl: server.mcpUrl,
    };
    try {
      await approve(await startPortableMcpOAuthConnect(options));
      const provider = createRuntimeOAuthProvider(options);
      const stored = JSON.parse(readFileSync(provider.signIn, "utf8"));
      if (source === "authorization URL") {
        expect(stored.scope).toBe("bifrost.read bifrost.control");
        delete stored.discoveryState;
      } else delete stored.scope;
      writeFileSync(provider.signIn, JSON.stringify(stored));
      const send = renewExpiredSignIn(
        provider,
        server.mcpUrl,
        async () =>
          new Response(null, {
            status: 403,
            headers: {
              "www-authenticate": 'Bearer error="insufficient_scope", scope="bifrost.share"',
            },
          }),
      );
      await expect(send(server.mcpUrl)).rejects.toThrow("wider permission");
      const review = await startPortableMcpOAuthConnect(options).catch(
        (error: PortableMcpScopeReviewRequired) => error.review,
      );
      if (!("approval" in review)) throw new Error("Missing scope review");
      expect(review.additional).toEqual(["bifrost.share"]);
      const next = await startPortableMcpOAuthConnect({
        ...options,
        scopeApproval: review.approval,
      });
      expect(new URL(next.authorizationUrl!).searchParams.get("scope")).toBe(
        source === "legacy grant"
          ? "bifrost.read bifrost.share"
          : "bifrost.read bifrost.control bifrost.share",
      );
      next.cancel();
    } finally {
      rmSync(options.stateDirectory, { recursive: true, force: true });
    }
  },
);

test("an expired sign-in can be renewed without granting a permission left unchecked", async () => {
  using server = startMockOAuthServer({
    issueRefreshToken: false,
    expiresIn: 0,
    grantedScope: "notes.read",
  });
  const options = {
    stateDirectory: mkdtempSync(join(tmpdir(), "overseer-decline-")),
    id: { plugin: "notes", server: "api" },
    serverUrl: server.mcpUrl,
    oauth: { type: "oauth" as const, defaultScopes: ["notes.read", "notes.write"] },
  };
  try {
    await approve(await startPortableMcpOAuthConnect(options));
    const provider = createRuntimeOAuthProvider(options);
    const send = (scope: string) =>
      renewExpiredSignIn(
        provider,
        server.mcpUrl,
        async () =>
          new Response(null, {
            status: 403,
            headers: { "www-authenticate": 'Bearer error="insufficient_scope"' + scope },
          }),
      )(server.mcpUrl);
    const unnamed = await send("").catch((error: unknown) => error);
    expect(String(unnamed)).toContain("did not name a usable scope");
    expect(String(unnamed)).not.toContain("will not help");
    await provider.saveTokens({ access_token: "renewed", token_type: "Bearer", expires_in: 0 });
    await expect(send(', scope="notes.write"')).rejects.toThrow(
      "Signing in again helps only if the account is allowed this permission",
    );
    const status = () =>
      readPortableMcpSignIn(options.stateDirectory, options.id, server.mcpUrl, true);
    expect(await status()).toMatchObject({ status: "expired", scopeStatus: "not_granted" });
    const review = await startPortableMcpOAuthConnect(options).catch(
      (error: PortableMcpScopeReviewRequired) => error.review,
    );
    if (!("approval" in review)) throw new Error("Missing scope review");
    const next = await startPortableMcpOAuthConnect({ ...options, scopeDecline: review.approval });
    expect(new URL(next.authorizationUrl!).searchParams.get("scope")).toBe("notes.read");
    await approve(next);
    expect((await status()).scopeStatus).toBeUndefined();
  } finally {
    rmSync(options.stateDirectory, { recursive: true, force: true });
  }
});

test("renaming a configured scope keeps approved extras and drops the old name", async () => {
  using server = startMockOAuthServer({ issueRefreshToken: false, expiresIn: 0 });
  const options = {
    stateDirectory: mkdtempSync(join(tmpdir(), "overseer-rename-")),
    id: { plugin: "notes", server: "api" },
    serverUrl: server.mcpUrl,
    oauth: { type: "oauth" as const, defaultScopes: ["read"] },
  };
  try {
    await approve(await startPortableMcpOAuthConnect(options));
    const send = renewExpiredSignIn(
      createRuntimeOAuthProvider(options),
      server.mcpUrl,
      async () =>
        new Response(null, {
          status: 403,
          headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="notes.share"' },
        }),
    );
    await expect(send(server.mcpUrl)).rejects.toThrow("wider permission");
    const review = await startPortableMcpOAuthConnect(options).catch(
      (error: PortableMcpScopeReviewRequired) => error.review,
    );
    if (!("approval" in review)) throw new Error("Missing scope review");
    await approve(
      await startPortableMcpOAuthConnect({ ...options, scopeApproval: review.approval }),
    );
    options.oauth.defaultScopes = ["notes.read"];
    const next = await startPortableMcpOAuthConnect(options);
    try {
      expect(new URL(next.authorizationUrl!).searchParams.get("scope")).toBe(
        "notes.read notes.share",
      );
    } finally {
      next.cancel();
    }
  } finally {
    rmSync(options.stateDirectory, { recursive: true, force: true });
  }
});

test("connect that only renews a token does not record new default scopes as requested", async () => {
  using server = startMockOAuthServer({ grantedScope: null });
  const options = {
    stateDirectory: mkdtempSync(join(tmpdir(), "overseer-refresh-scope-")),
    id: { plugin: "notes", server: "api" },
    serverUrl: server.mcpUrl,
    oauth: { type: "oauth" as const, defaultScopes: ["notes.read"] },
  };
  try {
    await approve(await startPortableMcpOAuthConnect(options));
    options.oauth.defaultScopes.push("notes.write");
    expect((await startPortableMcpOAuthConnect(options)).alreadyAuthorized).toBe(true);
    expect(server.counts().refreshCount).toBe(1);
    const provider = createRuntimeOAuthProvider(options);
    expect(JSON.parse(readFileSync(provider.signIn, "utf8")).scope).toBe("notes.read");
    const send = renewExpiredSignIn(
      provider,
      server.mcpUrl,
      async () =>
        new Response(null, {
          status: 403,
          headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="notes.write"' },
        }),
    );
    await expect(send(server.mcpUrl)).rejects.toThrow("has to sign in again");
  } finally {
    rmSync(options.stateDirectory, { recursive: true, force: true });
  }
});

test.each([
  ["the provider uses different grant names", "notes.read", "read_access", "notes.read"],
  ["the plugin renamed its scope", "read", "read", "notes.read"],
  ["every configured scope was declined", "notes.write", "read_access", "notes.write"],
] as const)(
  "declining extra permissions never selects server defaults when %s",
  async (_, initial, grantedScope, configured) => {
    using server = startMockOAuthServer({ grantedScope });
    const options = {
      stateDirectory: mkdtempSync(join(tmpdir(), "overseer-declined-")),
      id: { plugin: "notes", server: "api" },
      serverUrl: server.mcpUrl,
      oauth: { type: "oauth" as const, defaultScopes: [initial] },
    };
    try {
      await approve(await startPortableMcpOAuthConnect(options));
      options.oauth.defaultScopes = [configured];
      const send = renewExpiredSignIn(
        createRuntimeOAuthProvider(options),
        server.mcpUrl,
        async () =>
          new Response(null, {
            status: 403,
            headers: {
              "www-authenticate": 'Bearer error="insufficient_scope", scope="notes.write"',
            },
          }),
      );
      await expect(send(server.mcpUrl)).rejects.toThrow();
      const review = await startPortableMcpOAuthConnect(options).catch(
        (error: PortableMcpScopeReviewRequired) => error.review,
      );
      if (!("approval" in review)) throw new Error("Missing scope review");
      const result = startPortableMcpOAuthConnect({ ...options, scopeDecline: review.approval });
      if (configured === "notes.write") {
        await expect(result).rejects.toThrow("No permissions remain");
        expect(server.counts().registerCount).toBe(1);
        return;
      }
      const session = await result;
      try {
        expect(new URL(session.authorizationUrl!).searchParams.get("scope")).toBe("notes.read");
      } finally {
        session.cancel();
      }
    } finally {
      rmSync(options.stateDirectory, { recursive: true, force: true });
    }
  },
);

test("a sign-in that starts while the server is down says so", async () => {
  const down = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("<html>origin is unregistered</html>", { status: 530 }),
  });
  const stateDirectory = mkdtempSync(join(tmpdir(), "overseer-oauth-down-"));
  try {
    await expect(
      startPortableMcpOAuthConnect({
        stateDirectory,
        id: { plugin: "media-mcp", server: "media" },
        serverUrl: `http://127.0.0.1:${down.port}/mcp`,
        oauth: { type: "oauth", client: { mode: "dcr" } },
      }),
    ).rejects.toThrow(
      "Could not start the sign-in. Its address answers, but the server behind it is down (error 530).",
    );
  } finally {
    await down.stop(true);
    rmSync(stateDirectory, { recursive: true, force: true });
  }
});

/** Opens the sign-in page, approves, and follows the browser back to the daemon. */
async function approveAt(registry: PluginOAuthCallbackRegistry, session: OAuthConnectSession) {
  const page = await fetch(session.authorizationUrl!, { redirect: "manual" });
  expect(page.status).toBe(302);
  const back = new URL(page.headers.get("location")!);
  expect((await registry.handleCallback(back)).status).toBe(200);
  await session.waitForCompletion();
  return `${back.origin}${back.pathname}`;
}

describe("once the daemon has another address", () => {
  const id = { plugin: "media-mcp", server: "media" };
  const oauth = { type: "oauth" as const, client: { mode: "dcr" as const } };
  const tailnet = "https://computer.example.ts.net/v1/plugins/oauth/callback";
  const internet = "https://overseer.example.com/v1/plugins/oauth/callback";

  async function signedInOverTailnet(options: MockOAuthOptions = {}) {
    const server = startMockOAuthServer(options);
    const stateDirectory = mkdtempSync(join(tmpdir(), "overseer-oauth-moved-"));
    const registry = new PluginOAuthCallbackRegistry();
    const connect = (redirectUrl: string, force = false) =>
      startPortableMcpOAuthConnect({
        stateDirectory,
        id,
        serverUrl: server.mcpUrl,
        oauth,
        force,
        externalCallback: registry.forRedirectUrl(redirectUrl),
      });
    await approveAt(registry, await connect(tailnet));
    return {
      connect,
      approve: (session: OAuthConnectSession) => approveAt(registry, session),
      tokens: () =>
        createRuntimeOAuthProvider({ stateDirectory, id, serverUrl: server.mcpUrl }).tokens(),
      [Symbol.dispose]() {
        server[Symbol.dispose]();
        rmSync(stateDirectory, { recursive: true, force: true });
      },
    };
  }

  test("reconnecting registers it, and an unfinished sign-in leaves the account connected", async () => {
    using account = await signedInOverTailnet();
    const before = await account.tokens();
    // Without a new sign-in the account is renewed as before.
    expect((await account.connect(internet)).alreadyAuthorized).toBe(true);
    expect((await account.tokens())?.access_token).toBe("refreshed-1");

    const abandoned = await account.connect(internet, true);
    abandoned.cancel();
    await expect(abandoned.waitForCompletion()).rejects.toThrow("cancelled");
    expect(await account.tokens()).toMatchObject({ refresh_token: before?.refresh_token });

    expect(await account.approve(await account.connect(internet, true))).toBe(internet);
    expect((await account.tokens())?.access_token).toBe("access-2");
  });

  test("a sign-in that can no longer be renewed starts over at the new address", async () => {
    using account = await signedInOverTailnet({
      onRefresh: () => Response.json({ error: "server_error" }, { status: 500 }),
    });
    expect(await account.approve(await account.connect(internet))).toBe(internet);
  });
});
