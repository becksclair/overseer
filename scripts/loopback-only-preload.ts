/**
 * Preloaded into a daemon that a test starts. Whatever it asks of the internet goes to the test on
 * loopback instead, with the host that it meant in `x-meant-for`, so that nothing leaves the
 * computer and the test decides what the internet says.
 */
import type { RequestOptions } from "node:http";

const internet = process.env.OVERSEER_TEST_INTERNET_URL;
if (!internet) throw new Error("OVERSEER_TEST_INTERNET_URL is not set");
const { hostname, port } = new URL(internet);

const dns = require("node:dns/promises");
const http = require("node:http");
const https = require("node:https");
// Another preload may stand in front of this one, and sees each request once.
const { request: send } = http;
dns.lookup = async () => [{ address: "93.184.215.14", family: 4 }];
https.request = (options: RequestOptions, answer: unknown) => {
  const { lookup: _lookup, headers, method, path, signal } = options;
  const meantFor = { ...headers, "x-meant-for": options.hostname };
  return send({ hostname, port, headers: meantFor, method, path, signal }, answer);
};

const { fetch } = globalThis;
globalThis.fetch = Object.assign(
  (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "127.0.0.1") return fetch(input, init);
    const request = new Request(input, init);
    request.headers.set("x-meant-for", url.hostname);
    return fetch(new Request(internet + url.pathname + url.search, request));
  },
  { preconnect() {} },
);
