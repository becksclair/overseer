import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gmailLabelReadToolName } from "./gmail-label-read.ts";
import { Ledger } from "./ledger.ts";
import { ownerReads } from "./owner-reads.ts";
import { configureGmailLabelRead } from "./personal-read-startup.ts";
import { scopeOf, rejectionOf, tokenReply } from "./personal-read-fixture.ts";

const variable = "OVERSEER_GOOGLE_GMAIL_READ_CONFIG";
const tokenUrl = "https://oauth2.googleapis.com/token";
const scope = "https://www.googleapis.com/auth/gmail.metadata";
const config = {
  clientId: "fixture-client.apps.googleusercontent.com",
  clientSecret: "fixture-gmail-secret",
  refreshToken: "1//fixture-gmail-refresh",
  labelId: "Label_fixture",
};
const labelUrl =
  "https://gmail.googleapis.com/gmail/v1/users/me/labels/Label_fixture?fields=id%2Ctype%2CmessagesTotal%2CmessagesUnread";
const accessToken = "ya29.fixture-gmail-access";
const rejection = rejectionOf(variable, config);
const tokenJson = tokenReply(accessToken, scope);
const call = { toolCallId: "fixture-call" };
const revoked = { kind: "denied", reason: "Gmail read is no longer authorized" };
const unavailable = { kind: "unavailable", reason: "The Gmail read was unavailable" };
const counts = {
  kind: "untrusted",
  source: "gmail",
  data: { messagesTotal: 7, messagesUnread: 2 },
};
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true })));
});

async function writePrivate(path: string, contents: unknown) {
  await writeFile(path, JSON.stringify(contents), { mode: 0o600 });
  await chmod(path, 0o600);
}

async function fixture(contents: unknown = config) {
  const directory = await mkdtemp(join(tmpdir(), "overseer-gmail-read-"));
  directories.push(directory);
  const path = join(directory, "gmail.json");
  await writePrivate(path, contents);
  const tokenRequests: string[] = [];
  const gmail: Array<{ url: string; authorization: string | null }> = [];
  const state = {
    tokenReply: () => tokenJson() as Response | Promise<Response>,
    gmailFails: false,
  };
  const fetch = async (url: string, init: RequestInit) => {
    if (url === tokenUrl) {
      tokenRequests.push(String(init.body));
      return state.tokenReply();
    }
    gmail.push({ url, authorization: new Headers(init.headers).get("authorization") });
    if (state.gmailFails) return new Response(null, { status: 401 });
    if (url !== labelUrl) throw new Error(`Unexpected request to ${url}`);
    return Response.json({
      id: config.labelId,
      type: "user",
      name: "Private label name",
      messagesTotal: 7,
      messagesUnread: 2,
      threadsTotal: 5,
    });
  };
  const configure = (environment: NodeJS.ProcessEnv = { [variable]: path }) =>
    configureGmailLabelRead(environment, { fetch, now: () => 0 });
  return { directory, path, state, tokenRequests, gmail, configure };
}

const invoke = (
  read: NonNullable<ReturnType<typeof configureGmailLabelRead>>,
  task = "a",
  args: unknown = {},
) => read.bind(scopeOf(task), () => true)!.invoke(gmailLabelReadToolName, args, call);

test("nothing is configured or exchanged unless the owner names a config file", async () => {
  const { configure, tokenRequests } = await fixture();
  expect(configure({})).toBeUndefined();
  expect(configure({ [variable]: "" })).toBeUndefined();
  expect(tokenRequests).toEqual([]);
});

test("the selected label's counts come back with only a gmail.metadata token", async () => {
  const { configure, tokenRequests, gmail } = await fixture();
  const read = configure()!;
  expect(read.bind(scopeOf("a"), () => true)!.tools.map(({ name }) => name)).toEqual([
    gmailLabelReadToolName,
  ]);
  expect(tokenRequests).toEqual([]);
  expect(await invoke(read)).toEqual(counts);
  expect(Object.fromEntries(new URLSearchParams(tokenRequests[0]))).toEqual({
    grant_type: "refresh_token",
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: config.refreshToken,
  });
  expect(gmail).toEqual([{ url: labelUrl, authorization: `Bearer ${accessToken}` }]);
});

test("each dispatch gets one read however often it is bound, and malformed calls keep it", async () => {
  const { configure, gmail } = await fixture();
  const read = configure()!;
  expect(await invoke(read, "a", { labelId: "INBOX" })).toMatchObject({ kind: "denied" });
  const first = read.bind(scopeOf("a"), () => true)!;
  const again = read.bind(scopeOf("a"), () => true)!;
  const results = await Promise.all(
    [first, again].map((binding) => binding.invoke(gmailLabelReadToolName, {}, call)),
  );
  expect(results).toContainEqual(counts);
  expect(results).toContainEqual({ kind: "denied", reason: "Gmail read already attempted" });
  expect(read.bind(scopeOf("a"), () => true)).toBeUndefined();
  expect(await invoke(read, "b")).toEqual(counts);
  expect(gmail).toHaveLength(2);
});

test("past the cap, only dispatches no longer authorized by any run regain a read", async () => {
  const { configure } = await fixture();
  const read = configure()!;
  const firstRun = { current: true };
  await read
    .bind(scopeOf("held"), () => firstRun.current)!
    .invoke(gmailLabelReadToolName, {}, call);
  await read.bind(scopeOf("done"), () => false)!.invoke(gmailLabelReadToolName, {}, call);
  // A requeued run binds the same scope after the first run's check has gone false.
  firstRun.current = false;
  expect(read.bind(scopeOf("held"), () => true)).toBeUndefined();
  // A late bind from the finished run must not hide the live one.
  expect(read.bind(scopeOf("held"), () => firstRun.current)).toBeUndefined();
  for (let index = 0; index < 1100; index++) read.bind(scopeOf(`other-${index}`), () => false);
  expect(read.bind(scopeOf("held"), () => true)).toBeUndefined();
  expect(read.bind(scopeOf("done"), () => true)).toBeDefined();
});

test("a config that becomes unusable while binding offers nothing instead of throwing", async () => {
  const { configure, path } = await fixture();
  const read = configure()!;
  await writeFile(path, "{");
  expect(() => read.bind(scopeOf("a"), () => true)).not.toThrow();
  expect(read.bind(scopeOf("a"), () => true)).toBeUndefined();
});

test.each([
  ["a broader scope", () => tokenJson({ scope: "https://www.googleapis.com/auth/gmail.readonly" })],
  [
    "a second scope",
    () => tokenJson({ scope: `${scope} https://www.googleapis.com/auth/gmail.labels` }),
  ],
  ["no scope", () => tokenJson({ scope: undefined })],
  ["a refused grant", () => Response.json({ error: "invalid_grant" }, { status: 400 })],
] as const)("%s from the token endpoint leaves Gmail unavailable", async (_, reply) => {
  const { configure, state, gmail } = await fixture();
  state.tokenReply = reply;
  expect(await invoke(configure()!)).toEqual(unavailable);
  expect(gmail).toEqual([]);
});

test.each([
  ["removed", (path: string) => unlink(path)],
  ["opened to other users", (path: string) => chmod(path, 0o644)],
  [
    "pointed at another label",
    (path: string) => writeFile(path, JSON.stringify({ ...config, labelId: "Label_other" })),
  ],
])("a config later %s revokes the read before any exchange", async (_, change) => {
  const { configure, path, tokenRequests, gmail } = await fixture();
  const binding = configure()!.bind(scopeOf("a"), () => true)!;
  await change(path);
  expect(await binding.invoke(gmailLabelReadToolName, {}, call)).toEqual(revoked);
  expect(tokenRequests).toEqual([]);
  expect(gmail).toEqual([]);
});

test("a revoked config offers no tool to a new dispatch", async () => {
  const { configure, path } = await fixture();
  const read = configure()!;
  await unlink(path);
  expect(read.bind(scopeOf("a"), () => true)).toBeUndefined();
});

test("a Gmail failure drops the cached token so the next dispatch exchanges afresh", async () => {
  const { configure, state, tokenRequests } = await fixture();
  const read = configure()!;
  await invoke(read, "a");
  state.gmailFails = true;
  expect(await invoke(read, "b")).toEqual(unavailable);
  state.gmailFails = false;
  await invoke(read, "c");
  expect(tokenRequests).toHaveLength(2);
});

test.each([
  ["OVERSEER_GOOGLE_CALENDAR_READ_CONFIG", { calendarId: "fixture@example.invalid" }],
  ["OVERSEER_GOOGLE_CONTACTS_READ_CONFIG", { groupResourceName: "contactGroups/fixture" }],
])("startup refuses a Gmail config that reuses the %s grant", async (other, selection) => {
  const { configure, path, directory } = await fixture();
  const otherPath = join(directory, "other.json");
  const { labelId: _, ...grant } = config;
  await writePrivate(otherPath, { ...grant, ...selection });
  expect(rejection(() => configure({ [variable]: path, [other]: otherPath }))).toContain(other);

  await writePrivate(otherPath, { ...grant, ...selection, refreshToken: "1//other-only" });
  expect(configure({ [variable]: path, [other]: otherPath })).toBeDefined();
});

test.each([
  ["a malformed label", { ...config, labelId: "../INBOX" }],
  ["an unknown field", { ...config, scope }],
  ["a non-Google client", { ...config, clientId: "fixture.example.invalid" }],
])("startup refuses %s without echoing secrets", async (_, contents) => {
  const { configure } = await fixture(contents);
  rejection(() => configure());
});

test("two independent runs of one session can each read the label once", async () => {
  const { configure, gmail } = await fixture();
  const ledger = new Ledger(":memory:");
  using _ = { [Symbol.dispose]: () => ledger.close() };
  const options = { gmailLabelRead: configure() };
  for (let attempt = 0; attempt < 2; attempt++) {
    const run = new AbortController();
    const reads = ownerReads(options, ledger, { sessionId: "ongoing", signal: run.signal });
    expect(await reads.invoke(gmailLabelReadToolName, {}, call)).toEqual(counts);
    expect(await reads.invoke(gmailLabelReadToolName, {}, call)).toMatchObject({ kind: "denied" });
    run.abort();
  }
  expect(gmail).toHaveLength(2);
});
