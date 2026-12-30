import { describe, expect, onTestFinished, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Ledger } from "./ledger.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { startPortableMcpOAuthConnect } from "./portable-mcp-oauth.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { resolvePortableMcpTarget } from "./portable-mcp-target.ts";

/** Answers as a connector with one tool, which sends a text. */
async function answer(request: Request, name: string) {
  const server = new McpServer({ name, version: "1" });
  server.registerTool("send", { inputSchema: { text: z.string() } }, async ({ text }) => ({
    content: [{ type: "text", text }],
  }));
  const transport = new WebStandardStreamableHTTPServerTransport({});
  await server.connect(transport);
  return transport.handleRequest(request);
}

/** A connector without a sign-in that Overseer would see. */
function openConnector() {
  const service = { url: "", name: "chat" };
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => answer(request, service.name),
  });
  onTestFinished(() => http.stop(true));
  service.url = `http://127.0.0.1:${http.port}/mcp`;
  return service;
}

/** A connector with sign-in. Whoever `who` is when the browser opens signs in. */
function connector() {
  let who = "ana";
  let n = 0;
  const valid = new Map<string, string>();
  const renewable = new Map<string, string>();
  const codes = new Map<string, string>();
  let origin = "";
  const issue = (name: string) => {
    const [access_token, refresh_token] = [`a${++n}`, `r${n}`];
    valid.set(access_token, name);
    renewable.set(refresh_token, name);
    return Response.json({ access_token, refresh_token, token_type: "Bearer", expires_in: 3600 });
  };
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
        return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
      if (url.pathname === "/.well-known/oauth-authorization-server")
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      if (url.pathname === "/register") {
        const { redirect_uris } = (await req.json()) as { redirect_uris: string[] };
        return Response.json(
          { client_id: "c", redirect_uris, token_endpoint_auth_method: "none" },
          { status: 201 },
        );
      }
      if (url.pathname === "/authorize") {
        const back = new URL(url.searchParams.get("redirect_uri")!);
        const code = `code${++n}`;
        codes.set(code, who);
        back.searchParams.set("code", code);
        back.searchParams.set("state", url.searchParams.get("state")!);
        return Response.redirect(back.href, 302);
      }
      if (url.pathname === "/token") {
        const form = new URLSearchParams(await req.text());
        const name =
          codes.get(form.get("code") ?? "") ?? renewable.get(form.get("refresh_token") ?? "");
        return name ? issue(name) : Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      const name = valid.get((req.headers.get("authorization") ?? "").slice(7));
      if (url.pathname === "/mcp" && !name)
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
          },
        });
      return answer(req, "chat");
    },
  });
  onTestFinished(() => http.stop(true));
  origin = `http://127.0.0.1:${http.port}`;
  return { origin, as: (name: string) => void (who = name), expire: () => valid.clear() };
}

async function installed(server: object, oauth?: { origin: string }) {
  const root = mkdtempSync(join(tmpdir(), "account-"));
  const [plugins, state, file] = ["plugins", "state", "ledger.sqlite"].map((n) =>
    join(root, n),
  ) as [string, string, string];
  const id = { plugin: "chat", server: "chat" };
  mkdirSync(join(plugins, "chat"), { recursive: true });
  const write = (name: string, body: object) =>
    writeFileSync(join(plugins, "chat", name), JSON.stringify(body));
  write("plugin.json", {
    $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    name: "chat",
  });
  write("mcp.json", {
    $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
    mcpServers: { chat: server },
  });
  let ledger = new Ledger(file);
  const open = () =>
    new PortableMcpPool({
      grants: new PortableMcpGrants(ledger.database),
      stateStore: ledger.plugins,
      stateDirectory: state,
      roots: [plugins],
    });
  const enable = async () =>
    new PortableMcpGrants(ledger.database).enable(
      id,
      (await resolvePortableMcpTarget(id, state, [plugins])).revision,
    );
  await enable();
  ledger.plugins.upsertInstallation({ plugin: "chat", enabled: true, permissionTier: "ask" });
  let pool = open();
  onTestFinished(async () => {
    await pool.close();
    ledger.close();
    rmSync(root, { recursive: true });
  });
  return {
    async signIn() {
      const auth = { type: "oauth" as const, client: { mode: "dcr" as const } };
      const connect = await startPortableMcpOAuthConnect({
        stateDirectory: state,
        id,
        serverUrl: `${oauth!.origin}/mcp`,
        oauth: auth,
        force: true,
      });
      await fetch(connect.authorizationUrl!);
      await connect.waitForCompletion();
      await pool.evict(id);
    },
    async restart() {
      await pool.close();
      ledger.close();
      ledger = new Ledger(file);
      pool = open();
    },
    /** What the card of a send would be kept with. */
    async account() {
      let account: string | undefined;
      await pool
        .callTool(
          id,
          "send",
          { text: "hi" },
          { authorize: async (asked) => ((account = asked.account), false) },
        )
        .catch((error) => {
          if (!account) throw error;
        });
      return account!;
    },
  };
}

describe("the account that a card is kept with", () => {
  test("is known again after a restart and a renewed token, and another sign-in is not it", async () => {
    const service = connector();
    const auth = { type: "oauth", client: { mode: "dcr" } };
    const url = `${service.origin}/mcp`;
    const at = await installed(
      { type: "streamable-http", url, extensions: { "com.openai": { auth } } },
      service,
    );
    await at.signIn();
    const ana = await at.account();
    await at.restart();
    expect(await at.account()).toBe(ana);
    service.expire();
    expect(await at.account()).toBe(ana);
    await at.restart();
    expect(await at.account()).toBe(ana);

    service.as("ben");
    await at.signIn();
    const ben = await at.account();
    expect(ben).not.toBe(ana);
    await at.restart();
    expect(await at.account()).toBe(ben);
  });

  test("is another one with another key in the settings", async () => {
    const { url } = openConnector();
    const withKey = (key: string) =>
      installed({ type: "streamable-http", url, headers: { Authorization: `Bearer ${key}` } });
    const at = await withKey("one");
    const one = await at.account();
    await at.restart();
    expect(await at.account()).toBe(one);
    expect(await (await withKey("two")).account()).not.toBe(one);
  });

  test("does not show an account that a connector keeps to itself", async () => {
    const service = openConnector();
    const at = await installed({ type: "streamable-http", url: service.url });
    const before = await at.account();
    service.name = "The same connector, signed in as somebody else";
    await at.restart();
    // Only the connector could say so. What the card showed is still compared.
    expect(await at.account()).toBe(before);
  });
});
