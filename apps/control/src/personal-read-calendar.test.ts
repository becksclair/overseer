import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { googleCalendarReadToolName, unreadCalendar } from "./google-calendar-read.ts";
import { configureGoogleCalendarRead } from "./personal-read-startup.ts";
import { rejectionOf, tokenReply } from "./personal-read-fixture.ts";

const variable = "OVERSEER_GOOGLE_CALENDAR_READ_CONFIG";
const tokenUrl = "https://oauth2.googleapis.com/token";
const endpoint = "https://calendarmcp.googleapis.com/mcp/v1self";
const scope = "https://www.googleapis.com/auth/calendar.events.readonly";
const config = {
  clientId: "fixture-client.apps.googleusercontent.com",
  clientSecret: "fixture-client-secret",
  refreshToken: "1//fixture-refresh-token",
  calendarId: "fixture-calendar@example.invalid",
};
const accessToken = "ya29.fixture-access-token";
const rejection = rejectionOf(variable, config);
const tokenJson = tokenReply(accessToken, scope);
const call = { toolCallId: "fixture-call" };
const unavailable = unreadCalendar("failed");
const refused = unreadCalendar("failed because Google refused the sign-in");
const signInChanged = {
  kind: "unavailable" as const,
  reason: expect.stringMatching(/restarted.*What is on it is unknown, not empty\.$/),
};
const revoked = { kind: "denied", reason: "Calendar read is no longer authorized" } as const;
const page = {
  structuredContent: {
    events: [{ summary: "Planning", start: { date: "2030-01-03" }, end: { date: "2030-01-04" } }],
  },
};
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true })));
});

type Message = { id?: number; method: string; params?: { arguments?: unknown } };
type TokenReply = () => Response | Promise<Response>;

async function fixture(contents: unknown = config) {
  const directory = await mkdtemp(join(tmpdir(), "overseer-calendar-read-"));
  directories.push(directory);
  const path = join(directory, "calendar.json");
  await writeFile(path, JSON.stringify(contents), { mode: 0o600 });
  await chmod(path, 0o600);
  const tokenRequests: Array<RequestInit & { proxy: false }> = [];
  const mcp: Array<{ authorization: string | null; message: Message }> = [];
  const state = {
    tokenReply: (() => tokenJson()) as TokenReply,
    clock: 0,
    calendarFails: false,
    tokenSignals: [] as AbortSignal[],
  };
  const fetch = async (url: string, init: RequestInit & { proxy: false }) => {
    if (url === tokenUrl) {
      tokenRequests.push(init);
      state.tokenSignals.push(init.signal!);
      return state.tokenReply();
    }
    if (url !== endpoint) throw new Error(`Unexpected request to ${url}`);
    const message: Message = JSON.parse(String(init.body));
    mcp.push({ authorization: new Headers(init.headers).get("authorization"), message });
    if (message.method === "initialize")
      return Response.json(
        {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1" },
          },
        },
        { headers: { "mcp-session-id": "fixture-session" } },
      );
    if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (state.calendarFails) return new Response(null, { status: 401 });
    return Response.json({ jsonrpc: "2.0", id: message.id, result: page });
  };
  const configure = (environment: NodeJS.ProcessEnv = { [variable]: path }) =>
    configureGoogleCalendarRead(environment, { fetch, now: () => state.clock });
  return { directory, path, state, tokenRequests, mcp, configure };
}

function invoke(read: NonNullable<ReturnType<typeof configureGoogleCalendarRead>>) {
  return read.bind(() => true).invoke(googleCalendarReadToolName, {}, call);
}

test("nothing is configured or exchanged unless the owner names a config file", async () => {
  const { configure, tokenRequests } = await fixture();
  expect(configure({})).toBeUndefined();
  expect(configure({ [variable]: "" })).toBeUndefined();
  expect(tokenRequests).toEqual([]);
});

test("one fixed refresh exchange, then the selected calendar with only that access token", async () => {
  const { configure, tokenRequests, mcp } = await fixture();
  const read = configure()!;
  expect(read.bind(() => true).tools.map(({ name }) => name)).toEqual([googleCalendarReadToolName]);
  expect(tokenRequests).toEqual([]);
  expect(await invoke(read)).toMatchObject({
    kind: "untrusted",
    source: "google-calendar",
    data: { events: [{ title: "Planning", allDay: true }] },
  });
  expect(tokenRequests).toHaveLength(1);
  const [request] = tokenRequests;
  expect(request).toMatchObject({
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    redirect: "error",
    proxy: false,
    credentials: "omit",
    cache: "no-store",
  });
  expect(Object.fromEntries(new URLSearchParams(String(request!.body)))).toEqual({
    grant_type: "refresh_token",
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: config.refreshToken,
  });
  expect(mcp.map(({ authorization }) => authorization)).toEqual(
    mcp.map(() => `Bearer ${accessToken}`),
  );
  expect(mcp.at(-1)?.message.params?.arguments).toMatchObject({ calendarId: config.calendarId });
});

test("an access token is reused across dispatches only until shortly before it expires", async () => {
  const { configure, tokenRequests, state } = await fixture();
  const read = configure()!;
  await invoke(read);
  state.clock = 3_538_000;
  await invoke(read);
  expect(tokenRequests).toHaveLength(1);
  state.clock = 3_539_000;
  await invoke(read);
  expect(tokenRequests).toHaveLength(2);

  const short = await fixture();
  short.state.tokenReply = () => tokenJson({ expires_in: 60 });
  const uncached = short.configure()!;
  await invoke(uncached);
  await invoke(uncached);
  expect(short.tokenRequests).toHaveLength(2);
});

test("after a failed Calendar read the same binding can retry and refresh", async () => {
  const { configure, state, tokenRequests, mcp } = await fixture();
  const binding = configure()!.bind(() => true);
  const lookup = () => binding.invoke(googleCalendarReadToolName, {}, call);
  state.calendarFails = true;
  expect(await lookup()).toMatchObject({ kind: "unavailable" });
  state.calendarFails = false;
  expect(await lookup()).toMatchObject({ kind: "untrusted" });
  expect(await lookup()).toMatchObject({ kind: "untrusted" });
  expect(mcp.filter(({ message }) => message.method === "tools/call")).toHaveLength(3);
  expect(tokenRequests).toHaveLength(2);
});

test.each([
  ["a broader scope", () => tokenJson({ scope: "https://www.googleapis.com/auth/calendar" })],
  ["an extra scope", () => tokenJson({ scope: `${scope} https://www.googleapis.com/auth/drive` })],
  ["no scope", () => tokenJson({ scope: undefined })],
  ["another token type", () => tokenJson({ token_type: "MAC" })],
  ["a malformed token", () => tokenJson({ access_token: "has spaces" })],
  ["a non-JSON reply", () => new Response("ok", { headers: { "content-type": "text/plain" } })],
  [
    "an oversized reply",
    () => tokenJson({ padding: "x".repeat(9000) }) as Response | Promise<Response>,
  ],
  [
    "a failed request",
    () => {
      throw new Error("network");
    },
  ],
] as const)("%s from the token endpoint leaves Calendar unavailable", async (_, reply) => {
  const { configure, state, mcp } = await fixture();
  state.tokenReply = reply;
  expect(await invoke(configure()!)).toEqual(unavailable);
  expect(mcp).toEqual([]);
});

test("a sign-in that Google refuses is told apart from a failure, until it works again", async () => {
  const { configure, state, mcp } = await fixture();
  const read = configure()!;
  state.tokenReply = () => Response.json({ error: "invalid_grant" }, { status: 400 });
  expect(await invoke(read)).toEqual(refused);
  expect(mcp).toEqual([]);
  state.tokenReply = () => tokenJson();
  state.calendarFails = true;
  expect(await invoke(read)).toEqual(unavailable);
});

test.each([
  ["removed", (path: string) => unlink(path)],
  ["opened to other users", (path: string) => chmod(path, 0o644)],
  [
    "pointed at another calendar",
    (path: string) => writeFile(path, JSON.stringify({ ...config, calendarId: "other" })),
  ],
  [
    "given another refresh token",
    (path: string) => writeFile(path, JSON.stringify({ ...config, refreshToken: "1//other" })),
  ],
])("a config later %s leaves the calendar unknown before any exchange", async (_, change) => {
  const { configure, path, tokenRequests, mcp } = await fixture();
  const read = configure()!;
  await change(path);
  expect(await invoke(read)).toEqual(signInChanged);
  // A request that is over learns nothing about it.
  expect(await read.bind(() => false).invoke(googleCalendarReadToolName, {}, call)).toEqual(
    revoked,
  );
  expect(tokenRequests).toEqual([]);
  expect(mcp).toEqual([]);
});

test("a config changed during the exchange withholds the token and the reply", async () => {
  const { configure, path, state, mcp } = await fixture();
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  state.tokenReply = async () => {
    reached.resolve();
    await release.promise;
    return tokenJson();
  };
  const pending = invoke(configure()!);
  await reached.promise;
  await writeFile(path, JSON.stringify({ ...config, calendarId: "other" }));
  release.resolve();
  expect(await pending).toEqual(signInChanged);
  expect(mcp).toEqual([]);
});

test.each([
  ["the primary calendar", { ...config, calendarId: "primary" }],
  ["a non-Google client", { ...config, clientId: "fixture-client.example.invalid" }],
  ["an unknown field", { ...config, scope }],
  ["a missing refresh token", { ...config, refreshToken: undefined }],
])("startup refuses %s without echoing secrets", async (_, contents) => {
  const { configure, tokenRequests } = await fixture(contents);
  rejection(() => configure());
  expect(tokenRequests).toEqual([]);
});

test("startup refuses a Calendar config that is also the Fastmail config", async () => {
  const { configure, path } = await fixture();
  const message = rejection(() =>
    configure({ [variable]: path, OVERSEER_FASTMAIL_READ_CONFIG: path }),
  );
  expect(message).toContain("OVERSEER_FASTMAIL_READ_CONFIG");
});

test("an identical rewrite during the exchange discards that token instead of caching it", async () => {
  const { configure, path, state, tokenRequests, mcp } = await fixture();
  const read = configure()!;
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  state.tokenReply = async () => {
    reached.resolve();
    await release.promise;
    return tokenJson();
  };
  const pending = invoke(read);
  await reached.promise;
  await writeFile(path, JSON.stringify(config));
  release.resolve();
  expect(await pending).toEqual(unavailable);
  expect(mcp).toEqual([]);
  state.tokenReply = () => tokenJson();
  await invoke(read);
  expect(tokenRequests).toHaveLength(2);
});

test("cancelling the read aborts a pending exchange before any Calendar request", async () => {
  const { configure, state, mcp } = await fixture();
  state.tokenReply = () => new Promise<Response>(() => {});
  const controller = new AbortController();
  const pending = configure()!
    .bind(() => true)
    .invoke(googleCalendarReadToolName, {}, { ...call, signal: controller.signal });
  await Bun.sleep(0);
  controller.abort();
  expect(await pending).toEqual(revoked);
  expect(state.tokenSignals[0]?.aborted).toBe(true);
  expect(mcp).toEqual([]);
});

test.each([
  ["a charset parameter", () => tokenJson(), "application/json; charset=utf-8", true],
  [
    "a redirected reply",
    () => {
      const response = tokenJson();
      Object.defineProperty(response, "redirected", { value: true });
      return response;
    },
    undefined,
    false,
  ],
  [
    "a reply from another URL",
    () => {
      const response = tokenJson();
      Object.defineProperty(response, "url", { value: "https://example.invalid/token" });
      return response;
    },
    undefined,
    false,
  ],
  ["a non-200 success", () => Response.json({}, { status: 203 }), undefined, false],
] as const)("a token reply with %s", async (_, reply, contentType, accepted) => {
  const { configure, state, mcp } = await fixture();
  state.tokenReply = () => {
    const response = reply();
    if (contentType) response.headers.set("content-type", contentType);
    return response;
  };
  const result = await invoke(configure()!);
  expect(result.kind).toBe(accepted ? "untrusted" : "unavailable");
  expect(mcp.length > 0).toBe(accepted);
});

test("a malformed call is refused before a valid read", async () => {
  const { configure, tokenRequests } = await fixture();
  const binding = configure()!.bind(() => true);
  expect(await binding.invoke(googleCalendarReadToolName, { calendarId: "other" }, call)).toEqual({
    kind: "denied",
    reason: "Invalid Calendar read request",
  });
  expect(await binding.invoke(googleCalendarReadToolName, {}, call)).toMatchObject({
    kind: "untrusted",
  });
  expect(tokenRequests).toHaveLength(1);
});

test("a Calendar failure drops the cached token so the next dispatch exchanges afresh", async () => {
  const { configure, state, tokenRequests } = await fixture();
  const read = configure()!;
  await invoke(read);
  state.calendarFails = true;
  expect(await invoke(read)).toEqual(unavailable);
  state.calendarFails = false;
  await invoke(read);
  expect(tokenRequests).toHaveLength(2);
});
