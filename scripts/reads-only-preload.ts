/**
 * Preloaded into the daemon of `check-call-sources.ts`, which runs with the owner's real settings.
 * Only requests that read leave it: a request passes if it is known to read, and every other one is
 * refused before it goes out. A local app server keeps the home folder that its settings are in.
 */
import { StdioClientTransport } from "../apps/control/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js";
import type { IncomingMessage, RequestOptions } from "node:http";

const http = require("node:http");
const https = require("node:https");
/** The scripted model and voice of the check. */
const ownParts = new Set((process.env.OVERSEER_CHECK_ORIGINS ?? "").split(","));
const home = process.env.OVERSEER_CHECK_HOME;
delete process.env.OVERSEER_CHECK_ORIGINS;
delete process.env.OVERSEER_CHECK_HOME;

/** An app is asked for its tools and for reads. `callReadOnlyTool` sees that a tool only reads. */
const APP_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "notifications/cancelled",
  "ping",
  "tools/list",
  "tools/call",
]);

type Fields = Record<string, unknown>;
const all = (value: unknown): Fields[] =>
  (Array.isArray(value) ? value : [value]).map((entry) => (entry ?? {}) as Fields);

function onlyReads(method: string, url: URL, body: string): boolean {
  if (ownParts.has(url.origin) || method === "GET" || method === "HEAD") return true;
  if (method !== "POST") return false;
  // A Google sign-in for one of the owner's read-only files. Its refresh token stays the same.
  if (url.href === "https://oauth2.googleapis.com/token") return true;
  let sent: unknown;
  try {
    sent = JSON.parse(body);
  } catch {
    return false;
  }
  const [first = {}] = all(sent);
  if (first.jsonrpc === "2.0")
    return all(sent).every(({ method: asked }) => APP_METHODS.has(String(asked)));
  if (url.pathname.endsWith("/ext/overseer/v1/recall")) return true;
  if (url.host === "places.googleapis.com") return url.pathname.includes(":search");
  if (url.host === "api.openai.com")
    return (
      url.pathname === "/v1/responses" && all(first.tools).some((t) => t.type === "web_search")
    );
  if (Array.isArray(first.methodCalls))
    return first.methodCalls.every((asked) => /\/(?:get|query|changes)$/u.test(String(asked?.[0])));
  return false;
}
const refuse = (method: string, { host, pathname }: URL) => {
  console.error(`Reads only: held back ${method} ${host}${pathname}`);
  return new Error("This check only reads. The request was not sent.");
};

const { fetch } = globalThis;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init: RequestInit = {}) => {
    // A stream can be read only once.
    if (init.body instanceof ReadableStream)
      init = { ...init, body: await new Response(init.body).arrayBuffer() };
    const asked = new Request(input instanceof Request ? input.clone() : input, init);
    const url = new URL(asked.url);
    if (!onlyReads(asked.method, url, await asked.text())) throw refuse(asked.method, url);
    return fetch(input, init);
  },
  { preconnect() {} },
);

/** The daemon searches and opens pages through these, and gives a body only with the end. */
for (const [protocol, module] of [
  ["http:", http],
  ["https:", https],
] as const) {
  const { request } = module;
  module.request = (options: RequestOptions, answer?: (response: IncomingMessage) => void) => {
    const url = new URL(options.path ?? "/", `${protocol}//${options.hostname ?? options.host}`);
    const sent = request(options, answer);
    const { end } = sent;
    const method = (options.method ?? "GET").toUpperCase();
    sent.write = () => {
      throw refuse(method, url);
    };
    sent.end = (body?: string) =>
      onlyReads(method, url, body ?? "") ? end.call(sent, body) : sent.destroy(refuse(method, url));
    return sent;
  };
}

if (home) {
  const { prototype } = StdioClientTransport;
  const { start } = prototype;
  prototype.start = function () {
    const { _serverParams } = this as unknown as { _serverParams: { env?: object } };
    _serverParams.env = { HOME: home, ..._serverParams.env };
    return start.call(this);
  };
}
