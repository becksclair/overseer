/**
 * External MCP client gate for the T3 operator backend.
 *
 * Registers Overseer as an MCP OAuth client of the local T3 Code server (PKCE, loopback
 * redirect, owner approval in T3), stores the issued token owner-only, then exercises the
 * orchestrator tools Overseer needs through that external client session.
 *
 * Usage: bun spikes/t3-mcp-external-client.ts <projectId> <out.json>
 */
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const ORIGIN = process.env.T3_ORIGIN ?? "http://127.0.0.1:3773";
const CREDENTIAL_PATH = join(homedir(), ".overseer", "t3-mcp-client.json");
const APPROVAL_TIMEOUT_MS = 10 * 60_000;
const MODEL = {
  instanceId: "codex",
  model: "gpt-6.1-terra",
  options: [
    { id: "reasoningEffort", value: "low" },
    { id: "serviceTier", value: "priority" },
  ],
};

type Credential = { origin: string; clientId: string; accessToken: string; expiresAt: number };

const base64Url = (bytes: Buffer) => bytes.toString("base64url");

async function postJson(url: string, body: unknown) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status} ${await response.text()}`);
  return (await response.json()) as Record<string, unknown>;
}

async function loadCredential(): Promise<Credential | undefined> {
  try {
    const stored = JSON.parse(await readFile(CREDENTIAL_PATH, "utf8")) as Credential;
    return stored.origin === ORIGIN && stored.expiresAt > Date.now() + 60_000 ? stored : undefined;
  } catch {
    return undefined;
  }
}

async function authorize(): Promise<Credential> {
  const metadata = (await (
    await fetch(`${ORIGIN}/.well-known/oauth-authorization-server`)
  ).json()) as Record<string, string>;
  const resource = (
    (await (await fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)).json()) as {
      resource: string;
    }
  ).resource;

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
        reject(new Error(`authorization failed: ${url.searchParams.get("error") ?? "bad state"}`));
        return new Response("Overseer sign-in failed. You can close this tab.");
      }
      deliver(code);
      return new Response("Overseer is signed in to T3 Code. You can close this tab.");
    },
  });
  const redirectUri = `http://127.0.0.1:${server.port}/callback`;
  try {
    const registered = await postJson(metadata.registration_endpoint!, {
      client_name: "Overseer",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
    const clientId = String(registered.client_id);
    const authorizeUrl = new URL(metadata.authorization_endpoint!);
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
    console.log(`APPROVE: ${authorizeUrl.href}`);
    Bun.spawn(["open", authorizeUrl.href]);

    const timeout = setTimeout(() => reject(new Error("approval timed out")), APPROVAL_TIMEOUT_MS);
    const code = await codePromise.finally(() => clearTimeout(timeout));
    const tokenResponse = await fetch(metadata.token_endpoint!, {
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
    if (!tokenResponse.ok) throw new Error(`token exchange: HTTP ${tokenResponse.status}`);
    const token = (await tokenResponse.json()) as { access_token: string; expires_in: number };
    const credential: Credential = {
      origin: ORIGIN,
      clientId,
      accessToken: token.access_token,
      expiresAt: Date.now() + token.expires_in * 1000,
    };
    await mkdir(join(homedir(), ".overseer"), { recursive: true, mode: 0o700 });
    await writeFile(CREDENTIAL_PATH, JSON.stringify(credential), { mode: 0o600 });
    await chmod(CREDENTIAL_PATH, 0o600);
    console.log(
      `signed in; token stored owner-only, expires ${new Date(credential.expiresAt).toISOString()}`,
    );
    return credential;
  } finally {
    await server.stop(true);
  }
}

/** Minimal Streamable HTTP MCP client: JSON or SSE responses, session id tracking. */
function mcpClient(credential: Credential) {
  let sessionId: string | undefined;
  let nextId = 0;
  const post = async (message: Record<string, unknown>) => {
    const response = await fetch(`${credential.origin}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${credential.accessToken}`,
        "mcp-protocol-version": "2025-06-18",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify(message),
    });
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    if (!response.ok) throw new Error(`MCP HTTP ${response.status}`);
    const text = await response.text();
    if (!text.trim()) return undefined;
    const payloads = response.headers.get("content-type")?.includes("text/event-stream")
      ? text
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => JSON.parse(line.slice(5)))
      : [JSON.parse(text)];
    return payloads.find((payload) => payload.id === message.id) as
      | { result?: Record<string, unknown>; error?: { message: string } }
      | undefined;
  };
  const request = async (method: string, params: Record<string, unknown>) => {
    const reply = await post({ jsonrpc: "2.0", id: ++nextId, method, params });
    if (reply?.error) throw new Error(`${method}: ${reply.error.message}`);
    return reply?.result ?? {};
  };
  return {
    async initialize() {
      await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "overseer-spike", version: "0.0.0" },
      });
      await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    },
    async tools() {
      const result = (await request("tools/list", {})) as { tools: { name: string }[] };
      return result.tools.map((tool) => tool.name);
    },
    async call(name: string, args: Record<string, unknown>) {
      const started = performance.now();
      const result = (await request("tools/call", { name, arguments: args })) as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
        content?: { text?: string }[];
      };
      const ms = Math.round(performance.now() - started);
      if (result.isError) throw new Error(`${name}: ${result.content?.[0]?.text ?? "tool error"}`);
      return { ms, data: (result.structuredContent ?? {}) as Record<string, any> };
    },
  };
}

const [projectId, outPath] = process.argv.slice(2);
if (!projectId || !outPath) throw new Error("usage: <projectId> <out.json>");
const credential = (await loadCredential()) ?? (await authorize());
const mcp = mcpClient(credential);
await mcp.initialize();
const gates: Record<string, unknown> = { tools: await mcp.tools() };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function itemsAfter(threadId: string, afterPosition: number) {
  const { ms, data } = await mcp.call("t3_thread_read", {
    threadId,
    view: "activity",
    afterPosition,
    limit: 50,
    maxCharsPerItem: 200,
  });
  return { ms, items: (data.items ?? []) as Record<string, any>[], thread: data.thread };
}

/** Poll the activity view until `match` sees an item; reports latency and read cost. */
async function pollUntil(
  threadId: string,
  afterPosition: number,
  match: (item: Record<string, any>) => boolean,
  intervalMs = 250,
  timeoutMs = 60_000,
) {
  const started = performance.now();
  const readMs: number[] = [];
  while (performance.now() - started < timeoutMs) {
    const { ms, items } = await itemsAfter(threadId, afterPosition);
    readMs.push(ms);
    const found = items.find(match);
    if (found) return { afterMs: Math.round(performance.now() - started), readMs, found };
    await pause(intervalMs);
  }
  throw new Error("pollUntil timed out");
}

const record = async (name: string, run: () => Promise<unknown>) => {
  try {
    gates[name] = { ok: true, ...((await run()) as object) };
  } catch (error) {
    gates[name] = { ok: false, error: String(error) };
  }
  console.log(`${name}: ${JSON.stringify(gates[name]).slice(0, 300)}`);
};

await record("capabilities", async () => {
  const { data } = await mcp.call("orchestrator_capabilities", {});
  return { providers: (data.providers ?? []).length };
});

const launchArgs = {
  title: "Overseer spike: external client",
  projectId,
  clientRequestId: `overseer-external-launch-${Date.now()}`,
  modelSelection: MODEL,
  runtimeMode: "full-access",
};
let threadId = "";
await record("launch-idempotent", async () => {
  const first = await mcp.call("t3_thread_launch", launchArgs);
  const second = await mcp.call("t3_thread_launch", launchArgs);
  threadId = first.data.threadId;
  return { threadId, same: first.data.threadId === second.data.threadId };
});

let position = -1;
const latestPosition = async () => {
  const { thread, items } = await itemsAfter(threadId, position);
  position = items.at(-1)?.position ?? position;
  return thread;
};

await record("send-idempotent-steer-progress", async () => {
  const sendArgs = {
    threadId,
    message: "Run the shell command `sleep 10`, then reply with just: done",
    clientRequestId: `overseer-external-send-${Date.now()}`,
  };
  const sent = await mcp.call("t3_thread_send", sendArgs);
  const resent = await mcp.call("t3_thread_send", sendArgs);
  const firstEvent = await pollUntil(threadId, position, (item) => item.type !== "user_message");
  const running = await pollUntil(
    threadId,
    position,
    (item) => item.type === "command_execution" && item.status === "running",
  );
  const steer = await mcp.call("t3_thread_send", {
    threadId,
    message: 'Also add the word "steered" to your reply.',
    mode: "auto",
    clientRequestId: `overseer-external-steer-${Date.now()}`,
  });
  const waited = await mcp.call("t3_thread_wait", { threadId, timeoutMs: 60_000 });
  const messages = await mcp.call("t3_thread_read", { threadId, limit: 1 });
  await latestPosition();
  const readMs = [...firstEvent.readMs, ...running.readMs];
  return {
    sameRun: sent.data.runId === resent.data.runId,
    firstEventViaPollMs: firstEvent.afterMs,
    firstEventType: firstEvent.found.type,
    readRoundTripMs: { min: Math.min(...readMs), max: Math.max(...readMs), n: readMs.length },
    steerDelivery: steer.data.delivery,
    waitStatus: waited.data.status,
    reply: (messages.data.items ?? []).at(-1)?.text,
  };
});

await record("interrupt", async () => {
  await mcp.call("t3_thread_send", {
    threadId,
    message: "Without using any tools, write a 2000-word essay about the history of lighthouses.",
    clientRequestId: `overseer-external-essay-${Date.now()}`,
  });
  await pollUntil(threadId, position, (item) =>
    ["assistant_message", "reasoning"].includes(item.type),
  );
  const interrupted = await mcp.call("t3_thread_interrupt", {
    threadId,
    clientRequestId: `overseer-external-interrupt-${Date.now()}`,
    reason: "Overseer spike: external interrupt",
  });
  const waited = await mcp.call("t3_thread_wait", { threadId, timeoutMs: 60_000 });
  await latestPosition();
  return { interruptStatus: interrupted.data.status, finalStatus: waited.data.status };
});

await record("structured-question", async () => {
  await mcp.call("t3_thread_send", {
    threadId,
    message:
      "Use your structured user-input question tool (request_user_input) to ask me whether I prefer tea or coffee (two options), then reply with just my choice.",
    clientRequestId: `overseer-external-question-${Date.now()}`,
  });
  const started = performance.now();
  let requestIds: string[] = [];
  while (requestIds.length === 0 && performance.now() - started < 60_000) {
    requestIds = (await mcp.call("t3_pending_request", { action: "list", threadId })).data
      .requestIds;
    if (requestIds.length === 0) await pause(250);
  }
  const requestId = requestIds[0];
  if (!requestId) throw new Error("no pending question");
  const read = await mcp.call("t3_pending_request", { action: "read", threadId, requestId });
  const question = read.data.questions[0];
  await mcp.call("t3_pending_request", {
    action: "respond",
    threadId,
    requestId,
    answers: { [question.id]: "Tea" },
  });
  const waited = await mcp.call("t3_thread_wait", { threadId, timeoutMs: 60_000 });
  const messages = await mcp.call("t3_thread_read", { threadId, limit: 1 });
  return {
    questionId: question.id,
    options: question.options.map((option: { label: string }) => option.label),
    waitStatus: waited.data.status,
    reply: (messages.data.items ?? []).at(-1)?.text,
  };
});

await record("settle-and-archive", async () => {
  await mcp.call("t3_thread_organize", { action: "settle", threadId });
  const settled = (await mcp.call("t3_thread_read", { threadId, limit: 1 })).data.thread;
  await mcp.call("t3_thread_organize", { action: "archive", threadId });
  const archived = (await mcp.call("t3_thread_read", { threadId, limit: 1 })).data.thread;
  return { settled: settled.settled, archived: archived.archived };
});

await Bun.write(outPath, JSON.stringify(gates, null, 2));
console.log(`wrote ${outPath}`);
