/**
 * Rehearses the live check with a local TLS fixture standing in for OpenAI. Set
 * OVERSEER_TEST_HELPER to rehearse a packaged helper in place of a fresh build.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fakeCodexCredentials,
  fakeCodexToken,
} from "../packages/brain-operator/src/testing/codex-sse-fixture.ts";
import { buildBundledDaemon } from "./build-mac-app.ts";
import { startTunnel, verifyOAuth } from "./verify-compiled-live.ts";

let root: string;
let helper: string;
let tls: { cert: string; key: string };

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "compiled-live-test-"));
  tls = { cert: join(root, "cert.pem"), key: join(root, "key.pem") };
  const made = Bun.spawnSync([
    ..."openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=overseer-gate-fixture".split(
      " ",
    ),
    "-addext",
    "subjectAltName=DNS:auth.openai.com",
    "-keyout",
    tls.key,
    "-out",
    tls.cert,
  ]);
  if (!made.success) throw new Error("openssl could not make the fixture certificate");
  helper = process.env.OVERSEER_TEST_HELPER ?? (await buildBundledDaemon(join(root, "Contents")));
}, 60_000);
afterAll(() => rm(root, { recursive: true, force: true }));

function serve(fetch: (request: Request) => Promise<Response>) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: Bun.file(tls.cert), key: Bun.file(tls.key) },
    fetch,
  });
  return {
    rehearsal: { port: server.port!, certificate: tls.cert },
    [Symbol.dispose]: () => void server.stop(true),
  };
}

async function profile(name: string, marked = true) {
  const directory = join(root, name);
  await mkdir(directory, { mode: 0o700 });
  if (marked) await writeFile(join(directory, "overseer-compiled-gate"), "");
  const credentials = join(directory, "brain-credentials.json");
  await writeFile(credentials, JSON.stringify(fakeCodexCredentials()), { mode: 0o600 });
  return { directory, credentials };
}

/** A token endpoint that accepts each refresh token once, as OpenAI's does. */
function tokenEndpoint() {
  const spent: Array<string | null> = [];
  let current = "fixture-refresh";
  const server = serve(async (request) => {
    const offered = new URLSearchParams(await request.text()).get("refresh_token");
    spent.push(offered);
    if (new URL(request.url).pathname !== "/oauth/token" || offered !== current)
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    current = `refresh-${spent.length}`;
    return Response.json({
      access_token: fakeCodexToken(`access-${spent.length}`),
      refresh_token: current,
      expires_in: 3600,
    });
  });
  return Object.assign(server, { spent });
}

test("a compiled helper refreshes twice, spending the refresh token it saved", async () => {
  using endpoint = tokenEndpoint();
  const { directory, credentials } = await profile("refresh");
  expect(await verifyOAuth(helper, directory, endpoint.rehearsal)).toEqual({
    refreshes: [{ refreshTokenRotated: true }, { refreshTokenRotated: true }],
  });
  expect(endpoint.spent).toEqual(["fixture-refresh", "refresh-1"]);
  expect((await stat(credentials)).mode & 0o777).toBe(0o600);
}, 60_000);

test("a rejected refresh fails the check before any model request", async () => {
  using endpoint = serve(async () => Response.json({ error: "invalid_grant" }, { status: 400 }));
  const { directory } = await profile("rejected");
  await expect(verifyOAuth(helper, directory, endpoint.rehearsal)).rejects.toThrow(
    "before a model request: TaskFailed",
  );
}, 60_000);

test("only a credential of the profile's own is used", async () => {
  const unmarked = await profile("unmarked", false);
  await expect(verifyOAuth(helper, unmarked.directory)).rejects.toThrow("oauth-sign-in");
  const linked = await profile("linked");
  await rm(linked.credentials);
  await symlink(unmarked.credentials, linked.credentials);
  await expect(verifyOAuth(helper, linked.directory)).rejects.toThrow("a file of its own");
});

test("the tunnel counts and refuses every other destination", async () => {
  const tunnel = await startTunnel("auth.openai.com:443");
  try {
    const answer = await new Promise<string>((done, reject) => {
      const client = connect(Number(new URL(tunnel.environment.HTTPS_PROXY).port), "127.0.0.1");
      client.on("data", (data) => done(data.toString()));
      client.on("error", reject);
      client.write("CONNECT chatgpt.com:443 HTTP/1.1\r\n\r\n");
    });
    expect(answer).toStartWith("HTTP/1.1 403");
    expect([tunnel.admitted, tunnel.refused]).toEqual([0, 1]);
  } finally {
    tunnel.stop();
  }
});
