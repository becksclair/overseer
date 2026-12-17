import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRuntimeOAuthProvider,
  disconnectPortableMcpOAuth,
  getPortableMcpOAuthStatus,
  PortableMcpAuthRequiredError,
  requestedScopesForAuth,
  startPortableMcpOAuthConnect,
} from "./portable-mcp-oauth.ts";

type MockOAuthOptions = {
  issueRefreshToken?: boolean;
  expiresIn?: number;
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
            ...(entry.scope && { scope: entry.scope }),
          });
        }
        if (grantType === "refresh_token") {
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

    // Simulate user approving in browser (follows redirect to loopback callback).
    const response = await fetch(session.authorizationUrl!);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Connected to Overseer");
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
