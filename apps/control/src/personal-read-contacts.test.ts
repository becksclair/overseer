import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { googleContactsReadToolName } from "./google-contacts-read.ts";
import { configureGoogleContactsRead } from "./personal-read-startup.ts";

const variable = "OVERSEER_GOOGLE_CONTACTS_READ_CONFIG";
const tokenUrl = "https://oauth2.googleapis.com/token";
const scope = "https://www.googleapis.com/auth/contacts.readonly";
const config = {
  clientId: "fixture-client.apps.googleusercontent.com",
  clientSecret: "fixture-contacts-secret",
  refreshToken: "1//fixture-contacts-refresh",
  groupResourceName: "contactGroups/fixtureGroup",
};
const accessToken = "ya29.fixture-contacts-access";
const scopeOf = (taskId: string) => ({
  sessionId: "voice",
  taskId,
  dispatchId: `dispatch-${taskId}`,
  threadGeneration: 1,
  contextEpoch: 1,
  connectionEpoch: 1,
  ownerId: "desktop",
});
const call = { toolCallId: "fixture-call" };
const revoked = { kind: "denied", reason: "Contacts read is no longer authorized" };
const unavailable = { kind: "unavailable", reason: "The Contacts read was unavailable" };
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true })));
});

const tokenJson = (body: Record<string, unknown> = {}) =>
  Response.json({
    access_token: accessToken,
    expires_in: 3599,
    token_type: "Bearer",
    scope,
    ...body,
  });

async function fixture(contents: unknown = config) {
  const directory = await mkdtemp(join(tmpdir(), "overseer-contacts-read-"));
  directories.push(directory);
  const path = join(directory, "contacts.json");
  await writeFile(path, JSON.stringify(contents), { mode: 0o600 });
  await chmod(path, 0o600);
  const tokenRequests: string[] = [];
  const people: Array<{ url: string; authorization: string | null }> = [];
  const state = {
    tokenReply: () => tokenJson() as Response | Promise<Response>,
    peopleFail: false,
  };
  const fetch = async (url: string, init: RequestInit) => {
    if (url === tokenUrl) {
      tokenRequests.push(String(init.body));
      return state.tokenReply();
    }
    people.push({ url, authorization: new Headers(init.headers).get("authorization") });
    if (state.peopleFail) return new Response(null, { status: 401 });
    if (url.startsWith(`https://people.googleapis.com/v1/${config.groupResourceName}?`))
      return Response.json({
        resourceName: config.groupResourceName,
        groupType: "USER_CONTACT_GROUP",
        memberCount: 1,
        memberResourceNames: ["people/c1"],
      });
    if (url.startsWith("https://people.googleapis.com/v1/people:batchGet?"))
      return Response.json({
        responses: [
          {
            requestedResourceName: "people/c1",
            person: {
              names: [{ metadata: { source: { type: "CONTACT" } }, displayName: "Ada Fixture" }],
            },
          },
        ],
      });
    throw new Error(`Unexpected request to ${url}`);
  };
  const configure = (environment: NodeJS.ProcessEnv = { [variable]: path }) =>
    configureGoogleContactsRead(environment, { fetch, now: () => 0 });
  return { directory, path, state, tokenRequests, people, configure };
}

function rejection(configure: () => unknown) {
  let error: unknown;
  try {
    configure();
  } catch (reason) {
    error = reason;
  }
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  expect(message).toContain(variable);
  for (const secret of Object.values(config)) expect(message).not.toContain(secret);
  return message;
}

test("nothing is configured or exchanged unless the owner names a config file", async () => {
  const { configure, tokenRequests } = await fixture();
  expect(configure({})).toBeUndefined();
  expect(configure({ [variable]: "" })).toBeUndefined();
  expect(tokenRequests).toEqual([]);
});

test.each([
  ["no selection", undefined],
  ["a blank selection", "  "],
  ["an oversized selection", "x".repeat(65)],
  ["a control character", "Ada\u0007"],
])("%s offers no Contacts tool", async (_, prefix) => {
  const { configure, tokenRequests } = await fixture();
  expect(configure()!.bind(scopeOf("a"), () => true, prefix)).toBeUndefined();
  expect(tokenRequests).toEqual([]);
});

test("the owner's prefix finds names in the selected group with only a contacts.readonly token", async () => {
  const { configure, tokenRequests, people } = await fixture();
  const binding = configure()!.bind(scopeOf("a"), () => true, "Ada")!;
  expect(binding.tools.map(({ name }) => name)).toEqual([googleContactsReadToolName]);
  expect(await binding.invoke(googleContactsReadToolName, {}, call)).toEqual({
    kind: "untrusted",
    source: "google-contacts",
    data: { matches: [{ displayName: "Ada Fixture" }], incomplete: false },
  });
  expect(Object.fromEntries(new URLSearchParams(tokenRequests[0]))).toEqual({
    grant_type: "refresh_token",
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: config.refreshToken,
  });
  expect(people.map(({ authorization }) => authorization)).toEqual([
    `Bearer ${accessToken}`,
    `Bearer ${accessToken}`,
  ]);
});

test("each dispatch gets one read however often it is bound, and malformed calls keep it", async () => {
  const { configure, people } = await fixture();
  const read = configure()!;
  const first = read.bind(scopeOf("a"), () => true, "Ada")!;
  const again = read.bind(scopeOf("a"), () => true, "Ada")!;
  expect(await first.invoke(googleContactsReadToolName, { prefix: "Bob" }, call)).toMatchObject({
    kind: "denied",
  });
  expect(await again.invoke(googleContactsReadToolName, {}, call)).toMatchObject({
    kind: "untrusted",
  });
  expect(await first.invoke(googleContactsReadToolName, {}, call)).toEqual({
    kind: "denied",
    reason: "Contacts read already attempted",
  });
  expect(read.bind(scopeOf("a"), () => true, "Ada")).toBeUndefined();
  expect(read.bind(scopeOf("b"), () => true, "Ada")).toBeDefined();
  expect(people).toHaveLength(2);
});

test.each([
  ["a broader scope", () => tokenJson({ scope: "https://www.googleapis.com/auth/contacts" })],
  [
    "the Calendar scope too",
    () => tokenJson({ scope: `${scope} https://www.googleapis.com/auth/calendar.events.readonly` }),
  ],
  ["no scope", () => tokenJson({ scope: undefined })],
  ["a refused grant", () => Response.json({ error: "invalid_grant" }, { status: 400 })],
] as const)("%s from the token endpoint leaves Contacts unavailable", async (_, reply) => {
  const { configure, state, people } = await fixture();
  state.tokenReply = reply;
  const binding = configure()!.bind(scopeOf("a"), () => true, "Ada")!;
  expect(await binding.invoke(googleContactsReadToolName, {}, call)).toEqual(unavailable);
  expect(people).toEqual([]);
});

test.each([
  ["removed", (path: string) => unlink(path)],
  ["opened to other users", (path: string) => chmod(path, 0o644)],
  [
    "pointed at another group",
    (path: string) =>
      writeFile(path, JSON.stringify({ ...config, groupResourceName: "contactGroups/other" })),
  ],
])("a config later %s revokes the read before any exchange", async (_, change) => {
  const { configure, path, tokenRequests, people } = await fixture();
  const startup = configure()!;
  const binding = startup.bind(scopeOf("a"), () => true, "Ada")!;
  await change(path);
  expect(startup.bind(scopeOf("b"), () => true, "Ada")).toBeUndefined();
  expect(await binding.invoke(googleContactsReadToolName, {}, call)).toEqual(revoked);
  expect(tokenRequests).toEqual([]);
  expect(people).toEqual([]);
});

test("a People API failure drops the cached token so the next dispatch exchanges afresh", async () => {
  const { configure, state, tokenRequests } = await fixture();
  const read = configure()!;
  await read.bind(scopeOf("a"), () => true, "Ada")!.invoke(googleContactsReadToolName, {}, call);
  state.peopleFail = true;
  expect(
    await read.bind(scopeOf("b"), () => true, "Ada")!.invoke(googleContactsReadToolName, {}, call),
  ).toEqual(unavailable);
  state.peopleFail = false;
  await read.bind(scopeOf("c"), () => true, "Ada")!.invoke(googleContactsReadToolName, {}, call);
  expect(tokenRequests).toHaveLength(2);
});

test("startup refuses a Contacts config that reuses the Calendar grant", async () => {
  const { configure, path, directory } = await fixture();
  const calendarPath = join(directory, "calendar.json");
  const calendar = {
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    refreshToken: config.refreshToken,
    calendarId: "fixture-calendar@example.invalid",
  };
  await writeFile(calendarPath, JSON.stringify(calendar), { mode: 0o600 });
  await chmod(calendarPath, 0o600);
  const environment = { [variable]: path, OVERSEER_GOOGLE_CALENDAR_READ_CONFIG: calendarPath };
  expect(rejection(() => configure(environment))).toContain("OVERSEER_GOOGLE_CALENDAR_READ_CONFIG");

  await writeFile(calendarPath, JSON.stringify({ ...calendar, refreshToken: "1//calendar-only" }));
  expect(configure(environment)).toBeDefined();
});

test.each([
  ["a malformed group", { ...config, groupResourceName: "people/c1" }],
  ["an unknown field", { ...config, scope }],
  ["a non-Google client", { ...config, clientId: "fixture.example.invalid" }],
  ["a system group", { ...config, groupResourceName: "contactGroups/myContacts" }],
])("startup refuses %s without echoing secrets", async (_, contents) => {
  const { configure } = await fixture(contents);
  rejection(() => configure());
});

test("two bindings of one dispatch invoked together make one read", async () => {
  const { configure, people } = await fixture();
  const read = configure()!;
  const bindings = [0, 1].map(() => read.bind(scopeOf("a"), () => true, "Ada")!);
  const results = await Promise.all(
    bindings.map((binding) => binding.invoke(googleContactsReadToolName, {}, call)),
  );
  expect(results.map((result) => (result as { kind: string }).kind).toSorted()).toEqual([
    "denied",
    "untrusted",
  ]);
  expect(people).toHaveLength(2);
});

test("only dispatches that are no longer authorized are forgotten past the cap", async () => {
  const { configure, state } = await fixture();
  state.peopleFail = true;
  const read = configure()!;
  const live = { current: true };
  await read
    .bind(scopeOf("held"), () => live.current, "Ada")!
    .invoke(googleContactsReadToolName, {}, call);
  for (let index = 0; index < 1100; index++)
    await read
      .bind(scopeOf(`done-${index}`), () => false, "Ada")!
      .invoke(googleContactsReadToolName, {}, call);
  expect(read.bind(scopeOf("held"), () => live.current, "Ada")).toBeUndefined();
  expect(read.bind(scopeOf("done-0"), () => true, "Ada")).toBeDefined();
});

test("a config rewritten during the exchange discards the token", async () => {
  const { configure, path, state, people } = await fixture();
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  state.tokenReply = async () => {
    reached.resolve();
    await release.promise;
    return tokenJson();
  };
  const pending = configure()!
    .bind(scopeOf("a"), () => true, "Ada")!
    .invoke(googleContactsReadToolName, {}, call);
  await reached.promise;
  await writeFile(path, JSON.stringify(config));
  release.resolve();
  expect(await pending).toEqual(unavailable);
  expect(people).toEqual([]);
});

test("the owner's prefix appears in no denial or failure", async () => {
  const prefix = "Zelda-private-prefix";
  const { configure, state } = await fixture();
  const read = configure()!;
  state.peopleFail = true;
  const binding = read.bind(scopeOf("a"), () => true, prefix)!;
  const results = [
    await binding.invoke(googleContactsReadToolName, { extra: 1 }, call),
    await binding.invoke(googleContactsReadToolName, {}, call),
    await binding.invoke(googleContactsReadToolName, {}, call),
  ];
  for (const result of results) expect(JSON.stringify(result)).not.toContain(prefix);
});

test("a requeued run keeps a spent dispatch closed past the cap", async () => {
  const { configure, state } = await fixture();
  state.peopleFail = true;
  const read = configure()!;
  const firstRun = { current: true };
  await read
    .bind(scopeOf("held"), () => firstRun.current, "Ada")!
    .invoke(googleContactsReadToolName, {}, call);
  firstRun.current = false;
  expect(read.bind(scopeOf("held"), () => true, "Ada")).toBeUndefined();
  for (let index = 0; index < 1100; index++)
    await read
      .bind(scopeOf(`done-${index}`), () => false, "Ada")!
      .invoke(googleContactsReadToolName, {}, call);
  expect(read.bind(scopeOf("held"), () => true, "Ada")).toBeUndefined();
});
